// The `neuralFilter` namespace: On-Device Neural Web Filter ("Semantic Adblock").
// Manages natural-language mute rules (per Space or global) with locally cached CoreML embeddings
// and scores visible feed items locally via `memory-helper` (`bekko-embedding-v1-a8m`). Zero network calls.
import {z} from 'zod';
import type {Daemon} from '../daemon.ts';
import {DaemonError} from '../errors.ts';
import {memoryManager} from '../memory/index.ts';
import {createNeuralFilterMatcher} from '../neural-filter/matcher.ts';
import {createNeuralFilterStore, toPublicRule, type NeuralFilterState} from '../neural-filter/store.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';

const scopeSchema = z.enum(['global', 'space']);
const sensitivitySchema = z.enum(['relaxed', 'balanced', 'strict']);
const hostsSchema = z.array(z.string().min(1).max(255)).max(64);

const getStateInput = z.object({
  spaceId: z.string().min(1).max(128).optional(),
});

const setEnabledInput = z.object({
  enabled: z.boolean(),
});

const setSensitivityInput = z.object({
  sensitivity: sensitivitySchema,
});

const addRuleInput = z.object({
  text: z.string().min(1).max(400),
  scope: scopeSchema.optional(),
  spaceId: z.string().min(1).max(128).optional(),
  threshold: z.number().min(0.2).max(0.95).optional(),
  hosts: hostsSchema.optional(),
});

const updateRuleInput = z.object({
  id: z.string().min(1).max(128),
  text: z.string().min(1).max(400).optional(),
  enabled: z.boolean().optional(),
  scope: scopeSchema.optional(),
  spaceId: z.string().min(1).max(128).nullable().optional(),
  threshold: z.number().min(0.2).max(0.95).nullable().optional(),
  hosts: hostsSchema.nullable().optional(),
});

const removeRuleInput = z.object({
  id: z.string().min(1).max(128),
});

const scoreBatchInput = z.object({
  spaceId: z.string().min(1).max(128).optional(),
  host: z.string().min(1).max(255).optional(),
  ephemeral: z.boolean().optional(),
  items: z.array(z.object({
    id: z.string().min(1).max(128),
    text: z.string().max(4096),
  })).max(128),
});

const serializeState = (state: NeuralFilterState, spaceId?: string) => ({
  enabled: state.enabled,
  sensitivity: state.sensitivity,
  rules: state.rules
    .filter(rule => !spaceId || rule.scope === 'global' || rule.spaceId === spaceId)
    .map(toPublicRule),
  totalRules: state.rules.length,
});

export function create(core: Core, daemon: Daemon): ProcedureRecord {
  const store = createNeuralFilterStore({
    accountRoot: accountId => daemon.data.paths.accountRoot(accountId),
    syncWrite: work => daemon.boundary.sync(work),
  });
  const matcher = createNeuralFilterMatcher({
    store,
    embedderFor: accountId => texts => memoryManager(daemon).forAccount(accountId).embedBatch(texts),
  });

  const emitChanged = (accountId: number) => {
    void daemon.bus.emit('neural-filter:changed', {accountId}).catch(() => undefined);
  };

  return {
    getState: core.accountProcedure.input(getStateInput).query(async ({ctx, input}) => {
      const state = store.read(ctx.accountId);
      const status = await memoryManager(daemon).forAccount(ctx.accountId).getIndexStatus().catch(() => null);
      const engineAvailable = status !== null && status.phase !== 'error';
      const engineError = !engineAvailable && status?.error ? status.error : undefined;
      return {...serializeState(state, input.spaceId), engineAvailable, ...(engineError ? {engineError} : {})};
    }),
    setEnabled: core.accountProcedure.input(setEnabledInput).mutation(({ctx, input}) => {
      const state = store.setEnabled(ctx.accountId, input.enabled);
      emitChanged(ctx.accountId);
      return serializeState(state);
    }),
    setSensitivity: core.accountProcedure.input(setSensitivityInput).mutation(({ctx, input}) => {
      const state = store.setSensitivity(ctx.accountId, input.sensitivity);
      emitChanged(ctx.accountId);
      return serializeState(state);
    }),
    addRule: core.accountProcedure.input(addRuleInput).mutation(async ({ctx, input}) => {
      try {
        const {rule} = store.addRule(ctx.accountId, input);
        await matcher.primeRule(ctx.accountId, rule.id);
        const refreshed = store.read(ctx.accountId);
        const savedRule = refreshed.rules.find(entry => entry.id === rule.id) ?? rule;
        emitChanged(ctx.accountId);
        return {rule: toPublicRule(savedRule), state: serializeState(refreshed)};
      } catch (error) {
        throw new DaemonError('BAD_REQUEST', error instanceof Error ? error.message : String(error));
      }
    }),
    updateRule: core.accountProcedure.input(updateRuleInput).mutation(async ({ctx, input}) => {
      try {
        const {rule} = store.updateRule(ctx.accountId, input);
        if (input.text !== undefined) await matcher.primeRule(ctx.accountId, rule.id);
        const refreshed = store.read(ctx.accountId);
        const savedRule = refreshed.rules.find(entry => entry.id === rule.id) ?? rule;
        emitChanged(ctx.accountId);
        return {rule: toPublicRule(savedRule), state: serializeState(refreshed)};
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new DaemonError(message.includes('not found') ? 'NOT_FOUND' : 'BAD_REQUEST', message);
      }
    }),
    removeRule: core.accountProcedure.input(removeRuleInput).mutation(({ctx, input}) => {
      const {removed, state} = store.removeRule(ctx.accountId, input.id);
      if (removed) emitChanged(ctx.accountId);
      return {removed, state: serializeState(state)};
    }),
    scoreBatch: core.accountProcedure.input(scoreBatchInput).mutation(({ctx, input}) =>
      matcher.scoreBatch({
        accountId: ctx.accountId,
        spaceId: input.spaceId,
        host: input.host,
        ephemeral: input.ephemeral,
        items: input.items,
      })),
  };
}
