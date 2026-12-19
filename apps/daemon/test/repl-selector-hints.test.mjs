import assert from 'node:assert/strict';
import {test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';
import {standInBrowser} from './browser-standin.mjs';

const url = 'https://fixtures.test/aria-inbox';
const subject = 'Fixture account statement';
const html = `<!doctype html><title>Inbox fixture</title>
<div role="grid" aria-label="Search results">
  <div role="row" aria-label="First message" tabindex="0" id="message">
    <span role="gridcell">Fixture account statement</span>
    <span role="gridcell"><span role="link" tabindex="0" aria-label="Open first message" id="open">Read conversation</span></span>
    <span role="gridcell"><button aria-label="Fixture account statement PDF attachment" id="attachment">Fixture account statement.pdf</button></span>
    <span role="gridcell"><input type="password" aria-label="Password fixture" value="Fixture account statement sensitive-password-value"></span>
    <span role="gridcell"><input type="text" aria-label="Search box fixture" value="Fixture account statement sensitive-input-value"></span>
    <span hidden>Fixture account statement hidden-page-text</span>
  </div>
  <div role="row"><span role="gridcell">Unrelated</span><span role="gridcell"><span role="link" tabindex="0" aria-label="Open other message">Open other</span></span></div>
</div>
<a href="#other" id="literal">Another message</a>`;
const text = result => result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');

test('a literal anchor miss reports observed semantic choices for the same subject without clicking', async () => {
  const server = await startTestDaemon();
  const browser = standInBrowser({pages: {[url]: html}});
  const trace = [];
  const reply = browser.answer;
  browser.answer = async command => {
    const action = command.params?.command;
    if (action?.method === 'Aux.debuggerDispatch') trace.push([action.params.method, action.params.params.expression, action.params.params.type]);
    return reply(command);
  };
  const lookups = () => trace.filter(([, code]) => code?.includes('.selectorHints(')).length;
  let repl;
  try {
    server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Synthetic/Default'});
    await browser.connect(server, await server.token());
    const {createBoundCdp} = await server.bundle.loadBrowser();
    const {createReplSession} = await server.bundle.loadRepl();
    const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'semantic-selector-fixture', windowId: 7});
    repl = await createReplSession({tab});
    const observed = text(await repl.run(`page = await openTab(${JSON.stringify(url)}); console.log((await snapshot()).tree)`));
    const link = observed.match(/link "Open first message" \[ref=(e\d+)\]/)?.[1];
    const attachment = observed.match(/button "Fixture account statement PDF attachment" \[ref=(e\d+)\]/)?.[1];
    assert.ok(link && attachment, observed);
    assert.match(observed, /row "First message"/);
    assert.match(observed, /gridcell "Fixture account statement"/);
    await repl.run(`await page.evaluate(() => {
      document.body.dataset.clicks = '';
      document.addEventListener('click', event => { event.preventDefault(); document.body.dataset.clicks += event.target.id + ';'; });
    })`);
    const miss = await repl.run(`await page.locator('a').filter({hasText:${JSON.stringify(subject)}}).first().click({timeout:0})`);
    assert.equal(miss.isError, true);
    assert.match(text(miss), /No element matches a:has-text/);
    assert.match(text(miss), /Recent snapshot preview/);
    assert.match(text(miss), /snapshot\(page, \{ find: "target text" \}\)/);
    assert.doesNotMatch(text(miss), /sensitive-password-value|sensitive-input-value|hidden-page-text|Password fixture|Search box fixture/);
    assert.equal(text(await repl.run("console.log('clicks', await page.evaluate(() => document.body.dataset.clicks))")).trim(), 'clicks');
    assert.match(text(miss), new RegExp(`link "Open first message" \\[ref=${link}\\]`));
    assert.match(text(miss), new RegExp(`button "Fixture account statement PDF attachment" \\[ref=${attachment}\\]`));
    assert.doesNotMatch(text(miss), /Open other message/);
    assert.equal(lookups(), 1);

    // The hint does not click. A later action can explicitly use the verified link ref.
    const pointerStart = trace.length;
    const chosen = await repl.run(`await page.locator(${JSON.stringify(link)}).click({force:true})`);
    assert.equal(chosen.isError, undefined, text(chosen));
    assert.match(text(await repl.run("console.log(await page.evaluate(() => document.body.dataset.clicks))")), /^open;$/m);
    const pointerEvents = trace.slice(pointerStart).filter(([method]) => method === 'Input.dispatchMouseEvent');
    assert.deepEqual(pointerEvents.map(([, , type]) => type), ['mouseMoved', 'mousePressed', 'mouseReleased'],
      'the semantic link receives one real pointer click');
    assert.equal(lookups(), 1, 'the chosen ref action does no diagnostic lookup');

    const scoped = await repl.run(`await page.locator('#message + div').locator('a').filter({hasText:${JSON.stringify(subject)}}).click({timeout:0})`);
    assert.doesNotMatch(text(scoped), /Recent snapshot preview/);
    await repl.run(`await page.evaluate(() => document.querySelector('#open').setAttribute('aria-label', 'Recycled message'))`);
    const stale = await repl.run(`await page.locator(${JSON.stringify(link)}).click({timeout:0})`);
    assert.match(text(stale), /no longer identifies an element/);
    assert.doesNotMatch(text(stale), /Recent snapshot preview/);
    const afterChange = await repl.run(`await page.locator('a').filter({hasText:${JSON.stringify(subject)}}).click({timeout:0})`);
    assert.match(text(afterChange), /PDF attachment/);
    assert.doesNotMatch(text(afterChange), /Open first message|Recycled message/);
    const beforeLiteral = lookups();
    const literalStart = trace.length;
    const literal = await repl.run(`await page.locator('a').filter({hasText:'Another message'}).click({force:true})`);
    assert.equal(literal.isError, undefined, text(literal));
    assert.equal(trace.slice(literalStart).some(([method, , type]) => method === 'Input.dispatchMouseEvent' && type === 'mousePressed'), true, 'visible destination anchors receive trusted pointer clicks');
    assert.equal(lookups(), beforeLiteral, 'the successful literal CSS action does no diagnostic lookup');
  } finally {
    await repl?.dispose();
    browser.close();
    await server.close();
  }
});
