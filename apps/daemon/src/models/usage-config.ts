// Account-scoped Usage & Quota Command Center configuration:
// custom HTTP quota sources, custom model price overrides ($/1M tokens), and custom model aliases.
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import type {Price, Pricing} from '../data/model-usage.ts';

export interface CustomQuotaSource {
  id: string;
  name: string;
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  authHeaderName?: string;
  authToken?: string;
  usedPercentPath?: string;
  remainingPercentPath?: string;
  resetsAtPath?: string;
  labelPath?: string;
  unit?: 'percent' | 'fraction';
  enabled: boolean;
}

export interface PriceOverride {
  provider: string;
  modelId: string;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface ModelAlias {
  alias: string;
  provider: string;
  modelId: string;
  label?: string;
}

export interface UsageCommandCenterConfig {
  version: 1;
  customQuotaSources: CustomQuotaSource[];
  priceOverrides: PriceOverride[];
  modelAliases: ModelAlias[];
}

export const defaultUsageConfig = (): UsageCommandCenterConfig => ({
  version: 1,
  customQuotaSources: [],
  priceOverrides: [],
  modelAliases: [],
});

export function normalizeUsageConfig(raw: Partial<UsageCommandCenterConfig> | undefined | null): UsageCommandCenterConfig {
  const customQuotaSources: CustomQuotaSource[] = Array.isArray(raw?.customQuotaSources)
    ? raw.customQuotaSources
        .filter(item => item && typeof item === 'object' && typeof item.id === 'string' && typeof item.name === 'string' && typeof item.url === 'string')
        .slice(0, 24)
        .map(item => ({
          id: item.id.trim(),
          name: item.name.trim(),
          url: item.url.trim(),
          method: item.method === 'POST' ? 'POST' : 'GET',
          ...(item.headers && typeof item.headers === 'object' ? {headers: Object.fromEntries(Object.entries(item.headers).filter(([k, v]) => typeof k === 'string' && typeof v === 'string'))} : {}),
          ...(typeof item.authHeaderName === 'string' && item.authHeaderName.trim() ? {authHeaderName: item.authHeaderName.trim()} : {}),
          ...(typeof item.authToken === 'string' && item.authToken.trim() ? {authToken: item.authToken.trim()} : {}),
          ...(typeof item.usedPercentPath === 'string' && item.usedPercentPath.trim() ? {usedPercentPath: item.usedPercentPath.trim()} : {}),
          ...(typeof item.remainingPercentPath === 'string' && item.remainingPercentPath.trim() ? {remainingPercentPath: item.remainingPercentPath.trim()} : {}),
          ...(typeof item.resetsAtPath === 'string' && item.resetsAtPath.trim() ? {resetsAtPath: item.resetsAtPath.trim()} : {}),
          ...(typeof item.labelPath === 'string' && item.labelPath.trim() ? {labelPath: item.labelPath.trim()} : {}),
          unit: item.unit === 'fraction' ? 'fraction' : 'percent',
          enabled: item.enabled !== false,
        }))
    : [];

  const priceOverrides: PriceOverride[] = Array.isArray(raw?.priceOverrides)
    ? raw.priceOverrides
        .filter(item => item && typeof item === 'object' && typeof item.provider === 'string' && typeof item.modelId === 'string'
          && typeof item.input === 'number' && Number.isFinite(item.input) && item.input >= 0
          && typeof item.output === 'number' && Number.isFinite(item.output) && item.output >= 0)
        .slice(0, 128)
        .map(item => ({
          provider: item.provider.trim(),
          modelId: item.modelId.trim(),
          input: item.input,
          output: item.output,
          ...(typeof item.cacheRead === 'number' && Number.isFinite(item.cacheRead) && item.cacheRead >= 0 ? {cacheRead: item.cacheRead} : {}),
          ...(typeof item.cacheWrite === 'number' && Number.isFinite(item.cacheWrite) && item.cacheWrite >= 0 ? {cacheWrite: item.cacheWrite} : {}),
        }))
    : [];

  const modelAliases: ModelAlias[] = Array.isArray(raw?.modelAliases)
    ? raw.modelAliases
        .filter(item => item && typeof item === 'object' && typeof item.alias === 'string' && typeof item.provider === 'string' && typeof item.modelId === 'string')
        .slice(0, 128)
        .map(item => ({
          alias: item.alias.trim(),
          provider: item.provider.trim(),
          modelId: item.modelId.trim(),
          ...(typeof item.label === 'string' && item.label.trim() ? {label: item.label.trim()} : {}),
        }))
        .filter(item => item.alias.length > 0 && item.provider.length > 0 && item.modelId.length > 0)
    : [];

  return {version: 1, customQuotaSources, priceOverrides, modelAliases};
}

export interface UsageConfigStore {
  get(accountId: number): UsageCommandCenterConfig;
  set(accountId: number, config: Partial<UsageCommandCenterConfig>): UsageCommandCenterConfig;
}

export function createUsageConfigStore(accountRoot: (accountId: number) => string): UsageConfigStore {
  const filePath = (accountId: number) => path.join(accountRoot(accountId), 'usage-overrides.json');

  return {
    get(accountId) {
      const file = filePath(accountId);
      if (!existsSync(file)) return defaultUsageConfig();
      try {
        return normalizeUsageConfig(JSON.parse(readFileSync(file, 'utf8')) as Partial<UsageCommandCenterConfig>);
      } catch {
        return defaultUsageConfig();
      }
    },
    set(accountId, next) {
      const normalized = normalizeUsageConfig(next);
      const file = filePath(accountId);
      mkdirSync(path.dirname(file), {recursive: true});
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, JSON.stringify(normalized, null, 2) + '\n', {encoding: 'utf8', mode: 0o600});
      renameSync(tmp, file);
      return normalized;
    },
  };
}

/** Layers user custom price overrides cleanly on top of models.dev pricing. */
export function withPriceOverrides(base: Pricing | undefined, overrides: readonly PriceOverride[]): Pricing {
  const byExact = new Map<string, Price>();
  const byModel = new Map<string, Price>();
  for (const item of overrides) {
    const price: Price = {
      input: item.input,
      output: item.output,
      cacheRead: item.cacheRead ?? item.input,
      cacheWrite: item.cacheWrite ?? item.input,
    };
    byExact.set(`${item.provider.toLowerCase()}::${item.modelId.toLowerCase()}`, price);
    if (item.provider === '*') byModel.set(item.modelId.toLowerCase(), price);
  }
  return {
    paidBy: provider => base?.paidBy(provider) ?? 'api',
    price(pair) {
      if (pair.provider && pair.modelId) {
        const exact = byExact.get(`${pair.provider.toLowerCase()}::${pair.modelId.toLowerCase()}`);
        if (exact) return exact;
      }
      if (pair.modelId) {
        const wild = byModel.get(pair.modelId.toLowerCase());
        if (wild) return wild;
      }
      return base?.price(pair);
    },
  };
}

/** Resolves a custom alias (case-insensitive) to its target `{provider, modelId}`. */
export function resolveModelAlias(input: string, aliases: readonly ModelAlias[]): {provider: string; modelId: string; label?: string} | undefined {
  const needle = input.trim().toLowerCase();
  if (!needle) return undefined;
  const match = aliases.find(item => item.alias.toLowerCase() === needle);
  return match ? {provider: match.provider, modelId: match.modelId, ...(match.label ? {label: match.label} : {})} : undefined;
}
