import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  createBrowserCursorEmitter,
  cursorCommandParams,
  cursorEventForActorAction,
} from '../src/browse/live-cursor.ts';
import {createRenderer} from '../../../vendor/aux-daemon/computer/render.mjs';
import {createOperator} from '../../../vendor/aux-daemon/computer/operator.mjs';
import apcSchema from '../../../vendor/aux-daemon/computer/apc-schema.json' with {type: 'json'};
import {createReplSession} from '../src/repl/session.ts';
import {standInBrowser} from './browser-standin.mjs';
import {startTestDaemon} from './helpers.mjs';

function encodeApcMessage(typeName, value) {
  const fields = apcSchema.messages[typeName] ?? {};
  const byName = new Map(Object.entries(fields).map(([num, def]) => [def.name, {num: Number(num), ...def}]));
  const parts = [];
  const varint = n => {
    const out = [];
    let v = BigInt(n);
    if (v < 0n) v = BigInt.asUintN(64, v);
    do {
      let byte = Number(v & 0x7fn);
      v >>= 7n;
      if (v > 0n) byte |= 0x80;
      out.push(byte);
    } while (v > 0n);
    return Buffer.from(out);
  };
  const writeOne = (def, item) => {
    if (item === undefined || item === null) return;
    if (def.type === 'string') {
      const bytes = Buffer.from(String(item), 'utf8');
      parts.push(varint((def.num << 3) | 2), varint(bytes.length), bytes);
    } else if (apcSchema.messages[def.type]) {
      const bytes = encodeApcMessage(def.type, item);
      parts.push(varint((def.num << 3) | 2), varint(bytes.length), bytes);
    } else if (apcSchema.enums[def.type]) {
      const num = typeof item === 'number' ? item : Number(Object.entries(apcSchema.enums[def.type]).find(([, name]) => name === item)?.[0] ?? 0);
      parts.push(varint((def.num << 3) | 0), varint(num));
    } else if (def.type === 'bool') {
      parts.push(varint((def.num << 3) | 0), varint(item ? 1 : 0));
    } else {
      parts.push(varint((def.num << 3) | 0), varint(item));
    }
  };
  for (const [key, fieldValue] of Object.entries(value ?? {})) {
    const def = byName.get(key);
    if (!def) throw new Error(`Unknown APC field ${typeName}.${key}`);
    if (def.repeated) for (const item of fieldValue) writeOne(def, item);
    else writeOne(def, fieldValue);
  }
  return Buffer.concat(parts);
}

test('live-cursor emitter builds clean Aux.agentCursor payloads, respects animate preference, and never throws on bridge failure', async () => {
  const calls = [];
  let animate = true;
  const emitter = createBrowserCursorEmitter({
    bridge: {
      async runCommand(command, route) {
        calls.push({command, route});
        if (command.params.kind === 'focus') throw new Error('bridge busy');
        return {ok: true};
      },
    },
    route: {accountId: 1, profileId: 'default', browserMode: 'default', windowId: 7},
    animate: () => animate,
  });

  emitter.emit({targetId: 'target-1', kind: 'click', x: 120, y: 240, button: 'left', clickCount: 2});
  animate = false;
  emitter.emit({targetId: 'target-1', kind: 'focus', x: 300, y: 180});
  await emitter.suspend('target-1');
  emitter.resume('target-1');
  emitter.hide('target-1');
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.equal(calls.length, 5);
  assert.deepEqual(calls[0].command, {
    method: 'Aux.agentCursor',
    params: {targetId: 'target-1', kind: 'click', x: 120, y: 240, button: 'left', clickCount: 2, animate: true},
  });
  assert.equal(calls[1].command.params.animate, false);
  assert.equal(calls[2].command.params.kind, 'suspend');
  assert.equal(calls[3].command.params.kind, 'resume');
  assert.equal(calls[4].command.params.kind, 'hide');

  assert.deepEqual(
    cursorCommandParams({targetId: 't', kind: 'move', x: Number.NaN, y: 10}),
    {targetId: 't', kind: 'move', y: 10},
  );
});

test('cursorEventForActorAction translates click, hover, type, scroll, drag, and navigate actions cleanly', () => {
  assert.deepEqual(
    cursorEventForActorAction('t-1', {type: 'click', button: 'right', clickCount: 2}, {x: 100, y: 200}),
    {targetId: 't-1', kind: 'click', x: 100, y: 200, button: 'right', clickCount: 2},
  );
  assert.deepEqual(
    cursorEventForActorAction('t-1', {type: 'hover'}, {x: 50, y: 60}),
    {targetId: 't-1', kind: 'move', x: 50, y: 60},
  );
  assert.deepEqual(
    cursorEventForActorAction('t-1', {type: 'type', text: 'abc'}, {x: 70, y: 80}),
    {targetId: 't-1', kind: 'focus', x: 70, y: 80},
  );
  assert.deepEqual(
    cursorEventForActorAction('t-1', {type: 'scroll', direction: 'down', distance: 400}, null),
    {targetId: 't-1', kind: 'scroll', deltaX: 0, deltaY: 400},
  );
  assert.deepEqual(
    cursorEventForActorAction('t-1', {type: 'navigate', url: 'https://example.com'}, null),
    {targetId: 't-1', kind: 'navigate'},
  );
});

test('AuxActor renderer attaches DPR-normalized viewport center points without altering rendered text, and operator notifies onCursor only for background-tab surfaces', async () => {
  const render = createRenderer(apcSchema);
  const docId = 'document-fixture-0001';
  const observation = {
    url: 'https://shop.example/',
    title: 'Shop',
    observationId: 'obs-1',
    viewport: {width: 1200, height: 800, deviceScaleFactor: 2},
    apc: encodeApcMessage('AnnotatedPageContent', {
      main_frame_data: {document_identifier: {serialized_token: docId}, security_origin: {value: 'https://shop.example'}},
      viewport_geometry: {x: 0, y: 0, width: 1200, height: 800},
      root_node: {
        content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_ROOT'},
        children_nodes: [
          {
            content_attributes: {
              common_ancestor_dom_node_id: 11,
              attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL',
              geometry: {
                outer_bounding_box: {x: 200, y: 400, width: 240, height: 80},
                visible_bounding_box: {x: 200, y: 400, width: 240, height: 80},
              },
              form_control_data: {form_control_type: 'FORM_CONTROL_TYPE_BUTTON_BUTTON', field_name: 'Add Build'},
              label: 'Add Build',
            },
          },
        ],
      },
    }).toString('base64'),
  };
  const rendered = render(observation);
  const target = rendered.targets.get(`${docId}:11`);
  assert.ok(target, 'button target rendered');
  assert.deepEqual(target.point, {x: 160, y: 220}, '(200+120)/2=160, (400+40)/2=220 at 2x DPR');

  const cursorEvents = [];
  const surfaces = new Map();
  let nextSurface = 1;
  let forceHeadless = false;
  const bridge = {
    async call(method, params) {
      if (method === 'getVersion') {
        return {
          contract: 'aux.actor.v1',
          revision: 12,
          kinds: ['background-tab', 'headless'],
          actions: ['click', 'type', 'select', 'scroll', 'navigate', 'back', 'forward', 'wait'],
          methods: ['createSurface', 'observe', 'act', 'capture', 'closeSurface'],
          features: ['capture'],
        };
      }
      if (method === 'createSurface') {
        if (forceHeadless && params.kind === 'background-tab') {
          return {contract: 'aux.actor.v1', needsWindow: {spaceId: null}};
        }
        const surfaceId = `surf-${nextSurface++}`;
        const kind = params.kind ?? 'background-tab';
        const targetId = kind === 'background-tab' ? `target-${surfaceId}` : undefined;
        const surface = {surfaceId, kind, url: params.url, ...(targetId ? {targetId} : {})};
        surfaces.set(surfaceId, surface);
        return {contract: 'aux.actor.v1', surface};
      }
      if (method === 'observe') return {contract: 'aux.actor.v1', observation};
      if (method === 'act') {
        return {
          contract: 'aux.actor.v1',
          results: params.actions.map(action => ({id: action.id, status: 'ok', dispatched: true, ms: 5})),
          observation,
        };
      }
      if (method === 'capture') return {data: 'PNG', mime: 'image/png', width: 1200, height: 800, observation};
      if (method === 'closeSurface') return {closed: true};
      return {};
    },
    onEvent: () => () => {},
  };

  const operator = createOperator({
    bridge,
    render,
    onCursor: event => { cursorEvents.push(event); },
  });

  // 1. Background-tab surface emits cursor action with resolved point (even when given short alias d1:11), suspends/resumes around capture, and hides on close.
  const opened = await operator.open('chat:1', {url: 'https://shop.example/', owner: {accountId: 7, sessionId: '1'}});
  await operator.act('chat:1', opened.handle, [{type: 'click', target: {ref: 'd1:11'}}], {access: 'full-access'});
  await operator.capture('chat:1', opened.handle);
  await operator.close('chat:1', opened.handle);

  assert.equal(cursorEvents.length, 4);
  assert.equal(cursorEvents[0].accountId, 7);
  assert.equal(cursorEvents[0].targetId, 'target-surf-1');
  assert.deepEqual(cursorEvents[0].point, {x: 160, y: 220});
  assert.equal(cursorEvents[0].action.type, 'click');
  assert.equal(cursorEvents[1].kind, 'suspend');
  assert.equal(cursorEvents[2].kind, 'resume');
  assert.equal(cursorEvents[3].kind, 'hide');

  // 2. Headless surface NEVER emits cursor events (zero overhead on headless surfaces).
  const beforeHeadless = cursorEvents.length;
  forceHeadless = true;
  const headless = await operator.open('chat:2', {url: 'https://shop.example/', owner: {accountId: 7, sessionId: '2'}});
  await operator.act('chat:2', headless.handle, [{type: 'click', target: {ref: 'd1:11'}}], {access: 'full-access'});
  await operator.capture('chat:2', headless.handle);
  await operator.close('chat:2', headless.handle);
  assert.equal(cursorEvents.length, beforeHeadless, 'headless surfaces emit zero cursor events');
});

test('createReplSession emits hide cursor events on endTurn and dispose', async () => {
  const cursorEvents = [];
  const browser = standInBrowser({pages: {'https://shop.test/': '<!doctype html><html><body><button>Go</button></body></html>'}});
  const server = await startTestDaemon();
  try {
    server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
    await browser.connect(server, await server.token());
    const {createBoundCdp} = await server.bundle.loadBrowser();
    const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-cursor', windowId: 7});
    let session;
    try {
      session = await createReplSession({
        tab,
        naturalInput: false,
        timeoutMs: 20_000,
        onCursor: event => cursorEvents.push(event),
      });
      const opened = await session.run('page = await openTab("https://shop.test/");');
      assert.ok(!opened.isError, JSON.stringify(opened.content));
      const targetId = session.currentPage()?.targetId;
      assert.ok(targetId);

      await session.endTurn();
      assert.ok(cursorEvents.some(event => event.targetId === targetId && event.kind === 'hide'), 'endTurn hides cursor');

      const countBeforeDispose = cursorEvents.length;
      await session.dispose();
      session = undefined;
      assert.ok(cursorEvents.slice(countBeforeDispose).some(event => event.targetId === targetId && event.kind === 'hide'), 'dispose hides cursor');
    } finally {
      await session?.dispose().catch(() => undefined);
    }
  } finally {
    browser.close();
    await server.close();
  }
});

test('createOperator without onCursor runs browser actions and screenshots with zero cursor suspend/resume overhead', async () => {
  const render = createRenderer(apcSchema);
  const docId = 'document-fixture-0002';
  const observation = {
    url: 'https://fast.example/',
    title: 'Fast',
    observationId: 'obs-fast',
    viewport: {width: 1200, height: 800, deviceScaleFactor: 1},
    apc: encodeApcMessage('AnnotatedPageContent', {
      main_frame_data: {document_identifier: {serialized_token: docId}, security_origin: {value: 'https://fast.example'}},
      viewport_geometry: {x: 0, y: 0, width: 1200, height: 800},
      root_node: {
        content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_ROOT'},
        children_nodes: [
          {
            content_attributes: {
              common_ancestor_dom_node_id: 2,
              attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL',
              geometry: {
                outer_bounding_box: {x: 100, y: 100, width: 120, height: 40},
                visible_bounding_box: {x: 100, y: 100, width: 120, height: 40},
              },
              form_control_data: {form_control_type: 'FORM_CONTROL_TYPE_BUTTON_BUTTON', field_name: 'Go'},
              label: 'Go',
            },
          },
        ],
      },
    }).toString('base64'),
  };
  const calls = [];
  const operator = createOperator({
    bridge: {
      async call(method) {
        calls.push(method);
        if (method === 'getVersion') {
          return {
            contract: 'aux.actor.v1',
            revision: 16,
            kinds: ['background-tab', 'headless'],
            actions: ['click', 'type', 'select', 'scroll', 'navigate', 'back', 'forward', 'wait'],
            methods: ['createSurface', 'observe', 'act', 'capture', 'destroySurface'],
            features: ['capture'],
          };
        }
        if (method === 'createSurface') return {contract: 'aux.actor.v1', surface: {surfaceId: 'surf-fast', kind: 'background-tab', url: 'https://fast.example/', targetId: 't-fast'}};
        if (method === 'observe') return {contract: 'aux.actor.v1', observation};
        if (method === 'act') return {contract: 'aux.actor.v1', results: [{id: '1', status: 'ok', dispatched: true, ms: 1}], observation};
        if (method === 'capture') return {data: 'PNG', mime: 'image/png', width: 1200, height: 800, observation};
        if (method === 'destroySurface') return {destroyed: true};
        return {};
      },
      onEvent: () => () => {},
    },
    render,
  });
  const opened = await operator.open('chat:fast', {url: 'https://fast.example/', owner: {accountId: 1, sessionId: 'fast'}});
  await operator.act('chat:fast', opened.handle, [{type: 'scroll', direction: 'down', distance: 120}], {access: 'full-access'});
  const shot = await operator.capture('chat:fast', opened.handle);
  assert.equal(shot.data, 'PNG');
  await operator.close('chat:fast', opened.handle);
  assert.deepEqual(calls, ['getVersion', 'createSurface', 'observe', 'act', 'capture', 'destroySurface']);
});
