import {existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {unlink} from 'node:fs/promises';
import path from 'node:path';

const SLOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_CHAT_TERMINALS = 8;
// Reserved account-owned shell group, distinct from setup (~) and chat IDs.
export const isTerminalTab = sessionId => sessionId.startsWith('~') && SLOT_ID.test(sessionId.slice(1));

export function terminalSlots({historyFile, refuse}) {
  const file = (accountId, sessionId, slot) => {
    const primary = historyFile(accountId, sessionId);
    return primary && path.join(path.dirname(primary), `${path.basename(primary, '.log')}.${slot}.json`);
  };

  function list(accountId, sessionId) {
    const primary = historyFile(accountId, sessionId);
    if (!primary) return [];
    const parent = path.dirname(primary), prefix = path.basename(primary, '.log') + '.';
    let entries;
    try { entries = readdirSync(parent); }
    catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    return entries.flatMap(entry => {
      const slot = entry.startsWith(prefix) && entry.endsWith('.json') ? entry.slice(prefix.length, -5) : '';
      if (!SLOT_ID.test(slot)) return [];
      try {
        const number = JSON.parse(readFileSync(path.join(parent, entry), 'utf8'))?.number;
        return Number.isSafeInteger(number) && number >= 2 && (number <= MAX_CHAT_TERMINALS || isTerminalTab(sessionId)) ? [{slot, number}] : [];
      } catch (error) {
        if (error.code === 'ENOENT' || error instanceof SyntaxError) return [];
        throw error;
      }
    }).sort((a, b) => a.number - b.number || a.slot.localeCompare(b.slot));
  }

  function remember(accountId, sessionId, slot) {
    const record = file(accountId, sessionId, slot);
    if (!record) throw refuse('PRECONDITION_FAILED', 'The chat’s terminal history is unavailable.');
    if (existsSync(record)) return;
    const used = new Set(list(accountId, sessionId).map(entry => entry.number));
    let number = 2;
    while (used.has(number)) number++;
    if (number > MAX_CHAT_TERMINALS && !isTerminalTab(sessionId)) throw refuse('PRECONDITION_FAILED', 'This chat has eight terminals.');
    mkdirSync(path.dirname(record), {recursive: true, mode: 0o700});
    const temporary = `${record}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({number}), {mode: 0o600});
      renameSync(temporary, record);
    } catch (error) {
      try { unlinkSync(temporary); } catch {}
      throw error;
    }
  }

  async function remove(accountId, sessionId, slot) {
    const record = file(accountId, sessionId, slot);
    if (!record) return;
    await unlink(record).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }

  const has = (accountId, sessionId, slot) => { const record = file(accountId, sessionId, slot); return !!record && existsSync(record); };
  return {list, has, remember, remove};
}
