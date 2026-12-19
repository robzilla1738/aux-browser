/** A transcript file dropped on Aux: a Claude Code session (`<id>.jsonl`), a Codex
 * rollout (`rollout-….jsonl`, or `.jsonl.zst`), or an `opencode export` JSON. Which it is comes from its first records;
 * it is read by that tool's own reader, so it draws exactly as the same session continued from the tool's store. */
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {eachJsonLine, parseJson} from './files.mjs';
import claude from './readers/claude.mjs';
import codex from './readers/codex.mjs';
import {readExport} from './readers/opencode.mjs';

/** The first records of a JSONL file, up to `count`. */
async function heads(file, count = 40) {
  const records = [];
  await eachJsonLine(file, record => { records.push(record); return records.length < count; });
  return records;
}

/** `{tool, nativeId, cwd?, read()}` for a dropped file; `read()` gives `{turns, cwd, entry}`. */
export async function detectFile(file) {
  if (file.endsWith('.json')) {
    const exported = parseJson(await readFile(file, 'utf8'));
    if (!exported?.info?.id || !Array.isArray(exported.messages)) throw Error('Aux can’t read this file as an OpenCode session export.');
    return {tool: 'opencode', nativeId: String(exported.info.id), cwd: exported.info.directory, read: () => readExport(exported)};
  }
  const records = await heads(file).catch(() => []);
  const meta = records.find(record => record?.type === 'session_meta')?.payload;
  if (meta?.id) {
    const entry = {nativeId: String(meta.id), cwd: meta.cwd, path: file, created: Date.parse(meta.timestamp) || undefined, model: undefined};
    // A rollout read on its own: no Codex home beside it, so its sub-agents are drawn from what the file says of them.
    return {tool: 'codex', nativeId: entry.nativeId, cwd: meta.cwd, read: async () => ({...await codex.read(entry, {id: 'file', root: path.dirname(file)}), entry})};
  }
  const said = records.find(record => typeof record?.sessionId === 'string' && ['user', 'assistant'].includes(record.type));
  if (said) {
    const title = await claude.title(file);
    const entry = {nativeId: said.sessionId, ...title ? {title} : {}, cwd: said.cwd, path: file, created: Date.parse(records.find(record => record?.timestamp)?.timestamp) || undefined};
    return {tool: 'claude', nativeId: said.sessionId, cwd: said.cwd, read: async () => ({...await claude.read(entry, {id: 'file', root: path.dirname(file)}), entry})};
  }
  throw Error('Aux can’t tell which tool this file is from. Drop a Claude Code session, a Codex rollout or an OpenCode export.');
}
