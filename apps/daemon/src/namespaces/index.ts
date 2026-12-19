// The namespaces Aux's own daemon serves, each loaded on its first call (src/trpc/api.ts mounts them); a root not listed
// here is all placeholders. To add one: write `src/namespaces/<name>.ts` exporting `create(core, daemon, bindings)` and,
// when it takes Aux's bindings, `NEEDS_BINDINGS = true`; then add its line below, and its vendor module, if any, at the
// end of `src/aux-modules.ts`.
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';

export interface Namespace {
  create(core: Core, daemon: Daemon, bindings: Bindings): ProcedureRecord | Promise<ProcedureRecord>;
  /** Whether it takes the bindings (the query layer and the bound schemas load with them). */
  NEEDS_BINDINGS?: boolean;
}

export const NAMESPACES: Readonly<Record<string, () => Promise<Namespace>>> = {
  accounts: () => import('./accounts.ts'),
  inbox: () => import('./inbox.ts'),
  settings: () => import('./settings.ts'),
  remoteControl: () => import('./remote-control.ts'),
  externalPasswordManagers: () => import('./external-password-managers.ts'),
  routines: () => import('./routines.ts'),
  memory: () => import('./memory.ts'),
  sync: () => import('./sync.ts'),
  projects: () => import('./projects.ts'),
  contextAwareness: () => import('./context-awareness.ts'),
  cli: () => import('./cli.ts'),
  developers: () => import('./developers.ts'),
  sessions: () => import('./sessions.ts'),
  chats: () => import('./chats.ts'),
  models: () => import('./models.ts'),
  // Add new namespaces below this line, one each.
  nativeSessions: () => import('./native-sessions.ts'),
  analytics: () => import('./analytics.ts'),
  meta: () => import('./meta.ts'),
  launcher: () => import('./launcher.ts'),
  onboarding: () => import('./onboarding.ts'),
  fullDiskAccess: () => import('./full-disk-access.ts'),
  agentRuntime: () => import('./agent-runtime.ts'),
  capture: () => import('./capture.ts'),
  lasso: () => import('./lasso.ts'),
  tabs: () => import('./tabs.ts'),
  uiAttention: () => import('./ui-attention.ts'),
  mcp: () => import('./mcp.ts'),
  channels: () => import('./channels.ts'),
  code: () => import('./code.ts'),
  spaces: () => import('./spaces.ts'),
  collections: () => import('./collections.ts'),
  liveFolders: () => import('./live-folders.ts'),
  diagnostics: () => import('./diagnostics.ts'),
  speech: () => import('./speech.ts'),
  playbooks: () => import('./playbooks.ts'),
  neuralFilter: () => import('./neural-filter.ts'),
  smartPaste: () => import('./smart-paste.ts'),
  audioBrain: () => import('./audio-brain.ts'),
  swarm: () => import('./swarm.ts'),
  updates: () => import('./updates.ts'),
  widgets: () => import('./widgets.ts'),
  canvas: () => import('./canvas.ts'),
  mini: () => import('./mini.ts'),
};
