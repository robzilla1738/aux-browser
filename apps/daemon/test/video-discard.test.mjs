// The daemon's stop ends every page video still recording (browse/video.ts discardAllVideos, called at stop by
// agent-server.ts): ffmpeg is stopped, nothing is saved (no tool call is there to grant the write), the working folder goes.
import assert from 'node:assert/strict';
import {chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Writable} from 'node:stream';
import {after, test} from 'node:test';
import {directLauncher} from '../src/tools/shell.ts';
import {loadBundle} from './helpers.mjs';

const {createVideo, discardAllVideos} = await import('../src/browse/video.ts');
const bin = mkdtempSync(path.join(tmpdir(), 'aux-video-bin-'));
writeFileSync(path.join(bin, 'ffmpeg'), '#!/bin/sh\nexit 0\n');
chmodSync(path.join(bin, 'ffmpeg'), 0o755);
after(() => rmSync(bin, {recursive: true, force: true}));

test('discarding an unused video still allows its first recording to start', async () => {
  let end, folder;
  const launcher = (_file, _args, {cwd}) => {
    folder = cwd;
    return {done: new Promise(resolve => { end = resolve; }), kill: () => end({exitCode: null, signal: 'SIGKILL'}), stdin: new Writable({write(_chunk, _encoding, next) { next(); }})};
  };
  const page = {targetId: 'unused', sessionId: 'unused', send: async () => ({}), screenshot: async () => Buffer.from('x'), viewportSize: async () => ({width: 800, height: 600})};
  const video = createVideo(page, {subscribe: () => () => {}, launch: {launcher, loginPath: async () => bin}, files: {ensurePath: async file => file, save: async () => {}}});
  await video.discard();
  await video.start({path: 'first.webm'});
  await video.discard();
  assert.equal(existsSync(folder), false);
});

test('at the daemon\'s stop, a recording ends unsaved: ffmpeg killed, its folder removed', async () => {
  const launched = [], saved = [];
  const launcher = (_file, _args, {cwd}) => {
    let end;
    const record = {cwd, killed: false};
    launched.push(record);
    return {done: new Promise(resolve => { end = resolve; }), kill: () => { record.killed = true; end({exitCode: null, signal: 'SIGKILL'}); }, stdin: new Writable({write(_chunk, _encoding, next) { next(); }})};
  };
  const page = {targetId: 'T1', sessionId: 'S1', send: async () => ({}), screenshot: async () => Buffer.from('x'), viewportSize: async () => ({width: 800, height: 600})};
  const video = createVideo(page, {subscribe: () => () => {}, launch: {launcher, loginPath: async () => bin},
    files: {ensurePath: async file => file, save: async file => saved.push(file)}});
  await video.start({path: 'left.webm'});
  assert.equal(existsSync(launched[0].cwd), true);
  await discardAllVideos();
  assert.deepEqual([launched[0].killed, existsSync(launched[0].cwd), saved], [true, false, []]);
  await assert.rejects(video.stop(), /Video recording has not been started\./);
});

test('discard keeps recorder custody and its folder until the killed encoder actually exits', {timeout: 5_000}, async () => {
  let exit, killed, folder;
  const commands = [];
  const signalled = new Promise(resolve => { killed = resolve; });
  const launcher = (_file, _args, {cwd}) => {
    folder = cwd;
    return {done: new Promise(resolve => { exit = resolve; }), kill: () => killed(), stdin: new Writable({write(_chunk, _encoding, next) { next(); }})};
  };
  const page = {targetId: 'delayed', sessionId: 'delayed', send: async method => (commands.push(method), {}), screenshot: async () => Buffer.from('x'), viewportSize: async () => ({width: 800, height: 600})};
  const video = createVideo(page, {subscribe: () => () => {}, launch: {launcher, loginPath: async () => bin}, files: {ensurePath: async file => file, save: async () => {}}});
  await video.start({path: 'delayed.webm'});
  let settled = false;
  const closing = video.discard().then(() => { settled = true; });
  await signalled;
  try {
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(settled, false, 'signal delivery is not process termination');
    assert.equal(existsSync(folder), true);
  } finally {
    exit({exitCode: null, signal: 'SIGKILL'});
    await closing;
  }
  assert.equal(existsSync(folder), false);
  assert.deepEqual(commands, ['Page.startScreencast'], 'encoder exit during discard must not launch a new unawaited browser callback');
});

test('an unknown encoder termination failure stays failed on repeated discard', {timeout: 5_000}, async () => {
  let fail, folder;
  const done = new Promise((_resolve, reject) => { fail = reject; });
  const launcher = (_file, _args, {cwd}) => {
    folder = cwd;
    return {pid: 42, done, kill() {}, stdin: new Writable({write(_chunk, _encoding, next) { next(); }})};
  };
  const page = {targetId: 'unknown', sessionId: 'unknown', send: async () => ({}), screenshot: async () => Buffer.from('x'), viewportSize: async () => ({width: 800, height: 600})};
  const video = createVideo(page, {subscribe: () => () => {}, launch: {launcher, loginPath: async () => bin}, files: {ensurePath: async file => file, save: async () => {}}});
  await video.start({path: 'unknown.webm'});
  fail(new Error('encoder termination is unknown'));
  try {
    await assert.rejects(video.discard(), /encoder termination is unknown/);
    await assert.rejects(video.discard(), /encoder termination is unknown/);
    assert.equal(existsSync(folder), true, 'unknown cleanup must retain its folder');
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});

test('an observed spawn failure before a process exists can complete recording cleanup', {timeout: 5_000}, async () => {
  let folder;
  const launcher = (_file, args, options) => {
    folder = options.cwd;
    return directLauncher(path.join(bin, 'does-not-exist'), args, options);
  };
  const page = {targetId: 'unstarted', sessionId: 'unstarted', send: async () => ({}), screenshot: async () => Buffer.from('x'), viewportSize: async () => ({width: 800, height: 600})};
  const video = createVideo(page, {subscribe: () => () => {}, launch: {launcher, loginPath: async () => bin}, files: {ensurePath: async file => file, save: async () => {}}});
  await video.start({path: 'unstarted.webm'});
  await video.discard();
  assert.equal(existsSync(folder), false);
});

test('a page propagates recorder disposal failure through both discard and release', async () => {
  const {Page} = await (await loadBundle()).loadBrowser();
  const page = new Page({}, 'failed-recorder', {owned: false, video: () => ({discard: async () => { throw new Error('recorder cleanup unknown'); }})});
  page.video();
  await assert.rejects(page.discardVideo(), /recorder cleanup unknown/);
  await assert.rejects(page.release(), /recorder cleanup unknown/);
  assert.equal(page.closed, false);
});
