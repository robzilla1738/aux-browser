import assert from 'node:assert/strict';
import {test} from 'node:test';
import {continueAddress, continueBatches, continueRequestOf, droppedOf, folderFor, isSessionFile, orderedFolders, outcome, primaryLabel, sessionTitle, takeDropped, toolLine, toolOfProvider, withoutContinue, withoutDrop, type Folder, type NativeSession} from './native-sessions.ts';

const session = (key: string, state: NativeSession['state'] = 'none'): NativeSession => ({key, tool: 'claude', nativeId: key, title: '', cwd: '/code/atlas', folderKey: 'atlas', created: 0, lastActive: 0, turns: 1, state});
const folder = (key: string, lastActive: number, projectId?: string): Folder => ({key, path: `/code/${key}`, name: key, worktrees: [`/code/${key}-wt`], counts: {claude: 1}, total: 1, lastActive, ...(projectId ? {projectId} : {})});

test('Continue goes on in the same session, follows a session its tool still holds unless it was set to copy, and Copy instead copies all', () => {
  const chosen = [session('a'), session('b', 'openElsewhere'), session('c', 'running')];
  assert.deepEqual(continueBatches(chosen, 'same', new Map()), [{mode: 'same', keys: ['a']}, {mode: 'follow', keys: ['b', 'c']}]);
  assert.deepEqual(continueBatches(chosen, 'same', new Map([['c', 'copy']])), [{mode: 'same', keys: ['a']}, {mode: 'follow', keys: ['b']}, {mode: 'copy', keys: ['c']}]);
  assert.deepEqual(continueBatches(chosen, 'copy', new Map([['b', 'follow']])), [{mode: 'copy', keys: ['a', 'b', 'c']}]);
});

test('one session continued opens its chat; several, or one on a page without chats, say so with Show; failures are named', () => {
  const chat = (key: string) => ({key, chatId: `chat-${key}`, title: key});
  assert.deepEqual(outcome({chats: [chat('a')], failed: []}), {opens: 'chat-a'});
  assert.deepEqual(outcome({chats: [chat('a')], failed: []}, false).toast?.showsChats, true);
  assert.deepEqual(outcome({chats: [chat('a'), chat('b'), chat('c')], failed: []}).toast, {kind: 'success', title: '3 sessions continued in Aux', showsChats: true});
  assert.deepEqual(outcome({chats: [], failed: [{key: 'a', reason: 'The store moved'}]}).toast, {kind: 'error', title: 'The session couldn’t continue in Aux', description: 'The store moved', showsChats: false});
  assert.equal(outcome({chats: [chat('a')], failed: [{key: 'b', reason: 'x'}]}).toast?.title, '1 of 2 sessions continued in Aux');
});

test('the primary button names what it does, acting on the previewed session when none is chosen', () => {
  assert.deepEqual([0, 1, 3].map(count => primaryLabel(count, 'same')), ['Continue this session', 'Continue 1 session', 'Continue 3 sessions']);
  assert.deepEqual([0, 2].map(count => primaryLabel(count, 'copy')), ['Copy this session', 'Copy 2 sessions']);
});

test('the sheet’s address round-trips, and closing it leaves the page’s own address', () => {
  assert.match(continueAddress(4, {folder: 'atlas', session: 's1'}), /#\/u\/4\/tasks\/\?continue=1&folder=atlas&session=s1$/);
  assert.deepEqual(continueRequestOf('#/u/4/tasks/?continue=1&folder=atlas&tool=codex'), {folder: 'atlas', tool: 'codex'});
  assert.equal(continueRequestOf('#/u/4/tasks/?folder=atlas'), undefined);
  assert.equal(withoutContinue('#/u/4/projects/atlas?tab=chats&continue=1&session=s1'), '/u/4/projects/atlas?tab=chats');
  assert.equal(withoutContinue('/u/4/tasks/?continue=1'), '/u/4/tasks/');
});

const TOKEN = '0F6A1C2B3D4E5F60718293A4B5C6D7E8'; // gitleaks:allow (a made-up drop token in the browser's format, not a secret)

test('a web page’s drop reaches the page as a token only; an address naming files does nothing', () => {
  assert.equal(droppedOf(`#/u/4/tasks/?drop=${TOKEN}`), TOKEN);
  for (const hash of ['#/u/4/tasks/', '#/u/4/tasks/?drop=', `#/u/4/tasks/?drop=${TOKEN.toLowerCase()}`, `#/u/4/tasks/?drop=${TOKEN}0`, '#/u/4/tasks/?drop=%2FUsers%2Fme%2Fa.jsonl'])
    assert.equal(droppedOf(hash), undefined, hash);
  assert.equal(withoutDrop(`#/u/4/tasks/?drop=${TOKEN}`), '/u/4/tasks/');
  assert.equal(withoutDrop(`/u/4/tasks/?view=all&drop=${TOKEN}`), '/u/4/tasks/?view=all');
  // `file=` is no request of any kind: no paths, no sheet beyond what `continue=1` alone asks for, no drop.
  assert.deepEqual(continueRequestOf('#/u/4/tasks/?continue=1&file=%2Ftmp%2Fa.jsonl'), {});
  assert.equal(continueRequestOf('#/u/4/tasks/?file=%2Ftmp%2Fa.jsonl'), undefined);
  assert.equal(droppedOf('#/u/4/tasks/?file=%2Ftmp%2Fa.jsonl'), undefined);
});

test('a drop’s files are taken from the browser once by their token; a spent, unknown or expired token yields none', async () => {
  // The browser's side as the native store keeps it (aux_dropped_session_store.cc): one-time, for a minute.
  let now = 0;
  const kept = new Map([[TOKEN, {paths: ['/Users/me/.claude/projects/-code-atlas/0f6a.jsonl'], at: 0}], ['A'.repeat(32), {paths: ['/tmp/s.json'], at: 0}]]);
  const asked: string[] = [];
  const take = async (token: string) => {
    asked.push(token);
    const drop = kept.get(token);
    kept.delete(token);
    return drop && now - drop.at < 60_000 ? drop.paths : [];
  };
  assert.deepEqual(await takeDropped(take, TOKEN), ['/Users/me/.claude/projects/-code-atlas/0f6a.jsonl']);
  assert.deepEqual(await takeDropped(take, TOKEN), []);
  assert.deepEqual(await takeDropped(take, 'B'.repeat(32)), []);
  now = 60_000;
  assert.deepEqual(await takeDropped(take, 'A'.repeat(32)), []);
  // A malformed token is never sent.
  assert.deepEqual(await takeDropped(take, '/tmp/a.jsonl'), []);
  assert.deepEqual(asked, [TOKEN, TOKEN, 'B'.repeat(32), 'A'.repeat(32)]);
});

test('without the browser’s help, or when it fails or answers oddly, a drop yields no files', async () => {
  assert.deepEqual(await takeDropped(undefined, TOKEN), []);
  assert.deepEqual(await takeDropped(() => Promise.reject(new Error('Aux private capability is unavailable')), TOKEN), []);
  assert.deepEqual(await takeDropped(async () => ({paths: ['/tmp/a.jsonl']}), TOKEN), []);
  assert.deepEqual(await takeDropped(async () => ['/tmp/a.jsonl', 7, 'relative.jsonl', null], TOKEN), ['/tmp/a.jsonl']);
});

test('folders: the Project’s first, then the latest; a request finds one by key, path or worktree', () => {
  const folders = [folder('old', 1), folder('new', 3), folder('atlas', 2, 'p1')];
  assert.deepEqual(orderedFolders(folders, 'p1').map(each => each.key), ['atlas', 'new', 'old']);
  assert.deepEqual(orderedFolders(folders).map(each => each.key), ['new', 'atlas', 'old']);
  assert.equal(folderFor(folders, '/code/old-wt')?.key, 'old');
  assert.equal(folderFor(folders, 'new')?.key, 'new');
});

test('words: a tool’s line, a session’s title, the tool a chat’s provider runs, and which dropped files are sessions', () => {
  assert.equal(toolLine({tool: 'claude', label: 'Claude Code', sessions: 141, folders: 69}), '141 sessions in 69 folders');
  assert.equal(toolLine({tool: 'pi', label: 'Pi', sessions: 1, folders: 1}), '1 session in 1 folder');
  assert.equal(sessionTitle({title: ' ', firstPrompt: 'Fix the test', nativeId: 'n1'}), 'Fix the test');
  assert.equal(sessionTitle({title: '', nativeId: 'n1'}), 'n1');
  assert.deepEqual(['claude-code', 'openai-codex-work', 'opencode-cli', 'meta'].map(toolOfProvider), ['claude', 'codex', 'opencode', undefined]);
  assert.deepEqual(['a.jsonl', 'rollout.jsonl.zst', 'export.JSON', 'notes.md'].map(isSessionFile), [true, true, true, false]);
});
