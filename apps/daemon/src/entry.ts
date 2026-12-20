// Aux's daemon bundle. Run as the process (`node aux-daemon.mjs`) it starts the daemon; imported, it
// starts nothing and offers the pieces below. Everything not needed for the health reply to answer
// `ready: true` is reached through a function here that loads it on first use.
import type {Health} from './health.ts';
import {lazy} from './lazy.ts';
import {main} from './main.ts';

export {buildHealth, type DaemonState, type Health} from './health.ts';
export {BUILD_VERSION, ConfigError, dropProviderVariables, readConfig, type Config} from './config.ts';
export {Semaphore} from './runs.ts';
export {nativeBinding, nativeFunction, nativeHostFunction, nativeRegistryLock, nativeRegistryPublication, ordinaryNativeMode, type RegistryLock} from './native.ts';
export {nativeRun} from './native-host.ts';
export {nanoid} from './ids.ts';
export {errorMessage} from './error-message.ts';
export {sleep} from './sleep.ts';
export {AuthorizationError} from './authorization-error.ts';
export {readFileInRange, type LineRange} from './read-range.ts';
export type {ReadablePage} from './html-markdown.ts';
/** The web tool's page reader for the bundle's callers, loaded on first use: none of it (nor its HTML libraries) loads
 * before ready (built.test's guard). */
export async function htmlToReadableMarkdown(input: Parameters<typeof import('./html-markdown.ts').htmlToReadableMarkdown>[0]) {
  return (await import('./html-markdown.ts')).htmlToReadableMarkdown(input);
}
export {matchesPattern} from './bus.ts';
export {compareVersions, takeOver} from './server/takeover.ts';
export {createLogger, type Logger} from './log.ts';
export {lazyLoads} from './lazy.ts';
export {KeptExistingDaemon, startDaemon, type RunningDaemon, type StartOptions} from './start.ts';
export {staticKeys, fileKeys, parsePublicKey, type InstallationKeySource, type TokenKeySource} from './auth/keys.ts';
export {createDataLayer, type DataLayer, type DataLayerOptions} from './data/index.ts';
export {migrateStateDatabase} from './data/migrate.ts';
export {STATE_DDL, STATE_USER_VERSION, LEDGER_DDL, LEDGER_USER_VERSION} from './data/schema/ddl.ts';
export {FileJsonStoreBackend} from './data/json-file.ts';

/** The health reply as a zod schema. */
export const loadHealthSchema = lazy('health-schema', async () => (await import('./health-schema.ts')).Health);
/** Aux's prompts and tool descriptions. */
export const loadPrompts = lazy('prompts', () => import('./prompts/index.ts'));
/** The typed query layer: Aux's tables and drizzle's operators. */
export const loadOrm = lazy('orm-module', () => import('./data/orm.ts'));
/** The bound schemas and the settings schema. */
export const loadSchemas = lazy('schemas-module', () => import('./schemas/bound.ts'));
/** The file, shell, time and to-do tools, and what every tool shares. */
export const loadTools = lazy('tools', async () => ({...await import('./tools/common.ts'), ...await import('./tools/files.ts'), ...await import('./tools/shell.ts'), ...await import('./tools/helpers.ts'), ...await import('./tools/sandbox.ts'), ...await import('./tools/processes.ts'), ...await import('./tools/search.ts'), ...await import('./engine/automations.ts'), ...await import('./tools/pty.ts')}));
/** Browser control: selectors, the extension API allow-list, a chat's tabs, the settle routine, the page script. */
export const loadBrowser = lazy('browser', () => import('./browser/index.ts'));
/** The REPL (DM-11): the QuickJS sandbox, its persistence rewrite, a session over the browser world. */
export const loadRepl = lazy('repl', async () => ({...await import('./repl/sandbox.ts'), ...await import('./repl/persist.ts'), ...await import('./repl/session.ts'), ...await import('./tools/repl.ts')}));
/** Services (DM-10): routine schedules, memory files. */
export const loadServices = lazy('services', async () => ({...await import('./services/schedule.ts'), ...await import('./services/memory-files.ts'), ...await import('./startup/routine-conversion.ts')}));
export const loadMcp = lazy('mcp', () => import('./mcp/mcp.ts'));
/** Skills: the file format, discovery and matching. */
export const loadSkills = lazy('skills', async () => ({...await import('./skills/skills.ts'), ...await import('./skills/settings.ts'), ...await import('./skills/runtime.ts'), ...await import('./skills/definitions.ts')}));
/** The agent engine. */
export const loadEngine = lazy('engine', () => import('./engine/index.ts'));
/** The model catalog and provider clients. */
/** The sync and Remote Control wiring (chat sync's store view, agent sync, the phone's in-process calls and streams). */
export const loadSync = lazy('sync-wiring', async () => ({...await import('./namespaces/chat-stores.ts').then(({chatSyncStore, chats, settledAgentServer}) => ({chatSyncStore, chats, settledAgentServer})),
  ...await import('./namespaces/remote-control.ts').then(({callProcedure, openLocal, NO_DEVICE}) => ({callProcedure, openLocal, NO_DEVICE}))}));
export const loadModels = lazy('models', async () => ({...await import('./models/registry.ts'), rules: await import('./models/rules.ts'), modelManagers: (await import('./namespaces/models.ts')).modelManagers,
  createModelManagers: (await import('./models/manager.ts')).createModelManagers}));

export async function describeHealth(health: Health): Promise<string> {
  const report = await import('./health-report.mjs');
  return report.describeHealth(health);
}

if (import.meta.main) await main();
