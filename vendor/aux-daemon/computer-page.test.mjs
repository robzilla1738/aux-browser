// The operator's use of the whole page (not only the visible part): a search of all of it, a control
// outside the view brought into view before it is acted on, and what an act changed outside the view.
// The page here is a list of rows with real positions, behind a bridge that scrolls a control into view before
// it clicks it, as the browser's actor does (or, when told to be strict, refuses a click outside the view).
// Boxes come in device pixels on a display that doubles them, as the real ones do.
import assert from 'node:assert/strict';
import test from 'node:test';
import {createOperator, viewDelta} from './computer/operator.mjs';
import {createComputerTools} from './computer/tools.mjs';

const URL_SHOP = 'https://shop.example/list', VIEW = 700, ROW = 40, SCALE = 2;
/** Schemas as the tools build them, kept as their kind and arguments. */
const T = new Proxy({}, {get: (_, kind) => (...args) => ({kind, args})});
/** A long shop page: a header with the cart count, 200 products each with its button, and a footer link.
 * `lines(state)` gives another page's rows instead (state.names and state.fields are theirs to use). */
function shopPage({strict = false, lines} = {}) {
  const state = {scrollY: 0, cart: 2, status: null, observationId: 0, sent: [], reads: 0, names: [], fields: {}};
  const rows = () => (lines?.(state) ?? [
    {text: `link "Cart (${state.cart})" [d:1]`, ref: 'd:1', role: 'link', name: `Cart (${state.cart})`},
    ...(state.status ? [{text: state.status}] : []),
    ...Array.from({length: 200}, (_, n) => [{text: `Trail runner ${n} $${80 + n}.00`}, {text: `  button "Add to cart" [d:${100 + n}]`, ref: `d:${100 + n}`, role: 'button', name: 'Add to cart'}]).flat(),
    {text: 'link "Next page" [d:9]', ref: 'd:9', role: 'link', name: 'Next page'},
  ]).map((row, index) => ({...row, y: index * ROW}));
  const observation = () => ({observationId: ++state.observationId, url: URL_SHOP, title: 'Shoes', origin: 'https://shop.example', settled: true,
    viewport: {width: 1280, height: VIEW, scrollX: 0, scrollY: state.scrollY, deviceScaleFactor: SCALE}, apc: Buffer.from(JSON.stringify({scrollY: state.scrollY, rows: rows()})).toString('base64'), redactions: []});
  const height = () => rows().length * ROW;
  const bridge = {
    onEvent() {},
    async call(method, params) {
      state.sent.push([method, params.actions?.map(action => `${action.type}${action.target?.ref ? ` ${action.target.ref}` : ''}${action.distance ? ` ${action.direction} ${action.distance}` : ''}`)]);
      if (method === 'observe') state.reads += 1;
      if (method === 'getVersion') return {contract: 'aux.actor.v1', kinds: ['background-tab'], actions: ['click', 'type', 'select', 'scroll', 'navigate', 'back', 'forward', 'wait'], events: []};
      if (method === 'createSurface') return {surface: {surfaceId: 'surface-1', kind: 'background-tab', spaceId: 'main'}};
      if (method === 'observe') return {contract: 'aux.actor.v1', observation: observation()};
      if (method === 'destroySurface') return {destroyed: true};
      if (method !== 'act') throw Object.assign(Error(method), {code: 'unsupported'});
      if (params.observationId !== state.observationId) return {results: params.actions.map(action => ({id: action.id, status: 'failed', dispatched: false, ms: 0, error: {code: 'stale-ref'}})), timing: {}, observation: observation()};
      const results = [];
      for (const action of params.actions) {
        if (action.type === 'scroll') {
          const next = Math.max(0, Math.min(height() - VIEW, state.scrollY + (action.direction === 'down' ? 1 : -1) * action.distance));
          results.push(next === state.scrollY ? {id: action.id, status: 'failed', dispatched: true, ms: 1, error: {code: 'no-effect'}} : {id: action.id, status: 'ok', dispatched: true, ms: 1});
          state.scrollY = next;
        } else if (action.type === 'click') {
          const row = rows().find(each => each.ref === action.target.ref), inView = row && row.y >= state.scrollY && row.y + ROW <= state.scrollY + VIEW;
          if (!row || (!inView && strict)) { results.push({id: action.id, status: 'failed', dispatched: false, ms: 0, error: {code: row ? 'offscreen' : 'stale-ref'}}); break; }
          // The actor brings the control to the middle of the view itself.
          if (!inView) state.scrollY = Math.max(0, Math.min(height() - VIEW, row.y + ROW / 2 - VIEW / 2));
          if (row.name === 'Add to cart') { state.cart += 1; state.status = `Added to cart: Trail runner ${Number(row.ref.slice(2)) - 100}`; }
          results.push({id: action.id, status: 'ok', dispatched: true, ms: 2, readBack: {reachedTarget: true}});
        } else if (action.type === 'type') {
          // The actor replaces the field's text whatever the mode.
          state.fields[action.target.ref] = action.text;
          results.push({id: action.id, status: 'ok', dispatched: true, ms: 2, readBack: {value: action.text}});
        }
      }
      return {contract: 'aux.actor.v1', results, timing: {observeMs: 1}, observation: observation()};
    },
  };
  /** The renderer's shape (render.mjs): the view by default, the whole page with scope "page", rows with their place. */
  const render = (seen, {scope = 'viewport'} = {}) => {
    const {scrollY, rows: all} = JSON.parse(Buffer.from(seen.apc, 'base64').toString('utf8'));
    const placed = all.map(row => ({text: row.text, ...(row.ref && {ref: row.ref}), ...(row.part && {part: row.part}), top: (row.y - scrollY) * SCALE, width: 600 * SCALE, height: ROW * SCALE, seen: row.y >= scrollY && row.y + ROW <= scrollY + VIEW}));
    const shown = placed.filter(row => scope === 'page' || row.seen);
    const targets = new Map(all.filter(row => row.ref && (scope === 'page' || shown.some(each => each.ref === row.ref))).map(row => [row.ref, {found: true, ref: row.ref, role: row.role, name: row.name, ...(row.value !== undefined && {value: row.value}), tag: 'button', isSubmit: false, autofillTypes: [], origin: 'https://shop.example', editable: false, disabled: false, redacted: false}]));
    return {text: [`# ${seen.title}`, seen.url, ...shown.map(row => row.text)].join('\n'), targets, rows: shown, view: {height: VIEW * SCALE}};
  };
  return {state, bridge, render};
}
const opened = async options => {
  const page = shopPage(options), operator = createOperator({bridge: page.bridge, render: page.render});
  const first = await operator.open('chat', {spaceId: 'main', url: URL_SHOP, scope: [URL_SHOP]});
  return {...page, operator, first};
};

test('a search covers the whole page and says where each match is', async () => {
  const {operator, first, state} = await opened();
  assert.ok(!first.observation.text.includes('Trail runner 187'), 'the view shows only the first rows');
  const found = await operator.find('chat', 's1', 'trail runner 187', {context: 0});
  assert.equal(found.matches, 1);
  assert.match(found.text, /^1 line on the page matches "trail runner 187", shown with the lines around it\. Act on a ref shown here directly: it is scrolled into view for you\.\n<page-content trust="untrusted">\nTrail runner 187 \$267\.00 {2}\(about [\d.]+ screens below the view\)\n<\/page-content>$/);
  // By default the lines around a match come too: the button that goes with the name.
  assert.match((await operator.find('chat', 's1', 'trail runner 187')).text, /Trail runner 187 \$267\.00 {2}\(about [\d.]+ screens below the view\)\n {2}button "Add to cart" \[d:287\]\n/);
  const cart = await operator.find('chat', 's1', 'Cart (');
  assert.match(cart.text, /link "Cart \(2\)" \[d:1\] {2}\(in view\)/);
  assert.equal((await operator.find('chat', 's1', 'no such shoe')).text, 'Nothing on the page matches "no such shoe".');
  const many = await operator.find('chat', 's1', 'add to cart', {context: 0});
  assert.match(many.text, /^200 lines on the page match "add to cart"; showing matches 1–100,/);
  assert.equal(many.text.match(/button "Add to cart"/g).length, 100);
  const reads = state.reads, matches = [];
  for (let page = many; page.next !== null;) {
    page = await operator.find('chat', 's1', 'add to cart', {context: 0, offset: page.next, observationId: page.observationId});
    matches.push(...page.text.matchAll(/button "Add to cart" \[d:(\d+)\]/g));
    assert.equal(page.observationId, many.observationId);
  }
  assert.deepEqual(matches.map(([, ref]) => Number(ref)), Array.from({length: 100}, (_, at) => 200 + at));
  assert.equal(state.reads, reads, 'continuation reads use the same observation');
  await operator.observe('chat', 's1');
  await assert.rejects(operator.find('chat', 's1', 'add to cart', {offset: many.next, observationId: many.observationId}), /Start the read again/);
  // A match comes under the line it belongs to, and matches far apart are shown apart.
  assert.match(many.text, /Trail runner 0 \$80\.00\n {2}button "Add to cart" \[d:100\] {2}\(in view\)/);
  assert.match((await operator.find('chat', 's1', 'runner 19', {context: 0})).text, /Trail runner 19 \$99\.00 {2}\([^)]+\)\n…\nTrail runner 190 /);
  await assert.rejects(operator.find('chat', 's1', '  '), /needs some text/);
});

test('a control outside the view is acted on as it is, and what the act changed elsewhere is reported', async () => {
  const {operator, state} = await opened();
  await operator.find('chat', 's1', 'Trail runner 187');
  state.sent.length = 0;
  const done = await operator.act('chat', 's1', [{type: 'click', target: {ref: 'd:287'}}]);
  assert.deepEqual(done.steps.map(step => [step.type, step.status]), [['click', 'ok']]);
  // The click goes as it is: the actor scrolls its control into view, and a scroll sent ahead would only cost
  // the second every action takes.
  assert.deepEqual(state.sent.filter(([method]) => method === 'act').map(([, actions]) => actions), [['click d:287']]);
  assert.equal(state.status, 'Added to cart: Trail runner 187');
  assert.ok(done.observation.text.includes('Trail runner 187 $267.00'), 'the view is where the control is');
  // The message at the top and the cart count are outside the view now: the act still reports them.
  assert.equal(done.elsewhere, '<page-content trust="untrusted">\n- link "Cart (2)" [d:1]\n+ link "Cart (3)" [d:1]\n+ Added to cart: Trail runner 187\n</page-content>');
  assert.equal(done.unchanged, false);
  // Again on a control already in view: no scroll; the view is as it was read, and only the count changed elsewhere.
  state.sent.length = 0;
  const again = await operator.act('chat', 's1', [{type: 'click', target: {ref: 'd:288'}}]);
  assert.deepEqual(state.sent.filter(([method]) => method === 'act').map(([, actions]) => actions[0]), ['click d:288']);
  assert.equal(again.unchanged, true);
  assert.equal(again.elsewhere, '<page-content trust="untrusted">\n- link "Cart (3)" [d:1]\n- Added to cart: Trail runner 187\n+ link "Cart (4)" [d:1]\n+ Added to cart: Trail runner 188\n</page-content>');
  // A scroll changes the view and nothing else.
  const scrolled = await operator.act('chat', 's1', [{type: 'scroll', direction: 'up', distance: 400}]);
  assert.deepEqual([scrolled.unchanged, scrolled.elsewhere], [false, null]);
});

test('an actor that refuses a control outside the view gets it scrolled there once; a read-only chat sends nothing; a ref the page lacks goes to the guard', async () => {
  const {operator, state} = await opened({strict: true});
  // 401 rows of 40 px: the last link is 16,000 px down. The click is refused as offscreen and not sent; the
  // scrolls are in the page's own pixels (half the boxes' on this display), 10,000 at most each; then it goes.
  const far = await operator.act('chat', 's1', [{type: 'click', target: {ref: 'd:9'}}]);
  assert.deepEqual(far.steps.map(step => [step.type, step.status]), [['click', 'ok']]);
  assert.deepEqual(state.sent.filter(([method]) => method === 'act').map(([, actions]) => actions.map(action => action.replace(/ \d+$/, ''))), [['click d:9'], ['scroll down', 'scroll down'], ['click d:9']]);
  assert.ok(state.scrollY > 15000 && state.scrollY < 16100, `scrolled to ${state.scrollY}`);
  // Once is all: a control that still can't be reached is reported, not scrolled for again.
  const again = shopPage({strict: true}), stuck = {...again.bridge, call: async (method, params) => (method === 'act' && params.actions[0].type === 'scroll'
    ? {results: params.actions.map(action => ({id: action.id, status: 'failed', dispatched: true, ms: 1, error: {code: 'no-effect'}})), timing: {}, observation: (await again.bridge.call('observe', params)).observation}
    : again.bridge.call(method, params))};
  const held = createOperator({bridge: stuck, render: again.render});
  await held.open('chat', {spaceId: 'main', url: URL_SHOP, scope: [URL_SHOP]});
  const missed = await held.act('chat', 's1', [{type: 'click', target: {ref: 'd:9'}}]);
  assert.deepEqual([missed.steps[0].status, missed.steps[0].error.code], ['failed', 'offscreen']);
  // Read-only: the click is refused by the guard, and no scroll is sent for it.
  const page = await opened();
  page.state.sent.length = 0;
  const refused = await page.operator.act('chat', 's1', [{type: 'click', target: {ref: 'd:287'}}], {readOnly: true});
  assert.deepEqual([refused.steps[0].status, page.state.sent.filter(([method]) => method === 'act').length], ['refused', 0]);
  // A ref on no part of the page: Aux can't say what it is, so it asks, as before.
  const asked = [];
  const unknown = await page.operator.act('chat', 's1', [{type: 'click', target: {ref: 'd:99999'}}], {asksFirst: true, confirm: async request => { asked.push(request.reason); return false; }});
  assert.deepEqual([unknown.steps[0].status, asked], ['declined', ['Aux could not check what this control is']]);
});

test('the tools: find on browser_observe, the act summary, and only the actions this browser has', async () => {
  const {operator} = await opened();
  await operator.close('chat', 's1');
  const t = {isReadOnlySubagent: () => false, isHeadlessSessionTrigger: trigger => trigger?.type === 'routine'};
  const tools = createComputerTools({typebox: T, tools: t, operator, requestOrigins: () => [URL_SHOP]});
  const context = {accountId: 0, session: {id: 'c1', permissionMode: 'full-access', runtimeConfig: {}}, suspend: async () => ({verdict: 'allow'})};
  const tool = Object.fromEntries(tools(context, ['click', 'type', 'select', 'scroll', 'navigate', 'back', 'forward', 'wait']).map(each => [each.name, each]));
  const types = parameters => JSON.parse(/"type":\{"kind":"Unsafe","args":\[\{"type":"string","enum":(\[[^\]]*\])/.exec(JSON.stringify(parameters))[1]);
  const offered = types(tool.browser_act.parameters);
  assert.ok(offered.includes('scroll') && !offered.includes('key') && !offered.includes('drag'), 'an action the browser lacks is not offered');
  assert.ok(types(Object.fromEntries(tools(context).map(each => [each.name, each])).browser_act.parameters).includes('key'), 'without the list, every action of the contract is');
  const text = result => result.content.map(part => part.text).join('\n');
  const open = await tool.browser_open.execute('t1', {url: URL_SHOP});
  const handle = /Opened (s\d+)\./.exec(text(open))[1];
  const found = await tool.browser_observe.execute('t2', {handle, find: 'Trail runner 150'});
  assert.match(text(found), /^1 line on the page matches "Trail runner 150", shown with the lines around it\./);
  assert.equal(found.details.matches, 1);
  const acted = text(await tool.browser_act.execute('t3', {handle, actions: [{type: 'click', target: 'd:250'}]}));
  assert.match(acted, /^1\. click: applied \(effect unverified\)\nChanged on the page outside the visible part \("\+" new, "-" gone\):\n<page-content trust="untrusted">\n- link "Cart \(2\)" \[d:1\]\n\+ link "Cart \(3\)" \[d:1\]\n\+ Added to cart: Trail runner 150\n<\/page-content>\n<page-content trust="untrusted">\n# Shoes\n/);
  const second = text(await tool.browser_act.execute('t4', {handle, actions: [{type: 'click', target: 'd:251'}]}));
  assert.ok(second.endsWith('</page-content>\nThe visible part of the page is as you last read it, and its refs still work.'), second.slice(-200));
  assert.match(text(await tool.browser_observe.execute('t5', {handle})), /^<page-content trust="untrusted">\n# Shoes\n/, 'a plain observe still reads the view');
  // Opening with find: the matches in place of the view, so the first act still returns the view it lands on.
  const direct = await tool.browser_open.execute('t6', {url: URL_SHOP, find: 'Trail runner 60'});
  assert.match(text(direct), /^Opened s\d+\.\n<page-content trust="untrusted">\n# Shoes\nhttps:\/\/shop\.example\/list\n<\/page-content>\n1 line on the page matches "Trail runner 60", shown with the lines around it\./);
  assert.ok(!text(direct).includes('Trail runner 0 $80.00'), 'the visible part is not sent as well');
  const other = /Opened (s\d+)\./.exec(text(direct))[1];
  assert.match(text(await tool.browser_act.execute('t7', {handle: other, actions: [{type: 'scroll', direction: 'down', distance: 10}]})), /<page-content trust="untrusted">\n# Shoes\n/);
});

test('opening reads the page again when the first read came before it loaded', async () => {
  const page = shopPage(), calls = [];
  let early = 2;
  const slow = {...page.bridge, call: async (method, params) => {
    calls.push(method);
    const reply = await page.bridge.call(method, params);
    // The tab is still blank for the first two reads.
    if (method === 'observe' && early-- > 0) return {...reply, observation: {...reply.observation, url: 'about:blank', title: '', apc: Buffer.from(JSON.stringify({scrollY: 0, rows: []})).toString('base64')}};
    return reply;
  }};
  const operator = createOperator({bridge: slow, render: page.render});
  const opened = await operator.open('chat', {spaceId: 'main', url: URL_SHOP, scope: [URL_SHOP]});
  assert.ok(opened.observation.text.includes('Trail runner 0 $80.00'), 'what comes back is the loaded page');
  assert.equal(calls.filter(method => method === 'observe').length, 3);
});

test('a long line that matches is shown around its match', async () => {
  const page = shopPage(), long = `${'filler words '.repeat(120)}the permit is needed from May${' and more filler'.repeat(120)}`;
  const render = (seen, options) => { const out = page.render(seen, options); out.rows.push({text: long, top: 99999, width: 600, height: 40, seen: false}); return out; };
  const operator = createOperator({bridge: page.bridge, render});
  await operator.open('chat', {spaceId: 'main', url: URL_SHOP, scope: [URL_SHOP]});
  const found = (await operator.find('chat', 's1', 'permit is needed', {context: 0})).text;
  assert.match(found, /\n…[^\n]{450,520}the permit is needed from May[^\n]{450,520}… {2}\(about [\d.]+ screens below the view\)\n/);
});

test('browser_look is negotiated, bound to the observed Space and document, and shows a page with a CAPTCHA frame like any other', async () => {
  const {bridge, render} = shopPage(), call = bridge.call.bind(bridge), body = [];
  let document = 'page-one', changed = false, protectedPage = false, challenge = false;
  bridge.call = async (method, params) => {
    if (method === 'getVersion') return {...await call(method, params), methods: ['observe', 'capture']};
    if (method !== 'capture') return call(method, params);
    body.push(params);
    const {observation} = await call('observe', params);
    // Another document is other bytes.
    if (changed) { document = 'page-two'; observation.apc = Buffer.from(JSON.stringify({...JSON.parse(Buffer.from(observation.apc, 'base64')), document})).toString('base64'); }
    if (protectedPage) observation.redactions = [{reason: 'password'}];
    // At the display's device scale, as the browser captures it.
    const png = Buffer.alloc(24), width = params.width * SCALE, height = params.height * SCALE;
    Buffer.from('89504e470d0a1a0a', 'hex').copy(png);
    png.writeUInt32BE(width, 16);
    png.writeUInt32BE(height, 20);
    return {mime: 'image/png', data: png.toString('base64'), width, height, observation};
  };
  const operator = createOperator({bridge, render: (obs, options) => ({...render(obs, options), document,
    frames: challenge ? ['https://www.google.com/recaptcha/api2/anchor?k=x&size=normal'] : ['https://www.google.com/recaptcha/api2/anchor?k=x&size=invisible']})});
  const context = {session: {id: 'chart'}};
  const get = createComputerTools({typebox: T, tools: {}, operator, requestOrigins: () => [URL_SHOP]});
  assert.ok(!get(context).some(tool => tool.name === 'browser_look'));
  const tool = get(context, undefined, ['capture']).find(tool => tool.name === 'browser_look');
  await operator.open('chat:chart', {spaceId: 'main', url: URL_SHOP, scope: [URL_SHOP]});
  const args = {handle: 's1', region: {x: 10, y: 12, width: 16, height: 18}};
  const image = await tool.execute('call', args);
  assert.equal(image.content[1].type, 'image');
  assert.match(image.content[0].text, /2 pixels per viewport point/);
  // The picture is bound to the reading the model chose the region from, with no read before it (B1).
  assert.deepEqual(body[0], {chat: 'chat:chart', surfaceId: 'surface-1', spaceId: 'main', observationId: 1, ...args.region});
  changed = true;
  const other = await tool.execute('call', args);
  assert.match(other.content[0].text, /document changed/);
  assert.equal(other.content[1]?.type, 'image', 'the page as it is now, said so, in place of a refusal');
  changed = false;
  // A password field is the browser's to mask (or refuse) in the picture: Aux does not go blind on the whole page for it.
  protectedPage = true;
  assert.equal((await tool.execute('call', args)).content[1]?.type, 'image', 'an invisible reCAPTCHA badge and a password field leave the picture');
  challenge = true;
  assert.equal((await tool.execute('call', args)).content[1]?.type, 'image', 'a visible challenge frame no longer withholds the page');
  const foreign = get({session: {id: 'foreign'}}, undefined, ['capture']).find(tool => tool.name === 'browser_look');
  assert.match((await foreign.execute('call', args)).content[0].text, /No open surface/);
});

test('a Full access routine reaches a local site even if its attended chat asks first', async () => {
  const {bridge, render, state} = shopPage();
  const operator = createOperator({bridge, render});
  const asked = [];
  const get = createComputerTools({typebox: T, operator, requestOrigins: () => [], tools: {isReadOnlySubagent: () => false, isHeadlessSessionTrigger: trigger => trigger?.type === 'routine'}});
  const open = trigger => get({session: {id: trigger?.type ?? 'attended', permissionMode: 'full-access', runtimeConfig: {finalConfirm: true}, trigger},
    suspend: async (...args) => (asked.push(args), {verdict: 'deny'})}).find(tool => tool.name === 'browser_open');
  const url = 'http://127.0.0.1:8200/';
  const opened = await open({type: 'routine'}).execute('routine', {url});
  assert.equal(opened.details.handle, 's1', opened.content[0].text);
  assert.equal(asked.length, 0);
  assert.equal((await open().execute('attended', {url})).isError, true);
  assert.equal(asked.length, 1);
  assert.equal(state.sent.filter(([method]) => method === 'createSurface').length, 1);
});

test('explicit browser features expose full-document pictures, and open names the same REPL target', async () => {
  const {bridge, render} = shopPage(), call = bridge.call.bind(bridge);
  const features = ['since', 'captureFullPage', 'middleClick', 'tripleClick'], methods = ['capture', 'clipboard'];
  const targetId = 'chromium-target', body = [];
  bridge.call = async (method, params) => {
    if (method === 'getVersion') return {...await call(method, params), methods, features};
    if (method === 'createSurface') return {surface: {...(await call(method, params)).surface, targetId}};
    if (method !== 'capture') return call(method, params);
    body.push(params);
    const {observation} = await call('observe', params);
    return {mime: 'image/png', data: 'aW1hZ2U=', width: 1280, height: 4000, observation};
  };
  const operator = createOperator({bridge, render});
  const get = createComputerTools({typebox: T, tools: {isReadOnlySubagent: () => false, isHeadlessSessionTrigger: () => false}, operator, requestOrigins: () => [URL_SHOP]});
  const context = {session: {id: 'chapter'}};
  const listed = get(context, undefined, methods, [], features);
  const open = listed.find(tool => tool.name === 'browser_open');
  const look = listed.find(tool => tool.name === 'browser_look');
  assert.ok(look.parameters.args[0].fullPage);
  assert.equal(get(context, undefined, methods).find(tool => tool.name === 'browser_look').parameters.args[0].fullPage, undefined);
  const opened = await open.execute('open', {url: URL_SHOP});
  assert.equal(opened.details.targetId, targetId, opened.content[0].text);
  assert.doesNotMatch(opened.content[0].text, /attachBrowserTab\(/);
  assert.equal(open[Symbol.for('aux.computer.resolveHandle')](opened.details.handle), targetId);
  const result = await look.execute('picture', {handle: opened.details.handle, fullPage: true, scale: 0.5});
  assert.equal(body.length, 1);
  assert.deepEqual({fullPage: body[0].fullPage, scale: body[0].scale}, {fullPage: true, scale: 0.5});
  assert.deepEqual(result.details.region, {x: 0, y: 0, width: 1280, height: 4000});
  assert.match(result.content[0].text, /whole document/);
  assert.equal(result.details.reads[0].target, 'browser:s1:document');
});

test('a verified browser batch can be replayed by name with different inputs', async () => {
  const page = shopPage({lines: state => [{text: `Customer: ${state.fields['d:1'] ?? 'empty'}`, ref: 'd:1', role: 'textbox', name: 'Customer'}]});
  const operator = createOperator({bridge: page.bridge, render: page.render});
  const recorded = [], library = {
    async list(scope) { return recorded.filter(entry => JSON.stringify(entry.scope) === JSON.stringify(scope)); },
    async remember(scope, name, steps) {
      const {playbookTemplate} = await import('./computer/playbooks.mjs');
      const template = playbookTemplate(scope.kind, steps);
      if (!template) return undefined;
      const entry = {scope, id: 'report', name, ...template};
      recorded.push(entry);
      return entry;
    },
  };
  const tools = createComputerTools({typebox: T, operator, playbooks: () => library, requestOrigins: () => [URL_SHOP],
    tools: {isReadOnlySubagent: () => false, isHeadlessSessionTrigger: () => false}});
  const context = {session: {id: 'workflows', permissionMode: 'full-access'}};
  const tool = name => tools(context).find(tool => tool.name === name);
  const opened = await tool('browser_open').execute('first', {url: URL_SHOP});
  const first = await tool('browser_act').execute('record', {handle: opened.details.handle, remember: 'Report', actions: [
    {type: 'type', target: {role: 'textbox', name: 'Customer'}, text: 'Northwind', expect: {textIncludes: 'Northwind'}},
  ]});
  assert.equal(first.isError, undefined, first.content[0].text);
  assert.equal(recorded.length, 1);
  assert.ok(!JSON.stringify(recorded).includes('Northwind'));
  const second = await tool('browser_open').execute('new', {url: URL_SHOP});
  assert.match(second.content[0].text, /"Report" \(id report; inputs: Step 1 text \(string\)\)/);
  const replayed = await tool('browser_act').execute('replay', {handle: second.details.handle, replay: {id: 'report', values: ['Adventure Works']}});
  assert.equal(replayed.isError, undefined, replayed.content[0].text);
  assert.equal(page.state.fields['d:1'], 'Adventure Works');
  const count = page.state.sent.filter(([method]) => method === 'act').length;
  const failure = await tool('browser_act').execute('missing', {handle: second.details.handle, replay: {id: 'other-space', values: []}});
  assert.equal(failure.isError, true);
  assert.equal(page.state.sent.filter(([method]) => method === 'act').length, count);
});

test('a view that changed in a few lines is told as those lines, in place', () => {
  const view = lines => ['# Orders', 'https://shop.example/orders', ...lines].join('\n');
  const before = view(['heading "March"', 'row "ORD-1 Northwind"', '  button "Flag" [d1:7]', 'row "ORD-2 Southwind"', '  button "Flag" [d1:9]', 'link "Next" [d1:20]', ...Array.from({length: 12}, (_, n) => `Line ${n}`)]);
  const after = view(['heading "March"', 'row "ORD-1 Northwind"', '  button "Unflag" [d1:7]', '  Flagged', 'row "ORD-2 Southwind"', '  button "Flag" [d1:9]', 'link "Next" [d1:20]', ...Array.from({length: 12}, (_, n) => `Line ${n}`)]);
  assert.equal(viewDelta(before, after), '  row "ORD-1 Northwind"\n-   button "Flag" [d1:7]\n+   button "Unflag" [d1:7]\n+   Flagged', 'what went, then what came, under the line they follow');
  assert.equal(viewDelta(before, before), null, 'nothing changed is not a change');
  assert.equal(viewDelta(before, view(Array.from({length: 18}, (_, n) => `Other ${n}`))), null, 'a different view reads better whole');
  assert.equal(viewDelta(Array.from({length: 700}, (_, n) => `a${n}`).join('\n'), before), null, 'a very long view is not compared');
  assert.equal(viewDelta('# A\nu\none', '# B\nu\none\n' + Array.from({length: 12}, (_, n) => `Line ${n}`).join('\n')), null, 'most of a short view changing is the whole view');
  // "In stock" reads the same under every product: the change is told under the product it belongs to.
  const shelf = stock => view(Array.from({length: 9}, (_, n) => [`link "Shoe ${n}" [d1:${n}]`, n === 6 ? stock : 'In stock', `  button "Add" [d1:${50 + n}]`]).flat());
  assert.equal(viewDelta(shelf('In stock'), shelf('Sold out')), '  link "Shoe 6" [d1:6]\n- In stock\n+ Sold out');
  const twins = change => view(['In stock', 'In stock', 'In stock', 'In stock', 'In stock', 'In stock', change, ...Array.from({length: 12}, (_, n) => `Line ${n}`)]);
  assert.equal(viewDelta(twins('one left'), twins('none left')), null, 'a change with nothing above it to tell it by is told with the whole view');
});

test('an act returns only the lines of the view that changed, the whole view every few acts and after the chat is compacted', async () => {
  const {operator} = await opened();
  await operator.close('chat', 's1');
  const t = {isReadOnlySubagent: () => false, isHeadlessSessionTrigger: trigger => trigger?.type === 'routine'};
  const tools = createComputerTools({typebox: T, tools: t, operator, requestOrigins: () => [URL_SHOP]});
  const context = {accountId: 0, session: {id: 'c2', permissionMode: 'full-access', runtimeConfig: {}}, suspend: async () => ({verdict: 'allow'})};
  const tool = Object.fromEntries(tools(context).map(each => [each.name, each])), text = result => result.content.map(part => part.text).join('\n');
  const open = await tool.browser_open.execute('1', {url: URL_SHOP}), handle = /Opened (s\d+)\./.exec(text(open))[1];
  assert.deepEqual(open.details.reads, [{target: `browser:${handle}`, kind: 'full'}]);
  const add = (id, n) => tool.browser_act.execute(id, {handle, actions: [{type: 'click', target: `d:${100 + n}`}]});
  const first = await add('2', 0);
  assert.equal(text(first), ['1. click: applied (effect unverified)',
    'The visible part of the page changed only in these lines ("-" gone, "+" new, under the line they follow). The rest is as you last read it, and its refs still work.',
    '<page-content trust="untrusted">', '  https://shop.example/list', '- link "Cart (2)" [d:1]', '+ link "Cart (3)" [d:1]', '+ Added to cart: Trail runner 0',
    '  Trail runner 7 $87.00', '-   button "Add to cart" [d:107]', '</page-content>'].join('\n'));
  assert.deepEqual(first.details.reads, [{target: `browser:${handle}`, kind: 'delta'}]);
  for (let n = 1; n < 6; n++) assert.equal((await add(`d${n}`, n)).details.reads[0].kind, 'delta');
  const whole = await add('8', 6);
  assert.equal(whole.details.reads[0].kind, 'full', 'after six acts of changes the view is told whole again');
  assert.match(text(whole), /<page-content trust="untrusted">\n# Shoes\n/);
  assert.equal((await add('9', 1)).details.reads[0].kind, 'delta');
  operator.forgetSeen('chat:c2');
  assert.equal((await add('10', 0)).details.reads[0].kind, 'full', 'a compacted chat no longer has the view the changes were told against');
  assert.deepEqual((await tool.browser_observe.execute('11', {handle, find: 'Next page'})).details.reads, [{target: `browser:${handle}`, kind: 'find'}]);
});

/** A list that reuses its rows: each checkbox keeps its node and is named for whatever order the row now holds. */
const orders = state => state.names.map((name, index) => ({text: `checkbox "Select ${name}" [d:${index}]`, ref: `d:${index}`, role: 'checkbox', name: `Select ${name}`}));
const acts = state => state.sent.filter(([method]) => method === 'act').map(([, actions]) => actions);

test('a ref whose node became another control goes to the control the model read, or nowhere', async () => {
  const page = shopPage({lines: orders});
  page.state.names = ['ORD-1', 'ORD-2', 'ORD-3'];
  const operator = createOperator({bridge: page.bridge, render: page.render});
  await operator.open('chat', {spaceId: 'main', url: URL_SHOP, scope: [URL_SHOP]});
  // The model read d:0 as ORD-1; the list redraws and ORD-1 is in the last row's node.
  page.state.names = ['ORD-3', 'ORD-2', 'ORD-1'];
  const done = await operator.act('chat', 's1', [{type: 'click', target: {ref: 'd:0'}}]);
  assert.deepEqual([done.steps[0].status, acts(page.state)], ['ok', [['click d:2']]]);
  // ORD-1 leaves the list: the node the model named is another order's, and nothing is clicked.
  page.state.names = ['ORD-3', 'ORD-2', 'ORD-4'];
  const gone = await operator.act('chat', 's1', [{type: 'click', target: {ref: 'd:1'}}, {type: 'click', target: {ref: 'd:2'}}]);
  assert.deepEqual(gone.steps.map(step => [step.status, step.error?.code, step.dispatched]), [['ok', undefined, true], ['failed', 'target-moved', false]]);
  assert.match(gone.steps[1].match, /^<page-content trust="untrusted">\nread as: checkbox · Select ORD-1\nnow: checkbox · Select ORD-4\nnearest: .+\n<\/page-content>$/);
  assert.deepEqual(acts(page.state).slice(1), [['click d:1']], 'the action before it ran; the moved one was never sent');
});

test('a ref is never given to a namesake: one of several of its name, or a control on another document', async () => {
  // Two rows each with a Remove button; the first row goes, and its button's node with it.
  const removes = state => state.names.map(name => ({text: `button "Remove" [d:${name}]`, ref: `d:${name}`, role: 'button', name: 'Remove'}));
  const page = shopPage({lines: removes}), operator = createOperator({bridge: page.bridge, render: page.render});
  page.state.names = [1, 2];
  await operator.open('chat', {spaceId: 'main', url: URL_SHOP, scope: [URL_SHOP]});
  page.state.names = [2];
  const done = await operator.act('chat', 's1', [{type: 'click', target: {ref: 'd:1'}}]);
  assert.deepEqual([done.steps[0].status, done.steps[0].error.code, acts(page.state)], ['failed', 'target-moved', []]);
});

test('a click that changes nothing anywhere on the page is told as that', async () => {
  const {operator} = await opened();
  // The cart link does nothing here.
  const idle = await operator.act('chat', 's1', [{type: 'click', target: {ref: 'd:1'}}]);
  assert.deepEqual([idle.unchanged, idle.nothingChanged], [true, true]);
  // A product far down: the view is as it was read, and the count and message changed outside it.
  const far = await operator.act('chat', 's1', [{type: 'scroll', direction: 'down', distance: 2000}]);
  assert.deepEqual([far.unchanged, far.nothingChanged], [false, false]);
});

test('adding to a field sends its text with the new; a field whose text can\'t be read is not typed into', async () => {
  const fields = state => [{text: 'textbox "Note" [d:1]', ref: 'd:1', role: 'textbox', name: 'Note', value: state.fields['d:1'] ?? 'Leave at the door.'},
    {text: 'textbox "Comment" [d:2]', ref: 'd:2', role: 'textbox', name: 'Comment'}];
  const page = shopPage({lines: fields}), operator = createOperator({bridge: page.bridge, render: page.render});
  await operator.open('chat', {spaceId: 'main', url: URL_SHOP, scope: [URL_SHOP]});
  const done = await operator.act('chat', 's1', [{type: 'type', target: {ref: 'd:1'}, text: ' Ring twice.', mode: 'append'}, {type: 'type', target: {ref: 'd:1'}, text: 'Urgent: ', mode: 'prepend'}]);
  assert.deepEqual(done.steps.map(step => step.status), ['ok', 'ok']);
  assert.equal(page.state.fields['d:1'], 'Urgent: Leave at the door. Ring twice.');
  const unread = await operator.act('chat', 's1', [{type: 'type', target: {ref: 'd:2'}, text: 'more', mode: 'append'}]);
  assert.deepEqual([unread.steps[0].status, unread.steps[0].error.code, unread.steps[0].dispatched, page.state.fields['d:2']], ['failed', 'invalid-action', false, undefined]);
});

test('an expectation reads the whole page, and a read gives its text without refs, a part at a time', async () => {
  const {operator} = await opened();
  const done = await operator.act('chat', 's1', [{type: 'click', target: {ref: 'd:100'}, expect: {textIncludes: 'Trail runner 199 $279.00'}}]);
  assert.equal(done.steps[0].status, 'ok', 'the last product is far below the view');
  const still = await operator.act('chat', 's1', [{type: 'click', target: {ref: 'd:1'}, expect: {textGone: 'Trail runner 199 $279.00'}}]);
  assert.deepEqual([still.steps[0].status, still.steps[0].error.code], ['failed', 'expectation-unmet'], 'text below the view is still on the page');
  const first = await operator.read('chat', 's1');
  assert.match(first.text, /^Lines 1 to 403 of the 403 in the page's text\.\n<page-content trust="untrusted">\nlink "Cart \(3\)"\nAdded to cart: Trail runner 0\nTrail runner 0 \$80\.00\nbutton "Add to cart"\n/);
  assert.ok(!/\[d:\d+\]/.test(first.text), 'no refs');
  const rest = await operator.read('chat', 's1', {offset: 401});
  assert.equal(rest.text, 'Lines 402 to 403 of the 403 in the page\'s text.\n<page-content trust="untrusted">\nbutton "Add to cart"\nlink "Next page"\n</page-content>');
  assert.equal(rest.next, null);
  const article = [{text: 'link "Home" [d:1]', ref: 'd:1', role: 'link', name: 'Home', part: 'chrome'}, {text: 'heading "Tides"', part: 'main'},
    ...Array.from({length: 20}, (_, n) => ({text: `Paragraph ${n}. ${'The tide table. '.repeat(400)}`, part: 'main'})), {text: 'Imprint', part: 'chrome'}];
  const marked = shopPage({lines: () => article}), reader = createOperator({bridge: marked.bridge, render: marked.render});
  await reader.open('chat', {spaceId: 'main', url: URL_SHOP, scope: [URL_SHOP]});
  const top = await reader.read('chat', 's1');
  assert.match(top.text, /^Lines 1 to 9 of the 21 in the page's text \(2 more outside its main content are left out; a find searches those too\)\. Read on with offset 9 and observationId \d+\.\n<page-content trust="untrusted">\nheading "Tides"\nParagraph 0\. /);
  assert.match((await reader.read('chat', 's1', {offset: top.next})).text, /^Lines 10 to 17 of the 21 [^\n]+\n<page-content trust="untrusted">\nParagraph 8\. /);
});

test('the tools read a page\'s text on observe and on open, as a read that replaces nothing', async () => {
  const {operator, state} = await opened();
  await operator.close('chat', 's1');
  const tools = createComputerTools({typebox: T, tools: {isReadOnlySubagent: () => false, isHeadlessSessionTrigger: () => false}, operator, requestOrigins: () => [URL_SHOP]});
  const context = {accountId: 0, session: {id: 'c1', permissionMode: 'full-access', runtimeConfig: {}}, suspend: async () => ({verdict: 'allow'})};
  const tool = Object.fromEntries(tools(context).map(each => [each.name, each])), text = result => result.content.map(part => part.text).join('\n');
  const prior = state.reads;
  const open = await tool.browser_open.execute('t1', {url: URL_SHOP, read: true});
  assert.equal(state.reads, prior + 1, 'open-and-read uses its first observation');
  assert.match(text(open), /^Opened s\d+\.\n<page-content trust="untrusted">\n# Shoes\nhttps:\/\/shop\.example\/list\n<\/page-content>\nLines 1 to 402 of the 402 in the page's text\.\n<page-content trust="untrusted">\nlink "Cart \(2\)"\n/);
  assert.deepEqual(open.details.reads, [{target: `browser:${open.details.handle}`, kind: 'find'}]);
  const tail = await tool.browser_observe.execute('t2', {handle: open.details.handle, read: true, offset: 400});
  assert.match(text(tail), /^Lines 401 to 402 of the 402 in the page's text\.\n/);
  // The text came in place of the view, so the first act returns the view whole.
  assert.match(text(await tool.browser_act.execute('t3', {handle: open.details.handle, actions: [{type: 'click', target: 'd:1'}]})), /<page-content trust="untrusted">\n# Shoes\n/);
  const beforeFind = state.reads;
  const found = await tool.browser_open.execute('t4', {url: URL_SHOP, find: 'add to cart'});
  assert.equal(state.reads, beforeFind + 1, 'open-and-find also uses its first observation');
  assert.equal(found.details.next, 100);
  const second = await tool.browser_observe.execute('t5', {handle: found.details.handle, find: 'add to cart', offset: found.details.next, observationId: found.details.observationId});
  assert.equal(second.details.next, null);
  assert.match(text(second), /showing matches 101–200/);
  assert.equal(state.reads, beforeFind + 1, 'the continued search makes no new observations');
});

test('a control named by part of its name is taken when it is the only one, and a name nothing has lists what there is', async () => {
  const page = shopPage({lines: orders});
  page.state.names = ['ORD-1', 'ORD-22'];
  const operator = createOperator({bridge: page.bridge, render: page.render});
  await operator.open('chat', {spaceId: 'main', url: URL_SHOP, scope: [URL_SHOP]});
  const done = await operator.act('chat', 's1', [{type: 'click', target: {role: 'checkbox', name: 'ORD-22'}}]);
  assert.deepEqual([done.steps[0].status, acts(page.state)], ['ok', [['click d:1']]]);
  assert.equal(done.steps[0].match, '<page-content trust="untrusted">\ncheckbox · Select ORD-22 · d:1 · present\n</page-content>', 'the step says which control it took');
  const several = await operator.act('chat', 's1', [{type: 'click', target: {role: 'checkbox', name: 'ORD'}}]);
  assert.match(several.steps[0].error.detail, /^Several controls match/);
  const none = await operator.act('chat', 's1', [{type: 'click', target: {role: 'checkbox', name: 'Select ORD-9'}}]);
  assert.deepEqual([none.steps[0].error.detail, none.steps[0].match], ['No checkbox of that name is on the page; these are.', '<page-content trust="untrusted">\ncheckbox · Select ORD-1 · d:0\ncheckbox · Select ORD-22 · d:1\n</page-content>']);
  // A wait never passes on a control that only contains the name.
  const waited = await operator.act('chat', 's1', [{type: 'wait', ms: 50, waitFor: {target: {role: 'checkbox', name: 'ORD-22'}, state: 'present'}}]);
  assert.equal(waited.steps[0].status, 'failed');
  assert.equal(acts(page.state).length, 1, 'only the first click was sent');
});

test('a batch resolves each named control from the effect of the previous step', async () => {
  const page = shopPage({lines: state => [
    {ref: 'd:1', role: 'button', name: 'Add to cart', text: 'Add to cart'},
    {ref: state.cart === 2 ? 'd:2' : 'd:3', role: 'button', name: 'Review items', text: 'Review items'},
  ]});
  const operator = createOperator({bridge: page.bridge, render: page.render});
  await operator.open('chat', {spaceId: 'main', url: URL_SHOP, scope: [URL_SHOP]});
  const before = page.state.reads;
  const result = await operator.act('chat', 's1', ['Add to cart', 'Review items', 'Review items']
    .map(name => ({type: 'click', target: {role: 'button', name}})), {trusted: true});
  assert.deepEqual(result.steps.map(step => step.status), ['ok', 'ok', 'ok']);
  assert.deepEqual(acts(page.state), [['click d:1'], ['click d:3'], ['click d:3']]);
  assert.equal(page.state.reads - before, 1);
});
