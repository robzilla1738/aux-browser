/** `mac_script` (computer-use plan S1, decision D-1): AppleScript or JavaScript for Automation, a Shortcut, a URL or a
 * document opened (with a chosen app), and an app's scripting dictionary, in one call each. Where an app can be scripted,
 * one script does what twenty clicks would. Every program runs through the daemon's `command`, which is `bash`'s own path
 * (apps/daemon/src/tools/shell.ts `runProgram`): the chat's sandbox or none by its access mode, the daemon's supervised
 * launcher, and the same offer to run outside the sandbox when it refused. So the tool asks and allows exactly as `bash`
 * does in each mode, and nothing more. The actuation helper is not involved: its own sandbox still refuses Apple Events.
 *
 * `appScripting` tells whether an app has a scripting dictionary, for mac_open to say so. */
import {mkdir, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fence} from './mac-view.mjs';

export const SCRIPT_LANGUAGES = Object.freeze(['applescript', 'javascript']);
const MODES = ['script', 'shortcut', 'open', 'dictionary'];

/** Whether an app can be scripted, read from its bundle without starting anything: a `.sdef` in its resources, or an
 * Info.plist that names one (`OSAScriptingDefinition`) or turns on Cocoa scripting (`NSAppleScriptEnabled`, TextEdit's
 * way). → {scriptable, dictionary?: the .sdef's path}. Binary plists keep their keys as plain text, so both forms are read. */
export async function appScripting(appPath, {read = readFile, list = readdir} = {}) {
  const resources = path.join(appPath, 'Contents', 'Resources');
  const plist = (await read(path.join(appPath, 'Contents', 'Info.plist')).catch(() => null))?.toString('latin1') ?? '';
  const named = plist.match(/<key>OSAScriptingDefinition<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
  const sdef = named ?? (await list(resources).catch(() => [])).find(name => name.endsWith('.sdef'));
  if (sdef) return {scriptable: true, dictionary: path.join(resources, sdef)};
  const xml = plist.trimStart().startsWith('<?xml') || plist.trimStart().startsWith('<plist');
  const enabled = xml ? /<key>NSAppleScriptEnabled<\/key>\s*<(?:true\s*\/|string>\s*(?:YES|true)\s*<\/string)>/i.test(plist)
    : /OSAScriptingDefinition|NSAppleScriptEnabled/.test(plist);
  return {scriptable: enabled};
}

const ENTITIES = {amp: '&', lt: '<', gt: '>', quot: '"', apos: '\''};
const decode = text => text.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (_, name) => name[0] === '#'
  ? String.fromCodePoint(name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1))) : ENTITIES[name.toLowerCase()]);
const TERMS = new Set(['command', 'event', 'class', 'class-extension', 'record-type', 'enumeration']);
const attributes = text => Object.fromEntries([...text.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, name, value]) => [name, decode(value)]));

/** An app's scripting dictionary (`sdef` XML) as lines the model reads: each suite's commands with their direct parameter
 * and named parameters, its classes with their properties and elements, its enumerations. Hidden terms are left out;
 * every visible one is kept. */
export function renderDictionary(xml) {
  const lines = [];
  let current = null;
  const flush = () => {
    if (!current) return;
    const {kind, name, description, parts} = current;
    const own = [description, ...parts].filter(Boolean).join('; ');
    lines.push(`${kind} ${name}${own ? `: ${own}` : ''}`);
    current = null;
  };
  // The depth inside a hidden term: everything in it is left out.
  let hidden = 0;
  for (const [, closing, tag, rest, selfClosing] of xml.matchAll(/<(\/?)([\w-]+)([^>]*?)(\/?)>/g)) {
    if (hidden) {
      if (closing) hidden--;
      else if (!selfClosing) hidden++;
      continue;
    }
    if (closing) {
      if (TERMS.has(tag)) flush();
      continue;
    }
    const attrs = attributes(rest);
    if (attrs.hidden === 'yes') {
      if (!selfClosing) hidden = 1;
      continue;
    }
    const type = attrs.type ? ` (${attrs.type}${attrs.access === 'r' ? ', read-only' : ''})` : '';
    switch (tag) {
      case 'suite': flush(); lines.push(`## ${attrs.name}${attrs.description ? ` — ${attrs.description}` : ''}`); break;
      case 'command': case 'event': flush(); current = {kind: tag, name: attrs.name, description: attrs.description, parts: []}; if (selfClosing) flush(); break;
      case 'class': case 'record-type': flush(); current = {kind: tag === 'class' ? 'class' : 'record', name: attrs.name, description: attrs.description, parts: []}; if (selfClosing) flush(); break;
      case 'class-extension': flush(); current = {kind: 'class', name: `${attrs.extends} (more)`, description: attrs.description, parts: []}; if (selfClosing) flush(); break;
      case 'enumeration': flush(); current = {kind: 'enumeration', name: attrs.name, description: '', parts: []}; if (selfClosing) flush(); break;
      case 'direct-parameter': current?.parts.push(`direct ${attrs.type ?? ''}${attrs.optional === 'yes' ? ' (optional)' : ''}`.trim()); break;
      case 'parameter': current?.parts.push(`${attrs.name}${type}${attrs.optional === 'yes' ? ' optional' : ''}`); break;
      case 'result': current?.parts.push(`returns ${attrs.type ?? ''}`.trim()); break;
      case 'property': current?.parts.push(`${attrs.name}${type}`); break;
      case 'element': current?.parts.push(`elements ${attrs.type}`); break;
      case 'enumerator': current?.parts.push(attrs.name); break;
      case 'type': if (current && rest.includes('type=')) {
        // A parameter or property whose type is a list of types names them in child tags: added to its last part.
        const last = current.parts.length - 1;
        if (last >= 0 && !current.parts[last].includes('(')) current.parts[last] += ` (${attrs.type}${attrs.list === 'yes' ? ' list' : ''})`;
      } break;
    }
  }
  flush();
  return lines.join('\n');
}

/** `sdef` leaves an app's shared suites as XInclude references to a file on this Mac (Notes and Mail take Cocoa's Standard
 * Suite that way: make, delete, count, save…). Each is put in place: the suites themselves for `xpointer(/dictionary/suite)`,
 * their contents for `…/suite/node()…`, without the commands a `not(self::command and (@name = …))` filter leaves out. */
export async function expandIncludes(xml, read = file => readFile(file, 'utf8')) {
  const includes = [...xml.matchAll(/<xi:include\s+([^>]*?)\/>/g)];
  let expanded = xml;
  for (const [tag, rest] of includes) {
    const {href = '', xpointer = ''} = attributes(rest);
    const file = decodeURIComponent(href.replace(/^file:\/\/(localhost)?/, ''));
    const source = file.startsWith('/') ? await read(file).catch(() => '') : '';
    const suites = [...source.matchAll(/<suite\b[\s\S]*?<\/suite>/g)].map(([suite]) => suite);
    const dropped = [...xpointer.matchAll(/@name\s*=\s*'([^']+)'/g)].map(([, name]) => name);
    const inner = suite => suite.replace(/^<suite\b[^>]*>/, '').replace(/<\/suite>$/, '');
    let text = /suite\/node\(\)/.test(xpointer) ? suites.map(inner).join('\n') : suites.join('\n');
    for (const name of dropped) text = text.replace(new RegExp(`<command\\s[^>]*name="${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*?(?:/>|>[\\s\\S]*?</command>)`, 'g'), '');
    expanded = expanded.replace(tag, text);
  }
  return expanded;
}

/** The app a script talks to by name, for the Automation hint: `tell application "Notes"`, `Application("Notes")`. */
const targetOf = script => script?.match(/tell\s+application\s+"([^"]+)"/i)?.[1] ?? script?.match(/Application\(\s*["']([^"']+)["']\s*\)/)?.[1];

/** What an AppleScript error number means for the next step. */
function hintFor(output, app) {
  const code = Number(output.match(/\((-?\d+)\)\s*$/m)?.[1]);
  const whom = app ? `“${app}”` : 'that app';
  switch (code) {
    case -1743: return `[hint] macOS has not let Aux control ${whom} (Automation): the user declined. They can allow Aux under System Settings > Privacy & Security > Automation; then run it again.`;
    case -1712: return `[hint] ${whom} did not answer in time. If macOS is showing the user a permission prompt to let Aux control it, the user answers it; otherwise wrap the slow part in \`with timeout of 600 seconds\`.`;
    case -1728: case -1700: case -10000: return '[hint] The app has no such object or cannot do this with it: read its terms with dictionary, then adjust the script.';
    case -2740: case -2741: case -2753: return '[hint] The script did not compile: check its terms with dictionary (an app\'s own words only work inside its tell block).';
    case -600: return `[hint] ${whom} is not running or stopped answering: open it first (open, or mac_open) and run the script again.`;
    default: return '';
  }
}

/** The `mac_script` tool. `command(file, args, {toolCallId, signal, timeoutMs})` runs one program as `bash` would and
 * answers {stdout, stderr, exitCode, timedOut, outside, ms}; `tmpDir` is a folder that program may read; `resolveApp(name)`
 * is an app's path for a name, as mac_open finds it.
 * @param {{typebox: any, command: (file: string, args: string[], options: {toolCallId: string, signal?: AbortSignal, timeoutMs?: number}) => Promise<{stdout: string, stderr: string, exitCode: number, timedOut: boolean, outside: boolean, ms: number}>,
 *   tmpDir: string, resolveApp?: (name: string) => Promise<string | null>, description?: string}} options */
export function createMacScriptTool({typebox: T, command, tmpDir, resolveApp = async () => null, description}) {
  const oneOf = (values, options = {}) => T.Unsafe({type: 'string', enum: [...values], ...options});
  const parameters = T.Object({
    script: T.Optional(T.String({minLength: 1, description: 'AppleScript (or JavaScript for Automation with language) to run. Its last value or `return` is the result.'})),
    language: T.Optional(oneOf(SCRIPT_LANGUAGES, {description: 'The script\'s language. Default applescript.'})),
    args: T.Optional(T.Array(T.String(), {description: 'Values the script receives as argv (`on run argv` / `function run(argv)`), so text is never quoted into the script.'})),
    shortcut: T.Optional(T.String({minLength: 1, description: 'Run this Shortcut by name.'})),
    input: T.Optional(T.String({description: 'With shortcut: text given to it as input.'})),
    inputPaths: T.Optional(T.Array(T.String({minLength: 1}), {description: 'With shortcut: files given to it as input.'})),
    open: T.Optional(T.String({minLength: 1, description: 'A URL (any scheme an app handles: x-apple.systempreferences:, shortcuts://, mailto:…) or a file or folder path to open.'})),
    app: T.Optional(T.String({minLength: 1, description: 'With open: the app to open it with, by name or bundle identifier.'})),
    background: T.Optional(T.Boolean({description: 'With open: false brings the app forward. Default true: it opens without taking focus.'})),
    dictionary: T.Optional(T.String({minLength: 1, description: 'An app by name or path: returns its scripting dictionary (commands, classes, properties) to write a script with.'})),
    timeoutMs: T.Optional(T.Number({description: 'How long it may run. Default 10 minutes, up to a day.'})),
  });
  const reply = (text, details, isError = false) => ({content: [{type: 'text', text}], details, ...isError ? {isError: true} : {}});
  const appPath = async name => name.startsWith('/') ? name : await resolveApp(name);

  return {
    name: 'mac_script', label: 'mac_script', executionMode: 'sequential',
    description: description ?? 'Run AppleScript or JavaScript for Automation, a Shortcut, or open a URL or document (with a chosen app), and get the result; dictionary reads a scriptable app\'s commands.',
    parameters,
    async execute(toolCallId, input, signal) {
      const given = MODES.filter(mode => input[mode] !== undefined);
      if (given.length !== 1) return reply(`Give one of ${MODES.join(', ')}${given.length ? ` (this call gave ${given.join(' and ')})` : ''}.`, {}, true);
      const [mode] = given, options = {toolCallId, signal, timeoutMs: input.timeoutMs};
      const finish = (run, details, app, extra = '') => {
        const sections = [];
        if (run.stdout.trim()) sections.push(fence(run.stdout.trimEnd()).text);
        const stderr = run.stderr.trim();
        if (stderr) sections.push(`[stderr]\n${stderr}`);
        if (run.timedOut) sections.push(`[stopped after ${Math.round(run.ms / 1000)} s: give timeoutMs for longer]`);
        else if (run.exitCode !== 0) sections.push(`[exit code ${run.exitCode}]`);
        const hint = run.exitCode !== 0 ? hintFor(stderr, app) : '';
        if (hint) sections.push(hint);
        if (extra) sections.push(extra);
        const failed = run.exitCode !== 0 || run.timedOut;
        return reply(sections.join('\n\n') || 'Done.', {...details, exitCode: run.exitCode, runtime: run.ms, ...run.outside ? {outsideSandbox: true} : {}, ...run.timedOut ? {timedOut: true} : {}}, failed);
      };

      if (mode === 'script') {
        const language = input.language ?? 'applescript';
        // `--` ends osascript's options, so an argument that starts with "-" is still only an argument.
        const run = await command('/usr/bin/osascript', ['-l', language === 'javascript' ? 'JavaScript' : 'AppleScript', '-e', input.script, '--', ...input.args ?? []], options);
        return finish(run, {kind: 'script', language}, targetOf(input.script));
      }

      if (mode === 'open') {
        const app = input.app?.trim();
        const by = !app ? [] : /^[\w-]+(\.[\w-]+){2,}$/.test(app) && !app.endsWith('.app') ? ['-b', app] : ['-a', app];
        const run = await command('/usr/bin/open', [...input.background === false ? [] : ['-g'], ...by, '--', input.open], options);
        return finish(run, {kind: 'open', target: input.open, ...app ? {app} : {}}, app, run.exitCode === 0 && !run.stdout.trim() ? `Opened ${input.open}${app ? ` with ${app}` : ''}.` : '');
      }

      if (mode === 'dictionary') {
        const at = await appPath(input.dictionary.trim());
        if (!at) return reply(`No app named “${input.dictionary}” was found. Give its full path, or check the name with mac_open.`, {kind: 'dictionary'}, true);
        const scripting = await appScripting(at);
        const run = await command('/usr/bin/sdef', [at], options);
        if (run.exitCode !== 0 || !run.stdout.trim()) {
          const why = scripting.scriptable ? run.stderr.trim() || `sdef exited ${run.exitCode}` : 'it has no scripting dictionary';
          return reply(`${path.basename(at, '.app')} cannot be read as a scripting dictionary: ${why}. Drive it with the mac_ tools instead.`, {kind: 'dictionary', app: at, scriptable: scripting.scriptable}, true);
        }
        const rendered = renderDictionary(await expandIncludes(run.stdout));
        return reply(`${path.basename(at, '.app')}'s scripting dictionary (AppleScript terms; JXA uses the same names in camelCase):\n${rendered}`, {kind: 'dictionary', app: at, scriptable: true});
      }

      // A Shortcut: its text input goes in a file of the chat's own temporary folder, which a sandboxed run may read; its
      // output comes back on standard output.
      let inputFile;
      try {
        const inputs = [...input.inputPaths ?? []];
        if (input.input !== undefined) {
          await mkdir(tmpDir, {recursive: true});
          inputFile = path.join(tmpDir, `shortcut-input-${toolCallId.replace(/[^\w-]/g, '_')}.txt`);
          await writeFile(inputFile, input.input);
          inputs.push(inputFile);
        }
        const run = await command('/usr/bin/shortcuts', ['run', input.shortcut, ...inputs.flatMap(file => ['--input-path', file]), '--output-path', '/dev/stdout'], options);
        let extra = '';
        if (run.exitCode !== 0 && /couldn.t find|not find|no shortcut/i.test(run.stderr)) {
          const listed = await command('/usr/bin/shortcuts', ['list'], {...options, timeoutMs: undefined}).catch(() => null);
          if (listed?.exitCode === 0) extra = `The user's Shortcuts:\n${fence(listed.stdout.trimEnd() || '(none)').text}`;
        }
        return finish(run, {kind: 'shortcut', shortcut: input.shortcut}, undefined, extra);
      } finally {
        if (inputFile) await rm(inputFile, {force: true});
      }
    },
  };
}
