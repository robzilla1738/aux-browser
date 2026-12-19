#!/usr/bin/env node
import {execFile, spawn} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {constants, homedir, tmpdir} from 'node:os';
import path from 'node:path';
import {captureName, lookAttributes, NEEDS_THE_BROWSER, SIZES, stepOf} from './steps.mjs';

const APP = path.join(import.meta.dirname, '../..');
const PREVIEW = path.join(APP, '.preview/dist');
const OUT = path.join(APP, '../../out/screens/aux');
/** The preview's own controls, hidden before a capture. */
const PREVIEW_CHROME = ['.preview__bar', '#preview-bar', '#preview-said', '#root > header', '.preview__section > h2', '.preview__states', '.preview__log'];
/** Share of pixels that may differ (by more than a rounding step) and still pass. */
const MOST_DIFFERENT = 0.001;

function chromium() {
  const cache = path.join(homedir(), 'Library/Caches/ms-playwright');
  const shells = existsSync(cache) ? readdirSync(cache).filter(name => name.startsWith('chromium_headless_shell-')).sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1])) : [];
  for (const shell of shells)
    for (const build of readdirSync(path.join(cache, shell))) {
      const binary = path.join(cache, shell, build, 'chrome-headless-shell');
      if (existsSync(binary)) return binary;
    }
  throw new Error('No Playwright headless Chromium in ~/Library/Caches/ms-playwright.');
}

/** The preview build over HTTP on a free port. */
async function serve(root) {
  const types = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.wav': 'audio/wav', '.wasm': 'application/wasm', '.webp': 'image/webp'};
  const server = createServer((request, response) => {
    const file = path.join(root, decodeURIComponent(new URL(request.url, 'http://x').pathname));
    if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) return void response.writeHead(404).end();
    response.writeHead(200, {'content-type': types[path.extname(file)] ?? 'application/octet-stream'}).end(readFileSync(file));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {origin: `http://127.0.0.1:${server.address().port}`, close: () => server.close()};
}

const live = new Map();
/** Ends one browser: its whole process group, then its home. Synchronous, so it runs from an exit handler. */
function endBrowser(pid) {
  const home = live.get(pid);
  if (home === undefined) return;
  live.delete(pid);
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
  rmSync(home, {recursive: true, force: true});
}
const endAll = () => [...live.keys()].forEach(endBrowser);
process.on('exit', endAll);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => (endAll(), process.exit(128 + constants.signals[signal])));
process.on('uncaughtException', error => (endAll(), console.error(error), process.exit(1)));
process.on('unhandledRejection', error => (endAll(), console.error(error), process.exit(1)));
/** No browser outlives a run, which is minutes. */
const BROWSER_LIMIT_S = 20 * 60;
/** Ends the browser's group once this run is gone or the limit passes, whichever is first. */
function watchdog(pid, home) {
  const script = `end=$(( $(date +%s) + ${BROWSER_LIMIT_S} )); while kill -0 ${process.pid} 2>/dev/null && kill -0 ${pid} 2>/dev/null && [ $(date +%s) -lt $end ]; do sleep 1; done; `
    + `kill -KILL -${pid} 2>/dev/null; rm -rf '${home.replace(/'/g, `'\\''`)}'`;
  spawn('/bin/sh', ['-c', script], {detached: true, stdio: 'ignore'}).unref();
}
/** Whether a SecurityAgent window (a Keychain or authorisation prompt) is on screen; reading window owners asks no permission. */
const PROMPT_CHECK = 'ObjC.import("CoreGraphics"); const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0))) || []; '
  + 'list.some(w => w.kCGWindowOwnerName === "SecurityAgent") ? "prompt" : "none"';
const promptTimer = setInterval(() => {
  if (!live.size) return;
  execFile('osascript', ['-l', 'JavaScript', '-e', PROMPT_CHECK], {timeout: 5000}, (error, stdout) => {
    if (error || stdout.trim() !== 'prompt' || !live.size) return;
    endAll();
    console.error('a SecurityAgent prompt showed while the browser ran: it was ended (the prompt left unanswered) and the run stopped');
    process.exit(3);
  });
}, 500);
promptTimer.unref();

/** Headless Chromium and one page in it, over the DevTools protocol: its own home and profile, a mock Keychain and plain
 * password storage, so nothing it does reaches the person's Keychain or browser data. */
async function browser() {
  const root = mkdtempSync(path.join(tmpdir(), 'aux-screens-'));
  const home = path.join(root, 'home');
  mkdirSync(home);
  const flags = ['--remote-debugging-port=0', `--user-data-dir=${path.join(root, 'profile')}`, '--use-mock-keychain', '--password-store=basic', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--force-color-profile=srgb', '--font-render-hinting=none', 'about:blank'];
  const child = spawn(chromium(), flags, {stdio: ['ignore', 'ignore', 'pipe'], detached: true, env: {...process.env, HOME: home, CFFIXED_USER_HOME: home}});
  live.set(child.pid, root);
  watchdog(child.pid, root);
  child.once('exit', () => endBrowser(child.pid));
  const endpoint = await new Promise((resolve, reject) => {
    let log = '';
    child.stderr.on('data', chunk => {
      log += chunk;
      const found = /DevTools listening on (ws:\/\/\S+)/.exec(log);
      if (found) resolve(found[1]);
    });
    child.once('exit', code => reject(new Error(`Chromium exited (${code}): ${log.slice(-400)}`)));
  });
  const socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => ((socket.onopen = resolve), (socket.onerror = reject)));
  const waiting = new Map(), events = [];
  let serial = 0;
  socket.onmessage = ({data}) => {
    const message = JSON.parse(data);
    if (message.id && waiting.has(message.id)) {
      const {resolve, reject} = waiting.get(message.id);
      waiting.delete(message.id);
      message.error ? reject(new Error(message.error.message)) : resolve(message.result);
    } else for (const listener of events) listener(message);
  };
  const call = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++serial;
    waiting.set(id, {resolve, reject});
    socket.send(JSON.stringify({id, method, params, ...(sessionId ? {sessionId} : {})}));
  });
  const {targetId} = await call('Target.createTarget', {url: 'about:blank'});
  const {sessionId} = await call('Target.attachToTarget', {targetId, flatten: true});
  const send = (method, params) => call(method, params, sessionId);
  await send('Page.enable');
  await send('Animation.enable');
  const evaluate = async expression => {
    const {result, exceptionDetails} = await send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const loaded = () => new Promise(resolve => {
    const listener = message => message.sessionId === sessionId && message.method === 'Page.loadEventFired' && (events.splice(events.indexOf(listener), 1), resolve());
    events.push(listener);
  });
  return {
    send, evaluate,
    async open(url) {
      const done = loaded();
      await send('Page.navigate', {url});
      await Promise.race([done, new Promise(resolve => setTimeout(resolve, 10_000))]);
    },
    close() {
      socket.close();
      endBrowser(child.pid);
    },
  };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** The index of previews' links, as {href, label}. */
async function previewLinks(page, origin) {
  await page.open(`${origin}/aux-preview.html`);
  await sleep(300);
  return page.evaluate(`[...document.querySelectorAll('li > a')].map(link => ({href: link.getAttribute('href'), label: link.textContent.trim()}))`);
}

/** One capture: the look set before the page's scripts run, the preview's controls hidden, taken once two frames agree. */
async function capture(page, origin, {href, look, size, subject}) {
  const {width, height, panel} = SIZES[size];
  const attributes = lookAttributes(look);
  await page.send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 2, mobile: false});
  await page.send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: attributes.auxScheme}]});
  const {identifier} = await page.send('Page.addScriptToEvaluateOnNewDocument', {source: `
    try { localStorage.setItem('theme', ${JSON.stringify(attributes.auxScheme)}); } catch {}
    const look = ${JSON.stringify(attributes)};
    const apply = () => { for (const [name, value] of Object.entries(look)) document.documentElement.dataset[name] = value; };
    apply();
    new MutationObserver(apply).observe(document.documentElement, {attributes: true, attributeFilter: ['data-aux-scheme', 'data-aux-style']});`});
  await page.open(`${origin}/${href}`);
  await page.send('Page.removeScriptToEvaluateOnNewDocument', {identifier});
  const hide = `${PREVIEW_CHROME.join(', ')} { display: none !important; } * { caret-color: transparent !important; }${panel ? ` .preview__stage[data-frame='panel'] { width: ${panel}px !important; }` : ''}`;
  await page.evaluate(`document.head.append(Object.assign(document.createElement('style'), {textContent: ${JSON.stringify(hide)}}))`);
  await page.evaluate('document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))');
  await sleep(500);
  const clip = subject
    ? await page.evaluate(`(() => { const box = document.querySelector(${JSON.stringify(subject)})?.getBoundingClientRect(); return box && box.width && box.height ? {x: box.x, y: box.y, width: box.width, height: box.height, scale: 1} : null; })()`)
    : null;
  // Animations stop where they are, so a spinner or a pulse is the same picture twice; script-driven changes still show.
  await page.send('Animation.setPlaybackRate', {playbackRate: 0});
  let last = '', settled = false;
  for (let attempt = 0; attempt < 8 && !settled; attempt++) {
    const {data} = await page.send('Page.captureScreenshot', {format: 'png', ...(clip ? {clip} : {})});
    settled = data === last;
    last = data;
    if (!settled) await sleep(250);
  }
  await page.send('Animation.setPlaybackRate', {playbackRate: 1});
  return {png: Buffer.from(last, 'base64'), settled, missing: Boolean(subject && !clip)};
}

async function runCapture(options) {
  if (!existsSync(path.join(PREVIEW, 'aux-preview.html'))) throw new Error('No preview build: run pnpm build:preview first.');
  const out = path.resolve(options.out ?? OUT);
  mkdirSync(out, {recursive: true});
  const server = await serve(PREVIEW), page = await browser();
  const manifest = [];
  try {
    const links = await previewLinks(page, server.origin);
    const cases = links.flatMap(({href, label}) => {
      const step = stepOf(href, label);
      return step ? step.sizes.flatMap(size => step.looks.map(look => ({...step, href, size, look}))) : [];
    }).filter(each => !options.only || options.only.split(' ').every(word => ` ${each.step} ${each.state} ${each.look} ${each.size} `.includes(word)));
    for (const [at, each] of cases.entries()) {
      const name = captureName(each);
      const {png, settled, missing} = await capture(page, server.origin, each);
      writeFileSync(path.join(out, name), png);
      manifest.push({name, step: each.step, look: each.look, size: each.size, state: each.state, href: each.href, settled, ...(missing ? {missing: each.subject} : {})});
      process.stdout.write(`\r${at + 1}/${cases.length} ${name.padEnd(100).slice(0, 100)}`);
    }
  } finally {
    await page.close();
    server.close();
  }
  writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 1));
  const steps = [...new Set(manifest.map(each => each.step))].sort();
  console.log(`\n${manifest.length} captures of ${steps.length} steps (${steps.join(' ')}) in ${out}; ${manifest.filter(each => !each.settled).length} still moving, ${manifest.filter(each => each.missing).length} without their subject`);
}

/** Pixels compared in the browser: the share that differs, and a sheet (reference | capture | differences in red). */
const DIFF = `async ([reference, captured]) => {
  const load = source => new Promise((resolve, reject) => { const image = new Image(); image.onload = () => resolve(image); image.onerror = reject; image.src = 'data:image/png;base64,' + source; });
  const [a, b] = await Promise.all([load(reference), load(captured)]);
  const width = Math.max(a.width, b.width), height = Math.max(a.height, b.height);
  const pixels = image => { const canvas = new OffscreenCanvas(width, height), context = canvas.getContext('2d'); context.drawImage(image, 0, 0); return context.getImageData(0, 0, width, height).data; };
  const [one, two] = [pixels(a), pixels(b)];
  const sheet = new OffscreenCanvas(width * 3, height), context = sheet.getContext('2d');
  context.drawImage(a, 0, 0); context.drawImage(b, width, 0);
  const marks = context.createImageData(width, height);
  let different = 0;
  for (let at = 0; at < one.length; at += 4) {
    const isDifferent = Math.abs(one[at] - two[at]) > 8 || Math.abs(one[at + 1] - two[at + 1]) > 8 || Math.abs(one[at + 2] - two[at + 2]) > 8 || Math.abs(one[at + 3] - two[at + 3]) > 8;
    if (isDifferent) different++;
    const grey = (two[at] + two[at + 1] + two[at + 2]) / 3 * 0.3 + 178;
    marks.data.set(isDifferent ? [230, 30, 30, 255] : [grey, grey, grey, 255], at);
  }
  context.putImageData(marks, width * 2, 0);
  const blob = await sheet.convertToBlob({type: 'image/png'});
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = ''; for (let at = 0; at < bytes.length; at += 32768) binary += String.fromCharCode(...bytes.subarray(at, at + 32768));
  return {share: different / (width * height), sameSize: a.width === b.width && a.height === b.height, sizes: [a.width, a.height, b.width, b.height], sheet: btoa(binary)};
}`;

async function runCompare(referenceFolder, capturesFolder = OUT) {
  const captures = path.resolve(capturesFolder), references = path.resolve(referenceFolder);
  const manifest = JSON.parse(readFileSync(path.join(captures, 'manifest.json'), 'utf8'));
  const sheets = path.join(captures, 'compared');
  mkdirSync(sheets, {recursive: true});
  const page = await browser();
  const lines = [];
  try {
    await page.open('about:blank');
    for (const each of manifest) {
      const reference = path.join(references, each.name), mine = path.join(captures, each.name);
      if (!existsSync(reference)) {
        lines.push(`${each.step} ${each.look} NO-REFERENCE ${each.state} (${each.size}) ${each.name}`);
        continue;
      }
      const result = await page.evaluate(`(${DIFF})(${JSON.stringify([readFileSync(reference, 'base64'), readFileSync(mine, 'base64')])})`);
      const sheet = path.join(sheets, each.name);
      writeFileSync(sheet, Buffer.from(result.sheet, 'base64'));
      const passes = result.sameSize && result.share <= MOST_DIFFERENT;
      const differs = result.sameSize ? `${(result.share * 100).toFixed(2)}% of pixels differ` : `size ${result.sizes[0]}x${result.sizes[1]} against ${result.sizes[2]}x${result.sizes[3]}`;
      lines.push(`${each.step} ${each.look} ${passes ? 'PASS' : 'FAIL'} ${each.state} (${each.size})${passes ? '' : `: ${differs}`} ${each.name} compared/${each.name}`);
    }
  } finally {
    await page.close();
  }
  const covered = new Set(manifest.map(each => each.step));
  const elsewhere = Object.entries(NEEDS_THE_BROWSER).map(([step, why]) => `- ${step}${covered.has(step) ? ' (in part)' : ''}: ${why}`);
  const counts = ['PASS', 'FAIL', 'NO-REFERENCE'].map(kind => `${lines.filter(line => line.split(' ')[2] === kind).length} ${kind}`).join(', ');
  writeFileSync(path.join(captures, 'report.md'), `# Screens run over the preview\n\n${counts}, against ${references}. Form of screens-run.md 7: each line names the capture (the reference has the same name), and a sheet in compared/ shows the reference, the capture and the differences in red.\n\n\`\`\`\n${lines.join('\n')}\n\`\`\`\n\n## Still in the real browser\n\n${elsewhere.join('\n')}\n`);
  console.log(`${counts}; report in ${path.join(captures, 'report.md')}`);
}

const [command, ...rest] = process.argv.slice(2);
const option = name => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
if (command === 'capture') await runCapture({only: option('--only'), out: option('--out')});
else if (command === 'compare' && rest[0]) await runCompare(rest[0], rest[1]);
else {
  console.log(readFileSync(import.meta.filename, 'utf8').split('\n').slice(1, 16).map(line => line.replace(/^\/\/ ?/, '')).join('\n'));
  process.exitCode = 2;
}
