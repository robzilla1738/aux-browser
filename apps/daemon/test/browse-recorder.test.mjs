import assert from 'node:assert/strict';
import {chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {bundledRecordingEncoder, createRecorder, ffmpegEncoder, HUNG, NO_FFMPEG, NOTHING} from '../src/browse/recorder.ts';

function setup({encoder} = {}) {
  const listeners = new Set(), sent = [], saved = [], spooled = [];
  const page = {targetId: 'T1', sessionId: 'S1', send: async (method, params) => void sent.push([method, params])};
  const recorder = createRecorder({currentPage: () => page, subscribe: listener => (listeners.add(listener), () => listeners.delete(listener)),
    save: async (file, bytes) => void saved.push([file, Buffer.from(bytes).toString()]), encoder: encoder ?? {encode: async (frames, fps) => (spooled.push(frames), Buffer.from(`${frames.length}@${fps}`))}});
  const frame = (at, id = 1) => listeners.forEach(listener => listener({sessionId: 'S1', method: 'Page.screencastFrame', params: {data: Buffer.from('jpeg').toString('base64'), sessionId: id, metadata: {timestamp: at}}}));
  return {page, recorder, sent, saved, frame, listeners, spooled};
}

test('the sealed app encoder needs no login shell or user installation', async () => {
  const executable = '/Applications/Aux.app/Contents/Resources/aux/apps/daemon/Aux Daemon.app/Contents/MacOS/aux-daemon';
  const bundledFfmpeg = bundledRecordingEncoder(executable);
  assert.equal(bundledFfmpeg, '/Applications/Aux.app/Contents/Resources/aux/agent-runtime/native/bin/ffmpeg');
  assert.throws(() => bundledRecordingEncoder('/usr/local/bin/node'), /packaged recording runtime/);
  const encoder = ffmpegEncoder({bundledFfmpeg, loginPath: () => { throw new Error('must not ask the login shell'); }, launch(file, args, options) {
    assert.equal(file, bundledFfmpeg);
    assert.equal(options.env.PATH, '/usr/bin:/bin');
    writeFileSync(args.at(-1), 'bundled-webm');
    return {done: Promise.resolve({exitCode: 0, signal: null}), kill() {}};
  }});
  const frames = mkdtempSync(path.join(tmpdir(), 'aux-frames-test-'));
  try {
    writeFileSync(path.join(frames, '0.jpg'), 'jpeg');
    assert.equal(Buffer.from(await encoder.encode([path.join(frames, '0.jpg')], 25)).toString(), 'bundled-webm');
  } finally {
    rmSync(frames, {recursive: true, force: true});
  }
});

test('a recording keeps its last seconds, acknowledges each frame, saves at its own rate and keeps recording', async () => {
  const {recorder, sent, saved, frame, spooled} = setup();
  await assert.rejects(recorder.save(undefined, 'run.webm'), {message: NOTHING});
  assert.deepEqual(await recorder.start(undefined, {seconds: 1}), {recording: true, seconds: 5}, 'at least 5 seconds');
  assert.deepEqual(sent[0], ['Page.startScreencast', {format: 'jpeg', quality: 70, maxWidth: 1280, maxHeight: 800, everyNthFrame: 2}]);
  for (let second = 0; second <= 20; second++) frame(1000 + second);
  assert.equal(sent.filter(([method]) => method === 'Page.screencastFrameAck').length, 21);
  assert.deepEqual(await recorder.save('run.webm'), {path: 'run.webm', seconds: 5});
  assert.deepEqual(saved, [['run.webm', '6@1']], 'the last 5 s: 6 frames at 1 per second');
  assert.deepEqual(spooled.at(-1).map(file => readFileSync(file, 'utf8')), Array(6).fill('jpeg'), 'the frames are read from disk');
  frame(1021);
  assert.equal((await recorder.save(undefined, 'again.webm')).path, 'again.webm', 'still recording after a save');
  assert.deepEqual(await recorder.stop(), {recording: false});
  assert.equal(sent.at(-1)[0], 'Page.stopScreencast');
});

test('the page closing ends the recording', async () => {
  const {recorder, frame, listeners} = setup();
  await recorder.start();
  frame(1);
  listeners.forEach(listener => listener({sessionId: 'S1', method: 'Target.detachedFromTarget', params: {sessionId: 'child-frame'}}));
  assert.equal(listeners.size, 1, 'a child frame detaching does not end the page recording');
  assert.equal((await recorder.save(undefined, 'before-close.webm')).path, 'before-close.webm');
  listeners.forEach(listener => listener({sessionId: 'S1', method: 'Target.detachedFromTarget', params: {}}));
  assert.equal(listeners.size, 0);
  await assert.rejects(recorder.save(undefined, 'x.webm'), {message: NOTHING});
});

test('closing the owning session stops every recording and unsubscribes', async () => {
  const {recorder, sent, listeners} = setup();
  await recorder.start();
  assert.equal(listeners.size, 1);
  await recorder.close();
  assert.equal(listeners.size, 0);
  assert.equal(sent.at(-1)[0], 'Page.stopScreencast');
});

test('the encoder: ffmpeg found on the login PATH and started through the launcher, at the recording\'s rate; missing or hung, it says so', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-ffmpeg-test-')), launched = [];
  try {
    const frames = ['a', 'b'].map(name => { const file = path.join(folder, `${name}.jpg`); writeFileSync(file, name); return file; });
    const none = ffmpegEncoder({launch: () => { throw new Error('should not launch'); }, loginPath: async () => folder});
    await assert.rejects(none.encode(frames, 2), {message: NO_FFMPEG});
    writeFileSync(path.join(folder, 'ffmpeg'), '#!/bin/sh\n');
    chmodSync(path.join(folder, 'ffmpeg'), 0o755);
    const working = ffmpegEncoder({loginPath: async () => folder, launch: (file, args, options) => {
      launched.push([file, args]);
      writeFileSync(args.at(-1), 'webm-bytes');
      return {done: Promise.resolve({exitCode: 0, signal: null}), kill() {}};
    }});
    assert.equal(Buffer.from(await working.encode(frames, 2)).toString(), 'webm-bytes');
    const [[file, args]] = launched;
    assert.equal(file, path.join(folder, 'ffmpeg'));
    assert.deepEqual(args.slice(args.indexOf('-framerate'), args.indexOf('-framerate') + 2), ['-framerate', '2']);
    for (const flag of ['libvpx', '1M', 'realtime']) assert.ok(args.includes(flag), flag);
    let killed;
    const hung = ffmpegEncoder({loginPath: async () => folder, limitMs: 30, launch: () => {
      let end;
      return {done: new Promise(resolve => { end = resolve; }), kill: signal => { killed = signal; end({exitCode: null, signal}); }};
    }});
    await assert.rejects(hung.encode(frames, 2), {message: HUNG});
    assert.equal(killed, 'SIGKILL');
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});

test('failed startScreencast cleans up map entry, listener, and temp dir; aged frames during save are unlinked', async () => {
  const {existsSync, readdirSync} = await import('node:fs');
  const listeners = new Set();
  const brokenPage = {targetId: 'T-fail', sessionId: 'S-fail', send: async () => { throw new Error('screencast refused'); }};
  const broken = createRecorder({currentPage: () => brokenPage, subscribe: l => (listeners.add(l), () => listeners.delete(l))});
  await assert.rejects(broken.start(brokenPage), /screencast refused/);
  assert.equal(listeners.size, 0, 'listener unsubscribed on start failure');
  await assert.rejects(broken.save(brokenPage, 'x.webm'), {message: NOTHING});

  // Aged frames dropped while save() is in progress must still be unlinked once onDisk assigns frame.file.
  let releaseEncode;
  const encodeStarted = new Promise(resolve => {
    const wait = resolve;
    releaseEncode = {wait};
  });
  let finishEncode;
  let capturedFiles = [];
  const {recorder, frame} = setup({encoder: {encode: async frames => {
    capturedFiles = [...frames];
    releaseEncode.wait();
    await new Promise(resolve => { finishEncode = resolve; });
    return Buffer.from('encoded');
  }}});
  await recorder.start(undefined, {seconds: 5});
  frame(1000, 1);
  const saving = recorder.save(undefined, 'during.webm');
  await encodeStarted;
  // Emit a frame far enough ahead (>5s) to age out frame 1 while saving > 0, plus another frame to age out before onDisk finishes.
  frame(1007, 2);
  frame(1015, 3);
  finishEncode();
  await saving;
  await new Promise(resolve => setTimeout(resolve, 40));
  const dir = path.dirname(capturedFiles[0]);
  assert.equal(existsSync(capturedFiles[0]), false, 'aged frame 1 unlinked after save');
  assert.ok(readdirSync(dir).length <= 1, 'no leaked aged JPEG files left on disk');
  await recorder.stop();
});
