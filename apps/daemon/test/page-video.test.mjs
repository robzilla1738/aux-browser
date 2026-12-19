import assert from 'node:assert/strict';
import {chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Writable} from 'node:stream';
import {after, before, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';
import {standInBrowser} from './browser-standin.mjs';
import {processNotStarted} from '../src/tools/shell.ts';

const bin = mkdtempSync(path.join(tmpdir(), 'aux-video-bin-')), empty = mkdtempSync(path.join(tmpdir(), 'aux-video-none-'));
writeFileSync(path.join(bin, 'ffmpeg'), '#!/bin/sh\nexit 0\n');
chmodSync(path.join(bin, 'ffmpeg'), 0o755);
const launches = [];
/** How the stand-in ffmpeg behaves: `ok`; `epipe` (it closes its input at the first frame, as one that lacks the encoder
 * does); `slow` (it takes 80 ms per frame, so its input fills); `stuck` (it takes the first frame and never another, so its
 * input stays full until it dies); `unstarted` (it could not be started: its `done` fails). */
let ffmpegMode = 'ok';
/** ffmpeg's stand-in: the frames on its input counted, the count written as the output file when the input ends. */
const launcher = (file, args, {cwd}) => {
  let frames = 0, ended = () => {};
  const mode = ffmpegMode, done = mode === 'unstarted' ? Promise.reject(processNotStarted(new Error('spawn ffmpeg EACCES'))) : new Promise(resolve => { ended = resolve; });
  const launch = {file, args, cwd, killed: false, mostQueued: 0, die: () => ended({exitCode: 1, signal: null})};
  const stdin = new Writable({highWaterMark: mode === 'slow' || mode === 'stuck' ? 8 : 16_384, write(chunk, _encoding, next) {
    if (mode === 'epipe') {
      next(Object.assign(new Error('write EPIPE'), {code: 'EPIPE'}));
      setTimeout(() => ended({exitCode: 1, signal: null}), 5);
      return;
    }
    frames++;
    if (mode === 'stuck') return;
    mode === 'slow' ? setTimeout(next, 80) : next();
  }, final(next) {
    writeFileSync(args.at(-1), `frames=${frames}`);
    next();
    ended({exitCode: 0, signal: null});
  }});
  // How much ever waited in the pipe at once: with backpressure kept, never more than a frame or two.
  const write = stdin.write.bind(stdin);
  stdin.write = (...given) => {
    const answer = write(...given);
    launch.mostQueued = Math.max(launch.mostQueued, stdin.writableLength);
    return answer;
  };
  launches.push(launch);
  return {done, kill: () => { launch.killed = true; ended({exitCode: null, signal: 'SIGKILL'}); }, stdin};
};
const asked = [], saved = new Map(), versions = new Map();
let saveFails = false, removeFails = false;
const files = {
  async ensurePath(file, mode, source) { asked.push({file, mode, source}); return `/task/${file}`; },
  async save(file, bytes) {
    if (saveFails) throw new Error('The original file.access permission receipt is required');
    saved.set(file, Buffer.from(bytes).toString());
    versions.set(file, Symbol(file));
    return `/task/${file}`;
  },
  async load() { throw new Error('no reads here'); },
  async saveOwned(file, bytes) {
    const path = await files.save(file, bytes), original = versions.get(file);
    return {path, async remove() {
      if (removeFails || saved.has(file) && versions.get(file) !== original) throw new Error('Saved browser file identity changed');
      saved.delete(file);
    }};
  },
};
const server = await startTestDaemon(), browser = standInBrowser();
let repl, run, loginPath = bin;
const launchHost = {launcher, loginPath: async () => loginPath, bundledFfmpeg: undefined};
before(async () => {
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
  const {createBoundCdp} = await server.bundle.loadBrowser(), {createReplSession} = await server.bundle.loadRepl();
  const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-1', windowId: 7});
  repl = await createReplSession({tab, timeoutMs: 20_000, naturalInput: false, files, launch: launchHost});
  run = async code => {
    const result = await repl.run(code);
    return {text: result.content.filter(part => part.type === 'text').map(part => part.text).join('\n'), isError: !!result.isError};
  };
  assert.equal((await run('page = await openTab("https://fixtures.test/short.html")')).isError, false);
});
after(async () => {
  await repl?.dispose();
  browser.close();
  await server.close();
  rmSync(bin, {recursive: true, force: true});
  rmSync(empty, {recursive: true, force: true});
});

test('start asks the path as a write and feeds the screencast to ffmpeg; stop writes the file there and a copy; a second start, or a stop with none, is refused', async () => {
  const recorded = await run(`const video = page.video()
await video.start({path: "clips/run.webm"})
// The page's one video: asked again, it is the one recording.
console.log(await page.video().start().catch(error => error.message))
console.log(video.path())
await sleep(200)
await video.stop({path: "clips/copy.webm"})
console.log(video.path())
console.log(await video.stop().catch(error => error.message))`);
  assert.equal(recorded.isError, false, recorded.text);
  assert.match(recorded.text, /^Video recording is already active\.\nclips\/run\.webm\n\/task\/clips\/run\.webm\nVideo recording has not been started\.$/m);
  assert.deepEqual(asked.findLast(({source}) => source === 'page.video'), {file: 'clips/run.webm', mode: 'write', source: 'page.video'});
  const {args} = launches.at(-1);
  assert.deepEqual(args.slice(0, 9), ['-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', '25']);
  assert.ok(args.includes('libvpx') && args.includes('scale=800:534'), args.join(' '));
  assert.deepEqual(browser.screencasts.at(-1), {format: 'jpeg', quality: 90, maxWidth: 800, maxHeight: 534});
  // About 200 ms at 25 frames a second, each frame held until the next, and the last screenshot.
  const frames = Number(saved.get('clips/run.webm').slice('frames='.length));
  assert.ok(frames >= 4 && frames <= 12, `frames=${frames}`);
  assert.equal(saved.get('clips/copy.webm'), saved.get('clips/run.webm'));
});

test('the packaged MP4 encoder uses VideoToolbox without searching the user PATH', async () => {
  launchHost.bundledFfmpeg = '/sealed/Aux.app/Contents/Resources/aux/agent-runtime/native/bin/ffmpeg';
  const previous = loginPath;
  loginPath = empty;
  try {
    const result = await run('await page.video().start({path: "bundled.mp4"}); await sleep(50); await page.video().stop()');
    assert.equal(result.isError, false, result.text);
    const {file, args} = launches.at(-1);
    assert.equal(file, launchHost.bundledFfmpeg);
    assert.ok(args.includes('h264_videotoolbox') && args.includes('-allow_sw') && !args.includes('libx264'));
    assert.ok(saved.has('bundled.mp4'));
  } finally {
    launchHost.bundledFfmpeg = undefined;
    loginPath = previous;
  }
});

test('mp4 by its path, a size and frame rate given; saveAs while recording waits for stop; delete; a /tmp path is the chat\'s tmp', async () => {
  const recorded = await run(`const clip = page.video()
await clip.start({path: "/tmp/demo.mp4", size: {width: 641, height: 359}, framerate: 10, quality: 50})
const copied = clip.saveAs("later.mp4").then(() => "copied")
await sleep(100)
await clip.stop()
console.log(await copied)
await clip.saveAs("again.mp4")
await clip.delete()`);
  assert.equal(recorded.isError, false, recorded.text);
  assert.match(recorded.text, /^copied$/m);
  assert.deepEqual(asked.findLast(({source}) => source === 'page.video'), {file: 'tmp/demo.mp4', mode: 'write', source: 'page.video'});
  const {args} = launches.at(-1);
  assert.ok(args.includes('libx264') && args.includes('scale=642:360') && args.join(' ').includes('-framerate 10'), args.join(' '));
  assert.deepEqual(browser.screencasts.at(-1), {format: 'jpeg', quality: 50, maxWidth: 642, maxHeight: 360});
  assert.equal(saved.has('/tmp/demo.mp4'), false, 'delete removes its saved original');
  assert.ok(saved.has('later.mp4') && saved.get('later.mp4') === saved.get('again.mp4'), 'saveAs copies remain');
});

test('delete reports native identity refusal and keeps the saved recording available for a retry', async () => {
  await run('await page.video().start({path: "changed.webm"}); await sleep(50); await page.video().stop()');
  removeFails = true;
  try {
    const refused = await run('await page.video().delete()');
    assert.equal(refused.isError, true);
    assert.match(refused.text, /Saved browser file identity changed/);
    assert.ok(saved.has('changed.webm'));
  } finally {
    removeFails = false;
  }
  const removed = await run('await page.video().delete(); await page.video().delete(); console.log(page.video().path())');
  assert.equal(removed.isError, false, removed.text);
  assert.match(removed.text, /^null$/m);
  assert.equal(saved.has('changed.webm'), false);
});

test('copies onto the original recording path retain its removal owner', async () => {
  const copies = [
    ['finished', 'await same.stop(); await same.saveAs(samePath);'],
    ['stop', 'await same.stop({path: samePath});'],
    ['queued', 'var savedCopy = same.saveAs(samePath); await same.stop(); await savedCopy;'],
  ];
  for (const [mode, copy] of copies) {
    const result = await run(`var same = page.video(), samePath = "same-${mode}.webm";
await same.start({path: samePath}); await sleep(50);
${copy}
await same.delete();`);
    assert.equal(result.isError, false, `${mode}: ${result.text}`);
    assert.equal(saved.has(`same-${mode}.webm`), false);
  }
});

test('two page videos saved at the same path retain distinct native publication identities', async () => {
  const result = await run(`const firstVideo = page.video();
await firstVideo.start({path: "reused.webm"}); await sleep(50); await firstVideo.stop();
const replacementPage = await openTab("https://fixtures.test/short.html");
const secondVideo = replacementPage.video();
await secondVideo.start({path: "reused.webm"}); await sleep(50); await secondVideo.stop();
console.log(await firstVideo.delete().catch(error => error.message));
await secondVideo.delete(); await firstVideo.delete(); await replacementPage.close();`);
  assert.equal(result.isError, false, result.text);
  assert.match(result.text, /Saved browser file identity changed/);
  assert.equal(saved.has('reused.webm'), false);
});

test('without ffmpeg it says so; closing the page finishes its video', async () => {
  loginPath = empty;
  const savedPath = process.env.PATH;
  process.env.PATH = empty;
  try {
    const missing = await run('await page.video().start({path: "none.webm"})');
    assert.equal(missing.isError, true);
    assert.match(missing.text, /page\.video\(\) needs ffmpeg on this Mac \(brew install ffmpeg\)\./);
  } finally {
    loginPath = bin;
    process.env.PATH = savedPath;
  }
  const closed = await run(`const other = await openTab("https://fixtures.test/short.html")
await other.video().start({path: "closing.webm"})
await sleep(100)
await closeTab(other)
console.log(other.video().path())`);
  assert.equal(closed.isError, false, closed.text);
  assert.match(closed.text, /^\/task\/closing\.webm$/m);
  assert.match(saved.get('closing.webm'), /^frames=\d+$/);
});

test('ffmpeg closing its input while frames are written ends the recording with a plain refusal; the daemon keeps running', async () => {
  ffmpegMode = 'epipe';
  try {
    const broken = await run(`const failing = page.video()
await failing.start({path: "broken.webm"})
await sleep(300)
console.log(await failing.stop().then(() => "stopped", error => error.message))
console.log(await failing.start({path: "again.webm"}).then(() => "started again", error => error.message))
await failing.stop().catch(() => undefined)`);
    assert.equal(broken.isError, false, broken.text);
    assert.match(broken.text, /^ffmpeg could not encode the video: write EPIPE$/m);
    assert.match(broken.text, /^started again$/m, 'the page can record again');
    assert.equal(existsSync(launches.at(-2).cwd), false, 'the broken recording left no folder');
  } finally {
    ffmpegMode = 'ok';
  }
  assert.equal((await run('console.log(1 + 1)')).text.trim(), '2');
});

test('a slow encoder keeps the recording\'s elapsed time and respects backpressure, including on a still page', async () => {
  ffmpegMode = 'slow';
  const tab = browser.tabs.get('T1');
  try {
    const still = await run(`const calm = page.video()
await calm.start({path: "still.webm", framerate: 25})
const calmStart = Date.now()
await sleep(200)`);
    assert.equal(still.isError, false, still.text);
    tab.still = true;
    await new Promise(resolve => setTimeout(resolve, 1200));
    tab.still = false;
    await new Promise(resolve => setTimeout(resolve, 200));
    const stopped = await run('const calmElapsed = Date.now() - calmStart\nawait calm.stop()\nconsole.log("elapsed", calmElapsed)\nconsole.log("saved", calm.path())');
    assert.equal(stopped.isError, false, stopped.text);
    const launch = launches.at(-1);
    // A frame being taken plus the last one (the 12-byte screenshot) at most; the old fill queued the whole gap at once.
    assert.ok(launch.mostQueued <= 40, `at most a couple of small frames waited in the pipe at once, not ${launch.mostQueued} bytes`);
    const frames = Number(saved.get('still.webm').slice('frames='.length));
    const elapsed = Number(/elapsed (\d+)/.exec(stopped.text)?.[1]);
    assert.ok(Math.abs(frames / 25 * 1000 - elapsed) < 120, `${frames} frames must retain ${elapsed} ms, even when encoding is slower than real time`);
  } finally {
    ffmpegMode = 'ok';
    tab.still = false;
  }
});

test('stop with ffmpeg\'s input full ends when ffmpeg dies, and is refused, never waiting forever', async () => {
  ffmpegMode = 'stuck';
  try {
    assert.equal((await run(`const jammed = page.video()
await jammed.start({path: "jammed.webm"})
await sleep(300)`)).isError, false);
    const launch = launches.at(-1), stopping = run('console.log(await jammed.stop().then(() => "stopped", error => error.message))');
    await new Promise(resolve => setTimeout(resolve, 200));
    launch.die();
    const answer = await Promise.race([stopping, new Promise(resolve => setTimeout(resolve, 3000, {text: 'still waiting'}))]);
    assert.match(answer.text, /^ffmpeg could not encode the video: exit 1$/m);
    assert.equal(existsSync(launch.cwd), false, 'its folder removed');
  } finally {
    ffmpegMode = 'ok';
  }
});

test('an ffmpeg that could not be started ends the recording with the refusal; nothing goes unhandled', async () => {
  ffmpegMode = 'unstarted';
  const unhandled = [], listen = reason => unhandled.push(reason);
  process.on('unhandledRejection', listen);
  try {
    const failed = await run(`const none = page.video()
await none.start({path: "none.webm"})
await sleep(100)
console.log(await none.stop().then(() => "stopped", error => error.message))`);
    assert.equal(failed.isError, false, failed.text);
    assert.match(failed.text, /^ffmpeg could not encode the video: spawn ffmpeg EACCES$/m);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', listen);
    ffmpegMode = 'ok';
  }
});

test('two starts at once: one records, the other is refused, and only one ffmpeg runs', async () => {
  const before = launches.length;
  const both = await run(`const twice = page.video()
const answers = await Promise.allSettled([twice.start({path: "one.webm"}), twice.start({path: "two.webm"})])
console.log(JSON.stringify(answers.map(answer => answer.status === "fulfilled" ? "started" : answer.reason.message)))
await twice.stop()`);
  assert.equal(both.isError, false, both.text);
  assert.match(both.text, /^\["started","Video recording is already active\."\]$/m);
  assert.equal(launches.length - before, 1);
});

test('a saveAs waiting for stop is told when stop cannot save; a new recording removes the last one\'s folder', async () => {
  saveFails = true;
  try {
    const failed = await run(`const kept = page.video()
await kept.start({path: "kept.webm"})
const copy = kept.saveAs("copy.webm").then(() => "copied", error => "refused: " + error.message)
await sleep(100)
console.log(await kept.stop().then(() => "stopped", error => error.message))
console.log(await copy)`);
    assert.equal(failed.isError, false, failed.text);
    assert.match(failed.text, /^The original file\.access permission receipt is required\nrefused: The original file\.access permission receipt is required$/m);
    assert.equal(existsSync(launches.at(-1).cwd), false);
  } finally {
    saveFails = false;
  }
  await run('const first = page.video()\nawait first.start({path: "first.webm"})\nawait sleep(100)\nawait first.stop()');
  const folder = launches.at(-1).cwd;
  assert.equal(existsSync(folder), true, 'a finished video keeps its working copy for saveAs');
  await run('await page.video().start({path: "second.webm"})\nawait sleep(100)\nawait page.video().stop()');
  assert.equal(existsSync(folder), false, 'the next recording removed it');
});

test('a recording whose REPL is closed ends unsaved: ffmpeg stopped, its folder removed', async () => {
  const {createBoundCdp} = await server.bundle.loadBrowser(), {createReplSession} = await server.bundle.loadRepl();
  const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'chat-2', windowId: 7});
  const other = await createReplSession({tab, timeoutMs: 20_000, naturalInput: false, files, launch: {launcher, loginPath: async () => bin}});
  const started = await other.run('page = await openTab("https://fixtures.test/short.html")\nawait page.video().start({path: "left.webm"})\nawait sleep(100)');
  assert.equal(!!started.isError, false);
  const launch = launches.at(-1);
  await other.dispose();
  assert.equal(launch.killed, true);
  assert.equal(existsSync(launch.cwd), false);
  assert.equal(saved.has('left.webm'), false);
});
