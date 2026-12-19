// The states the setup preview can be opened in, and the pages each is worth looking at on.
import type {SetupStandIn} from '../stand-in.ts';

const ATTEMPT = {accountId: '4', email: 'person@example.com', startedAt: '1794000000000', signInAttemptId: 'att1'};

/** A restore under way with its chats here: what the daemon answers while other parts still come. */
const CHATS_HERE = {hasRemoteData: true, phases: {chats: {restore: {completed: 315, total: 315}}, spaces: {restore: {completed: 120, total: 400}}}};

/** Signed in from setup: the dots count the recovery key and Restore. */
const SIGNED_IN = {'aux.setup.sign-in.v1': '1'};

const TWO_PROFILES = {sourceId: 'chrome', sourceName: 'Google Chrome', dataKinds: ['history', 'cookies', 'passwords'], destination: 'merge', sourceProfiles: [{id: 'Default', name: 'Personal'}, {id: 'Profile 1', name: 'Work'}]};

const AGENTS_TO_SET_UP: SetupStandIn['agents'] = {
  'openai-codex': {providerId: 'openai-codex', state: 'not-installed'},
  'claude-code': {providerId: 'claude-code', state: 'signed-out', version: '2.1.311'},
  'cursor-cli': {providerId: 'cursor-cli', state: 'not-installed', install: {command: 'brew install --cask cursor-cli', url: 'https://cursor.com/cli', needs: {tool: 'brew', name: 'Homebrew', url: 'https://brew.sh', command: '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"'}}},
  'gemini-cli': {providerId: 'gemini-cli', state: 'not-installed', install: {command: 'npm install -g @google/gemini-cli', url: 'https://github.com/google-gemini/gemini-cli', needs: {tool: 'npm', name: 'Node.js', url: 'https://nodejs.org/en/download'}}},
  'grok-cli': {providerId: 'grok-cli', state: 'ready', version: '0.1.4', compatibility: {status: 'broken', update: 'brew upgrade --cask grok-build'}},
};
const INSTALL_OUTPUT = '==> Downloading https://github.com/openai/codex/releases/download/rust-v0.129.0/codex-aarch64-apple-darwin.tar.gz\n######################################################################## 100.0%\n==> Installing Cask codex\n==> Linking Binary \'codex-aarch64-apple-darwin\' to \'/opt/homebrew/bin/codex\'\n';
const SIGN_IN_OUTPUT = 'Opening your browser to sign in to Claude…\nIf it didn’t open, visit: https://claude.ai/oauth/authorize?code=true\n';

export const STATES: Record<string, SetupStandIn> = {
  'recovery key: a new account': {session: SIGNED_IN},
  'recovery key: an account from before': {keyStatus: {state: 'ready', canEnroll: true, recoveryConfigured: false, syncGeneration: 1, custodyMode: 'escrow', localKeyStatus: 'usable_owned'}, session: SIGNED_IN},
  'recovery key: the key still coming': {keyStatus: {state: 'provisioning', syncGeneration: 1, custodyMode: 'device_only', localKeyStatus: 'missing'}, session: SIGNED_IN},
  'recovery key: a new Mac': {keyStatus: {state: 'device_required', recoveryConfigured: true, syncGeneration: 1, custodyMode: 'device_only', localKeyStatus: 'missing'}, session: SIGNED_IN},
  'recovery key: saved in this setup': {keyStatus: {state: 'ready', canEnroll: true, recoveryConfigured: true, syncGeneration: 1, custodyMode: 'device_only', localKeyStatus: 'usable_owned'}, session: {'aux.setup.sign-in.v1': '1', 'aux.setup.recovery-key.v1': 'done'}},
  'recovery key: a read that fails': {session: SIGNED_IN, failing: {'accounts.auth.syncKeyStatus': 'Background service is not responding. Restart Aux.'}},
  'restore: waiting': {},
  'restore: waiting for the chats to be listed': {firstRestore: {status: 'syncing', hasRemoteData: true, remaining: ['agent', 'chats', 'spaces', 'settings']}},
  'restore: finishing up': {firstRestore: {...CHATS_HERE, status: 'syncing', remaining: ['spaces', 'settings']}},
  'restore: finishing up, no count': {firstRestore: {...CHATS_HERE, status: 'syncing', remaining: ['settings', 'agent']}},
  'restore: complete, moving on': {firstRestore: [{...CHATS_HERE, status: 'syncing', remaining: ['spaces']}, {status: 'complete', hasRemoteData: true}]},
  'restore: failed': {firstRestore: {...CHATS_HERE, status: 'error', error: 'Can’t reach your Aux account yet. Retrying…', remaining: ['spaces', 'settings']}},
  'restore: failed before the chats': {firstRestore: {status: 'error', error: 'Drive head failed: 400', hasRemoteData: true, remaining: ['agent', 'chats', 'spaces', 'settings'], phases: {chats: {restore: {completed: 12, total: 40}}}}},
  'restore: Spaces could not be added': {firstRestore: {...CHATS_HERE, status: 'error', error: 'Some Spaces, pins or bookmarks couldn’t be added to this Mac. Aux tries again on its own.', remaining: ['spaces']}},
  'restore: timed out': {firstRestore: {...CHATS_HERE, status: 'needs-attention', remaining: ['spaces', 'settings']}},
  'restore: complete': {firstRestore: {status: 'complete', hasRemoteData: true}},
  'restore: nothing to restore': {firstRestore: {status: 'complete', hasRemoteData: false}},
  'restore: paused': {firstRestore: {status: 'paused'}},
  'restore: an error': {firstRestore: {status: 'none'}},
  'restore: no account': {account: null},
  'no other browsers': {browsers: 'none'},
  'one browser': {browsers: 'one'},
  'more browsers': {browsers: 'more'},
  'no import API': {browsers: 'unavailable'},
  'a partial import': {importResult: 'partial', session: {'aux.setup.pending-import.v1': JSON.stringify({sourceId: 'arc', sourceName: 'Arc', dataKinds: ['history', 'cookies'], destination: 'merge'})}},
  'an import under way': {importResult: 'running', session: {'aux.setup.pending-import.v1': JSON.stringify({sourceId: 'arc', sourceName: 'Arc', dataKinds: ['history', 'cookies'], destination: 'merge'})}},
  /** Google Chrome's two profiles, Personal and Work, chosen together: one job each. */
  'an import of two profiles under way': {importResult: 'running', session: {'aux.setup.pending-import.v1': JSON.stringify(TWO_PROFILES)}},
  'a partial import of two profiles': {importResult: 'partial', session: {'aux.setup.pending-import.v1': JSON.stringify(TWO_PROFILES)}},
  'a failed import of two profiles': {importResult: 'failed', session: {'aux.setup.pending-import.v1': JSON.stringify(TWO_PROFILES)}},
  'a failed import': {importResult: 'failed', session: {'aux.setup.pending-import.v1': JSON.stringify({sourceId: 'arc', sourceName: 'Arc', dataKinds: ['history'], destination: 'merge'})}},
  /** After an import that brought Spaces over: Make it yours shows them as chips. */
  'imported Spaces': {session: {'aux.setup.imported-spaces.v1': '1'}},
  /** Fourteen of them: what does not fit in two rows folds into "+N". */
  'many imported Spaces': {session: {'aux.setup.imported-spaces.v1': '1'}, spaces: ['Home', 'Work', 'Side projects', 'Reading list', 'Travel', 'Kitchen renovation', 'Design', 'Engineering', 'Music', 'Finance', 'School', 'Health', 'Garden', 'Archive'].map((name, order) => ({id: `s${order}`, name, order, ...(order % 3 ? {color: ['#e07a5f', '#3d85c6', '#81b29a'][order % 3]} : {icon: ['🏡', '📚', '🌱', '🎵', '🧾'][order % 5]})}))},
  'no coding agents': {agents: {}},
  /** Each agent not connected in its own way: ChatGPT to install, Claude to sign in, Cursor waiting on Homebrew, Gemini on
   * Node.js with no Homebrew to install it, Grok too old for Aux. Press a row's action to run it in its terminal. */
  'agents to set up': {agents: AGENTS_TO_SET_UP, cliRuns: {'openai-codex': {output: INSTALL_OUTPUT, exitCode: null}, 'claude-code': {output: SIGN_IN_OUTPUT, exitCode: null}}},
  'an install that failed': {agents: AGENTS_TO_SET_UP, cliRuns: {'openai-codex': {output: '==> Downloading https://github.com/openai/codex/releases/download/rust-v0.129.0/codex-aarch64-apple-darwin.tar.gz\ncurl: (6) Could not resolve host: github.com\nError: Download failed on Cask \'codex\' with message: Download failed\n', exitCode: 1}}},
  'an install that connects': {agents: AGENTS_TO_SET_UP, cliRuns: {'openai-codex': {output: INSTALL_OUTPUT + '🍺  codex was successfully installed!\n', exitCode: 0, after: {state: 'ready', version: '0.129.0'}}}},
  'an install Aux can’t find': {agents: AGENTS_TO_SET_UP, cliRuns: {'openai-codex': {output: INSTALL_OUTPUT, exitCode: 0, after: {state: 'not-installed'}}}},
  'the terminal not starting': {agents: AGENTS_TO_SET_UP, failing: {'code.terminalRun': 'Aux’s background service isn’t answering. Restart Aux and try again.'}},
  'other tools: still scanning': {sessions: {state: 'scanning'}},
  'other tools: none': {sessions: {state: 'empty'}},
  'other tools: one that can’t be read': {sessions: {state: 'unreadable'}},
  'other tools: not answering': {sessions: {state: 'failing'}},
  'no model connected': {models: 'none'},
  'nine coding agents': {agents: Object.fromEntries(['openai-codex', 'claude-code', 'cursor-cli', 'grok-cli', 'opencode-cli', 'muse-cli', 'droid-cli', 'fx-cli', 'pi-cli', 'local-agent-cli'].map(providerId => [providerId, {providerId, state: 'ready'}]))},
  'restore: a read that fails': {failing: {'accounts.get': 'The daemon could not read this account.'}},
  'restore: sync can’t be turned off': {failing: {'settings.patch': 'Sync could not be changed.'}},
  'the sign-in splash': {account: null, storage: {'aux.onboarding.completed.v1': '1'}},
  'the code page': {query: ATTEMPT},
  /** The code is accepted and the browser never shows the sign-in on this profile: Verify waits, then says so. */
  'the code page, the browser not signed in yet': {query: ATTEMPT, bindsItself: true, profileContext: {profileId: 'p1', profilePath: '/Profiles/Default', isRegularProfile: true, isOffTheRecord: false, boundAccountId: 4, hasAccountSession: false, accountAuthPaused: false}},
};

export const SETUP_PAGES: {title: string; path: string; states: string[]; signedIn?: true}[] = [
  {title: 'Welcome', path: '/onboarding/glance', states: ['']},
  {title: 'Recovery key', path: '/onboarding/recovery-key', signedIn: true, states: ['recovery key: a new account', 'recovery key: an account from before', 'recovery key: the key still coming', 'recovery key: a new Mac', 'recovery key: saved in this setup', 'recovery key: a read that fails']},
  {title: 'Restore', path: '/onboarding/restore', signedIn: true, states: ['restore: waiting', 'restore: waiting for the chats to be listed', 'restore: finishing up', 'restore: finishing up, no count', 'restore: complete, moving on', 'restore: failed', 'restore: failed before the chats', 'restore: Spaces could not be added', 'restore: timed out', 'restore: complete', 'restore: nothing to restore', 'restore: paused', 'restore: an error', 'restore: no account', 'restore: a read that fails', 'restore: sync can’t be turned off']},
  {title: 'Import from your browser', path: '/onboarding/import-browser', states: ['', 'one browser', 'more browsers', 'no other browsers', 'no import API']},
  {title: 'Import progress', path: '/onboarding/import-browser/progress', states: ['an import under way', 'a partial import', 'a failed import', 'an import of two profiles under way', 'a partial import of two profiles', 'a failed import of two profiles']},
  {title: 'Password manager', path: '/onboarding/import-password', states: ['']},
  {title: 'Make it yours', path: '/onboarding/make-it-yours', states: ['', 'imported Spaces', 'many imported Spaces']},
  {title: 'Permissions', path: '/onboarding/permissions', states: ['']},
  {title: 'Connect a model', path: '/onboarding/ai', states: ['', 'no coding agents', 'nine coding agents', 'agents to set up', 'an install that failed', 'an install that connects', 'an install Aux can’t find', 'the terminal not starting']},
  {title: 'Bring your work', path: '/onboarding/bring-work', states: ['', 'other tools: still scanning', 'other tools: none', 'other tools: one that can’t be read', 'other tools: not answering']},
  {title: 'Support Aux', path: '/onboarding/support', states: ['']},
  {title: 'Done', path: '/onboarding/done', states: ['', 'no model connected']},
  {title: 'The sign-in splash', path: '/onboarding/splash', states: ['the sign-in splash']},
  {title: 'Sign in', path: '/auth/sign-in', states: ['']},
  {title: 'Sign up', path: '/auth/sign-up', states: ['']},
  {title: 'The code page', path: '/auth/sign-in/verify', states: ['the code page', 'the code page, the browser not signed in yet']},
  {title: 'The recovery key', path: '/auth/recovery', states: ['']},
];
