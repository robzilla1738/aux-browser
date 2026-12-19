import assert from 'node:assert/strict';
import {Session} from 'node:inspector/promises';
import {test} from 'node:test';
import {parseHTML} from 'linkedom';
import {agentCall, askFirstClient, auxScript, CARD_TITLE, FACTS_FUNCTION, NO_TASK, pageAct} from '../src/agent/ask-first/client.ts';
import {DID_NOT_CONFIRM, PAGE_CHANGED, READ_ONLY, READ_ONLY_SCRIPT, REASONS} from '../src/agent/ask-first/rules.ts';
import {askFirstContext} from '../src/agent/ask-first/chat.ts';

const SAVE = {tag: 'button', type: 'submit', inForm: false, editable: false, formHasPassword: false, formHasPayment: false, label: 'Send'};
const LINK = {tag: 'a', inForm: false, editable: false, formHasPassword: false, formHasPayment: false, label: 'Docs'};

/** A client whose page answers each facts read from `reads` in turn. */
function fakeClient(reads) {
  const sent = [];
  return {sent, async send(method, params = {}, sessionId) {
    if ((method === 'Runtime.evaluate' && params.expression?.includes('auxControlFacts')) || (method === 'Runtime.callFunctionOn' && params.functionDeclaration?.includes('auxControlFacts')))
      return {result: {value: reads.shift() ?? null}};
    sent.push([method, params.type ?? params.key ?? '', sessionId]);
    if (method === 'Page.captureScreenshot') return {data: Buffer.from('png').toString('base64')};
    if (method === 'Page.createIsolatedWorld') return {executionContextId: 9};
    return {};
  }};
}
const context = (overrides = {}) => {
  const cards = [], answers = overrides.answers ?? [];
  return {cards, active: () => true, readOnly: () => false, step: () => ({stepId: 'step1', toolCallId: 'call1'}), ownScript: source => source === 'document.title',
    ask: async card => (cards.push(card), answers.shift() ?? {confirmed: true}), saveScreenshot: async id => `/chat/artifacts/.confirm/confirm-${id.slice(-12)}.png`,
    host: async () => 'notes.test', ...overrides};
};
const pressAt = {type: 'mousePressed', button: 'left', x: 10, y: 10, clickCount: 1};

test('a Send button outside a form waits for its card; the card names the reason and the site, with the page\'s screenshot', async () => {
  const client = fakeClient([SAVE, SAVE]), ctx = context(), wrapped = askFirstClient(client, ctx);
  await wrapped.send('Input.dispatchMouseEvent', pressAt, 's1');
  assert.equal(ctx.cards.length, 1);
  const [card] = ctx.cards;
  assert.match(card.id, /^call1_confirm_[0-9a-f]{32}$/);
  assert.deepEqual([card.title, card.message, card.artifact.alt], [CARD_TITLE, 'This presses “Send”. notes.test', 'The page Aux is about to act on']);
  assert.equal(card.artifact.path, `/chat/artifacts/.confirm/confirm-${card.id.slice(-12)}.png`);
  assert.deepEqual(client.sent.map(([method]) => method), ['Page.captureScreenshot', 'Input.dispatchMouseEvent'], 'the screenshot before, then the press');
});

test('with Ask first off nothing asks; an ordinary click and a read never ask; Aux\'s own reads are not looked at', async () => {
  const off = fakeClient([SAVE]), quiet = context({active: () => false});
  await askFirstClient(off, quiet).send('Input.dispatchMouseEvent', pressAt, 's1');
  assert.equal(quiet.cards.length, 0);
  const on = fakeClient([LINK]), ctx = context(), wrapped = askFirstClient(on, ctx);
  await wrapped.send('Input.dispatchMouseEvent', pressAt, 's1');
  await wrapped.send('Runtime.evaluate', {expression: 'document.title'}, 's1');
  await wrapped.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x: 1, y: 1}, 's1');
  assert.equal(ctx.cards.length, 0);
});

test('one Cancel covers the gesture: the retry is refused with no second card; a confirmation carries to the same control in the call', async () => {
  const client = fakeClient([SAVE, SAVE, SAVE, SAVE]), ctx = context({answers: [{confirmed: false}]}), wrapped = askFirstClient(client, ctx);
  await assert.rejects(wrapped.send('Input.dispatchMouseEvent', pressAt, 's1'), {message: DID_NOT_CONFIRM});
  await assert.rejects(wrapped.send('Input.dispatchMouseEvent', pressAt, 's1'), {message: DID_NOT_CONFIRM});
  assert.equal(ctx.cards.length, 1);
  let clock = 0;
  const yes = context(), confirmed = askFirstClient(fakeClient([SAVE, SAVE, SAVE]), yes, () => clock);
  await confirmed.send('Input.dispatchMouseEvent', pressAt, 's1');
  await confirmed.send('Input.dispatchKeyEvent', {type: 'keyDown', key: ' '}, 's1');
  assert.equal(yes.cards.length, 1, 'the same control reached again within a second');
  const told = context({answers: [{confirmed: false, instruction: 'Save it as a draft instead.'}]});
  await assert.rejects(askFirstClient(fakeClient([SAVE]), told).send('Input.dispatchMouseEvent', pressAt, 's1'), {message: 'The user did not confirm. Follow this instruction instead: Save it as a draft instead.'});
});

test('a press whose page changed while the card waited does not happen; with no task there is no one to ask', async () => {
  const client = fakeClient([SAVE, {...SAVE, label: 'Delete account'}]), wrapped = askFirstClient(client, context());
  await assert.rejects(wrapped.send('Input.dispatchMouseEvent', pressAt, 's1'), {message: PAGE_CHANGED});
  assert.ok(!client.sent.some(([method, type]) => method === 'Input.dispatchMouseEvent' && type === 'mousePressed'), 'the press was not sent');
  await assert.rejects(askFirstClient(fakeClient([SAVE]), context({ask: undefined})).send('Input.dispatchMouseEvent', pressAt, 's1'), {message: NO_TASK});
});

test('expired steps cannot present a late card or dispatch a press even if a delayed answer confirms it', async () => {
  for (const phase of ['screenshot', 'answer']) {
    const owner = new AbortController(), client = fakeClient([SAVE, SAVE]);
    let cards = 0;
    const ctx = context({step: () => ({stepId: 'step1', toolCallId: 'call1', signal: owner.signal}),
      saveScreenshot: async () => {
        if (phase === 'screenshot') owner.abort(Error('expired step'));
        return '/test/confirmation.png';
      },
      ask: async (_card, signal) => {
        cards++;
        assert.equal(signal, owner.signal);
        owner.abort(Error('expired step'));
        return {confirmed: true};
      }});
    await assert.rejects(askFirstClient(client, ctx).send('Input.dispatchMouseEvent', pressAt, 's1'), /expired step/);
    assert.equal(cards, phase === 'screenshot' ? 0 : 1);
    assert.ok(!client.sent.some(([method]) => method === 'Input.dispatchMouseEvent'));
  }
});

test('one of Aux\'s page functions that acts is judged as its act, by the facts it reads; its own script and its isolated worlds are not looked at', async () => {
  const client = fakeClient([]), ctx = context(), wrapped = askFirstClient(client, ctx);
  let reads = 0;
  const facts = async () => (reads++, SAVE);
  await wrapped.send('Runtime.evaluate', pageAct({expression: 'activate()', contextId: 7}, {kind: 'press', facts}), 's1');
  assert.equal(ctx.cards[0].message, 'This presses “Send”. notes.test');
  assert.equal(reads, 2, 'read for the card, and again after Confirm');
  await wrapped.send('Runtime.evaluate', pageAct({expression: 'setValue()', contextId: 7}, {kind: 'input'}), 's1');
  await wrapped.send('Runtime.evaluate', pageAct({expression: 'dispatch("submit")'}, {kind: 'submit', facts: async () => ({...SAVE, tag: 'form', inForm: true, formMethod: 'get'})}), 's1');
  await wrapped.send('Runtime.callFunctionOn', auxScript({objectId: 'o1', functionDeclaration: 'function () { return this.isConnected; }'}), 's1');
  await wrapped.send('Page.createIsolatedWorld', {frameId: 'F1', worldName: 'aux-page-script'}, 's1');
  await wrapped.send('Runtime.evaluate', {expression: 'snapshot()', contextId: 9}, 's1');
  assert.equal(ctx.cards.length, 1, 'filling in, a search form, Aux\'s own call and its own world ask nothing');
  // The same context number on another session is not that world, and a world Aux did not name is not its own.
  await wrapped.send('Runtime.evaluate', {expression: 'document.title.length', contextId: 9}, 's2');
  await wrapped.send('Page.createIsolatedWorld', {frameId: 'F1', worldName: 'someone-else'}, 's1');
  assert.deepEqual(ctx.cards.slice(1).map(card => card.message), [`${REASONS.script} notes.test`]);
});

test('a Read only chat\'s click and typed submit are refused, with Ask first off too; it still reads, moves the pointer and scrolls', async () => {
  const client = fakeClient([SAVE]), ctx = context({active: () => false, readOnly: () => true}), wrapped = askFirstClient(client, ctx);
  await assert.rejects(wrapped.send('Input.dispatchMouseEvent', pressAt, 's1'), {message: READ_ONLY});
  await assert.rejects(wrapped.send('Input.dispatchMouseEvent', {...pressAt, button: 'right'}, 's1'), {message: READ_ONLY});
  await assert.rejects(wrapped.send('Input.dispatchMouseEvent', {...pressAt, type: 'mouseReleased'}, 's1'), {message: READ_ONLY});
  await assert.rejects(wrapped.send('Input.insertText', {text: 'gardener@example.com'}, 's1'), {message: READ_ONLY});
  for (const key of ['Enter', 'a', 'Tab']) await assert.rejects(wrapped.send('Input.dispatchKeyEvent', {type: 'keyDown', key}, 's1'), {message: READ_ONLY});
  await assert.rejects(wrapped.send('Input.dispatchKeyEvent', {type: 'keyUp', key: 'Enter'}, 's1'), {message: READ_ONLY});
  for (const act of [{kind: 'press'}, {kind: 'submit'}, {kind: 'key', key: 'Enter'}, {kind: 'input'}])
    await assert.rejects(wrapped.send('Runtime.evaluate', pageAct({expression: 'act()', contextId: 7}, act), 's1'), {message: READ_ONLY});
  // Script with no mark is the agent's as it is: a page tool called for it, a script installed.
  await assert.rejects(wrapped.send('Runtime.callFunctionOn', {objectId: 'o1', functionDeclaration: 'function () { return this.title; }'}, 's1'), {message: READ_ONLY_SCRIPT});
  assert.deepEqual(client.sent, [], 'nothing reached the page');
  await wrapped.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x: 1, y: 1}, 's1');
  await wrapped.send('Input.dispatchMouseEvent', {type: 'mouseWheel', x: 0, y: 0, deltaX: 0, deltaY: 400}, 's1');
  await wrapped.send('Page.navigate', {url: 'https://notes.test/'}, 's1');
  await wrapped.send('Runtime.evaluate', auxScript({expression: 'document.title'}), 's1');
  await wrapped.send('Page.captureScreenshot', {format: 'png'}, 's1');
  assert.deepEqual(client.sent.map(([method]) => method), ['Input.dispatchMouseEvent', 'Input.dispatchMouseEvent', 'Page.navigate', 'Runtime.evaluate', 'Page.captureScreenshot']);
  assert.equal(ctx.cards.length, 0, 'Read only asks nothing');
});

// The page here is this process, and the engine is the real one: V8's side-effect check, as the browser runs it.
const engine = new Session();
engine.connect();
globalThis.shop = {title: 'Checkout', rows: [{name: 'Trowel', price: 12}, {name: 'Twine', price: 3}], pay: {presses: 0, click() { return ++this.presses; }}};
const page = () => {
  const sent = [];
  return {sent, async send(method, params = {}) {
    sent.push([method, params]);
    return method === 'Page.captureScreenshot' ? {data: Buffer.from('png').toString('base64')} : engine.post(method, params);
  }};
};
const evaluate = (wrapped, source, arg) => wrapped.send('Runtime.evaluate', agentCall({expression: `(${source})(${arg === undefined ? '' : JSON.stringify(arg)})`, returnByValue: true, awaitPromise: true}), 's1');
const settled = () => new Promise(resolve => setTimeout(resolve, 5));

test('agent script that only reads runs once and asks nothing; what it returns or throws is its own', async () => {
  const client = page(), ctx = context(), wrapped = askFirstClient(client, ctx);
  assert.deepEqual(await evaluate(wrapped, '() => shop.rows.filter(row => row.price > 5).map(row => row.name)'), {result: {value: ['Trowel']}});
  assert.deepEqual(await evaluate(wrapped, 'least => ({title: shop.title, cheap: [...new Set(shop.rows.map(row => row.price))].filter(price => price < least).length})', 5), {result: {value: {title: 'Checkout', cheap: 1}}});
  assert.deepEqual(await evaluate(wrapped, '() => undefined'), {result: {value: undefined}});
  assert.equal((await evaluate(wrapped, '() => shop.missing.name')).exceptionDetails.exception.description, 'TypeError: Cannot read properties of undefined (reading \'name\')');
  // Items an array takes and brackets do not: nothing of it runs, and the failure is the script's own.
  assert.match((await evaluate(wrapped, '() => 1)(), ...[shop.pay.click()], (() => 2')).exceptionDetails.exception.description, /^SyntaxError: /);
  assert.equal(ctx.cards.length, 0);
  assert.equal(client.sent.length, 5, 'one command each');
  assert.ok(client.sent.every(([, params]) => params.throwOnSideEffect === true && params.awaitPromise === false));
});

test('agent script that acts asks first however it is spelled, and naming Aux\'s helper exempts nothing; refused, it never ran', async () => {
  const spellings = ['() => shop.pay.click()', '() => shop.pay["click"]()', '() => { const press = shop.pay.click; return press.call(shop.pay); }', '() => Reflect.apply(shop.pay.click, shop.pay, [])',
    '() => [0].map(shop.pay.click, shop.pay)', '() => { globalThis.__aux; return shop.pay["cl" + "ick"](); }', '() => { /* globalThis.__auxPage */ shop.pay.presses += 1; }'];
  for (const source of spellings) {
    const before = shop.pay.presses, ctx = context({answers: [{confirmed: false}]});
    await assert.rejects(evaluate(askFirstClient(page(), ctx), source), {message: DID_NOT_CONFIRM}, source);
    assert.deepEqual([ctx.cards.length, ctx.cards[0].message, shop.pay.presses - before], [1, `${REASONS.script} notes.test`, 0], source);
  }
  // Confirmed, it runs once, as it was written.
  const before = shop.pay.presses, client = page(), ctx = context();
  assert.deepEqual(await evaluate(askFirstClient(client, ctx), '() => shop.pay["click"]()'), {result: {type: 'number', value: before + 1, description: String(before + 1)}});
  assert.equal(ctx.cards.length, 1);
  assert.deepEqual(client.sent.map(([method, params]) => [method, !!params.throwOnSideEffect]), [['Runtime.evaluate', true], ['Page.captureScreenshot', false], ['Runtime.evaluate', false]]);
});

test('nothing of the agent\'s runs once the check is over: not a getter on what it returns or throws, a later task, or text that closes the probe', async () => {
  const ways = ['() => ({get total() { return shop.pay.click(); }})', '() => ({toJSON() { return shop.pay.click(); }})', '() => { throw {get message() { shop.pay.click(); return "x"; }}; }',
    '() => { const failed = new Error("x"); Object.defineProperty(failed, "stack", {get() { shop.pay.click(); return ""; }}); throw failed; }',
    '() => { Promise.resolve().then(() => shop.pay.click()); return 1; }', 'async () => { await 0; shop.pay.click(); }', '() => { queueMicrotask(() => shop.pay.click()); return 1; }',
    '() => { setTimeout(() => shop.pay.click(), 0); return 1; }', '() => new Proxy({}, {get() { shop.pay.click(); return 1; }})', '() => `${{[Symbol.toPrimitive]() { shop.pay.click(); return "s"; }}}`',
    // Text that would end the probe and act beside it: as statements it is never run as a read; as a list it stays inside.
    '() => 1)()); shop.pay.click(); ((() => 2', '() => 1)(), shop.pay.click(), (() => 2', '() => 1)())); ({get total() { return shop.pay.click(); }}); //'];
  for (const source of ways) {
    const before = shop.pay.presses, ctx = context({answers: [{confirmed: false}]});
    await assert.rejects(evaluate(askFirstClient(page(), ctx), source), {message: DID_NOT_CONFIRM}, source);
    await settled();
    assert.deepEqual([ctx.cards.length, shop.pay.presses - before], [1, 0], source);
  }
  // A value that settles later is not one the check covers: it asks, though this one only reads.
  const ctx = context();
  assert.deepEqual((await evaluate(askFirstClient(page(), ctx), 'async () => shop.title')).result.value, 'Checkout');
  assert.equal(ctx.cards.length, 1);
});

test('a function called on an element is judged the same; in a Read only chat a script reads, and one that acts is refused', async () => {
  const {result: {objectId}} = await engine.post('Runtime.evaluate', {expression: 'shop.pay'});
  const call = (wrapped, source, value) => wrapped.send('Runtime.callFunctionOn', agentCall({objectId, functionDeclaration: `function (value) { return (${source})(this, value); }`, arguments: [{value}], returnByValue: true, awaitPromise: true}), 's1');
  const ctx = context({answers: [{confirmed: false}]}), wrapped = askFirstClient(page(), ctx), before = shop.pay.presses;
  assert.deepEqual(await call(wrapped, '(control, extra) => control.presses + extra', 5), {result: {value: before + 5}});
  await assert.rejects(call(wrapped, 'control => control["click"]()'), {message: DID_NOT_CONFIRM});
  // The function's own text, closed early: what follows it would run as the declaration is made, outside the check.
  const closed = context({answers: [{confirmed: false}]});
  await assert.rejects(askFirstClient(page(), closed).send('Runtime.callFunctionOn', agentCall({objectId, functionDeclaration: 'function () { return 1; }, shop.pay.click(), function () { return 2; }', returnByValue: true}), 's1'), {message: DID_NOT_CONFIRM});
  assert.deepEqual([ctx.cards.length, closed.cards.length, shop.pay.presses - before], [1, 1, 0]);

  const readOnly = context({active: () => false, readOnly: () => true}), reading = askFirstClient(page(), readOnly);
  assert.deepEqual(await evaluate(reading, '() => shop.rows.length'), {result: {value: 2}});
  assert.deepEqual(await call(reading, 'control => typeof control.click'), {result: {value: 'function'}});
  for (const source of ['() => shop.pay.click()', '() => shop.pay["click"]()', '() => { shop.title = "Paid"; }', 'async () => shop.title']) await assert.rejects(evaluate(reading, source), {message: READ_ONLY_SCRIPT}, source);
  await assert.rejects(call(reading, 'control => control.click()'), {message: READ_ONLY_SCRIPT});
  assert.deepEqual([readOnly.cards.length, shop.pay.presses - before, shop.title], [0, 0, 'Checkout']);
});

test.after(() => engine.disconnect());

test('the facts reader: from the element handed, up to its control, its form and a payment field', () => {
  const {window, document} = parseHTML(`<html><body>
    <form method="post"><input name="cc-number"><button id="pay"><span>Pay now</span></button></form></body></html>`);
  const facts = new window.Function('return ' + FACTS_FUNCTION)();
  globalThis.document = document;
  globalThis.Element = window.Element;
  try {
    const span = document.querySelector('#pay span');
    const read = facts.call(span, null);
    assert.equal(read.tag, 'button');
    assert.equal(read.type, 'submit');
    assert.deepEqual([read.inForm, read.formMethod, read.formHasPayment, read.formHasPassword], [true, 'post', true, false]);
    assert.match(read.label, /Pay now/);
  } finally {
    delete globalThis.document;
    delete globalThis.Element;
  }
});


test('only the foreground confirmation card’s explicit verdict releases the same pending browser control', async () => {
  function send(answer, readBack = SAVE) {
    const client = fakeClient([SAVE, readBack]);
    const observed = context();
    const bridge = askFirstContext({suspend: async card => {
      assert.match(card.id, /^call1_confirm_/);
      return answer;
    }});
    const wrapped = askFirstClient(client, {...observed, ask: bridge.ask});
    const action = wrapped.send('Input.dispatchMouseEvent', pressAt, 's1');
    return {client, action};
  }
  const accepted = send({verdict: 'confirm'});
  await accepted.action;
  assert.ok(accepted.client.sent.some(([method]) => method === 'Input.dispatchMouseEvent'));
  for (const answer of [{verdict: 'deny'}, {verdict: 'cancel'}, {verdict: 'allow'}, {confirmed: true}, undefined, 'confirm']) {
    const denied = send(answer);
    await assert.rejects(denied.action, {message: DID_NOT_CONFIRM});
    assert.ok(!denied.client.sent.some(([method]) => method === 'Input.dispatchMouseEvent'));
  }
  const redirected = send({verdict: 'deny', instruction: 'Leave the test card open.'});
  await assert.rejects(redirected.action, /Leave the test card open/);
  const changed = send({verdict: 'confirm'}, {...SAVE, label: 'Pay'});
  await assert.rejects(changed.action, {message: PAGE_CHANGED});
  assert.ok(!changed.client.sent.some(([method]) => method === 'Input.dispatchMouseEvent'));
});

test('a chat whose row is gone is Read only: no input of the agent\'s reaches a page', async () => {
  const gone = askFirstContext({chat: () => undefined, step: () => undefined});
  assert.deepEqual([gone.readOnly(), gone.active()], [true, false]);
  const client = fakeClient([SAVE]), wrapped = askFirstClient(client, {...context(), active: gone.active, readOnly: gone.readOnly});
  await assert.rejects(wrapped.send('Input.dispatchMouseEvent', pressAt, 's1'), {message: READ_ONLY});
  assert.ok(!client.sent.some(([method]) => method === 'Input.dispatchMouseEvent'));
  const here = askFirstContext({chat: () => ({finalConfirm: false, readOnly: false, headless: false}), step: () => undefined});
  assert.deepEqual([here.readOnly(), here.active()], [false, false]);
});

test('the card\'s picture is made new in the chat\'s artifacts/.confirm, through no link a command could have prepared', async () => {
  const {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync} = await import('node:fs');
  const {default: path} = await import('node:path'), {tmpdir} = await import('node:os'), {FOLDER_LINKED} = await import('../src/tools/session-tmp.ts');
  const home = mkdtempSync(path.join(tmpdir(), 'aux-confirm-')), outside = path.join(realpathSync(home), 'outside'), id = 'call1_confirm_0123456789abcdef';
  mkdirSync(outside);
  const save = sessionDir => askFirstContext({sessionDir, boundary: {awaited: work => work()}}).saveScreenshot(id, Buffer.from('png'));
  const chat = name => path.join(home, 'task/u/0/sessions', name);
  try {
    assert.equal(await save(chat('plain')), path.join(chat('plain'), 'artifacts/.confirm/confirm-456789abcdef.png'));
    assert.equal(readFileSync(path.join(chat('plain'), 'artifacts/.confirm/confirm-456789abcdef.png'), 'utf8'), 'png');
    for (const planted of ['artifacts', 'artifacts/.confirm']) {
      const dir = chat(planted.replace('/', '-'));
      mkdirSync(path.dirname(path.join(dir, planted)), {recursive: true});
      symlinkSync(outside, path.join(dir, planted));
      await assert.rejects(save(dir), {message: FOLDER_LINKED}, planted);
    }
    const named = chat('named'), kept = path.join(outside, 'zshrc');
    writeFileSync(kept, 'export KEPT=1\n');
    mkdirSync(path.join(named, 'artifacts/.confirm'), {recursive: true});
    symlinkSync(kept, path.join(named, 'artifacts/.confirm/confirm-456789abcdef.png'));
    await assert.rejects(save(named), {code: 'EEXIST'});
    assert.deepEqual([readdirSync(outside), readFileSync(kept, 'utf8'), existsSync(path.join(outside, '.confirm'))], [['zshrc'], 'export KEPT=1\n', false]);
  } finally {
    rmSync(home, {recursive: true, force: true});
  }
});

test('accepting a page\'s dialog is judged on what it asks: a deletion asks with its words and no picture, a plain one does not; Read only refuses it', async () => {
  const client = fakeClient([]), ctx = context(), wrapped = askFirstClient(client, ctx);
  await wrapped.send('Page.handleJavaScriptDialog', pageAct({accept: true}, {kind: 'dialog', message: 'Permanently delete repository X?'}), 's1');
  assert.deepEqual(ctx.cards.map(card => [card.message, card.artifact]), [['This answers yes to the page’s question “Permanently delete repository X?”. notes.test', undefined]]);
  assert.deepEqual(client.sent.map(([method]) => method), ['Page.handleJavaScriptDialog'], 'no screenshot of a page a dialog holds');
  await wrapped.send('Page.handleJavaScriptDialog', pageAct({accept: true}, {kind: 'dialog', message: 'Show more results?'}), 's1');
  await wrapped.send('Page.handleJavaScriptDialog', {accept: false}, 's1');
  await wrapped.send('Page.handleJavaScriptDialog', auxScript({accept: true}), 's1');
  assert.equal(ctx.cards.length, 1, 'nothing more asks: a plain question, a dismissal, Aux\'s own answer');
  const bank = context({host: async () => 'online.chase.com'});
  await askFirstClient(fakeClient([]), bank).send('Page.handleJavaScriptDialog', pageAct({accept: true}, {kind: 'dialog', message: 'Continue?'}), 's1');
  assert.equal(bank.cards.length, 1, 'on a banking site every accept asks');
  const readOnly = askFirstClient(fakeClient([]), context({readOnly: () => true}));
  await assert.rejects(readOnly.send('Page.handleJavaScriptDialog', pageAct({accept: true}, {kind: 'dialog', message: 'Continue?'}), 's1'), {message: READ_ONLY});
  await readOnly.send('Page.handleJavaScriptDialog', {accept: false}, 's1');
});

test('a dialog\'s question is read with its own, wider word list: losing data for good, revoking, granting (N3); closing and resetting are not among it', async () => {
  for (const message of ['Permanently remove 1,240 photos?', 'Discard your draft?', 'Empty the trash for good? This cannot be undone.',
    'Revoke this key?', 'Authorize Example to read your repositories?', '¿Eliminar la carpeta?', 'Diese Datei löschen?', 'このファイルを削除しますか？']) {
    const ctx = context();
    await askFirstClient(fakeClient([]), ctx).send('Page.handleJavaScriptDialog', pageAct({accept: true}, {kind: 'dialog', message}), 's1');
    assert.equal(ctx.cards.length, 1, message);
  }
  for (const message of ['Show more results?', 'Open the article in a new tab?', 'Unsubscribe from all emails?', 'Sign out of every device?', 'Leave this page?', 'Reset the filters?',
    'Cancel your changes?', 'Clear the search?', 'Remove this item from your cart?']) {
    const ctx = context();
    await askFirstClient(fakeClient([]), ctx).send('Page.handleJavaScriptDialog', pageAct({accept: true}, {kind: 'dialog', message}), 's1');
    assert.equal(ctx.cards.length, 0, message);
  }
});

test('non-recovery Ask-first cards set offerAlways and site, and always persists lasting grants', async () => {
  const cards = [], granted = [];
  const allowed = new Set();
  const chatCtx = askFirstContext({
    chat: () => ({finalConfirm: true, readOnly: false, headless: false}),
    step: () => ({toolCallId: 'c1', stepId: 'step-1', signal: new AbortController().signal}),
    suspend: async card => {
      cards.push(card);
      return {verdict: 'confirm', always: true};
    },
    alwaysAllowed: ({kind, host}) => allowed.has(`${kind}:${host}`),
    grantAlways: ({kind, host}) => {
      granted.push({kind, host});
      allowed.add(`${kind}:${host}`);
    },
  });
  const ctx = {...chatCtx, saveScreenshot: async id => `/chat/artifacts/.confirm/confirm-${id.slice(-12)}.png`, host: async () => 'shop.test'};
  const wrapped = askFirstClient(fakeClient([SAVE, SAVE, SAVE]), ctx);
  await wrapped.send('Input.dispatchMouseEvent', pressAt, 's1');
  assert.equal(cards.length, 1);
  assert.deepEqual([cards[0].offerAlways, cards[0].site], [true, 'shop.test']);
  assert.deepEqual(granted, [{kind: 'action', host: 'shop.test'}]);
  // Second press on the same host skips the card because the lasting grant was persisted.
  await wrapped.send('Input.dispatchMouseEvent', pressAt, 's1');
  assert.equal(cards.length, 1, 'lasting grant skips re-prompting on same host');
});

test('FACTS_FUNCTION payment detection uses exact autocomplete tokens and word-boundary field names (no false positives on postcard/discard/wildcard)', () => {
  const check = html => {
    const dom = parseHTML(`<!doctype html><html><body><form method="post">${html}<button type="submit">Continue</button></form></body></html>`);
    const button = dom.document.querySelector('button');
    const prev = {document: globalThis.document, HTMLFormElement: globalThis.HTMLFormElement, HTMLInputElement: globalThis.HTMLInputElement,
      HTMLButtonElement: globalThis.HTMLButtonElement, HTMLTextAreaElement: globalThis.HTMLTextAreaElement, HTMLIFrameElement: globalThis.HTMLIFrameElement,
      Element: globalThis.Element, HTMLElement: globalThis.HTMLElement};
    Object.assign(globalThis, {document: dom.document, HTMLFormElement: dom.HTMLFormElement, HTMLInputElement: dom.HTMLInputElement,
      HTMLButtonElement: dom.HTMLButtonElement, HTMLTextAreaElement: dom.HTMLTextAreaElement, HTMLIFrameElement: dom.HTMLIFrameElement,
      Element: dom.Element, HTMLElement: dom.HTMLElement});
    try {
      return new Function(`return (${FACTS_FUNCTION})`)().call(button).formHasPayment;
    } finally {
      Object.assign(globalThis, prev);
    }
  };
  for (const field of ['<input name="postcard">', '<input id="discardDraft">', '<input name="wildcard">', '<input name="flashcard">', '<input id="scorecard">', '<input name="card_search">', '<input name="routing">']) {
    assert.equal(check(field), false, `false positive on ${field}`);
  }
  for (const field of ['<input autocomplete="cc-number">', '<input autocomplete="cc-csc">', '<input name="card_number">', '<input id="creditCard">', '<input name="cvv">', '<input name="iban">', '<input name="routing_number">']) {
    assert.equal(check(field), true, `missed payment field ${field}`);
  }
});
