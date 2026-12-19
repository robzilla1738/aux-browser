/* See THIRD_PARTY.md for applicable source credits. */
import acp from './acp.mjs';
import claude from './claude.mjs';
import codex from './codex.mjs';
import cursor from './cursor.mjs';
import droid from './droid.mjs';
import grok from './grok.mjs';
import muse from './muse.mjs';
import opencode from './opencode.mjs';
import pi from './pi.mjs';
import t3 from './t3.mjs';

/** The readers that read files on disk, in the order their tools are listed. */
export const FILE_READERS = Object.freeze([claude, codex, t3, opencode, cursor, grok, droid, pi, muse]);
/** The ACP agents whose sessions are listed through `session/list` and read through `session/load`. */
export const ACP_TOOLS = acp.tools;
export const readerOf = tool => FILE_READERS.find(reader => reader.tool === tool) ?? (ACP_TOOLS.includes(tool) ? acp : undefined);
export {acp};
