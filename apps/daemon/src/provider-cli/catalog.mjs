/* See THIRD_PARTY.md for applicable source credits. */
import MODEL_FACTS from '../../../../vendor/aux-daemon/models/models-dev-snapshot.json' with {type: 'json'};
import {modelsDevId} from '../../../../vendor/aux-daemon/models/models-dev.mjs';

export const PROVIDER_STATES = Object.freeze(['not-installed', 'signed-out', 'ready', 'error']);

/** `workspace`: where a turn runs (workspace.mjs). 'folder' (every CLI but Cursor's two) is the chat's folder or worktree, a
 * Project's included: each loads the repository's own settings as it does when the person runs it there (Claude Code
 * by the trust record Aux reads for it, since its print mode skips the prompt; Codex, Grok and the ACP agents by their
 * own), except OpenCode and Pi, which keep no trust record and so load them only in a folder the person trusted in
 * Claude Code, Codex or Cursor (`untrustedEnv`, `projectTrusted`), and Muse, which is told to trust every workspace
 * (`--trust-workspace`, muse.mjs) so its MCP servers and Aux's load there; 'private' always keeps the private turn folder, with the chat's folders as extra roots (Cursor, which loads MCP
 * servers only from its workspace root, where Aux's is). `fullAccess`: an ACP agent's arguments and environment for
 * a Full access turn (acp.mjs), in place of `acpArgs` and `acpEnv`; `noTools`, its arguments (`acpArgs`, acp.mjs) or environment
 * (`acpEnv`, drivers.mjs) for a quick call that asks for no tools, in place of either. `effortsPerModel`: the agent's effort
 * option holds only its selected model's levels, so a requested refresh selects each model on its probe session to read them
 * (detect.mjs, acp.mjs acpModels). `forgetSession`: the agent's own command that deletes a session, for one that keeps a
 * session ACP closed and offers no `session/delete`: detection's probe session goes with it (detect.mjs). */
/* See THIRD_PARTY.md for applicable source credits. */
/** `registry`: the CLI's ids in the ACP agent registry (acp-registry.mjs), which Settings doesn't offer as custom agents.
 * `install.commands`: the vendor's own install commands, as its install page writes them, in the order Aux offers them;
 * one that starts with a package manager (`brew`, `npm`) is offered only where that is installed (installOf).
 * `install.anywhere`: the vendor's installer for a machine that isn't a Mac (an SSH host), where it differs from those. */
const provider = spec => Object.freeze({hiddenUnlessInstalled: false, workspace: 'folder', steering: 'restart', compatibility: null, ...spec});

/** `images`: the driver attaches the latest message's images. `contextWindow`: the CLI's
 * default window when its model list does not report one. Codex lists its models at detection. */
export const PROVIDERS = Object.freeze([
  provider({
    id: 'codex', registry: ['codex-acp'], label: 'ChatGPT', product: 'Codex CLI', replaces: 'openai-codex',
    commands: ['codex'], versionArgs: ['--version'], statusArgs: ['login', 'status'],
    versionPattern: /^codex-cli\s+(\S+)/m,
    install: {url: 'https://developers.openai.com/codex/cli', commands: ['brew install --cask codex', 'curl -fsSL https://chatgpt.com/codex/install.sh | sh'], anywhere: 'npm install -g @openai/codex'},
    login: 'codex login', logout: 'codex logout', driver: 'codex-app-server', steering: 'native', plan: true,
    // 0.169.0 asks Aux before every command under `untrusted` (codex.mjs CODEX_ACCESS); earlier ones were not checked for that.
    compatibility: {tested: '0.169.0', update: 'codex update'},
    images: true, contextWindow: 272000, models: [], goals: 'codex', rewind: 'revert',
  }),
  provider({
    id: 'claude', registry: ['claude-acp'], label: 'Claude', product: 'Claude Code', replaces: 'claude-code',
    commands: ['claude'], versionArgs: ['--version'], statusArgs: ['auth', 'status', '--json'],
    versionPattern: /^(\S+)\s+\(Claude Code\)/m,
    install: {url: 'https://docs.claude.com/en/docs/claude-code/setup', commands: ['brew install --cask claude-code', 'curl -fsSL https://claude.ai/install.sh | bash']},
    login: 'claude auth login', logout: 'claude auth logout', driver: 'claude-stream-json', steering: 'native', plan: true,
    compatibility: {tested: '2.1.311', update: 'claude update'},
    images: true, contextWindow: 200000, models: [], rewind: 'resume-at',
  }),
  provider({
    id: 'cursor', registry: ['cursor'], label: 'Cursor', product: 'Cursor CLI', replaces: null,
    // `agent` is a generic name; prefer the unambiguous binary and verify the banner.
    commands: ['cursor-agent', 'agent'], versionArgs: ['--version'], statusArgs: ['status', '--format', 'json'],
    versionPattern: /^(\d{4}\.\d{1,2}\.\d{1,2}-[0-9a-f]+)\s*$/m,
    install: {url: 'https://cursor.com/cli', commands: ['brew install --cask cursor-cli'], anywhere: 'curl https://cursor.com/install -fsS | bash'},
    // `cursor-agent models` lists the account's models and their effort and Fast variants (detect.mjs).
    // It works in the private folder (`--workspace`), where Aux's MCP server is, with the chat's folders as --add-dir roots.
    login: 'agent login', logout: 'agent logout', driver: 'cursor-stream-json', workspace: 'private', plan: true, compatibility: {tested: '2026.10.22', update: 'cursor-agent update'},
    modelArgs: ['models'], images: false, contextWindow: 200000, models: [{id: 'auto', name: 'Auto'}],
  }),
  provider({
    id: 'grok', registry: ['grok-build'], label: 'Grok', product: 'Grok Build', replaces: 'xai-grok-oauth',
    // Grok Build has no status subcommand; `grok models` prints the login line and model list.
    commands: ['grok'], versionArgs: ['--version'], statusArgs: ['models'],
    versionPattern: /^grok\s+(\S+)/m,
    install: {url: 'https://x.ai/build', commands: ['brew install --cask grok-build', 'curl -fsSL https://x.ai/cli/unified/install.sh | bash']},
    // It works in the chat's folder, and loads that project's own settings only where the person trusts it in Grok.
    login: 'grok login', logout: 'grok logout', driver: 'grok-streaming-json', compatibility: {tested: '1.0.70', update: 'grok update'},
    // `grok models` names its models only; its ACP session (the one its turns outside Full access use, drivers.mjs) also gives
    // each one's effort levels and window, read where detection opens ACP sessions (detect.mjs). It signs in with the
    // login the CLI already holds: an API key where that is its default, else its cached token.
    modelAcpArgs: ['--no-auto-update', 'agent', '--no-leader', 'stdio'], acpAuth: init => init?._meta?.defaultAuthMethodId === 'xai.api_key' ? 'xai.api_key' : 'cached_token',
    // 1.0.100 keeps a closed session in its history (`session/close` only ends it there); its own command deletes one, by id
    // among the sessions of the folder it runs in.
    forgetSession: id => ['sessions', 'delete', id],
    // Its turns' marks are prompt indexes; a rewind cuts before the first dropped prompt (acp-native.mjs).
    images: true, contextWindow: 256000, models: [], rewind: 'revert',
  }),
  provider({
    id: 'opencode', registry: ['opencode', 'opencode-v2'], label: 'OpenCode', product: 'OpenCode', replaces: null,
    // --standalone: never start or depend on the user's shared OpenCode background service.
    commands: ['opencode'], versionArgs: ['--version'], statusArgs: ['auth', 'list', '--standalone'],
    versionPattern: /^opencode\s+v?(\S+)/m,
    // The v2 installer: the first one installs 1.x, which Aux refuses (`broken` below).
    install: {url: 'https://opencode.ai/docs', commands: ['curl -fsSL https://opencode.ai/v2/install | bash']},
    // Over the Agent Client Protocol (`opencode acp`, which starts its own server), in the chat's folder, where it reads
    // its AGENTS.md itself and its saved "Always" grants there are the person's own. OpenCode keeps no record of which
    // projects the person trusts, so a repository's own opencode.json (which can start its own MCP commands or allow
    // everything) loads only in a folder they trusted in Claude Code, Codex or Cursor, or one Aux made for the chat:
    // elsewhere OPENCODE_DISABLE_PROJECT_CONFIG (`untrustedEnv`). The person's own config always loads. Outside Full
    // access its edits, commands and reads outside the folder ask Aux (OPENCODE_CONFIG_CONTENT, v2 rule lists; `shell`
    // is v1's `bash`); its web tools stay as the person set them. Full access lets its own rules decide.
    // It steers natively (its `_session/steering`, which 2.3.2 offers in its initialize result; acp.mjs).
    login: 'opencode auth login', logout: 'opencode auth logout', driver: 'acp', acpArgs: ['acp'], additionalDirectories: true, steering: 'native',
    acpEnv: {OPENCODE_CONFIG_CONTENT: JSON.stringify({permissions: [
      {action: 'edit', resource: '*', effect: 'ask'}, {action: 'shell', resource: '*', effect: 'ask'}, {action: 'external_directory', resource: '*', effect: 'ask'}]})},
    fullAccess: {acpEnv: {}}, untrustedEnv: {OPENCODE_DISABLE_PROJECT_CONFIG: '1'},
    // A tool-less quick call: a rule denying every action takes OpenCode 2.5.1's tools out of the model's request, so it
    // answers as a plain completion (its plan mode keeps its read and shell tools, asking for each).
    noTools: {acpEnv: {OPENCODE_CONFIG_CONTENT: JSON.stringify({permissions: [{action: '*', resource: '*', effect: 'deny'}]})}},
    // OpenCode 1.x reads only the older `permission` object, so it would take none of the asking rules and run unasked.
    compatibility: {tested: '2.3.2', broken: ['<2.0.0'], update: 'opencode upgrade'},
    // Its models, as `provider/model`, come from `opencode models` at detection; the turn picks one
    // through ACP's config options. Its `effort` option offers the selected model's variants only (2.5.1's ACP
    // config options), so a requested refresh reads each model's from its ACP session (detect.mjs, acp.mjs acpModels).
    modelArgs: ['models', '--standalone'], effortsPerModel: true,
    images: true, contextWindow: 200000, models: [], rewind: 'resume-at',
  }),
  provider({
    // GitHub's official Copilot CLI over the Agent Client Protocol. Copilot and Gemini are not
    // installed on this Mac: their ACP flags come from the vendors' docs, not --help. Neither has
    // a status command; a signed-out CLI answers the first turn with an authentication error.
    id: 'copilot', registry: ['github-copilot-cli'], label: 'GitHub Copilot', product: 'GitHub Copilot CLI', replaces: 'github-copilot',
    commands: ['copilot'], versionArgs: ['--version'], statusArgs: null,
    versionPattern: /(\d+\.\d+\.\d+\S*)/,
    install: {url: 'https://gh.io/copilot-cli', commands: ['npm install -g @github/copilot', 'curl -fsSL https://gh.io/copilot-install | bash']},
    login: 'copilot login', logout: 'copilot logout', driver: 'acp', acpArgs: ['--acp', '--stdio'], hiddenUnlessInstalled: true,
    // Its tools are set when its server starts (1.0.115 and later: an empty `--available-tools` gives the model none, ACP
    // mode included), and its config options follow the selected model (1.0.48: "ACP clients receive updated config options
    // when the active model is changed"), its effort levels with them. `--allow-all` runs Full access without extra cards.
    fullAccess: {acpArgs: ['--acp', '--stdio', '--allow-all']},
    noTools: {acpArgs: ['--acp', '--stdio', '--available-tools=']}, effortsPerModel: true,
    compatibility: {update: 'npm install -g @github/copilot@latest'},
    images: true, contextWindow: 200000, models: [],
  }),
  provider({
    id: 'gemini', registry: ['gemini'], label: 'Gemini', product: 'Gemini CLI', replaces: null,
    commands: ['gemini'], versionArgs: ['--version'], statusArgs: null,
    versionPattern: /^(\d+\.\d+\.\d+\S*)\s*$/m,
    install: {url: 'https://github.com/google-gemini/gemini-cli', commands: ['npm install -g @google/gemini-cli', 'brew install gemini-cli']},
    login: 'gemini', logout: null, driver: 'acp', acpArgs: ['--acp'],
    fullAccess: {acpArgs: ['--acp', '--approval-mode=yolo']},
    noTools: {acpArgs: ['--acp', '--approval-mode=plan']},
    plan: true,
    compatibility: {update: 'npm install -g @google/gemini-cli@latest'},
    hiddenUnlessInstalled: true, images: true, contextWindow: 1048576, models: [],
  }),
  provider({
    /* See THIRD_PARTY.md for applicable source credits. */
    id: 'muse', registry: ['muse-code'], label: 'Muse', product: 'Muse Code', replaces: null,
    commands: ['muse'], versionArgs: ['--version'], statusArgs: null,
    versionPattern: /^Muse Code\s+(\S+)/m,
    install: {url: 'https://muse.meta.com', commands: []},
    // Its approvals reach Aux, never Muse's own AI approval judge.
    login: 'muse login', logout: 'muse logout', driver: 'muse-msp', steering: 'native', hiddenUnlessInstalled: true,
    acpEnv: {MUSE_DISABLE_APPROVAL_JUDGE: '1'},
    images: true, contextWindow: 1000000, models: [],
  }),
  provider({
    // Factory's Droid over the Agent Client Protocol, as the ACP registry starts it (`factory-droid`).
    id: 'droid', registry: ['factory-droid'], label: 'Droid', product: 'Factory Droid', replaces: null,
    commands: ['droid'], versionArgs: ['--version'], statusArgs: null,
    versionPattern: /^v?(\d+\.\d+\.\d+\S*)\s*$/m,
    install: {url: 'https://docs.factory.ai/cli/getting-started/quickstart', commands: ['curl -fsSL https://app.factory.ai/cli | sh']},
    // Full access is its own --skip-permissions-unsafe, which runs everything without asking.
    login: 'droid', logout: null, driver: 'acp', acpArgs: ['exec', '--output-format', 'acp'], acpEnv: {DROID_DISABLE_AUTO_UPDATE: 'true'},
    // A tool-less quick call: a fixed tool set of its todo list (1.27.0 takes no empty set, and its fixed sets always keep its
    // Script and WaitForScript, which `--remove-tools` can't then take out; `exec --list-tools` shows those three alone).
    noTools: {acpArgs: ['exec', '--output-format', 'acp', '--only-tools', 'TodoWrite']},
    fullAccess: {acpArgs: ['exec', '--output-format', 'acp', '--skip-permissions-unsafe']},
    compatibility: {update: 'droid update'},
    hiddenUnlessInstalled: true, images: true, contextWindow: 200000, models: [], rewind: 'resume-at',
  }),
  provider({
    /* See THIRD_PARTY.md for applicable source credits. */
    id: 'fx', label: 'fx', product: 'fx', replaces: null,
    commands: ['fx'], versionArgs: ['--help'], statusArgs: null,
    versionPattern: /^\S*x v(\d+\.\d+\.\d+\S*)\s*$/m,
    install: {url: 'https://github.com/fx-ai/fx', commands: []},
    // --ask: every action fx holds for permission asks Aux, which decides under the chat's access; its default mode
    // (auto) would settle them with its own review instead. Full access is its own --full-access. Its read tools never
    // ask, on any path (fx 0.0.17), and it has no switch for that (D69).
    login: 'fx', logout: null, driver: 'acp', acpArgs: ['acp', '--ask'], fullAccess: {acpArgs: ['acp', '--full-access']}, compatibility: {update: 'fx update'}, hiddenUnlessInstalled: true,
    images: true, contextWindow: 200000, models: [],
  }),
  provider({
    /* See THIRD_PARTY.md for applicable source credits. */
    id: 'kiro', registry: ['kiro'], label: 'Kiro', product: 'Kiro CLI', replaces: null,
    commands: ['kiro-cli'], versionArgs: ['--version'], statusArgs: null,
    versionPattern: /(\d+\.\d+\.\d+\S*)/,
    install: {url: 'https://kiro.dev/cli', commands: ['curl -fsSL https://cli.kiro.dev/install | bash']},
    login: 'kiro-cli login', logout: 'kiro-cli logout', driver: 'acp', acpArgs: ['acp', '--agent-engine=v3', '--auth-method=cli'], hiddenUnlessInstalled: true,
    images: true, contextWindow: 200000, models: [],
  }),
  provider({
    /* See THIRD_PARTY.md for applicable source credits. */
    id: 'antigravity', registry: ['antigravity-acp'], label: 'Antigravity', product: 'Antigravity CLI', replaces: null,
    commands: ['agy'], versionArgs: ['--version'], statusArgs: null,
    versionPattern: /(\d+\.\d+\.\d+\S*)/,
    install: {url: 'https://antigravity.google/cli', commands: ['curl -fsSL https://antigravity.google/cli/install.sh | bash']},
    login: 'agy', logout: null, driver: 'acp', acpArgs: ['acp'], acpAuth: 'oauth-personal', hiddenUnlessInstalled: true,
    // 1.5.28 keeps a closed session among its saved conversations; its own command deletes one by id.
    forgetSession: id => ['conversations', 'clean', '--yes', id],
    // Its `thought_level` option holds the selected model's levels (1.5.28: Gemini 4 Hydrogen's go to xhigh, Claude's stop at
    // high and refuse xhigh), so each model's are read on their own. It has no switch that takes its tools away.
    effortsPerModel: true,
    // Its session names no model's window, and it serves Google's and Anthropic's models: each has its maker's (`windowsFrom`).
    windowsFrom: ['google', 'anthropic'],
    compatibility: {tested: '1.5.1', broken: ['<1.5.0'], update: 'agy update'},
    images: true, contextWindow: 1048576, models: [],
  }),
  provider({
    /* See THIRD_PARTY.md for applicable source credits. */
    id: 'pi', registry: ['pi-acp'], label: 'Pi', product: 'Pi', replaces: null,
    commands: ['pi'], versionArgs: ['--version'], statusArgs: null,
    versionPattern: /^v?(\d+\.\d+\.\d+\S*)\s*$/m,
    install: {url: 'https://pi.dev', commands: ['brew install pi-coding-agent', 'curl -fsSL https://pi.dev/install.sh | sh']},
    login: 'pi', logout: null, driver: 'pi-rpc', modelArgs: ['--list-models'], hiddenUnlessInstalled: true,
    compatibility: {tested: '1.4.0', update: 'pi update self'},
    images: true, contextWindow: 200000, models: [], rewind: 'resume-at',
  }),
  provider({
    // Sourcegraph's Amp CLI (`amp --execute --stream-json`, resuming via `amp threads continue <id>`).
    id: 'amp', registry: ['amp'], label: 'Amp', product: 'Amp', replaces: null,
    commands: ['amp'], versionArgs: ['--version'], statusArgs: null,
    versionPattern: /^v?(\d+\.\d+\.\d+\S*)/m,
    install: {url: 'https://ampcode.com', commands: ['npm install -g @sourcegraph/amp', 'curl -fsSL https://ampcode.com/install.sh | bash']},
    login: 'amp login', logout: 'amp logout', driver: 'amp-stream-json',
    compatibility: {update: 'amp update'},
    hiddenUnlessInstalled: true, images: false, contextWindow: 200000,
    models: [{id: 'default', name: 'Amp Smart'}, {id: 'rush', name: 'Amp Rush'}],
  }),
  provider({
    // Aider CLI (`aider --message-file ... --no-auto-commits --no-pretty --stream`).
    id: 'aider', registry: ['aider'], label: 'Aider', product: 'Aider', replaces: null,
    commands: ['aider'], versionArgs: ['--version'], statusArgs: null,
    versionPattern: /^aider\s+v?(\d+\.\d+\.\d+\S*)/im,
    install: {url: 'https://aider.chat', commands: ['uv tool install aider-chat', 'pip install aider-chat']},
    login: 'aider', logout: null, driver: 'aider-cli', plan: true,
    compatibility: {update: 'aider --upgrade'},
    hiddenUnlessInstalled: true, images: false, contextWindow: 200000,
    models: [{id: 'default', name: 'Default'}],
  }),
  provider({
    // Every command added with "Add a custom agent…" is one of this provider's models, so the model
    // menus and routing need nothing new. local-agents.mjs holds them; detection never runs them.
    id: 'local', label: 'Custom agents', product: 'Custom agent', replaces: null,
    commands: [], versionArgs: [], statusArgs: null, versionPattern: /(?!)/,
    install: {url: 'https://agentclientprotocol.com', commands: []},
    login: null, logout: null, driver: 'acp', acpArgs: [], hiddenUnlessInstalled: true,
    images: true, contextWindow: 200000, models: [],
  }),
]);

/** What an install command needs first, by its first word, and where that comes from: Homebrew's own installer, and
 * Node.js from its site (or Homebrew, where that is installed). */
const PREREQUISITES = Object.freeze({
  brew: {name: 'Homebrew', url: 'https://brew.sh', command: '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"'},
  npm: {name: 'Node.js', url: 'https://nodejs.org/en/download'},
});
/** The install this Mac can run: the first of the CLI's commands whose package manager it has (`has(tool)`), else the first
 * one with what it `needs` (that tool's name, site and, where one runs here, its install command). `command` is null for a
 * CLI with no install command (its page says how). */
export function installOf(entry, has = () => true) {
  const needed = command => Object.hasOwn(PREREQUISITES, command.split(' ')[0]) ? command.split(' ')[0] : null;
  const [first] = entry.install.commands;
  const command = entry.install.commands.find(each => !needed(each) || has(needed(each))) ?? first ?? null;
  const tool = command && needed(command);
  if (!tool || has(tool)) return {command, url: entry.install.url};
  const {command: setup, ...prerequisite} = PREREQUISITES[tool];
  const runs = tool === 'npm' ? (has('brew') ? 'brew install node' : null) : setup;
  return {command, url: entry.install.url, needs: {tool, ...prerequisite, ...(runs ? {command: runs} : {})}};
}

export const API_KEY_ONLY = Object.freeze({
  'kimi-code': {useInstead: 'kimi-coding', reason: 'No official Kimi CLI login Aux can drive; use a Kimi For Coding API key.'},
  // Meta's own coding CLI, Muse Code, is the local agent `muse-cli`; the old in-app Muse sign-in stays out.
  'meta-muse': {useInstead: 'muse-cli', reason: 'Use Muse Code, Meta\'s coding CLI, as a local agent, or a Meta Model API key.'},
});

export const CURSOR_SDK_PROVIDER = 'cursor-sdk';
const CURSOR_SDK = provider({id: CURSOR_SDK_PROVIDER, label: 'Cursor SDK', product: 'Cursor SDK', driver: CURSOR_SDK_PROVIDER, workspace: 'private',
  images: true, contextWindow: 200000, models: [{id: 'auto', name: 'Auto'}]});
/** The command that installs a CLI on a machine running `os` (uname -s): its first one on a Mac, else its vendor's own
 * installer (`install.anywhere`), else its first that isn't Homebrew's; null when there is only a page to read. */
export function installCommandFor(entry, os) {
  const {commands = [], anywhere} = entry.install ?? {};
  if (os === 'Darwin' && commands.length > 0) return commands[0];
  return anywhere ?? commands.find(command => !/^brew\b/.test(command)) ?? null;
}

export const providerById = id => id === CURSOR_SDK_PROVIDER ? CURSOR_SDK : PROVIDERS.find(entry => entry.id === id);

/** A version as numbers: Cursor's build hash and a leading v go. */
const versionParts = version => /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? '').trim())?.slice(1).map(Number);
const compare = (a, b) => { for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return a[index] - b[index]; return 0; };
function inRange(parts, range) {
  const [, op = '=', bound] = /^(<=|>=|<|>|=)?\s*(.+)$/.exec(range.trim()) ?? [];
  const other = versionParts(bound);
  if (!other) return false;
  const order = compare(parts, other);
  return {'<': order < 0, '<=': order <= 0, '>': order > 0, '>=': order >= 0, '=': order === 0}[op];
}
/** The update command for this install: Homebrew's when Homebrew owns the binary, else the vendor's. */
export function updateCommand(entry, realPath) {
  const brew = /\/(Caskroom|Cellar)\/([^/]+)\//.exec(realPath ?? '');
  return brew ? `brew upgrade ${brew[1] === 'Caskroom' ? '--cask ' : ''}${brew[2]}` : entry.compatibility?.update ?? null;
}
/** {status: 'supported'|'unsupported'|'broken'|'unknown', tested, update} for an installed version. */
export function compatibilityOf(entry, version, realPath) {
  const policy = entry.compatibility, parts = versionParts(version), testedParts = versionParts(policy?.tested);
  if (!policy || !parts || (!testedParts && !(policy.broken ?? []).length)) {
    return {status: 'unknown', tested: policy?.tested ?? null, update: policy ? updateCommand(entry, realPath) : null};
  }
  const status = (policy.broken ?? []).some(range => inRange(parts, range)) ? 'broken'
    : testedParts && compare(parts, testedParts) < 0 ? 'unsupported' : 'supported';
  return {status, tested: policy.tested ?? null, update: updateCommand(entry, realPath)};
}
/** The settings row's note for a version outside what this release was checked with. */
export function compatibilityNote(entry, compatibility, version) {
  if (compatibility.status === 'broken') return `${entry.product} ${version} doesn't work with Aux: it would run without asking you first. Update it${compatibility.update ? ` with ${compatibility.update}` : ''}.`;
  if (compatibility.status === 'unsupported') return `Aux was checked with ${entry.product} ${compatibility.tested} and later. Update it${compatibility.update ? ` with ${compatibility.update}` : ''}.`;
  return '';
}

/** A model's window as the bundled models.dev facts give it under its maker's provider (catalog `windowsFrom`), for a CLI whose
 * own list names none: else the CLI's default (`contextWindow`) would stand for every model it serves. */
const knownWindow = (entry, id) => {
  const window = (entry.windowsFrom ?? []).map(provider => MODEL_FACTS.providers?.[provider]?.[id]?.contextWindow).find(Number.isSafeInteger);
  return window ? {contextWindow: window} : {};
};

/** The models a provider offers, as {id, name?, efforts?, vision?, contextWindow?}: what detection
 * found (Grok and Codex list their own), else the catalog's, else the CLI's default model. */
export function modelSpecs(entry, detection) {
  const listed = detection?.models?.length ? detection.models : entry.models;
  const specs = listed.map(model => typeof model === 'string' ? {id: model} : model).map(spec => spec.contextWindow ? spec : {...spec, ...knownWindow(entry, spec.id)});
  const available = specs.length ? specs : [{id: 'default'}];
  if (entry.id !== 'grok') return available;
  const version = versionParts(detection?.version);
  const vision = !!version && inRange(version, '>=1.0.70');
  return available.map(spec => ({...spec, vision: vision && spec.vision !== false}));
}

const EMAIL = /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*(@[A-Za-z0-9.-]+\.[A-Za-z]+)/g;
export const maskEmail = text => typeof text === 'string' ? text.replace(EMAIL, '$1…$2') : text;

/** Parse one status probe into a state. `result` is {exitCode, stdout, stderr, error?, timedOut?}. */
export function parseAuthStatus(id, result) {
  const out = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  if (result.timedOut) return {state: 'error', detail: 'The status check timed out.'};
  const json = () => { try { return JSON.parse(result.stdout); } catch { return undefined; } };
  switch (id) {
    case 'codex': {
      const method = out.match(/Logged in using\s+(.+)/i)?.[1]?.trim();
      if (result.exitCode === 0 && method) return {state: 'ready', account: {method}};
      if (/not logged in/i.test(out) || result.exitCode === 1) return {state: 'signed-out'};
      break;
    }
    case 'claude': {
      const status = json();
      if (status && typeof status.loggedIn === 'boolean') {
        if (!status.loggedIn) return {state: 'signed-out'};
        return {state: 'ready', account: {method: status.authMethod ?? null, email: maskEmail(status.email ?? null), plan: status.subscriptionType ?? null}};
      }
      break;
    }
    case 'cursor': {
      const status = json();
      if (status && typeof status.isAuthenticated === 'boolean') {
        if (!status.isAuthenticated) return {state: 'signed-out'};
        return {state: 'ready', account: {email: maskEmail(status.userInfo?.email ?? null), team: status.userInfo?.teamName ?? null}};
      }
      if (/not (logged|signed) in|unauthenticated|login required/i.test(out)) return {state: 'signed-out'};
      break;
    }
    case 'grok': {
      const login = out.match(/You are logged in with\s+([^\s.]+(?:\.[a-z]+)?)/i)?.[1];
      if (result.exitCode === 0 && login) {
        const models = [...out.matchAll(/^\s*[*-]\s+([A-Za-z0-9._-]+)/gm)].map(match => match[1]);
        const fallback = out.match(/Default model:\s*(\S+)/i)?.[1] ?? null;
        return {state: 'ready', account: {method: login}, models, defaultModel: fallback};
      }
      if (/not logged in|grok login|sign in/i.test(out)) return {state: 'signed-out'};
      break;
    }
    case 'opencode': {
      if (result.exitCode === 0) {
        const rows = out.split('\n').map(line => line.trim()).filter(line => /\bstored$/.test(line));
        if (!rows.length) return {state: 'signed-out'};
        return {state: 'ready', account: {credentials: rows.map(line => line.replace(/\s{2,}.*$/, ''))}};
      }
      // OpenCode answers "Location plugins did not finish activating" while its runtime warms up.
      if (/did not finish activating/i.test(out)) return {state: 'error', detail: 'OpenCode is still starting. Try again.', retry: true};
      break;
    }
    // No status command: a signed-out CLI says so on its first turn (or, for an ACP agent, its first session).
    case 'copilot':
    case 'gemini':
    case 'muse':
    case 'droid':
    case 'fx':
    case 'kiro':
    case 'antigravity':
    case 'pi':
    case 'amp':
    case 'aider':
      return {state: 'ready', account: null};
  }
  return {state: 'error', detail: firstLine(out) || `The status check exited with ${result.exitCode}.`};
}

const firstLine = text => maskEmail(text.trim().split('\n')[0] ?? '').slice(0, 200);

const FAST_MODEL = /(?:^|[-_/])(?:mini|spark|fast|flash|lite|haiku)(?:[-_/]|$)/i;
/** What the bundled models.dev facts say of a CLI's model: a `vendor/model` id's under its vendor, a bare id's under the
 * makers the CLI serves (`windowsFrom`). */
const modelFacts = (entry, id) => {
  const slash = id.indexOf('/');
  if (slash > 0) return MODEL_FACTS.providers?.[modelsDevId(id.slice(0, slash))]?.[id.slice(slash + 1)];
  return (entry.windowsFrom ?? []).map(provider => MODEL_FACTS.providers?.[provider]?.[id]).find(Boolean);
};
/* See THIRD_PARTY.md for applicable source credits. */
export function fastModel(entry, detection, modelId = '') {
  const slash = modelId.indexOf('/'), vendor = slash > 0 ? modelId.slice(0, slash + 1) : '';
  const released = spec => Date.parse(modelFacts(entry, spec.id)?.releaseDate ?? '') || 0;
  return modelSpecs(entry, detection)
    .filter(spec => FAST_MODEL.test(spec.id) && spec.id.startsWith(vendor))
    .filter(spec => { const facts = modelFacts(entry, spec.id); return !facts?.notChat && !facts?.status; })
    .toSorted((a, b) => released(b) - released(a))[0]?.id;
}

/** Settings row model. The extension renders it with the supplied provider row components. `has(tool)`: whether a package
 * manager is on the login PATH, for the install this Mac can run (installOf). Setup runs `install.command`, `login` and
 * `compatibility.update` in its own terminal. */
export function settingsRow(entry, detection, has) {
  const base = {id: entry.id, label: entry.label, product: entry.product, state: detection.state, version: detection.version ?? null};
  if (entry.id === 'local') return {...base, authVerified: false, hidden: detection.state !== 'ready', models: modelSpecs(entry, detection).map(model => model.id), actions: [],
    message: 'Commands you added in Settings › Models. Aux runs each one directly, and its actions ask you first.'};
  switch (detection.state) {
    case 'not-installed': {
      const install = installOf(entry, has);
      return {...base, hidden: entry.hiddenUnlessInstalled, install,
        message: `Install ${entry.product} to use your ${entry.label} plan in Aux.`,
        actions: [{kind: 'link', label: 'Install guide', url: entry.install.url}, ...(install.command ? [{kind: 'copy', label: 'Copy install command', command: install.command}] : [])]};
    }
    case 'signed-out':
      return {...base, hidden: false, login: entry.login, message: `${entry.product} is installed but not signed in.`,
        actions: [{kind: 'copy', label: 'Copy sign-in command', command: entry.login}, {kind: 'terminal', label: 'Open Terminal', command: entry.login}, {kind: 'refresh', label: 'Check again'}]};
    case 'ready': {
      const compatibility = detection.compatibility ?? {status: 'unknown'}, note = compatibilityNote(entry, compatibility, detection.version);
      return {...base, hidden: false, authVerified: Boolean(entry.statusArgs), account: detection.account ?? null, models: modelSpecs(entry, detection).map(model => model.id), compatibility,
        modelCatalogUnavailable: detection.modelCatalogUnavailable ?? false,
        message: [entry.statusArgs ? `Signed in with ${entry.product}.` : `${entry.product} is ready. If a turn says it is not signed in, run ${entry.login} in Terminal.`, note].filter(Boolean).join(' '),
        actions: [...(note && compatibility.update ? [{kind: 'copy', label: 'Copy update command', command: compatibility.update}] : []),
          ...(entry.logout ? [{kind: 'explain', label: 'Disconnect', text: `Sign out in ${entry.product}: run ${entry.logout}.`, command: entry.logout}] : [])]};
    }
    default:
      return {...base, hidden: entry.hiddenUnlessInstalled && !detection.path, message: detection.detail ?? 'Aux could not check this provider.',
        actions: [{kind: 'refresh', label: 'Check again'}]};
  }
}
