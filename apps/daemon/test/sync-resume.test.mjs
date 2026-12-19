import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';

const {resumeWithKey} = await import(new URL('../src/sync/resume.ts', import.meta.url).href);

test('the restore waits again first; every phase runs, whichever fails; the card is reconciled once they have all run', async () => {
  const done = [], warned = [];
  let release;
  const slow = new Promise(resolve => (release = resolve));
  const resuming = resumeWithKey({
    restore: () => { done.push('restore'); throw Error('Unsupported first-restore state; preserved without overwrite.'); },
    phases: {
      agent: async () => { done.push('agent'); throw Error('Drive head failed: 503'); },
      chats: () => (done.push('chats'), slow),
      organization: async () => void done.push('organization'),
    },
    reconcile: () => done.push('reconcile'),
    warn: (phase, error) => warned.push([phase, error.message]),
  });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(done, ['restore', 'agent', 'chats', 'organization'], 'nothing waits on the restore or on another phase');
  release();
  await resuming;
  assert.deepEqual(done.at(-1), 'reconcile');
  assert.deepEqual(warned, [['restore', 'Unsupported first-restore state; preserved without overwrite.'], ['agent', 'Drive head failed: 503']]);
});

test('a recovered key resumes sync for its account, after the answer is decided', () => {
  const accounts = readFileSync(new URL('../src/namespaces/accounts.ts', import.meta.url), 'utf8');
  assert.match(accounts, /const recovered = await keys\.recover\(accountId, entropyB64\);\s*void import\('\.\/sync\.ts'\)\.then\(\(\{resumeWithKey\}\) => resumeWithKey\(daemon, bindings, accountId\)\)/);
  const sync = readFileSync(new URL('../src/namespaces/sync.ts', import.meta.url), 'utf8');
  // The agent's pass goes without the back-off its refusals built up.
  assert.match(sync, /resume\(accountId: number\) \{\s*failures\.signal\(key => key === String\(accountId\)\);/);
});
