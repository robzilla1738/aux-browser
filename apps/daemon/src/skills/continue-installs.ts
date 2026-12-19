// "Continue in Aux": `/aux` in the other agent tools, installed from Settings › Developers. Typed
// in Claude Code, Codex, OpenCode, Grok, Cursor or Droid, it hands that tool's session to Aux, which opens it as a chat with
// everything so far and prints "Continued in Aux: <title>  aux://…", and the tool quits so the session goes on in Aux.
//
// Each tool gets `/aux` in its own native form, and every form runs one helper Aux writes, `~/.aux/bin/aux-continue`:
// - Claude Code: a command (`commands/aux.md`) and a SessionStart hook in its settings.json that keeps the session id for the
//   commands Claude runs (older Claude Codes do not fill in `${CLAUDE_SESSION_ID}`);
// - Codex: a skill (`$CODEX_HOME/skills/aux`, run as `$aux`); its shells carry CODEX_THREAD_ID;
// - OpenCode: a command (`commands/aux.md`); its shells carry OPENCODE_SESSION_ID;
// - Grok: a skill (`skills/aux`), which Grok fills with its `${SESSION_ID}`;
// - Cursor: a command (`~/.cursor/commands/aux.md`) and a sessionStart hook in hooks.json that puts the chat's id in the
//   session's environment (Cursor's own CLI also gives its shells CURSOR_CONVERSATION_ID);
// - Droid: an executable command (`~/.factory/commands/aux.sh`), whose output Droid shows in the chat.
// The helper finds the agent CLI it runs under by walking up its parent processes, so a command one tool reads from another's
// folder (Grok reads Claude's and Cursor's) still continues the right session, and asks only that CLI to quit, and only when
// it runs in a terminal: an editor's or desktop app's agent keeps running and the chat is in Aux all the same.
//
// What Aux writes says so on a line of its own (MARK). Install replaces Aux's own files and keeps anything else that was in
// the way beside it as `.backup`; a settings file is changed by adding or removing Aux's one hook entry, everything else in
// it kept as it was. A file that cannot be read as JSON is left alone and the reason shown.
import {existsSync} from 'node:fs';
import {chmod, copyFile, mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import type {AgentEnv} from './agent-installs.ts';

export const MARK = 'Installed by Aux (Settings › Developers › Continue in Aux).';
export const TOOL_IDS = ['claude-code', 'codex', 'opencode', 'grok', 'cursor', 'droid'] as const;
export type ToolId = typeof TOOL_IDS[number];
export type State = 'installed' | 'outdated' | 'missing';
export interface ToolStatus {id: ToolId; name: string; found: boolean; state: State; paths: string[]; error?: string}
export interface InstallResult {id: ToolId; name: string; outcome: 'installed' | 'updated' | 'unchanged' | 'failed'; backups: string[]; error?: string}

type FileAsset = {path: string; content: string; executable?: boolean};
/** A hook entry in a tool's JSON settings: `add` puts Aux's entry in (dropping an older one of Aux's), `strip` takes it out. */
type HookAsset = {path: string; add(config: Json): Json; strip(config: Json): Json; has(config: Json): boolean};
type Json = Record<string, unknown>;
type Tool = {id: ToolId; name: string; folder(env: AgentEnv): string; files(env: AgentEnv, run: string): FileAsset[]; hooks?(env: AgentEnv, run: string): HookAsset[]};

const set = (value: string | undefined) => value?.trim() || undefined;
const xdg = (env: AgentEnv) => set(env.XDG_CONFIG_HOME) ?? path.join(env.HOME, '.config');
/** The helper every `/aux` runs, as a shell word. */
export const helperPath = (env: AgentEnv) => path.join(env.HOME, '.aux', 'bin', 'aux-continue');
const quoted = (file: string) => `"${file.replace(/(["\\$`])/g, '\\$1')}"`;

const DESCRIPTION = 'Continue this session in Aux: Aux opens it as a chat with everything so far, and this tool closes here.';
/** The words a tool's agent follows; `line` is the one command to run. */
const instructions = (tool: string, line: string, extra = '') => `Continue this ${tool} session in Aux. Run this one shell command exactly as written${extra}, then reply with only what it printed:

\`\`\`sh
${line}
\`\`\`

<!-- ${MARK} -->
`;
const frontmatter = (fields: Record<string, string>) => `---\n${Object.entries(fields).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n')}\n---\n`;

/** A tool's hook list under `hooks[event]`: Aux's entry is the one whose command runs the helper. `fresh`: a new file's
 * other keys; `keepsHooks`: whether an empty `hooks` object stays. */
function hookList(file: string, event: string, entry: (run: string) => Json, run: string, {fresh = {}, keepsHooks = false}: {fresh?: Json; keepsHooks?: boolean} = {}): HookAsset {
  const ours = (item: unknown) => JSON.stringify(item).includes(JSON.stringify(run).slice(1, -1));
  const listOf = (config: Json) => ((config.hooks as Json | undefined)?.[event] as unknown[] | undefined) ?? [];
  const withList = (config: Json, list: unknown[]) => {
    const hooks = {...(config.hooks as Json | undefined)};
    if (list.length) hooks[event] = list;
    else delete hooks[event];
    const next: Json = {...config, hooks};
    if (!Object.keys(hooks).length && !keepsHooks) delete next.hooks;
    return next;
  };
  return {
    path: file,
    has: config => listOf(config).some(ours),
    strip: config => withList(config, listOf(config).filter(item => !ours(item))),
    add: config => withList(Object.keys(config).length ? config : fresh, [...listOf(config).filter(item => !ours(item)), entry(run)]),
  };
}

const TOOLS: readonly Tool[] = [
  {
    id: 'claude-code', name: 'Claude Code',
    folder: env => set(env.CLAUDE_CONFIG_DIR) ?? path.join(env.HOME, '.claude'),
    files: (env, run) => [{
      path: path.join(TOOLS[0]!.folder(env), 'commands', 'aux.md'),
      content: frontmatter({description: DESCRIPTION, 'allowed-tools': `Bash(${run} *)`})
        + instructions('Claude Code', `${run} claude "\${CLAUDE_SESSION_ID}"`, ' with the Bash tool'),
    }],
    hooks: (env, run) => [hookList(path.join(TOOLS[0]!.folder(env), 'settings.json'), 'SessionStart',
      command => ({hooks: [{type: 'command', command: `${command} --hook claude`}]}), run)],
  },
  {
    id: 'codex', name: 'Codex',
    folder: env => set(env.CODEX_HOME) ?? path.join(env.HOME, '.codex'),
    files: (env, run) => [{
      path: path.join(TOOLS[1]!.folder(env), 'skills', 'aux', 'SKILL.md'),
      content: frontmatter({name: 'aux', description: `${DESCRIPTION} Use when the user asks to continue, move or hand off this session to Aux ($aux).`})
        + instructions('Codex', `${run} codex`, '. It talks to the Aux app, so run it outside the sandbox (ask for escalated permissions if the sandbox stops it)'),
    }],
  },
  {
    id: 'opencode', name: 'OpenCode',
    folder: env => path.join(xdg(env), 'opencode'),
    files: (env, run) => [{path: path.join(TOOLS[2]!.folder(env), 'commands', 'aux.md'), content: frontmatter({description: DESCRIPTION}) + instructions('OpenCode', `${run} opencode`, ' with the bash tool')}],
  },
  {
    id: 'grok', name: 'Grok',
    folder: env => set(env.GROK_HOME) ?? path.join(env.HOME, '.grok'),
    files: (env, run) => [{
      path: path.join(TOOLS[3]!.folder(env), 'skills', 'aux', 'SKILL.md'),
      content: frontmatter({name: 'aux', description: `${DESCRIPTION} Use when the user asks to continue, move or hand off this session to Aux (/aux).`})
        + instructions('Grok', `${run} grok "\${SESSION_ID}"`),
    }],
  },
  {
    id: 'cursor', name: 'Cursor',
    folder: env => path.join(env.HOME, '.cursor'),
    // Cursor's commands are plain Markdown: no frontmatter.
    files: (env, run) => [{path: path.join(TOOLS[4]!.folder(env), 'commands', 'aux.md'), content: `# Continue in Aux\n\n${instructions('Cursor', `${run} cursor`, ' in the terminal')}`}],
    hooks: (env, run) => [hookList(path.join(TOOLS[4]!.folder(env), 'hooks.json'), 'sessionStart', command => ({command: `${command} --hook cursor`}), run, {fresh: {version: 1}, keepsHooks: true})],
  },
  {
    id: 'droid', name: 'Droid',
    folder: env => path.join(env.HOME, '.factory'),
    // An executable command: Droid runs it and shows what it printed, with no turn of the model.
    files: (env, run) => [{path: path.join(TOOLS[5]!.folder(env), 'commands', 'aux.sh'), executable: true, content: `#!/bin/sh\n# ${DESCRIPTION}\n# ${MARK}\nexec ${run} droid\n`}],
  },
];

/**
 * The helper. `aux-continue <tool> [session id]` continues the session of the agent CLI it runs under (the nearest one above
 * it), else of the tool named; `aux-continue --hook claude|cursor` is a session-start hook that keeps the session id. `cli`
 * is the Aux CLI in this app, used when no `aux` is on the PATH or in ~/.local/bin.
 */
export const helperScript = (cli: string | null) => `#!/bin/sh
# Continue in Aux: hands the agent session that runs this to Aux, which opens it as a chat with everything so far, and asks
# the agent CLI to quit so the session goes on in Aux. ${MARK}
#   aux-continue <tool> [session id]    from a tool's /aux
#   aux-continue --hook claude|cursor   a session-start hook: keeps the session id for the commands the agent runs
field() { tr -d '\\n' | sed -n "s/.*\\"$1\\"[[:space:]]*:[[:space:]]*\\"\\([A-Za-z0-9._:-]*\\)\\".*/\\1/p"; }
if [ "\${1:-}" = --hook ]; then
  case "\${2:-}" in
    claude) id=$(field session_id); [ -n "$id" ] && [ -n "\${CLAUDE_ENV_FILE:-}" ] && printf 'export AUX_CLAUDE_SESSION_ID=%s\\n' "$id" >> "$CLAUDE_ENV_FILE" ;;
    cursor) id=$(field conversation_id); [ -n "$id" ] && printf '{"env":{"AUX_CURSOR_CONVERSATION_ID":"%s"}}\\n' "$id" ;;
  esac
  exit 0
fi
named="\${1:-}" given="\${2:-}" tool="" pid=$PPID
# The nearest agent CLI above this process is the one whose session this is.
while [ "\${pid:-0}" -gt 1 ]; do
  case "$(basename "$(ps -o comm= -p "$pid" 2>/dev/null)" 2>/dev/null)" in
    claude) tool=claude ;; codex) tool=codex ;; opencode) tool=opencode ;; grok|grok-*) tool=grok ;;
    droid) tool=droid ;; cursor-agent|cursor-agent-sea) tool=cursor ;;
    # Installed from npm, the CLI is node running the package.
    node|bun) case "$(ps -o args= -p "$pid" 2>/dev/null)" in
      */@anthropic-ai/claude-code/*) tool=claude ;; */@openai/codex/*) tool=codex ;; */opencode-ai/*) tool=opencode ;;
    esac ;;
  esac
  [ -n "$tool" ] && break
  pid=$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')
done
release=""
if [ -n "$tool" ]; then
  # Only a CLI in a terminal is asked to quit; an editor's or app's agent keeps running.
  terminal=$(ps -o tty= -p "$pid" 2>/dev/null | tr -d ' ')
  [ -n "$terminal" ] && [ "$terminal" != "??" ] && release=$pid
else
  tool=$named
fi
case "$tool" in
  claude) id="\${AUX_CLAUDE_SESSION_ID:-}" ;;
  codex) id="\${CODEX_THREAD_ID:-}" ;;
  opencode) id="\${OPENCODE_SESSION_ID:-}" ;;
  cursor) id="\${CURSOR_CONVERSATION_ID:-\${AUX_CURSOR_CONVERSATION_ID:-}}" ;;
  droid) id="\${FACTORY_SESSION_ID:-}" ;;
  *) id="" ;;
esac
# An id the tool wrote into its own command is the most exact: it follows /clear, resumes and forks.
[ "$tool" = "$named" ] && [ -n "$given" ] && id=$given
case "$id" in *[!A-Za-z0-9._:-]*) id="" ;; esac
aux=$(command -v aux 2>/dev/null)
[ -x "$aux" ] || aux="$HOME/.local/bin/aux"
${cli ? `[ -x "$aux" ] || aux=${quoted(cli)}\n` : ''}if [ ! -x "$aux" ]; then
  echo "The Aux CLI isn't installed. Install it in Aux › Settings › Developers, then run /aux again." >&2
  exit 1
fi
exec "$aux" continue \${tool:+"$tool"} \${id:+"$id"} \${release:+--release "$release"}
`;

const statusOf = async (file: string): Promise<string | null> => readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
const REASONS: Readonly<Record<string, string>> = {
  EACCES: 'no permission to write there', EPERM: 'no permission to write there', EROFS: 'the disk is read-only', ENOSPC: 'the disk is full',
  ENOTDIR: 'a file is in the way of the folder', EEXIST: 'a file is in the way of the folder', EISDIR: 'a folder is in the way of the file',
};
const reasonOf = (error: unknown) => REASONS[(error as {code?: string}).code ?? ''] ?? (error instanceof Error ? error.message : String(error));

/** Writes a whole file or none: a partial write never replaces a good copy. */
async function writeWhole(file: string, content: string, executable = false) {
  await mkdir(path.dirname(file), {recursive: true});
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    await writeFile(temporary, content);
    if (executable) await chmod(temporary, 0o755);
    await rename(temporary, file);
  } finally {
    await rm(temporary, {force: true});
  }
}
/** A name for a backup that keeps any earlier one. */
const freeBackup = (file: string) => {
  for (let n = 1; ; n++) {
    const backup = n === 1 ? `${file}.backup` : `${file}.backup-${n}`;
    if (!existsSync(backup)) return backup;
  }
};
const readJson = async (file: string): Promise<Json> => {
  const text = await statusOf(file);
  if (text === null || !text.trim()) return {};
  try {
    const value = JSON.parse(text) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Json;
  } catch {}
  throw new Error(`${file} isn’t valid JSON. Aux left it unchanged`);
};
const writeJson = (file: string, value: Json) => writeWhole(file, `${JSON.stringify(value, null, 2)}\n`);

const toolOf = (id: ToolId) => TOOLS.find(tool => tool.id === id)!;
/** A tool's settings-file hooks: only Claude Code and Cursor have any. */
const hooksOf = (tool: Tool, env: AgentEnv, run: string) => tool.hooks?.(env, run) ?? [];
/** The last failed attempt for each tool, shown until one succeeds. */
const failures = new Map<ToolId, string>();

/** Every tool's `/aux`, as the Developers page lists them. `cli`: the app's own CLI, written into the helper. */
export async function continueStatus(env: AgentEnv, cli: string | null): Promise<ToolStatus[]> {
  const run = quoted(helperPath(env)), helper = await statusOf(helperPath(env)).catch(() => null);
  return Promise.all(TOOLS.map(async tool => {
    const files = tool.files(env, run), hooks = hooksOf(tool, env, run);
    const texts = await Promise.all(files.map(file => statusOf(file.path).catch(() => null)));
    const hooked = await Promise.all(hooks.map(hook => readJson(hook.path).then(config => hook.has(config), () => false)));
    const present = texts.every(text => text?.includes(MARK)) && hooked.every(Boolean) && helper?.includes(MARK);
    const current = present && texts.every((text, index) => text === files[index]!.content) && helper === helperScript(cli);
    const error = failures.get(tool.id);
    return {id: tool.id, name: tool.name, found: existsSync(tool.folder(env)), state: current ? 'installed' : present ? 'outdated' : 'missing',
      paths: [...files.map(file => file.path), ...hooks.map(hook => hook.path)], ...error ? {error} : {}} as ToolStatus;
  }));
}

/** Puts `/aux` in one tool, with the helper. A file in the way that Aux did not write is saved beside it first. */
export async function installContinue(env: AgentEnv, id: ToolId, cli: string | null): Promise<InstallResult> {
  const tool = toolOf(id), run = quoted(helperPath(env)), backups: string[] = [];
  try {
    const was = (await continueStatus(env, cli)).find(each => each.id === id)!.state;
    let changed = false;
    for (const file of [{path: helperPath(env), content: helperScript(cli), executable: true}, ...tool.files(env, run)]) {
      const current = await statusOf(file.path);
      if (current === file.content) continue;
      if (current !== null && !current.includes(MARK)) await copyFile(file.path, (backups[backups.length] = freeBackup(file.path)));
      await writeWhole(file.path, file.content, file.executable);
      changed = true;
    }
    for (const hook of hooksOf(tool, env, run)) {
      const config = await readJson(hook.path), next = hook.add(config);
      if (JSON.stringify(next) === JSON.stringify(config)) continue;
      await writeJson(hook.path, next);
      changed = true;
    }
    failures.delete(id);
    return {id, name: tool.name, outcome: !changed ? 'unchanged' : was === 'missing' ? 'installed' : 'updated', backups};
  } catch (error) {
    failures.set(id, reasonOf(error));
    return {id, name: tool.name, outcome: 'failed', backups, error: reasonOf(error)};
  }
}

/** Takes `/aux` out of one tool: Aux's own files and hook entry, and the helper once no tool uses it. */
export async function removeContinue(env: AgentEnv, id: ToolId, cli: string | null): Promise<void> {
  const tool = toolOf(id), run = quoted(helperPath(env));
  failures.delete(id);
  for (const file of tool.files(env, run)) if ((await statusOf(file.path))?.includes(MARK)) await rm(file.path, {force: true});
  for (const hook of hooksOf(tool, env, run)) {
    const config = await readJson(hook.path).catch(() => undefined);
    if (config && hook.has(config)) await writeJson(hook.path, hook.strip(config));
  }
  if ((await continueStatus(env, cli)).every(each => each.state === 'missing')) await rm(helperPath(env), {force: true});
}
