// `aux code`, `aux .`, `aux continue` and `aux sessions`, on any transport: this
// Mac's daemon for the `aux` Aux installs, or the sealed Remote Control link for the portable one. The daemon does the
// work (`cli.*`); this reads the words, prints what happened, and runs the terminal client for --here.
import {execFile, spawn} from 'node:child_process';
import {homedir} from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {runClient} from './index.mjs';
import {pickSession} from './picker.mjs';

/** The tools whose sessions Aux continues, by the importer's names, and the names people also use. */
export const TOOLS = ['claude', 'codex', 'opencode', 'grok', 'cursor', 'droid', 'muse', 'pi', 't3', 'gemini', 'copilot', 'kiro', 'antigravity'];
const TOOL_ALIASES = {'claude-code': 'claude', factory: 'droid', 't3-code': 't3', 'cursor-agent': 'cursor', 'grok-build': 'grok'};
export const toolOf = word => {
  const name = word?.toLowerCase();
  return TOOLS.includes(name) ? name : TOOL_ALIASES[name];
};

/** A folder as typed, made absolute: `~` is this user's home. */
export const folderOf = (value, cwd = process.cwd()) => path.resolve(cwd, value.replace(/^~(?=$|\/)/, homedir()));
const looksLikeFolder = word => /^(?:\/|~(?:$|\/)|\.{1,2}(?:$|\/))/.test(word);

/** `aux code [folder] ["prompt"]`: a first word that is a path is the folder; the rest is the prompt. */
export function parseCode(words, cwd = process.cwd()) {
  const [first, ...rest] = words;
  if (first !== undefined && (looksLikeFolder(first) || (rest.length > 0 && !/\s/.test(first) && first.includes('/')))) return {folder: folderOf(first, cwd), prompt: rest.join(' ').trim() || undefined};
  return {folder: cwd, prompt: words.join(' ').trim() || undefined};
}

/** `aux continue [tool] [id or words]`. */
export function parseContinue(words) {
  const tool = toolOf(words[0]);
  const target = (tool ? words.slice(1) : words).join(' ').trim();
  return {tool, target: target || undefined};
}

const opened = (verb, made) => `${verb}: ${made.title || 'New chat'}  ${made.link}`;

/** Prints the chat made, or opens it here. `io`: `{out, input, output, env}`. */
async function land(transport, made, {here, plain, json, verb}, io) {
  if (json) { io.out(JSON.stringify(made, null, 2)); return 0; }
  if (!here) { io.out(opened(verb, made)); return 0; }
  // A terminal Aux started shows its chats in Aux (local.mjs).
  if (transport.where === 'aux') { io.out(`${opened(verb, made)}\nThis terminal is one Aux started, so the chat is in the Aux window.`); return 0; }
  await runClient({transport, chatId: made.chatId, plain, input: io.input, output: io.output, env: io.env});
  return 0;
}

export async function codeCommand(transport, {words, here, plain, json, model, cwd = process.cwd()}, io) {
  const {folder, prompt} = parseCode(words, cwd);
  const made = await transport.mutate('cli.code', {folder, ...prompt ? {prompt} : {}, ...here ? {here: true} : {}, ...model ? {model} : {}});
  return land(transport, made, {here, plain, json, verb: made.project?.created ? `Opened in Aux (new Project ${made.project.name})` : 'Opened in Aux'}, io);
}

/**
 * `aux continue`: the newest session another tool left in this folder, or the one named, as an Aux chat. With `pick`, a
 * list to choose from. With `release`, the tool that ran this (a `/aux` command) is told to quit once Aux has the
 * session, so Aux takes it over (§2.1): only a process this one descends from, never another.
 */
export async function continueCommand(transport, {words, here, plain, json, pick, copy, release, folder: given, cwd = process.cwd()}, io) {
  const {tool, target} = parseContinue(words);
  const folder = given ? folderOf(given, cwd) : cwd;
  const mode = copy ? {mode: 'copy'} : {};
  let input;
  if (pick) {
    const row = await pickSession(transport, {folder, tool, query: target, input: io.input, output: io.output, env: io.env});
    if (!row) return 130;
    input = {key: row.key, ...mode};
  } else {
    input = {folder, ...tool ? {tool} : {}, ...target ? {target} : {}, ...mode};
  }
  const made = await transport.mutate('cli.continue', {...input, ...here ? {here: true} : {}});
  if (release) await releaseTool(release);
  return land(transport, made, {here, plain, json, verb: 'Continued in Aux'}, io);
}

/** `aux sessions`: the other tools' sessions Aux can continue, as JSON (newest first). */
export async function sessionsCommand(transport, {words, folder, query, limit, cursor, all, cwd = process.cwd()}, io) {
  const tool = toolOf(words[0]);
  if (words[0] && !tool) throw new Error(`${words[0]} isn’t a tool Aux continues. Tools: ${TOOLS.join(', ')}.`);
  const listed = await transport.query('cli.sessions', {...all ? {} : {folder: folder ? folderOf(folder, cwd) : cwd}, ...tool ? {tool} : {},
    ...query ? {query} : {}, ...limit ? {limit: Number(limit)} : {}, ...cursor ? {cursor} : {}});
  io.out(JSON.stringify(listed, null, 2));
  return 0;
}

const run = promisify(execFile);
/** The process ids above this one, nearest first. */
async function ancestors() {
  const chain = [];
  for (let pid = process.ppid; pid > 1 && chain.length < 64; ) {
    chain.push(pid);
    const {stdout} = await run('/bin/ps', ['-o', 'ppid=', '-p', String(pid)]).catch(() => ({stdout: ''}));
    pid = Number(stdout.trim());
  }
  return chain;
}
/** Asks the tool that ran `/aux` to quit, a moment after this has printed, so its session is Aux's. */
async function releaseTool(given) {
  const pid = Number(given);
  if (!Number.isInteger(pid) || pid <= 1) throw new Error('--release takes the process id of the tool that ran /aux.');
  if (!(await ancestors()).includes(pid)) throw new Error(`Process ${pid} didn’t start this aux, so it isn’t released.`);
  // A helper of its own does it, after this aux has exited and the tool has shown what it printed.
  spawn('/bin/sh', ['-c', `sleep 1; kill -TERM ${pid} 2>/dev/null`], {detached: true, stdio: 'ignore'}).unref();
}
