// No hook can quietly never succeed. Every member under src whose body only throws, or only answers a fixed empty value, is
// listed here with why. A new one fails this test until it is built or its reason is written down. 579's
// getSubscriptionUsage threw for every provider and slipped past the placeholder guard (service-routes.test.mjs), which sees
// only notBuilt, later and waits.
import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src');
const PATTERNS = [
  [/(?:^|[{,])\s*([A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?\([^()]*\)\s*(?::\s*[^=]+)?=>\s*\{\s*throw\b/gm, 'throws'],
  [/^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^()]*\)\s*:\s*Promise<never>\s*\{\s*throw\b/gm, 'throws'],
  [/(?:^|[{,])\s*([A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?\([^()]*\)\s*=>\s*(?:null|undefined|\[\]|false|true|\{\}|0|'')\s*(?=[,}\n])/gm, 'fixed'],
];
function found() {
  const out = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, {withFileTypes: true})) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) for (const [pattern, kind] of PATTERNS) for (const match of readFileSync(file, 'utf8').matchAll(pattern)) out.push(`${path.relative(SRC, file)}: ${match[1]} (${kind})`);
    }
  };
  walk(SRC);
  return out.sort();
}

/** Each one, and why it may stay. "GAP" marks one being built for 579: its line goes when it is. */
const LISTED = {
  'models/manager.ts: authorize (throws)': 'no provider sign-in flows (decision 2026-10-29)',
  'models/manager.ts: callback (throws)': 'no provider sign-in flows',
  'models/manager.ts: cancel (throws)': 'no provider sign-in flows',
  'models/manager.ts: status (throws)': 'no provider sign-in flows',
  'models/manager.ts: listProviders (fixed)': 'no provider sign-in flows',
  'models/manager.ts: focusWindow (fixed)': 'no provider sign-in window to focus',
  'namespaces/accounts.ts: startGoogleOAuth (throws)': 'email code sign-in only (sign-in.md decision 7)',
  'namespaces/accounts.ts: isAllowedGoogleOAuthReturnUrl (fixed)': 'no Google sign-in',
  'password-managers/store.ts: save (throws)': 'Aux keeps no manager\'s unlock password: a save is refused before anything is read or written',
  'namespaces/accounts.ts: clearPendingGoogleOAuthAttempt (fixed)': 'no Google sign-in',
  // Deliberate: no telemetry, and no paid plans gate anything.
  'namespaces/analytics.ts: capture (fixed)': 'Aux sends no telemetry',
  'namespaces/analytics.ts: isFeatureEnabled (fixed)': 'no remote feature flags',
  'namespaces/analytics.ts: updateUserProfile (fixed)': 'Aux sends no telemetry',
  'namespaces/models.ts: captureOAuthFailure (fixed)': 'Aux sends no telemetry',
  'memory/curation.ts: isMemoryExtractionDisabledByPlan (fixed)': 'Aux takes no payment: no plan gates memory',
  'namespaces/memory.ts: isMemoryExtractionDisabledByPlan (fixed)': 'Aux takes no payment: no plan gates memory',
  'context-awareness/stores.ts: accountHasAllowedPlan (fixed)': 'Aux takes no payment: no plan gates Context Awareness',
  'context-awareness/stores.ts: isAccountExperimentalEligibleCached (fixed)': 'no plan gates Context Awareness',
  'namespaces/settings.ts: accountHasAllowedPlan (fixed)': 'no plan gates Context Awareness',
  'namespaces/settings.ts: isAccountExperimentalEligible (fixed)': 'no plan gates Context Awareness',
  // Deliberate: the hosted channel service (deliberate-differences.md P18).
  'namespaces/sessions.ts: channelTaskPreview (throws)': 'channel tasks come from the hosted channel service, which Aux does not run (P18)',
  'namespaces/sessions.ts: publicationState (throws)': 'channel tasks (P18)',
  'namespaces/sessions.ts: registerDeviceTaskPreviews (fixed)': 'only for a hosted channel task (P18)',
  // Done elsewhere in Aux, so the hook has nothing to do.
  'namespaces/chat-stores.ts: cloudQueueSessionBackup (fixed)': 'chat sync hears session:created/updated on the bus (namespaces/sync.ts)',
  'namespaces/chat-stores.ts: cloudQueueSessionDelete (fixed)': 'chat sync hears session:deleted on the bus',
  'memory/curation.ts: startBackfill (fixed)': 'the memory-history backfill is start-up\'s (server-shell.md 2.3 step 9)',
  'context-awareness/stores.ts: initDigestHistory (fixed)': 'Aux\'s digest renders the day pages; nothing to start first',
  'data/chat-store.ts: startTurn (fixed)': 'turns are recorded by the engine\'s session',
  'start.ts: notifyAgentFileChange (fixed)': 'during start-up only; the loaded bindings tell agent sync afterwards',
  'agent/profile.ts: getLoadedAgent (fixed)': 'NONE_LOADED, the default for a caller with no engine (settings.ts binds the engine)',
  'agent/profile.ts: isRunning (fixed)': 'NONE_LOADED',
  'agent/profile.ts: reloadLoadedAgentSession (fixed)': 'NONE_LOADED',
  'bridge.ts: listConnectedProfiles (fixed)': 'noBridge, for a daemon started without a browser (tests)',
  // Callbacks and adapters with nothing to do.
  'browse/recorder.ts: onStdout (fixed)': 'ffmpeg\'s stdout is not read',
  'browse/video.ts: onStdout (fixed)': 'ffmpeg\'s stdout is not read',
  'mcp/mcp.ts: onStderr (fixed)': 'a launch option default',
  'browser/live-bridge.ts: query (fixed)': 'a WebSocket upgrade has no query for the bridge',
  'browser/live-bridge.ts: requireSupervisedTasks (fixed)': 'every task is supervised by the bound path',
  'browser/live-bridge.ts: usesBoundBrowserActions (fixed)': 'Aux always uses the bound path',
  'channels/platforms.ts: connect (fixed)': 'the in-memory state store needs no connection',
  'channels/platforms.ts: disconnect (fixed)': 'the in-memory state store needs no connection',
  'channels/platforms.ts: getUserName (fixed)': 'the adapters\' optional notice',
  'namespaces/channels.ts: rethrowAsTRPCError (throws)': 'a helper that rethrows',
  'html-markdown.ts: getPropertyValue (fixed)': 'the markdown converter\'s style stub',
  'readable-markdown.ts: replacement (fixed)': 'a rule that drops the node',
  'remote/direct-runtime.ts: close (fixed)': 'initialized before installing the peer-owned close callback, never used as that callback',
  'routes/agent-chat-ledger.ts: recover (throws)': 'an unreadable ledger must fail closed so a retry cannot send an accepted prompt again',
  'computer/playbook-runner.ts: acceptsDialogs (fixed)': 'compiled playbooks accept browser dialogs during replay',
  'namespaces/full-disk-access.ts: fixedOwner (fixed)': 'on the fixed native Computer Use owner (fixedOwner) the check answers unknown and request refuses',
  'namespaces/full-disk-access.ts: runComputerUseCommand (throws)': 'runComputerUseCommand throws in the fixed observer role before any helper, so check reads unknown',
  'namespaces/analytics.ts: isAccountExperimentalEligible (fixed)': 'false without the canary (its PostHog key is aux-analytics-disabled), so Communications and Experimental are hidden in both',
};

test('every hook that only throws or answers a fixed value is listed with why; a new one fails here', () => {
  const now = found(), listed = Object.keys(LISTED).sort();
  assert.deepEqual(now.filter(entry => !LISTED[entry]), [], 'not listed: build it, or write down why it may stay');
  assert.deepEqual(listed.filter(entry => !now.includes(entry)), [], 'listed but gone: take its line out');
});
