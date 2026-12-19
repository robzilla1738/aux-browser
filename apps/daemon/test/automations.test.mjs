import assert from 'node:assert/strict';
import {test} from 'node:test';
import {loadBundle} from './helpers.mjs';

const tools = await (await loadBundle()).loadTools();

test('automations: create, list, run to the last, delete, re-arm, and the refusals', async () => {
  const stored = {}, sent = [], pending = new Map();
  let clock = Date.UTC(2026, 10, 13, 15, 0), handles = 0;
  const automations = tools.createAutomations({
    read: (_account, chat) => stored[chat], save: (_account, chat, change) => void (stored[chat] = change(stored[chat] ?? {})),
    deliver: async (_account, chat, run) => void sent.push([chat, run]), now: () => clock,
    timers: {set: (callback, ms) => (pending.set(++handles, {callback, ms}), handles), clear: handle => void pending.delete(handle)},
  });
  const chat = automations.tools(0, 'c1');
  const made = await chat.automation_create('t', {title: '  Check\n  CI  ', prompt: ' Look at the build. ', interval: '30m', max_runs: 2});
  assert.match(made.content[0].text, /^Scheduled "Check CI" \(au-1\) every 30m, 2 runs, starting at \d+:\d\d [AP]M\. End this turn to wait\. The schedule opens a turn on each run\. To cancel it, call automation_delete with ids: \["au-1"\]\.$/);
  assert.deepEqual([made.details.intervalMs, made.details.next, stored.c1.automationCount], [1_800_000, clock + 1_800_000, 1]);
  assert.match((await chat.automation_list()).content[0].text, /^au-1 "Check CI": every 30m, run 0 of 2, next at /);
  // Two runs: the first counted and re-armed, the second the last, which removes it.
  const fire = () => {
    const [handle, {callback}] = [...pending][0];
    pending.delete(handle);
    clock += 1_800_000;
    return callback();
  };
  await fire();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([sent[0][1].kind, sent[0][1].metadata], ['automation_run', {automationIds: ['au-1']}]);
  assert.match(sent[0][1].text, /^Automation au-1 "Check CI" — run 1 \(every 30m, next run at \d+:\d\d [AP]M\)\.\n\nLook at the build\.\n\nYour saved schedule started this turn\. It carries no new user instruction\. When the job is finished, call automation_delete with ids: \["au-1"\]\.$/);
  assert.equal(stored.c1.automations[0].runs, 1);
  await fire();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(sent[1][1].text, /^Automation au-1 "Check CI" — run 2 \(this is its last run; the automation has now ended\)\.\n\nLook at the build\.\n\nYour saved schedule started this turn\. It carries no new user instruction\.$/);
  assert.deepEqual([stored.c1.automations, pending.size], [[], 0]);
  // Ids are never reused; deleting names what went; an unknown id deletes nothing.
  await chat.automation_create('t', {title: 'Two', prompt: 'p', interval: '1 hour'});
  await assert.rejects(chat.automation_delete('t', {ids: ['au-2', 'au-9']}), /^Error: Unknown automation id\(s\): au-9\. Active: au-2\.$/);
  assert.equal((await chat.automation_delete('t', {ids: ['au-2']})).content[0].text, 'Deleted au-2 "Two".');
  assert.equal((await chat.automation_list()).content[0].text, 'No active automations.');
  // The refusals.
  await assert.rejects(chat.automation_create('t', {title: 'x', prompt: 'p', interval: 'soon'}), /Unrecognized interval "soon"/);
  await assert.rejects(chat.automation_create('t', {title: 'x', prompt: 'p', interval: '30s'}), /^Error: Interval must be between 1m and 365d\.$/);
  await assert.rejects(chat.automation_create('t', {title: 'x', prompt: 'p', interval: '366d'}), /^Error: Interval must be between 1m and 365d\.$/);
  await assert.rejects(chat.automation_create('t', {title: 'x', prompt: '  ', interval: '1m'}), /prompt must not be empty/);
  // No cap on how many: twelve run side by side.
  for (let index = 0; index < 12; index++) await chat.automation_create('t', {title: `n${index}`, prompt: 'p', interval: '1d'});
  // An interval past one timer's reach (about 24.8 days) waits in parts: the first wake only waits again, the last runs it.
  pending.clear();
  const yearly = await chat.automation_create('t', {title: 'Yearly', prompt: 'p'.repeat(65_536), interval: '365d'});
  const [[firstHandle, firstWait]] = [...pending];
  assert.equal(firstWait.ms, 2 ** 31 - 1);
  pending.delete(firstHandle);
  clock += firstWait.ms;
  firstWait.callback();
  assert.equal(sent.length, 2, 'not run at the first wake');
  assert.equal([...pending.values()][0].ms, Math.min(2 ** 31 - 1, yearly.details.next - clock));
  await chat.automation_delete('t', {ids: [yearly.details.id]});
  // Bootstrap re-arms what is saved; archiving disarms; the daemon's stop disarms all.
  pending.clear();
  automations.rearm(0, [{id: 'c1', toolState: {coder: stored.c1}}]);
  assert.equal(pending.size, 12);
  automations.stopChat(0, 'c1');
  assert.equal(pending.size, 0);
  automations.stopAll();
  automations.rearm(0, [{id: 'c1', toolState: {coder: stored.c1}}]);
  assert.equal(pending.size, 0, 'nothing arms after the stop');
});

test('runs sit on the automation\'s own grid; a failed delivery puts the count back and the run waits for the next slot already armed', async () => {
  const stored = {}, pending = [];
  let clock = Date.UTC(2026, 10, 13, 12, 0), refuse = true;
  const automations = tools.createAutomations({
    read: (_account, chat) => stored[chat], save: (_account, chat, change) => void (stored[chat] = change(stored[chat] ?? {})), now: () => clock,
    deliver: async () => { if (refuse) { refuse = false; throw new Error('the chat could not take it'); } },
    timers: {set: (callback, ms) => (pending.push({callback, at: clock + ms}), pending.at(-1)), clear: handle => void pending.splice(pending.indexOf(handle), 1)},
  });
  const tool = automations.tools(0, 'c1'), start = clock;
  await tool.automation_create('t', {title: 'Every ten', prompt: 'p', interval: '10m', max_runs: 1});
  assert.deepEqual(pending.map(entry => entry.at), [start + 600_000]);
  // 12:10 fails: the last run's removal and its count are put back, and it is owed at 12:20, its next grid slot.
  const settle = async () => { for (let tick = 0; tick < 5; tick++) await new Promise(resolve => setImmediate(resolve)); };
  clock = start + 600_000;
  pending.shift().callback();
  await settle();
  assert.deepEqual([stored.c1.automations.map(each => [each.id, each.runs]), pending.map(entry => entry.at)], [[['au-1', 0]], [start + 1_200_000]]);
  // 12:20 delivers it, the last run: removed and disarmed.
  clock = start + 1_200_000;
  pending.shift().callback();
  await settle();
  assert.deepEqual([stored.c1.automations, pending.length], [[], 0]);
  assert.equal(tools.nextSlot({createdAt: start, intervalMs: 600_000}, start + 600_000), start + 1_200_000, 'strictly after');
});

test('stopping coding work (startup.md 7): an account forget disarms every chat\'s timers and keeps the saved list; an archive or delete also clears it', async () => {
  const stored = {}, pending = new Map();
  let handles = 0;
  const automations = tools.createAutomations({
    read: (_account, chat) => stored[chat], save: (_account, chat, change) => void (stored[chat] = change(stored[chat] ?? {})),
    deliver: async () => {}, timers: {set: callback => (pending.set(++handles, callback), handles), clear: handle => void pending.delete(handle)},
  });
  await automations.tools(0, 'c1').automation_create('t', {title: 'One', prompt: 'p', interval: '30m'});
  await automations.tools(0, 'c2').automation_create('t', {title: 'Two', prompt: 'p', interval: '30m'});
  await automations.tools(1, 'c3').automation_create('t', {title: 'Three', prompt: 'p', interval: '30m'});
  assert.deepEqual(automations.armedChats(0).sort(), ['c1', 'c2']);
  for (const chat of automations.armedChats(0)) automations.stopChat(0, chat);
  assert.deepEqual([automations.armedChats(0), automations.armedChats(1), pending.size, stored.c1.automations.length], [[], ['c3'], 1, 1]);
  automations.stopChat(1, 'c3', {clearSaved: true});
  assert.deepEqual([pending.size, stored.c3.automations], [0, []]);
});
