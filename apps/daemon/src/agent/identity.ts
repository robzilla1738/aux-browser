import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, renameSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';

/** The supplied prompt's fixed opener: a prompt that starts with it is the agent's. */
export const SUPPLIED_OPENER = 'You are Aux, a helpful, proactive, and smart AI browser.';
const AGENT_MARK = "the user's personal agent, built into the Aux browser";
export const STAMP_MAX_AGE_MS = 6 * 60 * 60 * 1000, STAMPS_KEPT = 64;
/** The prompt's format: bumped whenever what Aux builds into an agent prompt changes, so every cached agent prompt is
 * rebuilt at its next load after an update rather than up to 6 hours later. 2: the prompt scans (instructions, skills,
 * memory briefings) and the folder access roots, 579. */
export const PROMPT_FORMAT = 2;

/** A chat's record: the agent stamp its prompt was built under, when, and the prompt's format. */
export type PromptStamps = Record<string, {stamp: string; at: number; format?: number}>;

/** Aux Code's prompt (src/prompts/system.ts `coderOpening`): not the agent's, so the agent's checks never touch it; its only
 * staleness is its format. */
export const CODER_OPENING = 'You are Aux Code, the coding agent of the user\'s Aux browser';
export const isCoderPrompt = (prompt: string): boolean => prompt.startsWith(CODER_OPENING);

/** Whether a frozen prompt is the agent's (3.2): the supplied opener, or "You are …" naming the personal agent. */
export const isAgentPrompt = (prompt: string): boolean => prompt.startsWith(SUPPLIED_OPENER) || (prompt.startsWith('You are ') && prompt.includes(AGENT_MARK));

export const IDENTITY_OPENING = `You are Aux, ${AGENT_MARK}.`;

/** The prompt's format, the record's revision and the two shared context files, hashed: the first 16 hex characters of their sha256. */
export function agentStamp(revision: number, soul: string, agents: string, format = PROMPT_FORMAT): string {
  return createHash('sha256').update(JSON.stringify([format, revision, soul, agents])).digest('hex').slice(0, 16);
}

/** Whether the chat's frozen prompt is the agent's and stale (3.2). */
export function agentPromptStale(prompt: string, {stamp, recorded, now = Date.now()}: {stamp: string; recorded?: {stamp: string; at: number} | undefined; now?: number}): boolean {
  if (!isAgentPrompt(prompt)) return false;
  if (!prompt.startsWith(IDENTITY_OPENING)) return true;
  return !recorded || recorded.stamp !== stamp || now - recorded.at >= STAMP_MAX_AGE_MS;
}

/** The stamps with this chat's recorded now, at most 64, the oldest dropped. */
export function recordStamp(stamps: PromptStamps, chatId: string, stamp: string, now = Date.now(), format = PROMPT_FORMAT): PromptStamps {
  const next = Object.entries({...stamps, [chatId]: {stamp, at: now, format}}).sort(([, a], [, b]) => b.at - a.at).slice(0, STAMPS_KEPT);
  return Object.fromEntries(next);
}

/**
 * The engine's two hooks for an account (3.2, 3.3): `stale(chat)` for the prompt check, and `stored(chat, prompt)` once a
 * rebuilt prompt is stored. `read` gives the agent's revision (the account's merged record); the stamps live in
 * the account's own file, written through a temporary file and a rename inside the write boundary.
 */
export function agentPromptHooks({accountFile, taskRoot, read, write, now = Date.now}: {
  /** `control/u/<a>/agent/agent.json`. */
  accountFile: string;
  /** The account's task folder, where SOUL.md and AGENTS.md are. */
  taskRoot: string;
  read(): {revision?: number};
  /** The write boundary's `sync`. */
  write<T>(work: () => T): T;
  now?: () => number;
}) {
  const texts = new Map<string, {stamp: string; text: string}>();
  const text = (file: string) => {
    const full = path.join(taskRoot, file);
    let stamp = 'missing';
    try {
      const found = statSync(full);
      stamp = `${found.size}:${found.mtimeMs}`;
    } catch {}
    const held = texts.get(full);
    if (held?.stamp === stamp) return held.text;
    let value = '';
    try {
      value = readFileSync(full, 'utf8');
    } catch {}
    texts.set(full, {stamp, text: value});
    return value;
  };
  const record = (): Record<string, unknown> => {
    try {
      const parsed = JSON.parse(readFileSync(accountFile, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };
  const stamps = (): PromptStamps => {
    const value = record().promptStamps;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as PromptStamps : {};
  };
  const current = () => {
    const {revision = 0} = read();
    return {stamp: agentStamp(revision, text('SOUL.md'), text('AGENTS.md'))};
  };
  return {
    snapshot(): {stamp: string} {
      return current();
    },
    stale(chat: {id: string; systemPrompt: string}): boolean {
      // Aux Code's prompt is rebuilt only when it was built under another format (or none is recorded), never by age.
      if (isCoderPrompt(chat.systemPrompt)) return stamps()[chat.id]?.format !== PROMPT_FORMAT;
      return agentPromptStale(chat.systemPrompt, {stamp: current().stamp, recorded: stamps()[chat.id], now: now()});
    },
    /** Records the chat's stamp once its rebuilt prompt is stored and opens with the identity it was built under; a later turn tries again otherwise. */
    stored(chat: {id: string}, prompt: string, built?: {stamp: string}): void {
      const {stamp} = built ?? current();
      if (!isCoderPrompt(prompt) && (!isAgentPrompt(prompt) || !prompt.startsWith(IDENTITY_OPENING))) return;
      write(() => {
        const next = {...record(), promptStamps: recordStamp(stamps(), chat.id, stamp, now())};
        mkdirSync(path.dirname(accountFile), {recursive: true, mode: 0o700});
        const temporary = `${accountFile}.${process.pid}.tmp`;
        writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, {mode: 0o600});
        renameSync(temporary, accountFile);
      });
    },
  };
}
