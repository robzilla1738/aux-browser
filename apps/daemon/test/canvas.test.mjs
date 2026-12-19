// Tests for Interactive Canvas / Artifacts (`tools/canvas.ts`, `namespaces/canvas.ts`, `engine/toolset.ts`).
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const {chatToolset} = await import(new URL('../src/engine/toolset.ts', import.meta.url).href);
const {registerCanvasEventEmitter} = await import(new URL('../src/tools/canvas.ts', import.meta.url).href);

const roots = [];
after(() => roots.forEach(root => rmSync(root, {recursive: true, force: true})));
const temp = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-canvas-'));
  roots.push(root);
  return root;
};

test('toolset exposes canvas_create, canvas_update, canvas_list, canvas_read with version history, surgical edits, diffs, and toolState summary', async () => {
  const root = temp();
  const cwd = path.join(root, 'workspace');
  const accountRoot = path.join(root, 'task', 'u', '0');
  mkdirSync(cwd, {recursive: true});
  mkdirSync(accountRoot, {recursive: true});

  const savedStates = [];
  const emitted = [];
  const toolset = chatToolset(
    {id: 'chat-canvas-1', harnessId: 'coder', cwd, permissionMode: 'read-only'},
    {
      controlHome: path.join(root, 'control'),
      taskHome: path.join(root, 'task'),
      accountId: 0,
      accountRoot,
      saveToolState: changed => savedStates.push(changed),
      onCanvasUpdated: ev => emitted.push(ev),
    },
  );

  for (const name of ['canvas_create', 'canvas_update', 'canvas_list', 'canvas_read']) {
    assert.ok(toolset.names.includes(name), `missing ${name}`);
    // Allowed even in Read-only / Plan mode (session-local visual output, zero nerfs).
    assert.equal(toolset.permit({tool: name, args: {}}).verdict, 'allow');
  }

  const byName = new Map(toolset.tools.map(t => [t.name, t]));
  const created = await byName.get('canvas_create').execute('c1', {
    id: 'pricing-card',
    title: 'Pricing Card',
    kind: 'react',
    content: 'export default function Pricing() {\n  return <div className="p-4 text-sm">$10/mo</div>;\n}\n',
    summary: 'Initial React/Tailwind pricing card',
  });
  assert.equal(created.details.artifact.id, 'pricing-card');
  assert.equal(created.details.artifact.version, 1);
  assert.equal(emitted.at(-1).action, 'created');
  assert.equal(savedStates.at(-1).canvas.latestId, 'pricing-card');

  // Surgical edit update -> v2
  const updated = await byName.get('canvas_update').execute('c2', {
    id: 'pricing-card',
    edits: [{oldText: '$10/mo', newText: '$19/mo'}],
    summary: 'Update price to $19/mo',
  });
  assert.equal(updated.details.artifact.version, 2);
  assert.equal(updated.details.linesAdded, 1);
  assert.equal(updated.details.linesDeleted, 1);
  assert.match(updated.content[0].text, /-\$10\/mo|-\$10|-\$19|[-+].*\$19\/mo/);
  assert.equal(emitted.at(-1).action, 'updated');
  assert.equal(emitted.at(-1).version, 2);

  // Create a second SVG artifact
  await byName.get('canvas_create').execute('c3', {
    title: 'Architecture Diagram',
    kind: 'svg',
    content: '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40"/></svg>',
  });

  const listed = await byName.get('canvas_list').execute('c4', {});
  assert.equal(listed.details.artifacts.length, 2);

  // Read v2 with diff from v1
  const readV2 = await byName.get('canvas_read').execute('c5', {
    id: 'pricing-card',
    diff_from_version: 1,
  });
  assert.match(readV2.content[0].text, /\$19\/mo/);
  assert.equal(readV2.details.diff.fromVersion, 1);
  assert.equal(readV2.details.diff.toVersion, 2);

  // Read historical v1
  const readV1 = await byName.get('canvas_read').execute('c6', {
    id: 'pricing-card',
    version: 1,
  });
  assert.match(readV1.content[0].text, /\$10\/mo/);
  assert.equal(readV1.details.artifact.version, 1);

  // Explicit onCanvasUpdated does NOT double-emit through a registered global bus emitter.
  const globalEmits = [];
  const unregister = registerCanvasEventEmitter(path.join(root, 'task'), ev => globalEmits.push(ev));
  try {
    const beforeDirect = emitted.length;
    await byName.get('canvas_create').execute('c7', {title: 'No Double Emit', kind: 'markdown', content: '# Hi\n'});
    assert.equal(emitted.length, beforeDirect + 1, 'direct onCanvasUpdated received event once');
    assert.equal(globalEmits.length, 0, 'global broadcast skipped when onCanvasUpdated is wired');
  } finally {
    unregister();
  }

  await toolset.dispose();
});

test('canvas.* tRPC procedures serve list, get, versions, diff, update, revert and emit session:canvas-updated', async () => {
  const daemon = await startTestDaemon();
  try {
    const api = await daemon.running.api();
    const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
    const chat = await caller.sessions.create({accountId: 0, title: 'Canvas RPC Test'});

    const busEvents = [];
    const off = daemon.running.daemon.bus.on('session:canvas-updated', ev => busEvents.push(ev.data ?? ev));
    try {
      const empty = await caller.canvas.list({accountId: 0, sessionId: chat.id});
      assert.deepEqual(empty.artifacts, []);

      // Create via user mutation
      const v1 = await caller.canvas.update({
        accountId: 0,
        sessionId: chat.id,
        artifactId: 'demo-html',
        title: 'Landing Page',
        kind: 'html',
        content: '<h1>Hello v1</h1>\n',
        summary: 'First draft',
      });
      assert.equal(v1.id, 'demo-html');
      assert.equal(v1.version, 1);
      assert.equal(v1.author, 'user');

      // Update -> v2
      const v2 = await caller.canvas.update({
        accountId: 0,
        sessionId: chat.id,
        artifactId: 'demo-html',
        content: '<h1>Hello v2</h1>\n<p>Live preview</p>\n',
        summary: 'Add paragraph',
      });
      assert.equal(v2.version, 2);

      // Versions list
      const versions = await caller.canvas.versions({accountId: 0, sessionId: chat.id, artifactId: 'demo-html'});
      assert.equal(versions.currentVersion, 2);
      assert.equal(versions.versions.length, 2);
      assert.equal(versions.versions[0].summary, 'First draft');
      assert.equal(versions.versions[1].summary, 'Add paragraph');

      // Diff v1 -> v2
      const diff = await caller.canvas.diff({
        accountId: 0,
        sessionId: chat.id,
        artifactId: 'demo-html',
        fromVersion: 1,
        toVersion: 2,
      });
      assert.equal(diff.linesAdded, 2);
      assert.equal(diff.linesDeleted, 1);
      assert.match(diff.diff, /\+<p>Live preview<\/p>/);

      // Revert to v1 -> creates v3 with v1 content (non-destructive)
      const v3 = await caller.canvas.revert({
        accountId: 0,
        sessionId: chat.id,
        artifactId: 'demo-html',
        version: 1,
      });
      assert.equal(v3.version, 3);
      assert.equal(v3.content, '<h1>Hello v1</h1>\n');
      assert.equal(v3.summary, 'Reverted to v1');

      // Get historical v2 still intact
      const fetchedV2 = await caller.canvas.get({
        accountId: 0,
        sessionId: chat.id,
        artifactId: 'demo-html',
        version: 2,
      });
      assert.match(fetchedV2.content, /Live preview/);

      // Bus emitted session:canvas-updated for created, updated, reverted
      assert.equal(busEvents.length, 3);
      assert.deepEqual(busEvents.map(e => [e.artifactId, e.version, e.action]), [
        ['demo-html', 1, 'created'],
        ['demo-html', 2, 'updated'],
        ['demo-html', 3, 'reverted'],
      ]);
    } finally {
      off?.();
    }
  } finally {
    await daemon.close();
  }
});
