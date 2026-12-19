import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';
import {standInBrowser} from './browser-standin.mjs';

const {createReplFiles} = await import(new URL('../src/repl/files.ts', import.meta.url).href);
const TASK = '/home/u/task/chat-dl', FORM = 'https://fixtures.test/upload-form';
const browser = standInBrowser({pages: {[FORM]: `<!doctype html><html><body><form><label>Report <span id="pick">Choose</span><input id="file" type="file" multiple></label></form></body></html>`}});
const asked = [], waits = [], published = [], disk = new Map([[`${TASK}/report.pdf`, Buffer.from('%PDF report')]]);
const answer = browser.answer;
browser.answer = command => {
  const inner = command.params?.command;
  if (inner?.method === 'Aux.waitBoundDownload') {
    waits.push(inner.params);
    return {downloadId: 41, guid: inner.params.guid, filename: 'invoice.csv', size: 5, chunks: [Buffer.from('a,b').toString('base64'), Buffer.from('\n1').toString('base64')]};
  }
  return answer(command);
};
const scope = {
  publishBrowserDownload(bytes, name, destination) {
    const at = destination ?? `${TASK}/artifacts/browser-download-${'0'.repeat(32)}-${name}`;
    published.push([at, bytes.toString()]);
    disk.set(at, bytes);
    return at;
  },
  openReadFile(file) {
    const bytes = disk.get(file);
    let at = 0;
    return {size: bytes.length, read: () => bytes.subarray(at, at += 4), close() {}};
  },
  assertTaskSessionPath() {},
  awaited: async work => work(),
};
let server, repl, tool = 'call-1';
before(async () => {
  server = await startTestDaemon();
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
  const {createBoundCdp} = await server.bundle.loadBrowser(), {createReplSession} = await server.bundle.loadRepl();
  const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-dl', windowId: 7});
  const files = createReplFiles({scope, taskDir: TASK, permit: async access => void asked.push([access.mode, access.path, access.source]), toolCallId: () => tool});
  repl = await createReplSession({tab, timeoutMs: 20_000, files});
});
after(async () => {
  await repl?.dispose();
  browser.close();
  await server?.close();
});
const text = result => result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
const settle = () => new Promise(resolve => setTimeout(resolve, 30));

test('a download: the page\'s next one, fetched once through the bound exchange, published, then saved where the chat may write', async () => {
  await repl.run('page = await openTab("https://fixtures.test/article.html")');
  const tab = [...browser.tabs.values()].at(-1);
  setTimeout(() => browser.emit(tab, 'Page.downloadWillBegin', {frameId: `F-${tab.targetId}`, guid: 'g-1', url: 'https://fixtures.test/invoice.csv', suggestedFilename: 'invoice.csv'}), 300);
  const out = text(await repl.run('d = await page.waitForEvent("download")\nconsole.log(d.suggestedFilename(), d.url())\nconsole.log(await d.path())\nawait d.saveAs("bills/invoice.csv")\nconsole.log(await d.failure())'));
  assert.deepEqual(out.split('\n'), ['invoice.csv https://fixtures.test/invoice.csv', `${TASK}/artifacts/browser-download-${'0'.repeat(32)}-invoice.csv`, 'null']);
  assert.equal(waits.length, 1, 'one exchange for every member');
  // The first read asks for a segment (so a large file streams to disk); this stand-in answers the whole file, published as it is.
  assert.deepEqual(waits[0], {targetId: tab.targetId, startedAfterMs: waits[0].startedAfterMs, guid: 'g-1', expectedFilename: 'invoice.csv', range: {offset: 0, maxBytes: 16 * 1024 * 1024}});
  assert.deepEqual(published, [[`${TASK}/artifacts/browser-download-${'0'.repeat(32)}-invoice.csv`, 'a,b\n1'], [`${TASK}/artifacts/bills/invoice.csv`, 'a,b\n1']]);
  assert.deepEqual(asked, [['write', `${TASK}/artifacts/bills/invoice.csv`, 'download.saveAs']]);
  assert.match(text(await repl.run('await d.delete()\nd.url()')), /Download has been deleted\./);
  // No download within the timeout.
  assert.match(text(await repl.run('await page.waitForEvent("download", {timeout: 200})')), /The download event did not come within 200 ms\./);
});

test('a predicate from the REPL filters: it is called back during its step, and refused after it', async () => {
  const tab = [...browser.tabs.values()].at(-1);
  const begin = (guid, name) => browser.emit(tab, 'Page.downloadWillBegin', {frameId: `F-${tab.targetId}`, guid, url: `https://fixtures.test/${name}`, suggestedFilename: name});
  setTimeout(() => begin('g-2', 'notes.txt'), 200);
  setTimeout(() => begin('g-3', 'invoice.csv'), 400);
  const out = text(await repl.run('seen = []\nd2 = await page.waitForEvent("download", {predicate: d => (seen.push(d.suggestedFilename()), d.suggestedFilename().endsWith(".csv"))})\nconsole.log(d2.suggestedFilename(), seen.join(","))'));
  assert.equal(out, 'invoice.csv notes.txt,invoice.csv');
  const {createSandbox, CALLBACK_ENDED_MESSAGE} = await server.bundle.loadRepl();
  const kept = {};
  const sandbox = await createSandbox({globals: {keep: fn => (kept.fn = fn, kept.fn.__aux_call(2))}});
  assert.equal((await sandbox.run('console.log(await keep(x => x * 21))')).output, '42');
  await assert.rejects(kept.fn.__aux_call(2), {message: CALLBACK_ENDED_MESSAGE});
  sandbox.dispose();
});

test('setInputFiles: a path after the chat\'s read permission, through the label, by a DataTransfer; [] clears', async () => {
  asked.length = 0;
  await repl.run(`page = await openTab("${FORM}")`);
  const tab = [...browser.tabs.values()].at(-1), input = tab.window.document.getElementById('file');
  const changes = [];
  input.addEventListener('change', () => changes.push(input.files.length));
  await repl.run('await page.locator("#pick").setInputFiles("report.pdf")');
  assert.deepEqual([input.files.length, input.files[0]?.name, changes], [1, 'report.pdf', [1]]);
  assert.deepEqual(asked, [['read', `${TASK}/report.pdf`, 'locator.setInputFiles']]);
  await repl.run('await page.locator("#file").setInputFiles([])');
  assert.equal(input.files.length, 0);
  assert.match(text(await repl.run('await page.locator("#file").setInputFiles("../../etc/passwd")')), /escapes the session directory/);
});

test('a file chooser fills the input that opened it', async () => {
  asked.length = 0;
  const tab = [...browser.tabs.values()].at(-1), input = tab.window.document.getElementById('file');
  setTimeout(() => browser.emit(tab, 'Page.fileChooserOpened', {frameId: `F-${tab.targetId}`, mode: 'selectMultiple', backendNodeId: tab.backendNodeIdOf(input)}), 300);
  const out = text(await repl.run('chooser = await page.waitForEvent("filechooser")\nconsole.log(chooser.isMultiple())\nawait chooser.setFiles(["report.pdf"])'));
  await settle();
  assert.equal(out.split('\n')[0], 'true');
  assert.deepEqual([input.files.length, asked.length], [1, 1]);
  assert.ok(browser.commands.includes('Page.setInterceptFileChooserDialog'));
});
