// The `uiAttention` namespace: Aux's module (namespaces/uiAttention.mjs). Which agent surfaces are focused or visible,
// per account, kept in memory for whoever asks whether the person is looking (a finished chat's notification).
import {createUiAttentionNamespace} from '../aux-modules.ts';
import type {Daemon} from '../daemon.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';


export type SurfaceAttention = {surfaceId: string; focused: boolean; visible: boolean; engaged?: boolean; sessionId?: string; sequence?: number; updatedAt: number};
/** Account → surface → its last report. One map per daemon. */
const attention = new WeakMap<Daemon, Map<number, Map<string, SurfaceAttention>>>();
export function attentionOf(daemon: Daemon): Map<number, Map<string, SurfaceAttention>> {
  let found = attention.get(daemon);
  if (!found) attention.set(daemon, (found = new Map()));
  return found;
}

/** An account's surfaces as last reported, pruned as the namespace prunes them: gone after 60 s, or 30 s when neither
 * focused nor visible. */
export function liveSurfaces(daemon: Daemon, accountId: number, now = Date.now()): SurfaceAttention[] {
  const surfaces = attentionOf(daemon).get(accountId);
  for (const [id, entry] of surfaces ?? []) if (now - entry.updatedAt > 60_000 || (!entry.focused && !entry.visible && now - entry.updatedAt > 30_000)) surfaces!.delete(id);
  return [...surfaces?.values() ?? []];
}

export const create = (core: Core, daemon: Daemon): ProcedureRecord =>
  createUiAttentionNamespace({accountProcedure: core.accountProcedure, uiAttention: {attentionByAccountId: attentionOf(daemon)}}) as ProcedureRecord;
