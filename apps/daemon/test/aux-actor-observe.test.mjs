// Native `AuxActor.observeTarget` daemon readers (S4): verifies debugger-free Context Awareness
// snapshots + focused-field probes with full redaction parity, REPL `readPage` native APC block
// extraction, and graceful `-32601` fallback on older Chromium builds.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {extractBlocksFromApc, observeTargetNative, probeFocusedFieldFromApc, renderCaptureSnapshot} from '../src/browser/aux-actor-observe.ts';
import {CdpError} from '../src/browser/browser-cdp.ts';
import {createReader} from '../src/browse/read-page.ts';
import {BROWSER_BUNDLE_ID, createBrowserCapture} from '../src/context-awareness/capture.ts';
import {REDACTED} from '../src/context-awareness/redaction.ts';

const schema = JSON.parse(readFileSync(new URL('../../../vendor/aux-daemon/computer/apc-schema.json', import.meta.url), 'utf8'));

/** Minimal protobuf encoder driven by apc-schema.json so tests exercise real `decodeApc`. */
function encodeMsg(typeName, value) {
  const fields = schema.messages[typeName] ?? {};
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
    } else if (schema.messages[def.type]) {
      const bytes = encodeMsg(def.type, item);
      parts.push(varint((def.num << 3) | 2), varint(bytes.length), bytes);
    } else if (schema.enums[def.type]) {
      const enumMap = schema.enums[def.type];
      const num = typeof item === 'number' ? item : Number(Object.entries(enumMap).find(([, name]) => name === item)?.[0] ?? 0);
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

const apcBase64 = msg => encodeMsg('AnnotatedPageContent', msg).toString('base64');

const textNode = text => ({content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_TEXT', text_data: {text_content: text}}});

test('observeTargetNative decodes real APC proto and caches unsupported clients on -32601', async () => {
  const encoded = apcBase64({
    main_frame_data: {document_identifier: {serialized_token: 'doc1'}, url: 'https://shop.test/', title: 'Shop'},
    root_node: {
      content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_ROOT'},
      children_nodes: [{content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_HEADING'}, children_nodes: [textNode('Welcome')]}],
    },
  });
  const calls = [];
  const modern = {
    async send(method, params) {
      calls.push([method, params]);
      return {observation: {url: 'https://shop.test/', title: 'Shop', apc: encoded}};
    },
  };
  const result = await observeTargetNative(modern, 'T1');
  assert.ok(result);
  assert.equal(result.observation.title, 'Shop');
  assert.equal(result.apc.main_frame_data.url, 'https://shop.test/');
  assert.deepEqual(calls, [['AuxActor.observeTarget', {targetId: 'T1'}]]);

  let oldCalls = 0;
  const legacy = {
    async send() {
      oldCalls++;
      throw new CdpError(-32601, "'AuxActor.observeTarget' wasn't found");
    },
  };
  assert.equal(await observeTargetNative(legacy, 'T1'), null);
  assert.equal(await observeTargetNative(legacy, 'T1'), null);
  assert.equal(oldCalls, 1, 'unsupported client is cached after first -32601');
});

test('Context Awareness capture & probeField use AuxActor.observeTarget with zero Target.attachToTarget and full redaction parity', async () => {
  const buildApc = ({focusedId = 0} = {}) => apcBase64({
    main_frame_data: {
      document_identifier: {serialized_token: 'main'},
      url: 'https://bank.test/checkout',
      title: 'Checkout',
      frame_interaction_info: focusedId ? {focused_node_id: focusedId} : {},
    },
    page_interaction_info: focusedId ? {focused_node_id: focusedId, focused_frame: {serialized_token: 'main'}} : {},
    root_node: {
      content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_ROOT'},
      children_nodes: [
        {
          content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_CONTAINER', annotated_roles: ['ANNOTATED_ROLE_MAIN']},
          children_nodes: [
            {content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_HEADING'}, children_nodes: [textNode('Checkout')]},
            {content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_CONTAINER', label_for_dom_node_id: 10}, children_nodes: [textNode('Email')]},
            {
              content_attributes: {
                attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL',
                common_ancestor_dom_node_id: 10,
                form_control_data: {form_control_type: 'FORM_CONTROL_TYPE_INPUT_EMAIL', field_value: 'alice@example.com'},
              },
            },
            {
              // Browser already blanked password value via apc_redaction.cc.
              content_attributes: {
                attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL',
                common_ancestor_dom_node_id: 11,
                label: 'Password',
                redaction_decision: 'REDACTION_DECISION_REDACTED_HAS_BEEN_PASSWORD',
                form_control_data: {
                  form_control_type: 'FORM_CONTROL_TYPE_INPUT_PASSWORD',
                  field_value: '',
                  redaction_decision: 'REDACTION_DECISION_REDACTED_HAS_BEEN_PASSWORD',
                },
              },
            },
            {
              // Browser kept credit card readable for Computer Use, so capture mode must redact it.
              content_attributes: {
                attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL',
                common_ancestor_dom_node_id: 12,
                label: 'Card number',
                form_control_data: {
                  form_control_type: 'FORM_CONTROL_TYPE_INPUT_TEXT',
                  field_value: '4111 1111 1111 1111',
                  coarse_autofill_field_type: ['COARSE_AUTOFILL_FIELD_TYPE_CREDIT_CARD'],
                },
              },
            },
            {
              // Plain note field containing a JWT and AWS key: redacted by value-shape rules.
              content_attributes: {
                attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL',
                common_ancestor_dom_node_id: 13,
                label: 'Notes',
                form_control_data: {
                  form_control_type: 'FORM_CONTROL_TYPE_TEXT_AREA',
                  field_value: 'token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig123 key AKIAABCDEFGHIJKLMNOP',
                },
              },
            },
            {
              // OTP redacted by browser.
              content_attributes: {
                attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL',
                common_ancestor_dom_node_id: 14,
                label: '2FA code',
                form_control_data: {
                  form_control_type: 'FORM_CONTROL_TYPE_INPUT_TEXT',
                  field_value: '',
                  redaction_decision: 'REDACTION_DECISION_REDACTED_IS_OTP',
                  coarse_autofill_field_type: ['COARSE_AUTOFILL_FIELD_TYPE_OTP'],
                },
              },
            },
          ],
        },
      ],
    },
  });

  let focusedId = 12;
  let clock = 1_000_000;
  const queue = [], listeners = {events: new Set(), opens: new Set()}, captures = [], events = [], methods = [];
  const timers = {
    set: (callback, ms) => { const entry = {at: clock + ms, callback}; queue.push(entry); return entry; },
    clear: entry => { const i = queue.indexOf(entry); if (i >= 0) queue.splice(i, 1); },
  };
  const advance = async ms => {
    const until = clock + ms;
    for (;;) {
      queue.sort((a, b) => a.at - b.at);
      const next = queue[0];
      if (!next || next.at > until) break;
      queue.shift();
      clock = next.at;
      next.callback();
      await new Promise(resolve => setImmediate(resolve));
    }
    clock = until;
    await new Promise(resolve => setImmediate(resolve));
  };
  let opened = false;
  const cdp = {
    async send(method, params) {
      methods.push(method);
      if (!opened) { opened = true; for (const listener of listeners.opens) listener(); }
      if (method === 'Target.getBrowserContexts') return {browserContextIds: [], defaultBrowserContextId: 'default'};
      if (method === 'AuxActor.observeTarget') {
        return {observation: {url: 'https://bank.test/checkout', title: 'Checkout', apc: buildApc({focusedId})}};
      }
      throw new Error(`Unexpected CDP call ${method} (${JSON.stringify(params)})`);
    },
    onEvent: listener => (listeners.events.add(listener), () => listeners.events.delete(listener)),
    onOpen: listener => (listeners.opens.add(listener), () => listeners.opens.delete(listener)),
    close() {},
  };

  const capture = createBrowserCapture({
    connect: () => cdp, isCurrent: () => true, allowed: () => ({allowed: true}), agentOwned: () => false,
    activeTab: async () => 'tab-1', agentWindowFocused: () => false, logger: {info() {}, warn() {}},
    recordCapture: async entry => (captures.push(entry), {changed: true}),
    recordEvent: async (_accountId, input) => void events.push(input),
    now: () => clock, timers,
  });

  capture.start(0, 1);
  await advance(3100);
  capture.reportNativeAttention({bundleId: BROWSER_BUNDLE_ID, idleSeconds: 1});
  capture.reportTabSignal({targetId: 'tab-1', url: 'https://bank.test/checkout', kind: 'activation', dwelled: false});
  for (const listener of listeners.events) {
    listener({method: 'Target.targetInfoChanged', params: {targetInfo: {targetId: 'tab-1', type: 'page', url: 'https://bank.test/checkout', title: 'Checkout', browserContextId: 'default'}}});
  }
  await advance(2100);

  assert.equal(captures.length, 1);
  const recorded = captures[0];
  assert.equal(recorded.shape, 'aria');
  assert.ok(recorded.content.includes('alice@example.com'), 'ordinary email value kept');
  assert.ok(!recorded.content.includes('4111 1111 1111 1111'), 'credit card number redacted');
  assert.ok(!recorded.content.includes('eyJhbGci'), 'JWT redacted');
  assert.ok(!recorded.content.includes('AKIAABCDEFGHIJKLMNOP'), 'AWS key redacted');
  assert.ok(recorded.content.includes(REDACTED), 'redaction marker emitted');
  assert.equal(recorded.redactions.inspected, 5);
  assert.deepEqual(recorded.redactions.byRule, {
    'input-type:password': 1,
    'autocomplete:cc-number': 1,
    'jwt+aws-access-key': 1,
    'autocomplete:one-time-code': 1,
  });

  // Focused credit card field suppresses typed text without attaching debugger.
  focusedId = 12;
  await capture.reportNativeBrowserSignal({bundleId: BROWSER_BUNDLE_ID, kind: 'keyboard.text_started'});
  await capture.reportNativeBrowserSignal({bundleId: BROWSER_BUNDLE_ID, kind: 'keyboard.text_input', text: '4111', characterCount: 4});
  assert.equal(events.at(-1).content, undefined, 'sensitive card field suppresses typed text');

  // Focused email field allows typed text without attaching debugger.
  focusedId = 10;
  await capture.reportNativeBrowserSignal({bundleId: BROWSER_BUNDLE_ID, kind: 'keyboard.text_started'});
  await capture.reportNativeBrowserSignal({bundleId: BROWSER_BUNDLE_ID, kind: 'keyboard.text_input', text: 'alice@example.com', characterCount: 17});
  assert.equal(events.at(-1).content, 'alice@example.com', 'ordinary email field records typed text');

  assert.ok(!methods.includes('Target.attachToTarget'), `expected zero Target.attachToTarget calls, got: ${methods.join(', ')}`);
  assert.ok(!methods.includes('Runtime.evaluate'), 'expected zero Runtime.evaluate calls');
});

test('probeFocusedFieldFromApc classifies password, OTP, secret label, plain field, and non-editable focus', () => {
  const make = (node, focusedId = 5) => ({
    main_frame_data: {document_identifier: {serialized_token: 'doc'}, frame_interaction_info: {focused_node_id: focusedId}},
    page_interaction_info: {focused_node_id: focusedId, focused_frame: {serialized_token: 'doc'}},
    root_node: {content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_ROOT'}, children_nodes: [node]},
  });
  assert.deepEqual(probeFocusedFieldFromApc(make({
    content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL', common_ancestor_dom_node_id: 5, form_control_data: {form_control_type: 'FORM_CONTROL_TYPE_INPUT_PASSWORD'}},
  })), {sensitive: true});
  assert.deepEqual(probeFocusedFieldFromApc(make({
    content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL', common_ancestor_dom_node_id: 5, label: 'Security CVV', form_control_data: {form_control_type: 'FORM_CONTROL_TYPE_INPUT_TEXT'}},
  })), {sensitive: true});
  assert.deepEqual(probeFocusedFieldFromApc(make({
    content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL', common_ancestor_dom_node_id: 5, label: 'Search docs', form_control_data: {form_control_type: 'FORM_CONTROL_TYPE_INPUT_SEARCH'}},
  })), {sensitive: false});
  assert.equal(probeFocusedFieldFromApc(make({
    content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL', common_ancestor_dom_node_id: 5, label: 'Submit', form_control_data: {form_control_type: 'FORM_CONTROL_TYPE_BUTTON_SUBMIT'}},
  })), null);
});

test('readPage uses native AuxActor.observeTarget without inWorld when no selector is given, and falls back for selectors', async () => {
  const apc = {
    main_frame_data: {document_identifier: {serialized_token: 'doc'}, url: 'https://docs.test/guide', title: 'Guide'},
    root_node: {
      content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_ROOT'},
      children_nodes: [
        {content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_CONTAINER', annotated_roles: ['ANNOTATED_ROLE_NAV']}, children_nodes: [textNode('Top Nav Should Strip')]},
        {
          content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_CONTAINER', annotated_roles: ['ANNOTATED_ROLE_MAIN']},
          children_nodes: [
            {content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_HEADING'}, children_nodes: [{content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_TEXT', text_data: {text_content: 'Getting Started', text_style: {text_size: 'TEXT_SIZE_XL'}}}}]},
            {
              content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_PARAGRAPH'},
              children_nodes: [
                textNode('Read the '),
                {content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_ANCHOR', anchor_data: {url: 'https://docs.test/api'}}, children_nodes: [textNode('API reference')]},
                textNode('.'),
              ],
            },
            {
              content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_TABLE'},
              children_nodes: [
                {
                  content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_TABLE_ROW', table_row_data: {type: 'TABLE_ROW_TYPE_HEADER'}},
                  children_nodes: [
                    {content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_TABLE_CELL'}, children_nodes: [textNode('Name')]},
                    {content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_TABLE_CELL'}, children_nodes: [textNode('Value')]},
                  ],
                },
                {
                  content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_TABLE_ROW', table_row_data: {type: 'TABLE_ROW_TYPE_BODY'}},
                  children_nodes: [
                    {content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_TABLE_CELL'}, children_nodes: [textNode('Mode')]},
                    {content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_TABLE_CELL'}, children_nodes: [textNode('Native')]},
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  };
  let inWorldCalls = 0;
  const page = {
    targetId: 'T-guide',
    url: () => 'https://docs.test/guide',
    async inWorld() {
      inWorldCalls++;
      return {title: 'Guide', url: 'https://docs.test/guide', blocks: [{type: 'para', text: 'Selector fallback'}], cut: false};
    },
  };
  const readPage = createReader({
    currentPage: () => page,
    observeNative: async () => ({observation: {url: 'https://docs.test/guide', title: 'Guide', apc: ''}, apc}),
  });

  const text = await readPage(page, {links: true});
  assert.equal(inWorldCalls, 0, 'native readPage skips isolated-world script injection');
  assert.ok(text.includes('# Getting Started'));
  assert.ok(text.includes('Read the [API reference](/api).'));
  assert.ok(text.includes('| Name | Value |\n| --- | --- |\n| Mode | Native |'));
  assert.ok(!text.includes('Top Nav Should Strip'), 'chrome outside main is stripped');

  const scoped = await readPage(page, {selector: '.note'});
  assert.equal(inWorldCalls, 1, 'selector reads fall back cleanly to isolated world');
  assert.ok(scoped.includes('Selector fallback'));

  // Verify direct renderCaptureSnapshot output too.
  const cap = renderCaptureSnapshot({url: 'https://docs.test/guide', title: 'Guide', apc: ''}, apc);
  assert.ok(cap.tree.includes('- heading "Getting Started"'));
  assert.ok(cap.tree.includes('- link "API reference" [url="https://docs.test/api"]'));
  assert.equal(extractBlocksFromApc({url: 'https://docs.test/guide', title: 'Guide', apc: ''}, apc).blocks.length, 4);

  // A still-loading empty page (`settled: false`) throws the exact same loading error as `extractBlocks`.
  const loadingRead = createReader({
    currentPage: () => page,
    observeNative: async () => ({
      observation: {url: 'https://docs.test/loading', title: 'Loading', settled: false, apc: ''},
      apc: {main_frame_data: {url: 'https://docs.test/loading', title: 'Loading'}, root_node: {content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_ROOT'}, children_nodes: []}},
    }),
  });
  await assert.rejects(loadingRead(page), /The page is not ready to read yet\./);
});

test('renderCaptureSnapshot captures and redacts CONTENT_EDITABLE and non-control editable containers without leaking children', () => {
  const apc = {
    main_frame_data: {document_identifier: {serialized_token: 'main'}, url: 'https://mail.test/compose', title: 'Compose'},
    root_node: {
      content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_ROOT'},
      children_nodes: [
        {
          // FORM_CONTROL_TYPE_CONTENT_EDITABLE keeps its text in child TEXT leaves, not field_value.
          content_attributes: {
            attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL',
            common_ancestor_dom_node_id: 20,
            label: 'Message body',
            form_control_data: {form_control_type: 'FORM_CONTROL_TYPE_CONTENT_EDITABLE', field_value: ''},
          },
          children_nodes: [textNode('Hello team, meeting at 3pm')],
        },
        {
          // CONTENT_EDITABLE with a secret label must redact its child text completely.
          content_attributes: {
            attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL',
            common_ancestor_dom_node_id: 21,
            label: 'Recovery code',
            form_control_data: {form_control_type: 'FORM_CONTROL_TYPE_CONTENT_EDITABLE', field_value: ''},
          },
          children_nodes: [textNode('super-secret-recovery-9999')],
        },
        {
          // Non-form-control editable container (`is_editable: true`, no form_control_data) with a JWT must redact and not leak into name or children.
          content_attributes: {
            attribute_type: 'CONTENT_ATTRIBUTE_CONTAINER',
            common_ancestor_dom_node_id: 22,
            interaction_info: {is_editable: true},
          },
          children_nodes: [textNode('Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.leak999')],
        },
        {
          // Non-form-control editable container with ordinary text is captured as a textbox.
          content_attributes: {
            attribute_type: 'CONTENT_ATTRIBUTE_CONTAINER',
            common_ancestor_dom_node_id: 23,
            label: 'Reply',
            interaction_info: {is_editable: true},
          },
          children_nodes: [textNode('Sounds great!')],
        },
      ],
    },
  };
  const shot = renderCaptureSnapshot({url: 'https://mail.test/compose', title: 'Compose', apc: ''}, apc);
  assert.ok(shot.tree.includes('- textbox "Message body": "Hello team, meeting at 3pm"'), shot.tree);
  assert.ok(shot.tree.includes(`- textbox "Recovery code": "${REDACTED}"`), shot.tree);
  assert.ok(!shot.tree.includes('super-secret-recovery-9999'), 'secret-labeled contenteditable value must not leak');
  assert.ok(shot.tree.includes(`- textbox: "Bearer ${REDACTED}"`), shot.tree);
  assert.ok(!shot.tree.includes('eyJhbGciOiJIUzI1NiJ9'), 'JWT in non-control editable container must not leak in name or children');
  assert.ok(shot.tree.includes('- textbox "Reply": "Sounds great!"'), shot.tree);
  assert.equal(shot.redactions.inspected, 4);
  assert.deepEqual(shot.redactions.byRule, {'field-label:code': 1, jwt: 1});
});

test('observeTargetNative does not permanently blacklist a live client when observation omits apc', async () => {
  const encoded = apcBase64({
    main_frame_data: {document_identifier: {serialized_token: 'doc1'}, url: 'https://shop.test/', title: 'Shop'},
    root_node: {content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_ROOT'}, children_nodes: [textNode('Hello')]},
  });
  let calls = 0;
  const liveClient = {
    async send() {
      calls++;
      if (calls === 1) return {observation: {url: 'https://shop.test/', unchanged: true}};
      return {observation: {url: 'https://shop.test/', title: 'Shop', apc: encoded}};
    },
  };
  assert.equal(await observeTargetNative(liveClient, 'T1'), null, 'transient partial observation returns null');
  const second = await observeTargetNative(liveClient, 'T1');
  assert.ok(second, 'subsequent call still uses native observation without blacklisting the client');
  assert.equal(calls, 2);
});

test('extractBlocksFromApc keeps chrome text when stripping leaves nothing, and readPage falls back from empty or stale about:blank native reads', async () => {
  const chromeOnlyApc = {
    main_frame_data: {document_identifier: {serialized_token: 'doc'}, url: 'https://dash.cloudflare.com/home', title: 'Cloudflare'},
    root_node: {
      content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_ROOT'},
      children_nodes: [
        {
          content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_CONTAINER', annotated_roles: ['ANNOTATED_ROLE_NAV']},
          children_nodes: [textNode('withaux.com · 12,345 requests')],
        },
      ],
    },
  };
  const extracted = extractBlocksFromApc({url: 'https://dash.cloudflare.com/home', title: 'Cloudflare', apc: ''}, chromeOnlyApc);
  assert.equal(extracted.blocks.length, 1);
  assert.match(extracted.blocks[0].text, /withaux\.com · 12,345 requests/);

  // 2) When native observeTarget returns stale about:blank (or empty blocks) on a live URL, readPage falls back to inWorld DOM.
  let inWorldCalls = 0;
  const livePage = {
    targetId: 'T-cf',
    url: () => 'https://dash.cloudflare.com/account/home',
    async inWorld() {
      inWorldCalls++;
      return {
        title: 'Cloudflare Dashboard',
        url: 'https://dash.cloudflare.com/account/home',
        blocks: [{type: 'heading', text: '# withaux.com'}],
        cut: false,
      };
    },
  };
  const emptyBlankApc = {
    main_frame_data: {url: 'about:blank', title: ''},
    root_node: {content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_ROOT'}, children_nodes: []},
  };
  const readPage = createReader({
    currentPage: () => livePage,
    observeNative: async () => ({observation: {url: 'about:blank', title: '', settled: true, apc: ''}, apc: emptyBlankApc}),
  });
  const text = await readPage(livePage);
  assert.equal(inWorldCalls, 1, 'fell back to inWorld when native returned empty about:blank');
  assert.match(text, /Cloudflare Dashboard — https:\/\/dash\.cloudflare\.com\/account\/home/);
  assert.match(text, /# withaux\.com/);

  // 3) If both native and inWorld still see about:blank while a real navigation is in flight, throw a clear loading error.
  const navigatingPage = {
    targetId: 'T-nav',
    pendingUrl: 'https://dash.cloudflare.com/',
    url: () => 'about:blank',
    async inWorld() {
      return {title: '', url: 'about:blank', blocks: [], cut: false};
    },
  };
  const readNavigating = createReader({
    currentPage: () => navigatingPage,
    observeNative: async () => ({observation: {url: 'about:blank', title: '', settled: true, apc: ''}, apc: emptyBlankApc}),
  });
  await assert.rejects(readNavigating(navigatingPage), /still loading and not ready to read yet/);
});

test('renderCaptureSnapshot preserves ARIA checked, mixed, pressed, and selected states from InteractionInfo', () => {
  const apc = {
    main_frame_data: {document_identifier: {serialized_token: 'main'}, url: 'https://app.test/settings', title: 'Settings'},
    root_node: {
      content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_ROOT'},
      children_nodes: [
        {
          content_attributes: {
            attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL',
            common_ancestor_dom_node_id: 1,
            label: 'Notifications',
            aria_role: 'AX_ROLE_SWITCH',
            form_control_data: {form_control_type: 'FORM_CONTROL_TYPE_BUTTON_BUTTON'},
            interaction_info: {aria_checked: 'ARIA_STATE_TRUE'},
          },
        },
        {
          content_attributes: {
            attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL',
            common_ancestor_dom_node_id: 2,
            label: 'Select all',
            aria_role: 'AX_ROLE_CHECKBOX',
            form_control_data: {form_control_type: 'FORM_CONTROL_TYPE_BUTTON_BUTTON'},
            interaction_info: {aria_checked: 'ARIA_STATE_MIXED'},
          },
        },
        {
          content_attributes: {
            attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL',
            common_ancestor_dom_node_id: 3,
            label: 'Bold',
            form_control_data: {form_control_type: 'FORM_CONTROL_TYPE_BUTTON_BUTTON'},
            interaction_info: {aria_pressed: 'ARIA_STATE_TRUE'},
          },
        },
        {
          content_attributes: {
            attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL',
            common_ancestor_dom_node_id: 4,
            label: 'Italic',
            form_control_data: {form_control_type: 'FORM_CONTROL_TYPE_BUTTON_BUTTON'},
            interaction_info: {aria_pressed: 'ARIA_STATE_MIXED'},
          },
        },
        {
          content_attributes: {
            attribute_type: 'CONTENT_ATTRIBUTE_CONTAINER',
            common_ancestor_dom_node_id: 5,
            label: 'General',
            aria_role: 'AX_ROLE_TAB',
            interaction_info: {aria_selected: 'ARIA_STATE_TRUE'},
          },
        },
      ],
    },
  };
  const shot = renderCaptureSnapshot({url: 'https://app.test/settings', title: 'Settings', apc: ''}, apc);
  assert.match(shot.tree, /- button "Notifications" \[checked\]/);
  assert.match(shot.tree, /- button "Select all" \[mixed\]/);
  assert.match(shot.tree, /- button "Bold" \[pressed\]/);
  assert.match(shot.tree, /- button "Italic" \[pressed=mixed\]/);
  assert.match(shot.tree, /- tab "General" \[selected\]/);
});

test('rev 15 reuse is confirmed by a live redacted hash and isolated by target, document, scope, connection and account', async () => {
  const page = document => apcBase64({
    main_frame_data: {document_identifier: {serialized_token: document}},
    root_node: {children_nodes: Array.from({length: 1000}, (_, i) => textNode(`line ${i}`))},
  });
  let apc = page('one'), hash = 'hash-one', title = 'First', event, reopen;
  const requests = [];
  const modern = {
    onOpen(fn) { reopen = fn; },
    onEvent(fn) { event = fn; },
    async send(_, {sinceHash}) {
      requests.push(sinceHash);
      return {observation: {url: 'https://same.example/', title, contentHash: hash, ...(sinceHash === hash ? {unchanged: true} : {apc})}};
    },
  };
  const read = (partition = 'account-1', scope = 'page', target = '1') => observeTargetNative(modern, target, {partition, scope});
  const first = await read();
  title = 'Second';
  const again = await read();
  assert.equal(again.apc, first.apc);
  assert.equal(again.observation.title, title);
  assert.equal(again.observation.apc, apc);
  assert.deepEqual(requests, [undefined, 'hash-one']);
  hash = 'hash-two';
  apc = page('two');
  assert.equal((await read()).apc.main_frame_data.document_identifier.serialized_token, 'two');
  await read('account-2');
  await read('account-2', 'viewport');
  await read('account-2', 'viewport', '2');
  event({method: 'Target.targetDestroyed', params: {targetId: '2'}});
  await read('account-2', 'viewport', '2');
  reopen();
  await read('account-2', 'viewport', '2');
  assert.deepEqual(requests.slice(3), Array(5).fill(undefined));
});

test('a digest miss during an unchanged response requests fresh bytes and older hosts get no hash', async () => {
  const apc = apcBase64({main_frame_data: {document_identifier: {serialized_token: 'one'}}});
  const calls = [];
  const client = {async send(_, args) {
    calls.push(args);
    return {observation: calls.length === 1 ? {apc, contentHash: 'first'} : args.sinceHash ? {unchanged: true, contentHash: 'other'} : {apc}};
  }};
  for (let i = 0; i < 3; i++) assert.ok(await observeTargetNative(client, 'A'));
  assert.deepEqual(calls.map(call => call.sinceHash), [undefined, 'first', undefined, undefined]);
});

test('an unchanged response racing a navigation or another reader cannot resurrect the previous document', async () => {
  const content = token => ({observation: {contentHash: token, apc: apcBase64({main_frame_data: {document_identifier: {serialized_token: token}}})}});
  const pending = Promise.withResolvers();
  const requests = [];
  let event;
  const client = {
    onEvent(fn) { event = fn; },
    async send(_, {sinceHash}) {
      requests.push(sinceHash);
      if (requests.length === 1) return content('old');
      if (requests.length === 2) return pending.promise;
      if (sinceHash === 'new') return {observation: {contentHash: 'new', unchanged: true}};
      return content('new');
    },
  };
  const read = () => observeTargetNative(client, 'page');
  await read();
  const delayed = read();
  event({method: 'Target.targetInfoChanged', params: {targetInfo: {targetId: 'page'}}});
  const after = await read();
  pending.resolve({observation: {contentHash: 'old', unchanged: true}});
  assert.equal((await delayed).apc.main_frame_data.document_identifier.serialized_token, 'new');
  assert.equal((await read()).apc, after.apc);
  assert.deepEqual(requests, [undefined, 'old', undefined, undefined, 'new']);
});


test('navigation during a full observation discards stale bytes even without a cache entry', async () => {
  const page = token => ({observation: {contentHash: token, apc: apcBase64({main_frame_data: {document_identifier: {serialized_token: token}}})}});
  const pending = Promise.withResolvers();
  let event, calls = 0;
  const client = {
    onEvent(fn) { event = fn; },
    async send() { return ++calls === 1 ? pending.promise : page('current'); },
  };
  const delayed = observeTargetNative(client, 'tab');
  event({method: 'Target.targetInfoChanged', params: {targetInfo: {targetId: 'tab'}}});
  pending.resolve(page('previous'));
  assert.equal((await delayed).apc.main_frame_data.document_identifier.serialized_token, 'current');
  assert.equal(calls, 2);
});
