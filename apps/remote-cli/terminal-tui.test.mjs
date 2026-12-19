// Tests for inline Terminal TUI parity:
// - Custom slash command auto-discovery (.claude/.agents/.opencode/.aux/commands + remote projects.listAgentFiles)
// - Built-in /moa, /swarm, /goal, /resume interactive session switcher
// - Live token/context/cost meter in statusLine()
// - Image & file attachment pasting (bracketed paste path detection, /attach, /detach, multimodal send)
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createTheme} from './terminal/ansi.mjs';
import {formatStatusMeter, runApp} from './terminal/app.mjs';
import {buildUserMessageContent, loadAttachment, parsePastedPaths} from './terminal/attachments.mjs';
import {discoverCustomCommands, expandCommandTemplate} from './terminal/commands.mjs';
import {fakeDaemon, fakeInput, settle, virtualTerminal} from './terminal/fixtures.mjs';

const roots = [];
test.after(() => roots.forEach(root => rmSync(root, {recursive: true, force: true})));
const temp = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-tui-'));
  roots.push(root);
  return root;
};

const open = new Set();
test.afterEach(async () => {
  for (const {input, done} of open) {
    for (let tries = 0; tries < 3 && !(await Promise.race([done.then(() => true), settle(20).then(() => false)])); tries++) input.type('\x03');
  }
  open.clear();
});

async function startTui({session = {}, rows = [], answers = {}, columns = 120} = {}) {
  const baseChat = {
    id: 'c1',
    title: 'TUI',
    cwd: session.cwd ?? '/Users/me/app',
    model: {provider: 'claude-code', modelId: 'opus', thinkingLevel: 'high'},
    permissionMode: 'guard',
    ...session,
  };
  const daemon = fakeDaemon({
    session: baseChat,
    rows,
    answers,
    models: [{provider: 'claude-code', id: 'opus', name: 'Claude Opus', availableThinkingLevels: ['low', 'high']}],
  });
  const output = virtualTerminal({columns, rows: 30});
  const input = fakeInput();
  const done = runApp({transport: daemon.transport, chatId: baseChat.id, input, output, theme: createTheme({depth: 'truecolor', background: '#1c1c1e'})});
  open.add({input, done});
  await settle(80);
  const type = async text => { input.type(text); await settle(80); };
  return {daemon, output, input, done, type, calls: name => daemon.calls.filter(([p]) => p === name).map(([, v]) => v)};
}

test('discoverCustomCommands scans .aux, .claude, .agents, and .opencode commands and expands $ARGUMENTS / $1', () => {
  const root = temp();
  const cwd = path.join(root, 'repo');
  const fakeHome = path.join(root, 'home');
  mkdirSync(path.join(cwd, '.claude', 'commands'), {recursive: true});
  mkdirSync(path.join(cwd, '.agents', 'commands', 'sec'), {recursive: true});
  mkdirSync(path.join(cwd, '.opencode', 'commands'), {recursive: true});
  mkdirSync(path.join(fakeHome, '.config', 'aux', 'commands'), {recursive: true});

  writeFileSync(path.join(cwd, '.claude', 'commands', 'review.md'), `---
description: Review staged diff carefully
argument-hint: <scope>
---
Review $ARGUMENTS for regressions and edge cases.
`, 'utf8');
  writeFileSync(path.join(cwd, '.agents', 'commands', 'sec', 'audit.md'), `---
description: Security audit
---
Audit target $1 with focus $2.
`, 'utf8');
  writeFileSync(path.join(cwd, '.opencode', 'commands', 'ship.md'), '# Ship checklist\nVerify build and changelog.\n', 'utf8');
  writeFileSync(path.join(fakeHome, '.config', 'aux', 'commands', 'notes.md'), 'Summarize notes.\n', 'utf8');

  const commands = discoverCustomCommands(cwd, {homeDir: fakeHome});
  const byName = new Map(commands.map(c => [c.name, c]));
  assert.ok(byName.has('review'));
  assert.equal(byName.get('review').about, 'Review staged diff carefully');
  assert.equal(byName.get('review').args, '<scope>');
  assert.ok(byName.has('sec:audit'));
  assert.ok(byName.has('ship'));
  assert.ok(byName.has('notes'));

  assert.equal(expandCommandTemplate(byName.get('review').template, 'auth module'), 'Review auth module for regressions and edge cases.');
  assert.equal(expandCommandTemplate(byName.get('sec:audit').template, 'api xss'), 'Audit target api with focus xss.');
  assert.equal(expandCommandTemplate(byName.get('ship').template, 'v2.0'), '# Ship checklist\nVerify build and changelog.\n\nv2.0');
});

test('TUI runs custom discovered slash commands plus /moa, /swarm, and /goal', async () => {
  const root = temp();
  const cwd = path.join(root, 'workspace');
  mkdirSync(path.join(cwd, '.claude', 'commands'), {recursive: true});
  writeFileSync(path.join(cwd, '.claude', 'commands', 'quickfix.md'), `---
description: Quick fix
---
Fix this issue immediately: $ARGUMENTS
`, 'utf8');

  const {daemon, output, type, calls} = await startTui({
    session: {cwd},
    answers: {
      'sessions.runMoa': {attribution: {models: [{}, {}], synthesizer: {displayName: 'Opus'}}},
      'swarm.forSession': {swarmId: 'sw-99'},
      'swarm.post': {head: 14, message: {seq: 14}},
      'swarm.get': {swarm: {title: 'Launch', status: 'working'}, members: [{name: 'tools', state: 'working'}]},
      'sessions.goal': {ok: true},
    },
  });

  await type('/quickfix broken cache\r');
  assert.equal(daemon.commands[0].message.content, 'Fix this issue immediately: broken cache');

  await type('/moa compare sqlite vs postgres\r');
  assert.deepEqual(calls('sessions.runMoa'), [{sessionId: 'c1', prompt: 'compare sqlite vs postgres'}]);
  assert.match(output.text(), /MoA complete \(2 models, synthesized by Opus\)/);

  await type('/swarm post @tools status?\r');
  assert.deepEqual(calls('swarm.post'), [{swarmId: 'sw-99', text: '@tools status?'}]);
  assert.match(output.text(), /Posted #14 to swarm sw-99/);

  await type('/goal set ship all tests\r');
  assert.deepEqual(calls('sessions.goal'), [{sessionId: 'c1', action: 'set', objective: 'ship all tests'}]);
  assert.match(output.text(), /Goal started: ship all tests/);
});

test('TUI /resume opens interactive session switcher and switches chat cleanly on Enter', async () => {
  const sessions = [
    {id: 'c1', title: 'TUI', status: 'idle', cwd: '/Users/me/app', updatedAt: Date.now() - 60_000},
    {id: 'c2', title: 'Debug Auth Flow', status: 'running', cwd: '/Users/me/api', updatedAt: Date.now() - 10_000},
    {id: 'c3', title: 'Archived Old Chat', status: 'idle', archivedAt: Date.now() - 1000},
  ];
  const {output, type, calls} = await startTui({
    answers: {
      'sessions.list': sessions,
      'sessions.get': input => sessions.find(s => s.id === input.sessionId) ?? sessions[0],
    },
  });

  await type('/resume\r');
  const pickerScreen = output.text();
  assert.match(pickerScreen, /Resume chat/);
  assert.match(pickerScreen, /Debug Auth Flow/);
  assert.doesNotMatch(pickerScreen, /Archived Old Chat/);

  // Filter to "Debug" and press Enter -> switches to c2!
  await type('Debug');
  await type('\r');
  assert.ok(calls('sessions.get').some(call => call.sessionId === 'c2'), 'switched to selected chat c2');
  assert.match(output.text(), /Debug Auth Flow/);
});

test('TUI statusLine shows live token/context/cost meter from contextUsage and streaming telemetry', async () => {
  assert.equal(
    formatStatusMeter({totalUsed: 42_000, contextWindow: 200_000, costUsd: 0.14}, {tokPerSec: 63.6}),
    '42.0k/200k (21%) · 64 tok/s · $0.14',
  );

  const {daemon, output} = await startTui({
    columns: 140,
    answers: {
      'sessions.contextUsage': {totalUsed: 50_000, contextWindow: 200_000, costUsd: 0.25},
    },
  });
  assert.match(output.text(), /50\.0k\/200k \(25%\) · \$0\.25/);

  daemon.emit({type: 'message_update', assistantMessageEvent: {type: 'text_delta', delta: 'hi'}, telemetry: {tokPerSec: 72}});
  await settle(60);
  assert.match(output.text(), /72 tok\/s/);
});

test('TUI detects pasted image/file paths, renders attachment strip, and sends multimodal content without breaking prose pastes', async () => {
  const root = temp();
  const imgFile = path.join(root, 'Screen Shot.png');
  const txtFile = path.join(root, 'snippet.txt');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
  writeFileSync(imgFile, pngBytes);
  writeFileSync(txtFile, 'const x = 42;\n', 'utf8');

  // Unit checks for pasted path detection + multimodal encoding
  const escaped = imgFile.replace(/ /g, '\\ ');
  assert.deepEqual(parsePastedPaths(escaped), [imgFile]);
  assert.deepEqual(parsePastedPaths('just some normal pasted code\nconst a = 1;'), []);
  const loadedImg = loadAttachment(imgFile);
  assert.equal(loadedImg.kind, 'image');
  assert.equal(loadedImg.mimeType, 'image/png');
  const multimodal = buildUserMessageContent('inspect this', [loadedImg]);
  assert.equal(multimodal[0].type, 'text');
  assert.equal(multimodal[1].type, 'image');
  assert.equal(multimodal[1].data, pngBytes.toString('base64'));

  // End-to-end bracketed paste in TUI!
  const {daemon, output, type} = await startTui({session: {cwd: root}});
  await type(`\x1b[200~${escaped}\x1b[201~`);
  assert.match(output.text(), /Screen Shot\.png/);
  await type('what is in this image?\r');
  const sent = daemon.commands.at(-1).message.content;
  assert.ok(Array.isArray(sent), 'multimodal content array sent');
  assert.equal(sent[0].text, 'what is in this image?');
  assert.equal(sent[1].type, 'image');
  assert.equal(sent[1].mimeType, 'image/png');
  assert.equal(sent[1].data, pngBytes.toString('base64'));

  // Normal pasted prose still inserts as text!
  await type('\x1b[200~plain prose paste\x1b[201~\r');
  assert.equal(daemon.commands.at(-1).message.content, 'plain prose paste');
});
