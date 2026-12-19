import {and, eq, gte, isNull, lte, or, sql} from 'drizzle-orm';
import type {Bindings} from '../bindings.ts';
import {SessionTable, SessionTurnTable, ProjectTable} from './schema/state.ts';

type Counter = {input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number};
export type UsageAttribution = Counter & {
  provider: string | null; modelId: string | null;
  reportedUsd: number | null; estimatedUsd: number | null; equivalentUsd: number | null; unknownPrices: number;
};
type LimitWindow = {id: string; kind: string; label: string; usedPercent: number; resetsAt?: string};
type Status = {provider: string | null; updatedAt: string; limits?: readonly LimitWindow[] | null};
type Database = ReturnType<Bindings['stateDb']>;
type Pair = {provider: string | null; modelId: string | null};
/** A model's list price, US dollars per million tokens of each kind (models.dev). */
export type Price = {input: number; output: number; cacheRead: number; cacheWrite: number};
/** How a model's usage is paid: by API, or by a subscription behind an agent CLI (its cost is then the API equivalent). */
export type Pricing = {price(pair: Pair): Price | undefined; paidBy(provider: string | null): 'api' | 'subscription'};
type Group = UsageAttribution & {source?: 'archive'; projectId: string | null; projectName: string | null; price?: Price | null; paidBy?: 'api' | 'subscription'};

const TOKEN_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const;
const amount = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const text = (value: unknown) => typeof value === 'string' && value.length ? value : null;
const integer = (value: unknown) => Math.trunc(amount(value) ?? 0);
const sum = (left: number | null, right: number | null) => left === null && right === null ? null : (left ?? 0) + (right ?? 0);

function counts(usage: unknown): Counter {
  if (!usage || typeof usage !== 'object') return {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0};
  const normalized = Object.fromEntries(TOKEN_FIELDS.map(field => [field, integer((usage as Record<string, unknown>)[field])])) as Counter;
  if (!normalized.totalTokens) normalized.totalTokens = normalized.input + normalized.output + normalized.cacheRead + normalized.cacheWrite;
  return normalized;
}

export function measuredUsage(message: Record<string, unknown>): UsageAttribution | undefined {
  const usage = message.usage as {cost?: {total?: number}} | undefined;
  const tokens = counts(usage);
  const cost = amount(usage?.cost?.total);
  const reportedUsd = message.auxCostKind === 'api-reported' ? cost : null;
  const equivalentUsd = message.auxCostKind === 'cli-estimate' ? cost : null;
  const estimatedUsd = message.api !== 'aux-provider-cli' && !message.auxCostKind && cost !== null && cost > 0 ? cost : null;
  if (!tokens.totalTokens && reportedUsd === null && equivalentUsd === null && estimatedUsd === null) return undefined;
  const provider = text(message.provider), modelId = text(message.model ?? message.modelId);
  return {...tokens, provider, modelId, reportedUsd, estimatedUsd, equivalentUsd, unknownPrices: reportedUsd === null && equivalentUsd === null && estimatedUsd === null ? 1 : 0};
}

function combined<T extends UsageAttribution>(left: T, right: UsageAttribution): T {
  return {...left, input: left.input + right.input, output: left.output + right.output, cacheRead: left.cacheRead + right.cacheRead,
    cacheWrite: left.cacheWrite + right.cacheWrite, totalTokens: left.totalTokens + right.totalTokens,
    reportedUsd: sum(left.reportedUsd, right.reportedUsd), estimatedUsd: sum(left.estimatedUsd, right.estimatedUsd),
    equivalentUsd: sum(left.equivalentUsd, right.equivalentUsd), unknownPrices: left.unknownPrices + right.unknownPrices};
}

const modelKey = ({provider, modelId}: Pair) => JSON.stringify([provider, modelId]);
export function attributeUsage(prior: UsageAttribution[] | undefined, message: Record<string, unknown>): UsageAttribution[] | undefined {
  if (!prior) return undefined;
  const read = measuredUsage(message);
  if (!read) return prior;
  const key = modelKey(read), existing = prior.findIndex(row => modelKey(row) === key);
  if (existing < 0) return [...prior, read];
  return prior.map((row, index) => index === existing ? combined(row, read) : row);
}

function fromProjection(value: unknown): UsageAttribution[] {
  if (!value || typeof value !== 'object') return [];
  const entries = (value as {attribution?: unknown}).attribution;
  if (Array.isArray(entries)) return entries.filter(entry => entry && typeof entry === 'object').map(entry => ({
    ...counts(entry), provider: text(entry.provider), modelId: text(entry.modelId), reportedUsd: amount(entry.reportedUsd),
    estimatedUsd: amount(entry.estimatedUsd), equivalentUsd: amount(entry.equivalentUsd), unknownPrices: integer(entry.unknownPrices),
  }));
  const tokens = counts(value);
  return tokens.totalTokens ? [{...tokens, provider: null, modelId: null, reportedUsd: null, estimatedUsd: null, equivalentUsd: null, unknownPrices: 1}] : [];
}

/** A group's cost at its model's list price (US dollars), or null without a price. */
export const estimate = (group: Counter & {price?: Price | null}): number | null => group.price
  ? (group.input * group.price.input + group.output * group.price.output + group.cacheRead * group.price.cacheRead + group.cacheWrite * group.price.cacheWrite) / 1_000_000 : null;

/** The chat's own model, as `SessionTable.model` keeps it, for usage recorded without one. */
function chatModel(value: unknown): Pair | undefined {
  const model = value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
  const provider = text(model?.provider), modelId = text(model?.modelId ?? model?.id);
  return provider && modelId ? {provider, modelId} : undefined;
}

export function modelUsageReport(database: Database, {days, projectId, now, statuses, pricing, archivedGroups, archiveRetentionDays, archivedEventsCount, sourcesBreakdown}: {
  days: 7 | 30 | 90 | 92; projectId?: string | null; now: number; statuses: Iterable<readonly [string, Status]>; pricing?: Pricing;
  archivedGroups?: readonly UsageAttribution[];
  archiveRetentionDays?: number;
  archivedEventsCount?: number;
  sourcesBreakdown?: {auxTurns: number; claudeCli: number; codexCli: number};
}) {
  const from = new Date(now - days * 24 * 60 * 60 * 1000);
  const matchesProject = projectId === undefined ? undefined : projectId === null ? isNull(SessionTable.projectId) : eq(SessionTable.projectId, projectId);
  const scope = and(eq(SessionTable.incognito, false), eq(SessionTable.ephemeral, false), matchesProject);
  const projects = database.select({id: ProjectTable.id, name: ProjectTable.name}).from(ProjectTable).orderBy(ProjectTable.name).all();
  const windowRows = new Map<string, {provider: string; observedAt: string; limits: LimitWindow[]}>();
  for (const [id, status] of statuses) {
    const observedAt = Date.parse(status.updatedAt), provider = status.provider;
    if (!provider || !status.limits?.length || !Number.isFinite(observedAt) || observedAt < from.getTime() || observedAt > now) continue;
    const limits = status.limits.filter(limit => Number.isFinite(limit.usedPercent) &&
      (limit.resetsAt ? Date.parse(limit.resetsAt) > now : now - observedAt < 24 * 60 * 60 * 1000));
    if (!limits.length || !database.select({id: SessionTable.id}).from(SessionTable).where(and(scope, eq(SessionTable.id, id))).get()) continue;
    const prior = windowRows.get(provider);
    if (prior && Date.parse(prior.observedAt) >= observedAt) continue;
    windowRows.set(provider, {provider, observedAt: status.updatedAt, limits});
  }
  const rows = database.select({projectId: SessionTable.projectId, projectName: ProjectTable.name, usage: SessionTurnTable.tokenUsage, model: SessionTable.model})
    .from(SessionTurnTable).innerJoin(SessionTable, eq(SessionTurnTable.sessionId, SessionTable.id)).leftJoin(ProjectTable, eq(SessionTable.projectId, ProjectTable.id))
    .where(and(scope, gte(SessionTurnTable.startedAt, from), lte(SessionTurnTable.startedAt, new Date(now)),
      or(isNull(SessionTable.branchedFrom), sql`${SessionTurnTable.startedAt} >= ${SessionTable.createdAt}`))).all();
  const groups = new Map<string, Group>();
  for (const row of rows) for (const recorded of fromProjection(row.usage)) {
    const own = recorded.provider === null && recorded.modelId === null ? chatModel(row.model) : undefined;
    const usage = own ? {...recorded, ...own} : recorded;
    const key = JSON.stringify([row.projectId, modelKey(usage)]), prior = groups.get(key);
    groups.set(key, prior ? combined(prior, usage) : {...usage, projectId: row.projectId, projectName: row.projectName});
  }
  if (projectId === undefined && archivedGroups?.length) {
    for (const archived of archivedGroups) {
      const key = JSON.stringify(['__cli_archive__', modelKey(archived)]);
      const prior = groups.get(key);
      groups.set(key, prior ? combined(prior, archived) : {...archived, source: 'archive', projectId: null, projectName: 'CLI Archive'});
    }
  }
  const priced = [...groups.values()].map(group => pricing ? {...group, price: pricing.price(group) ?? null, paidBy: pricing.paidBy(group.provider)} : group);
  return {
    days,
    from: from.toISOString(),
    to: new Date(now).toISOString(),
    projects,
    groups: priced.sort((a, b) => b.totalTokens - a.totalTokens),
    windows: [...windowRows.values()].sort((a, b) => a.provider.localeCompare(b.provider)),
    ...(archiveRetentionDays !== undefined ? {archiveRetentionDays} : {}),
    ...(archivedEventsCount !== undefined ? {archivedEventsCount} : {}),
    ...(sourcesBreakdown !== undefined ? {sourcesBreakdown} : {}),
  };
}

/** An agent CLI's models are its maker's API models: what models.dev prices them under, by the CLI's catalog id. Copilot
 * runs several makers' models under its own models.dev listing; Cursor and OpenCode name the maker in the model id
 * (`anthropic/claude-…`, `opencode-go/…`). */
const CLI_API_PROVIDER: Record<string, string> = {codex: 'openai', claude: 'anthropic', gemini: 'google', grok: 'xai', muse: 'meta', copilot: 'github-copilot'};
/** A model id's suffix a CLI documents as its own, not the API model's: Claude Code's `[1m]`, its 1M-token context. */
const CLI_MODEL_SUFFIX: Record<string, RegExp> = {claude: /\[1m\]$/};
export type Described = Record<string, Record<string, {name?: string; cost?: Partial<Price>}>>;
export type CliModel = {provider: string; id: string; name?: string};

/* See THIRD_PARTY.md for applicable source credits. */
export function usagePricingFrom({described, modelsDevId, cliOf, cliModels}: {described: Described; modelsDevId(provider: string): string;
  cliOf(provider: string): string | undefined; cliModels: readonly CliModel[]}): Pricing {
  const listed = (provider: string) => described[modelsDevId(provider)] ?? described[provider];
  const costOf = (found: {cost?: Partial<Price>} | undefined): Price | undefined => {
    const cost = found?.cost;
    return cost?.input === undefined || cost.output === undefined ? undefined
      : {input: cost.input, output: cost.output, cacheRead: cost.cacheRead ?? cost.input, cacheWrite: cost.cacheWrite ?? cost.input};
  };
  return {
    paidBy: provider => provider && cliOf(provider) ? 'subscription' : 'api',
    price({provider, modelId}) {
      if (!provider || !modelId) return undefined;
      const own = costOf(listed(provider)?.[modelId]), cli = cliOf(provider);
      if (own || !cli) return own;
      const slash = modelId.indexOf('/'), [maker, model] = slash > 0 ? [modelId.slice(0, slash), modelId.slice(slash + 1)] : [CLI_API_PROVIDER[cli], modelId];
      const models = maker ? listed(maker) : undefined;
      if (!models) return undefined;
      const bare = CLI_MODEL_SUFFIX[cli] ? model.replace(CLI_MODEL_SUFFIX[cli], '') : model;
      const byId = costOf(models[model]) ?? costOf(models[bare]);
      if (byId) return byId;
      const name = cliModels.find(entry => entry.provider === provider && entry.id === modelId)?.name?.trim().toLowerCase();
      return name ? costOf(Object.values(models).find(entry => entry.name?.trim().toLowerCase() === name)) : undefined;
    },
  };
}
