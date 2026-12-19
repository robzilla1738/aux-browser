import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';
import {standInBrowser} from './browser-standin.mjs';

const PAGES = {
  'https://shop.test/checkout': `<!doctype html><html><head><title>Checkout</title></head><body><main><h1>Checkout</h1><button>Main button</button>
<iframe name="address" title="Address" src="https://shop.test/address"></iframe><iframe name="card" title="Card" src="https://pay.example/card"></iframe>
<iframe name="helper" src="chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/menu.html"></iframe></main></body></html>`,
  'https://shop.test/address': `<!doctype html><html><body><label for="street">Street</label><input id="street"><iframe name="note" title="Note" src="https://shop.test/note"></iframe></body></html>`,
  'https://shop.test/note': `<!doctype html><html><body><button>Leave a note</button></body></html>`,
  'https://pay.example/card': `<!doctype html><html><body><label for="num">Card number</label><input id="num"><button>Pay</button><iframe name="verify" title="Verify" src="https://bank.example/verify"></iframe></body></html>`,
  'https://bank.example/verify': `<!doctype html><html><body><button>Verify</button></body></html>`,
  'https://bank.example/late-verify': `<!doctype html><html><body><button>Late verify</button></body></html>`,
  'https://multi.test/': `<!doctype html><html><body><iframe title="P" src="https://multi.test/p"></iframe><iframe title="X" src="https://multi.test/x"></iframe></body></html>`,
  'https://multi.test/p': `<!doctype html><html><body><button>P button</button></body></html>`,
  'https://multi.test/x': `<!doctype html><html><body><button>X button</button></body></html>`,
  'https://zed.example/z': `<!doctype html><html><body><button>Z button</button></body></html>`,
  // A plain frame with a frame nested in it, and a frame whose iframe sits in a shadow root: all in the page's own process.
  'https://nest.test/': `<!doctype html><html><body><button>Top</button><div data-shadow='<iframe title="Shadowed" src="https://nest.test/shadow"></iframe>'></div><iframe title="Plain" src="https://nest.test/plain"></iframe></body></html>`,
  'https://nest.test/plain': `<!doctype html><html><body><button>Plain button</button><iframe title="Inner" src="https://nest.test/inner"></iframe></body></html>`,
  'https://nest.test/inner': `<!doctype html><html><body><button>Inner button</button></body></html>`,
  'https://nest.test/shadow': `<!doctype html><html><body><button>Shadow button</button></body></html>`,
  'https://upload.test/': `<!doctype html><html><body><h1>Upload</h1><iframe title="Files" src="https://files.example/pick"></iframe></body></html>`,
  'https://files.example/pick': `<!doctype html><html><body><input type="file" id="picked" multiple></body></html>`,
  'https://many.test/': `<!doctype html><html><body><button>Top</button>${Array.from({length: 120}, (_, at) => `<iframe src="https://many.test/f/${at}"></iframe>`).join('')}</body></html>`,
  // The last ten hold a frame each.
  ...Object.fromEntries(Array.from({length: 120}, (_, at) => [`https://many.test/f/${at}`, `<!doctype html><html><body><button>Button ${at}</button>${at >= 110 ? `<iframe src="https://many.test/in/${at}"></iframe>` : ''}</body></html>`])),
  ...Object.fromEntries(Array.from({length: 10}, (_, at) => [`https://many.test/in/${110 + at}`, `<!doctype html><html><body><button>Inner ${110 + at}</button></body></html>`])),
  ...Object.fromEntries(Array.from({length: 12}, (_, at) => [`https://deep.test/${at}`, at === 11
    ? '<button>Deep button</button>' : `<iframe src="https://deep.test/${at + 1}"></iframe>`])),
};
const server = await startTestDaemon(), browser = standInBrowser({pages: PAGES}), picks = new Map();
let repl, run;
before(async () => {
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
  const {createBoundCdp} = await server.bundle.loadBrowser(), {createReplSession} = await server.bundle.loadRepl();
  const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-1', windowId: 7});
  repl = await createReplSession({tab, timeoutMs: 20_000, naturalInput: false, readPick: async id => picks.get(id) ?? null});
  run = async code => {
    const result = await repl.run(code);
    return {text: result.content.filter(part => part.type === 'text').map(part => part.text).join('\n'), isError: !!result.isError};
  };
  const opened = await run('page = await openTab("https://shop.test/checkout")');
  assert.equal(opened.isError, false, opened.text);
});
after(async () => {
  await repl?.dispose();
  browser.close();
  await server.close();
});
const tab = () => browser.tabs.get('T1'), doc = url => [...tab().docs.values()].find(candidate => candidate.url === url);
const tree = async () => {
  const taken = await run('console.log((await page.snapshot()).tree)');
  assert.equal(taken.isError, false, taken.text);
  return taken.text;
};
const refOf = (text, line) => text.match(new RegExp(`${line} \\[ref=(\\w+)\\]`))?.[1];

test('the snapshot inlines each frame under its iframe line, refs prefixed by frame number breadth first; a password manager\'s frame is labelled, and a capture snapshot leaves it out', async () => {
  const text = await tree();
  const lines = text.split('\n'), at = pattern => lines.findIndex(line => pattern.test(line)), indent = index => lines[index].match(/^ */)[0].length;
  const address = at(/- iframe "Address" \[ref=e\d+\]:$/), street = at(/- textbox "Street" \[ref=f1e\d+\]/), note = at(/- iframe "Note" \[ref=f1e\d+\]:$/), leave = at(/- button "Leave a note" \[ref=f4e\d+\]/);
  const card = at(/- iframe "Card" \[ref=e\d+\]:$/), number = at(/- textbox "Card number" \[ref=f2e\d+\]/), verify = at(/- button "Verify" \[ref=f5e\d+\]/);
  assert.ok([address, street, note, leave, card, number, verify].every(index => index > 0), text);
  assert.ok(address < street && street < note && note < leave && leave < card && card < number && number < verify, text);
  assert.equal(indent(street), indent(address) + 2);
  assert.equal(indent(leave), indent(note) + 2);
  assert.equal(indent(verify), indent(card) + 4);
  assert.match(text, /- iframe \[ref=e\d+\] \[origin="1Password"\]:\n\s+- heading "chrome-extension:\/\/aeblfdkhhhdcdjpifhhbdiojplfjncoa\/menu\.html"/);
  const captured = await run('console.log((await page.snapshot({capture: true})).tree)');
  // A capture gives no refs (nothing acts on it): its iframes carry a marker that names no element to act on, and its
  // frames sit under their iframe lines, a password manager's labelled and left out, as a snapshot's do.
  assert.match(captured.text, /- iframe \[ref=c\d+\] \[origin="1Password"\]$/m);
  assert.doesNotMatch(captured.text, /aeblfdkhhhdcdjpifhhbdiojplfjncoa\/menu/);
  assert.doesNotMatch(captured.text, /\[ref=f?\d*e\d+\]/, 'no ref an action takes');
  const capturedLines = captured.text.split('\n'), cardLine = capturedLines.findIndex(line => /- iframe "Card" \[ref=c\d+\]:$/.test(line));
  const numberLine = capturedLines.findIndex(line => /- textbox "Card number"$/.test(line)), depth = line => line.match(/^ */)[0].length;
  assert.ok(cardLine > 0 && numberLine > cardLine && depth(capturedLines[numberLine]) === depth(capturedLines[cardLine]) + 2, captured.text);
  assert.match(text, /^- title: "Checkout"$/m);
});

test('WebMCP lists duplicate tools in different processes, refreshes registrations and invokes only the selected frame', async () => {
  const address = doc('https://shop.test/address'), card = doc('https://pay.example/card'), runs = [];
  const tools = [{name: 'form_section'}];
  for (const frame of [address, card]) {
    const {document} = frame.window;
    Object.assign(frame.world, {document, window: frame.window});
    document.modelContext = {getTools: () => tools, executeTool(tool) { runs.push(frame.url); return tool.name; }};
  }
  const all = await run('console.log(JSON.stringify((await webmcp.list(page, {complete:true})).tools.map(t => t.frame)))');
  assert.equal(all.isError, false, all.text);
  assert.match(all.text, /\["https:\/\/shop.test\/address","https:\/\/pay.example\/card"\]/);
  const before = [...tab().contexts.values()].filter(context => context.doc === card).length;
  const ambiguous = await run('await webmcp.call("form_section")');
  assert.match(ambiguous.text, /is in several frames/);
  tools.push({name: 'new_section'});
  const selected = await run('console.log(await webmcp.call("new_section", {}, {frame:"https://pay.example/card"}))');
  assert.equal(selected.isError, false, selected.text);
  assert.match(selected.text, /^new_section$/m);
  assert.deepEqual(runs, [card.url]);
  assert.equal([...tab().contexts.values()].filter(context => context.doc === card).length, before, 'reuse the current isolated world');
});

test('a ref acts in its own frame, in this process or another, and the pointer lands where the frame shows it', async () => {
  const text = await tree();
  const leave = refOf(text, '- button "Leave a note"'), number = refOf(text, '- textbox "Card number"'), pay = refOf(text, '- button "Pay"'), verify = refOf(text, '- button "Verify"');
  const acted = await run(`await page.locator("${leave}").click()
await page.locator("${number}").fill("4242 4242 4242 4242")
await page.locator("${pay}").click()
await page.locator("[ref=${verify}]").click()
console.log(await page.locator("${number}").inputValue())`);
  assert.equal(acted.isError, false, acted.text);
  assert.match(acted.text, /^4242 4242 4242 4242$/m);
  assert.deepEqual(browser.frameClicks.slice(-3).map(({frame, text: label}) => [frame, label]),
    [[doc('https://shop.test/note').id, 'Leave a note'], [doc('https://pay.example/card').id, 'Pay'], [doc('https://bank.example/verify').id, 'Verify']]);
  assert.equal(doc('https://pay.example/card').window.document.querySelector('#num').value, '4242 4242 4242 4242');
  const subtree = await run(`console.log((await snapshot(page, {ref: "${number}"})).tree)`);
  assert.match(subtree.text, /textbox "Card number"/);
});

test('frames(), mainFrame() and a frame\'s url, name, parent and children; its own world for evaluate; its locators refuse a ref', async () => {
  doc('https://pay.example/card').window.marker = 'the page\'s own world';
  const listed = await run(`console.log(JSON.stringify(page.frames().map(frame => [frame.url(), frame.name(), frame.parentFrame()?.url() ?? null])))
console.log(page.mainFrame().url(), page.mainFrame().label(), page.frames()[1].label())
const card = page.frames().find(frame => frame.name() === "card")
console.log(await card.evaluate(() => location.href + " " + globalThis.marker))
await card.getByRole("button", {name: "Pay"}).click()
console.log(await card.locator("#num").count(), await page.mainFrame().locator("#num").count())
console.log(JSON.stringify(await card.$$eval("label, button", (found, mark) => found.map(element => element.textContent + mark), "!")))`);
  assert.equal(listed.isError, false, listed.text);
  assert.match(listed.text, /^\[\["https:\/\/shop\.test\/checkout","",null\],\["https:\/\/shop\.test\/address","address","https:\/\/shop\.test\/checkout"\],\["https:\/\/pay\.example\/card","card","https:\/\/shop\.test\/checkout"\],\["chrome-extension:\/\/aeblfdkhhhdcdjpifhhbdiojplfjncoa\/menu\.html","helper","https:\/\/shop\.test\/checkout"\],\["https:\/\/shop\.test\/note","note","https:\/\/shop\.test\/address"\],\["https:\/\/bank\.example\/verify","verify","https:\/\/pay\.example\/card"\]\]$/m);
  assert.match(listed.text, /^https:\/\/shop\.test\/checkout frame https:\/\/shop\.test\/checkout frame address$/m);
  assert.match(listed.text, /^https:\/\/pay\.example\/card the page's own world$/m);
  assert.match(listed.text, /^1 0$/m);
  assert.match(listed.text, /^\["Card number!","Pay!"\]$/m);
  assert.equal(browser.frameClicks.at(-1).text, 'Pay');
  const refused = await run('await page.frames()[1].locator("e1").click()');
  assert.equal(refused.isError, true);
  assert.match(refused.text, /Pass the snapshot ref to page\.locator\(ref\)\. Aux will look it up in the frame that supplied it\./);
});

test('frameLocator, nested; locator.contentFrame(); a page\'s CSS selector stays in the main frame, its getByRole counts across frames', async () => {
  const reached = await run(`await page.frameLocator("iframe[name=card]").getByLabel("Card number").fill("5555")
await page.frameLocator("iframe[name=card]").frameLocator("iframe").getByRole("button", {name: "Verify"}).click()
await page.locator("iframe[name=address]").contentFrame().locator("#street").fill("1 Main St")
console.log(await page.frameLocator("iframe[name=address]").locator("#street").inputValue())
console.log(await page.locator("#num").count(), await page.getByText("Pay").count())
console.log(await page.getByRole("button").count())
await page.getByRole("button").nth(2).click()
console.log(await page.frameLocator("iframe[name=address]").owner().getAttribute("title"))`);
  assert.equal(reached.isError, false, reached.text);
  assert.equal(browser.frameClicks.at(-2).text, 'Verify');
  assert.equal(doc('https://shop.test/address').window.document.querySelector('#street').value, '1 Main St');
  assert.match(reached.text, /^1 Main St\n0 0\n4\nAddress$/m);
  // Main button, then breadth first: Pay (card), Leave a note (note), Verify (verify).
  assert.equal(browser.frameClicks.at(-1).text, 'Leave a note');
  const notFrame = await run('await page.frameLocator("h1").locator("button").click({timeout: 300})');
  assert.equal(notFrame.isError, true);
  assert.match(notFrame.text, /Frame locator "h1" did not resolve to an iframe/);
  assert.equal((await run('console.log(await page.getByRole("button", {name: "Verify"}).count())')).text.trim().split('\n')[0], '1');
  // Every frame's matches are read in the order nth counts them; with an nth, the one it names.
  assert.equal((await run('console.log(JSON.stringify([await page.getByRole("button").allTextContents(), await page.getByRole("button").nth(2).allTextContents()]))')).text.trim().split('\n')[0],
    '[["Main button","Pay","Leave a note","Verify"],["Leave a note"]]');
});

test('annotatedScreenshot draws a frame\'s refs too, where the frame shows them, and leaves out a frame outside the view', async () => {
  const text = await tree();
  await run('await annotatedScreenshot()');
  const labels = browser.shots.at(-1).labels;
  // The stand-in's view is 1,200 px wide: the address frame is at x 400, the card frame (the second column) at 2,400.
  for (const ref of [refOf(text, '- textbox "Street"'), refOf(text, '- button "Leave a note"'), refOf(text, '- button "Main button"')]) assert.ok(labels.includes(ref), `${ref} not drawn: ${labels}`);
  for (const ref of [refOf(text, '- textbox "Card number"'), refOf(text, '- button "Verify"')]) assert.ok(!labels.includes(ref), `${ref} drawn outside the view: ${labels}`);
});

test('after the page navigates, a frame\'s old ref is refused, its Frame says it is gone, and the new frames are found', async () => {
  const text = await tree(), number = refOf(text, '- textbox "Card number"');
  const frameId = doc('https://pay.example/card').id;
  const moved = await run(`const card = page.frames().find(frame => frame.name() === "card")
await page.goto("https://shop.test/checkout")
console.log(await Promise.resolve().then(() => card.url()).catch(error => error.message))
console.log(await page.locator("${number}").fill("1", {timeout: 300}).then(() => "filled", error => error.message))`);
  assert.equal(moved.isError, false, moved.text);
  assert.ok(moved.text.split('\n').includes(`Frame is no longer available: ${frameId}`), moved.text);
  assert.match(moved.text, new RegExp(`Ref "${number}" belongs to a frame that has closed\\. Capture another snapshot\\.`));
  assert.match(await tree(), /- textbox "Card number" \[ref=f2e\d+\]/);
});

test('an element picked in a frame of the page\'s own process acts there under a ref of that frame; one in another process is refused', async () => {
  await tree();
  const street = doc('https://shop.test/address'), card = doc('https://pay.example/card');
  const node = tab().backendNodeIdOf(street.window.document.querySelector('#street'));
  picks.set('street', {id: 'street', targetId: 'T1', frameId: street.id, backendNodeId: node});
  const picked = await run(`const held = await picked("street")
console.log(held)
await held.fill("2 Side St")`);
  assert.equal(picked.isError, false, picked.text);
  assert.match(picked.text, /\[Locator f\d+e\d+\]/);
  assert.equal(street.window.document.querySelector('#street').value, '2 Side St');
  await assert.rejects(repl.globals.page.adopt(tab().backendNodeIdOf(card.window.document.querySelector('#num')), {frameId: card.id}),
    {message: 'Only an element of a frame in the page\'s own process can be picked here.'});
});

test('a frame whose iframe isn\'t in its parent follows the parent\'s lines as its own block; an unreadable frame is reported without hiding readable ones', async () => {
  await run('await page.goto("https://shop.test/checkout")');
  const lateUrl = 'https://bank.example/late-verify';
  const realEvaluate = tab().cdp.bind(tab());
  let added = false;
  tab().cdp = async (method, params, host = tab().root) => {
    if (!added && method === 'Runtime.evaluate' && host === tab().root && params.expression.includes('.snapshot(')) {
      added = true;
      tab().addOrphan(lateUrl);
      const visible = () => repl.globals.page.frames().some(frame => frame.url() === lateUrl);
      for (let attempt = 0; attempt < 100 && !visible(); attempt++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.ok(visible(), 'the late iframe attached during the main projection');
    }
    return realEvaluate(method, params, host);
  };
  try {
    const text = await tree();
    assert.ok(added, 'the fixture attached an iframe during this snapshot');
    assert.match(text, /\n- iframe:\n {2}- button "Late verify" \[ref=f\d+e\d+\]$/);
  } finally {
    delete tab().cdp;
  }
  // A frame that fails to read: its iframe line stays bare.
  const card = doc('https://pay.example/card');
  card.window.happyDOM.abort();
  tab().cdp = async (method, params, host) => host === card && /^(?:Page\.createIsolatedWorld|Runtime\.evaluate)$/.test(method) ? Promise.reject(new Error('Target crashed')) : realEvaluate(method, params, host);
  try {
    const bare = await tree();
    assert.match(bare, /- iframe "Card" \[ref=e\d+\]$/m);
    assert.doesNotMatch(bare, /Card number|not attached/);
    assert.match(bare, /1 frame could not be read/);
  } finally {
    delete tab().cdp;
  }
});

test('an interactive snapshot shows each frame\'s interactive elements as blocks after its parent\'s lines; a ref from it acts in its frame', async () => {
  const cardUrl = 'https://pay.example/card', verifyUrl = 'https://bank.example/verify';
  const previousVerify = doc(verifyUrl), realEvaluate = tab().cdp.bind(tab());
  const {promise: locateVerify, resolve: releaseVerify} = Promise.withResolvers();
  tab().cdp = async (method, params, host) => {
    if (method === 'Page.getFrameTree' && host?.url === verifyUrl && host !== previousVerify) await locateVerify;
    const reply = await realEvaluate(method, params, host);
    if (method === 'Runtime.evaluate' && host?.url === cardUrl && params.expression.includes('.snapshot(')) {
      setTimeout(releaseVerify, 75);
    }
    return reply;
  };
  let taken;
  try {
    await run('await page.goto("https://shop.test/checkout")');
    taken = await run('console.log((await page.snapshot({interactive: true})).tree)');
  } finally {
    releaseVerify();
    delete tab().cdp;
  }
  assert.equal(taken.isError, false, taken.text);
  const lines = taken.text.split('\n'), at = pattern => lines.findIndex(line => pattern.test(line));
  // No iframe has a line in an interactive snapshot, so every frame is a block; a nested one sits inside its parent's.
  assert.doesNotMatch(taken.text, /- iframe "/);
  const street = at(/^ {2}- textbox "Street" \[ref=f\d+e\d+\]$/), leave = at(/^ {4}- button "Leave a note" \[ref=f\d+e\d+\]$/), number = at(/^ {2}- textbox "Card number" \[ref=f\d+e\d+\]$/);
  assert.ok(street > 0 && leave > street && number > 0, taken.text);
  assert.equal(lines[street - 1], '- iframe:');
  assert.match(taken.text, /^- iframe \[origin="1Password"\]:$/m);
  assert.match(taken.text, /^ {4}- button "Verify" \[ref=f\d+e\d+\]$/m);
  const ref = /- button "Leave a note" \[ref=(f\d+e\d+)\]/.exec(taken.text)[1];
  const clicked = await run(`await page.locator("${ref}").click()`);
  assert.equal(clicked.isError, false, clicked.text);
  assert.equal(browser.frameClicks.at(-1).text, 'Leave a note');
});

test('a frame ref from before the frames were renumbered is refused, never acted on in the frame that took its number', async () => {
  await run('await page.goto("https://multi.test/")');
  const first = await tree(), old = refOf(first, '- button "X button"');
  assert.match(old, /^f2e\d+$/, first);
  // P goes and a fresh frame Z arrives: X is now f1 and Z f2.
  tab().removeDoc(doc('https://multi.test/p'));
  tab().addOrphan('https://zed.example/z');
  await new Promise(resolve => setTimeout(resolve, 100));
  const second = await tree();
  assert.match(second, /- button "X button" \[ref=f1e\d+\]/);
  assert.match(second, /- button "Z button" \[ref=f2e\d+\]/);
  assert.notEqual(refOf(second, '- button "Z button"'), old, 'frame refs are unique across the page');
  const clicks = browser.frameClicks.length;
  const stale = await run(`await page.locator("${old}").click()`);
  assert.equal(stale.isError, true);
  assert.match(stale.text, new RegExp(`Ref "${old}" no longer identifies an element on this page\\. Refresh the snapshot before trying again\\.`));
  assert.equal(browser.frameClicks.length, clicks, 'nothing was clicked');
});

test('a frame nested in a frame of the page\'s own process, and one whose iframe is in a shadow root, are found and acted in', async () => {
  await run('await page.goto("https://nest.test/")');
  const text = await tree(), refs = ['Plain button', 'Inner button', 'Shadow button'].map(label => refOf(text, `- button "${label}"`));
  assert.ok(refs.every(Boolean), text);
  const acted = await run(refs.map(ref => `await page.locator("${ref}").click()`).join('\n') + `\nconsole.log(JSON.stringify(await page.locator("${refs[2]}").boundingBox()))`);
  assert.equal(acted.isError, false, acted.text);
  assert.deepEqual(browser.frameClicks.slice(-3).map(({frame, text: label}) => [frame, label]),
    [[doc('https://nest.test/plain').id, 'Plain button'], [doc('https://nest.test/inner').id, 'Inner button'], [doc('https://nest.test/shadow').id, 'Shadow button']]);
  // The shadow root's frame is the first column, in view: its label is drawn (the plain frame's column is past the view).
  await run('await annotatedScreenshot()');
  assert.ok(browser.shots.at(-1).labels.includes(refs[2]), `the shadow root's frame drawn: ${browser.shots.at(-1).labels}`);
});

test('a page with 120 frames reads every child and descendant without dumping the DOM', async () => {
  await run('await page.goto("https://many.test/")');
  const before = browser.commands.length, documents = browser.getDocuments ?? 0;
  const taken = await run('console.log((await page.snapshot()).tree)');
  assert.equal(taken.isError, false, taken.text);
  assert.equal((taken.text.match(/- button "Button \d+"/g) ?? []).length, 120);
  assert.equal((taken.text.match(/- button "Inner \d+"/g) ?? []).length, 10);
  assert.doesNotMatch(taken.text, /frames (not read|could not be read)/);
  const forSnapshot = browser.commands.length - before;
  assert.equal(browser.commands.slice(before).filter(method => method === 'DOM.describeNode').length, 130);
  assert.ok(forSnapshot < 130 * 5.5, `the snapshot took ${forSnapshot} bridge calls`);
  const mark = browser.commands.length;
  const annotated = await run('await annotatedScreenshot()');
  assert.equal(annotated.isError, false, annotated.text);
  const forAnnotation = browser.commands.length - mark;
  assert.ok(forAnnotation < 130 * 9, `the annotation took ${forAnnotation} bridge calls`);
  assert.equal((browser.getDocuments ?? 0) - documents, 0, 'no whole-document read');
  console.log(`# bridge calls: snapshot ${forSnapshot}, annotation ${forAnnotation}`);
});

test('nested frame traversal continues past eight levels and gives a resolvable ref', async () => {
  await run('await page.goto("https://deep.test/0")');
  const taken = await tree(), ref = refOf(taken, '- button "Deep button"');
  assert.ok(ref, taken);
  const value = await run(`console.log(await page.locator("${ref}").textContent())`);
  assert.equal(value.isError, false, value.text);
  assert.match(value.text, /Deep button/);
});

test('networkidle waits for a tracked request to finish, then waits through the quiet interval', async () => {
  await run('await page.goto("https://multi.test/")');
  const page = tab();
  browser.emit(page, 'Network.requestWillBeSent', {requestId: 'pending-networkidle'});
  const busy = await run('await page.waitForLoadState("networkidle", {timeout: 40})');
  assert.equal(busy.isError, true);
  assert.match(busy.text, /networkidle state did not come/);
  const started = performance.now();
  browser.emit(page, 'Network.loadingFinished', {requestId: 'pending-networkidle'});
  const idle = await run('await page.waitForLoadState("networkidle", {timeout: 2000})');
  assert.equal(idle.isError, false, idle.text);
  assert.ok(performance.now() - started >= 480);
});

test('a file chooser a frame in another process opens is intercepted on that frame\'s session and comes back with its input', async () => {
  assert.equal((await run('await page.goto("https://upload.test/")')).isError, false);
  const files = doc('https://files.example/pick');
  browser.intercepts = [];
  const waited = run('const chooser = await page.waitForEvent("filechooser", {timeout: 3000})\nconsole.log(chooser.isMultiple(), await chooser.element().getAttribute("id"))');
  for (let wait = 0; !browser.intercepts.some(entry => entry.session === files.sessionId) && wait < 100; wait++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(browser.intercepts.map(entry => [entry.session === files.sessionId ? 'frame' : 'page', entry.enabled]), [['page', true], ['frame', true]]);
  const input = files.window.document.getElementById('picked');
  browser.emit(tab(), 'Page.fileChooserOpened', {frameId: files.id, mode: 'selectMultiple', backendNodeId: tab().backendNodeIdOf(input)}, files.sessionId);
  const chosen = await waited;
  assert.equal(chosen.isError, false, chosen.text);
  assert.match(chosen.text, /^true picked$/m);
  assert.deepEqual(browser.intercepts.slice(2).map(entry => entry.enabled), [false, false], 'both let go after');
});
