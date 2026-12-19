import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp, readdir, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {createSimulator, parseSimctlApps, simulatorDevices, simulatorFrame} from './namespaces/code-simulator.mjs';
import {escapeAndroidText, parseAdbDevices, posixShellQuote, scaleToTextSize} from './namespaces/code-simulator-android.mjs';
import {createSimulatorStreams} from './namespaces/code-simulator-stream.mjs';

const deviceId = '68247836-1DE4-4695-BC5B-125C00CE148B';
const stoppedId = '7D0E1282-2292-44B8-8AA5-FA46F63E110D';
const iOS = 'com.apple.CoreSimulator.SimRuntime.iOS-26-2';
const watchOS = 'com.apple.CoreSimulator.SimRuntime.watchOS-26-2';
const inventory = JSON.stringify({
  devicetypes: [{identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17', name: 'iPhone 17', productFamily: 'iPhone', bundlePath: '/Library/Developer/CoreSimulator/Profiles/DeviceTypes/iPhone 17.simdevicetype'}],
  runtimes: [{identifier: iOS, name: 'iOS 26.2', buildversion: '23C52', isAvailable: true}],
  devices: {
    [watchOS]: [{name: 'Apple Watch', isAvailable: true, udid: 'E399B2E0-2AF8-4F39-8507-6382DC930921', state: 'Booted'}],
    [iOS]: [
      {name: 'Stopped iPhone', udid: stoppedId, isAvailable: true, state: 'Shutdown'},
      {name: 'Test iPhone', udid: deviceId, isAvailable: true, state: 'Booted', deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17'},
      {name: 'Invalid', isAvailable: true, udid: 'booted', state: 'Booted'},
    ],
  },
});
function png(width, height) {
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 0, 0, 0, 0, 0]);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

test('the picker lists usable iOS devices and preserves the runtime build and model', () => {
  const devices = simulatorDevices(inventory);
  assert.deepEqual(devices.map(({id, booted}) => [id, booted]), [[deviceId, true], [stoppedId, false]]);
  assert.deepEqual(devices[0], {id: deviceId, name: 'Test iPhone', runtime: 'iOS 26.2', build: '23C52', model: 'iPhone-17', modelName: 'iPhone 17', family: 'iPhone', booted: true});
  assert.equal(simulatorDevices('install Xcode'), null);
  assert.deepEqual(simulatorFrame(png(1206, 2622)), {width: 1206, height: 2622, orientation: 'portrait'});
  assert.equal(simulatorFrame(png(0, 5)), null);
});

test('capture reads the selected device only and keeps metadata with the exact frame', async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'aux-simulator-test-'));
  const commands = [];
  let flipping = false, appearanceReads = 0;
  const size = png(2622, 1206);
  const adapter = createSimulator({
    temporary: () => scratch,
    now: () => Date.parse('2026-11-23T12:00:00Z'),
    refuse: (code, message) => Object.assign(new Error(message), {code}),
    async run(binary, args) {
      assert.equal(binary, '/usr/bin/xcrun');
      if (args[0] === 'devicectl') return {code: 0, stdout: JSON.stringify({result: {displays: [{primary: true, currentOrientation: 'rot270'}]}})};
      const [, kind, id, action] = args;
      commands.push([kind, id, action]);
      if (kind === 'list') return {code: 0, stdout: inventory};
      if (kind === 'ui') return {code: 0, stdout: flipping && ++appearanceReads === 2 ? 'light\n' : 'dark\n'};
      await writeFile(args.at(-1), size);
      return {code: 0, stdout: ''};
    },
  });
  try {
    await assert.rejects(adapter.capture(stoppedId), {code: 'PRECONDITION_FAILED'});
    const frame = await adapter.capture(deviceId.toLowerCase());
    assert.deepEqual([frame.image, frame.width, frame.height, frame.orientation, frame.appearance, frame.capturedAt],
      [size.toString('base64'), 2622, 1206, 'landscape', 'dark', '2026-11-23T12:00:00.000Z']);
    assert.deepEqual(commands.slice(2), [['ui', deviceId, 'appearance'], ['io', deviceId, 'screenshot'], ['ui', deviceId, 'appearance']]);
    assert.equal(frame.rotation, 270);
    flipping = true;
    assert.equal((await adapter.capture(deviceId)).appearance, null, 'an appearance change does not guess a mode');
    assert.deepEqual(await readdir(scratch), []);
  } finally {
    await rm(scratch, {recursive: true, force: true});
  }
});

test('input is scoped to a booted iOS simulator with a usable input driver', async () => {
  const calls = [];
  const adapter = createSimulator({
    refuse: (code, message) => Object.assign(new Error(message), {code}),
    run: async (file, args) => { calls.push([file, ...args]); return {code: 0, stdout: inventory}; },
  });
  await assert.rejects(adapter.act({action: 'tap', deviceId, x: 2, y: 0.5}));
  await assert.rejects(adapter.act({action: 'home', deviceId: stoppedId}), /Start this simulator first/);
  await assert.rejects(adapter.act({action: 'type', deviceId, text: 'hello'}), /Install AXe/);
  await assert.rejects(adapter.act({action: 'boot', deviceId: 'E399B2E0-2AF8-4F39-8507-6382DC930921'}), {code: 'NOT_FOUND'});
  assert.deepEqual(calls, Array(3).fill(['/usr/bin/xcrun', 'simctl', 'list', '--json']));
});

test('inspect exposes actionable labels and identifiers, and a semantic tap targets the selected simulator', async () => {
  const actions = [];
  const adapter = createSimulator({
    refuse: (code, message) => Object.assign(new Error(message), {code}),
    findInput: async () => '/opt/axe',
    async run(binary, args) {
      if (binary === '/opt/axe') {
        actions.push(args);
        return {code: 0, stdout: JSON.stringify([{type: 'Application', children: [
          {type: 'Button', AXLabel: 'Continue', AXUniqueId: 'continueButton'},
          {type: 'SecureTextField', AXLabel: 'Password', AXValue: 'private'},
        ]}])};
      }
      if (args[1] === 'list') return {code: 0, stdout: inventory};
      if (args[0] === 'devicectl') return {code: 1, stdout: ''};
      if (args[1] === 'ui') return {code: 0, stdout: 'light'};
      await writeFile(args.at(-1), png(1206, 2622));
      return {code: 0, stdout: ''};
    },
  });
  const {controls} = await adapter.act({action: 'inspect', deviceId});
  assert.deepEqual(controls, [{role: 'Button', label: 'Continue', identifier: 'continueButton'}, {role: 'SecureTextField', label: 'Password'}]);
  await adapter.act({action: 'tap', deviceId, identifier: 'continueButton'});
  assert.deepEqual(actions, [['describe-ui', '--udid', deviceId], ['tap', '--id', 'continueButton', '--udid', deviceId]]);
  await assert.rejects(adapter.act({action: 'tap', deviceId, label: 'Continue', x: 0.4, y: 0.2}), {code: 'BAD_REQUEST'});
});

test('live manual input delivers keyboard and pointer events without extra screenshots', async () => {
  const commands = [];
  const adapter = createSimulator({
    findInput: async () => '/opt/homebrew/bin/axe',
    refuse: (code, message) => Object.assign(new Error(message), {code}),
    run: async (file, args) => {
      commands.push([file, ...args]);
      if (args[1] === 'list') return {code: 0, stdout: inventory};
      if (args.includes('displays')) return {code: 0, stdout: JSON.stringify({data: {result: {activeScreen: {width: 1376, height: 1032, id: 1, uuid: 'main'}}}})};
      return {code: 0, stdout: ''};
    },
  });
  assert.deepEqual(await adapter.act({action: 'key', key: 'Backspace', deviceId, capture: false}), {applied: true});
  assert.deepEqual(await adapter.act({action: 'tap', x: 1, y: 1, deviceId, capture: false}), {applied: true});
  assert.equal(commands.some(call => call.includes('screenshot')), false);
  assert.deepEqual(commands[1].slice(1), ['key', '42', '--udid', deviceId]);
  assert.deepEqual(commands.at(-1).slice(1), ['tap','-x','1375','-y','1031','--input-mode','selected','--screen-id','1','--screen-uuid','main','--udid',deviceId]);
  await adapter.act({action: 'tap', deviceId, x: .5, y: .25, durationMs: 720, capture: false});
  assert.deepEqual(commands.at(-1).slice(1, 10), ['touch', '-x', '688', '-y', '258', '--down', '--up', '--delay', '0.72']);
  await adapter.act({action: 'swipe', deviceId, x: .5, y: .75, toX: .5, toY: .25, durationMs: 166, capture: false});
  assert.ok(commands.at(-1).includes('--duration'));
  assert.equal(commands.at(-1)[commands.at(-1).indexOf('--duration') + 1], '0.166');
  for (const durationMs of [0, 10001, 1.5]) await assert.rejects(adapter.act({action: 'tap', deviceId, x: .5, y: .5, durationMs}));
  await assert.rejects(adapter.act({action: 'home', deviceId, durationMs: 500}), {code: 'BAD_REQUEST'});
});

test('rotation waits for the selected display and returns its landscape frame even with capture disabled', async () => {
  let reads = 0;
  const adapter = createSimulator({
    refuse: (code, message) => Object.assign(new Error(message), {code}),
    run: async (file, args) => {
      assert.equal(file, '/usr/bin/xcrun');
      if (args[1] === 'list') return {code: 0, stdout: inventory};
      if (args.includes('--help')) return {code: 0, stdout: ''};
      assert.ok(args.includes(deviceId));
      if (args.includes('rotate')) {
        assert.equal(args[args.indexOf(deviceId) + 1], 'left');
        return {code: 0, stdout: JSON.stringify({result: {deviceOrientationNonFlat: 'landscapeLeft'}})};
      }
      if (args.includes('displays')) {
        const currentOrientation = ++reads === 1 ? 'rot0' : 'rot270';
        return {code: 0, stdout: JSON.stringify({result: {displays: [{primary: true, currentOrientation}]}})};
      }
      if (args.includes('screenshot')) await writeFile(args.at(-1), png(2752,2064));
      return {code: 0, stdout: 'light'};
    },
  });
  const frame = await adapter.act({action:'rotate', deviceId, direction:'left', capture:false});
  assert.deepEqual([frame.width,frame.height,frame.rotation], [2752,2064,270]);
  assert.equal(reads,3);
});

test('text uses native keys for ASCII and pastes Unicode into the selected simulator only', async () => {
  const calls = [];
  let sharing = false;
  const adapter = createSimulator({
    findInput: async () => 'axe',
    refuse: (code, message) => Object.assign(new Error(message), {code}),
    run: async (file, args, options) => {
      if (args[0] === 'simctl' && args[1] === 'list') return {code: 0, stdout: inventory};
      calls.push([file, args, options.input]);
      return {code: file === '/usr/bin/pgrep' && !sharing ? 1 : 0, stdout: '', stderr: ''};
    },
  });
  const type = text => adapter.act({action:'type',deviceId,text,capture:false});
  await type('ordinary');
  assert.deepEqual(calls.pop(), ['axe', ['type','--udid',deviceId,'--','ordinary'], undefined]);
  const first = 'Café 東京 🚀', second = '👩🏾‍💻';
  await Promise.all([type(first), type(second)]);
  assert.deepEqual(calls.filter(call => call[0] !== '/usr/bin/pgrep'), [first,second].flatMap(text => [
    ['axe', ['clipboard','copy','--stdin','--udid',deviceId], text],
    ['axe', ['key-combo','--modifiers','227','--key','25','--udid',deviceId], undefined],
  ]));
  calls.length = 0;
  sharing = true;
  await assert.rejects(type(first), {code:'PRECONDITION_FAILED'});
  assert.deepEqual(calls.map(call => call[0]), ['/usr/bin/pgrep']);
});

test('iOS simulator tools cover GPS, push, Dynamic Type, appearance, VoiceOver, shake, deep links, relaunch, logs, and getState', async () => {
  const calls = [];
  const listAppsOutput = `{
    "com.apple.Safari" = {
        ApplicationType = System;
        CFBundleDisplayName = Safari;
        CFBundleIdentifier = "com.apple.Safari";
    };
    "com.example.Demo" = {
        ApplicationType = User;
        CFBundleDisplayName = "Demo App";
        CFBundleIdentifier = "com.example.Demo";
    };
  }`;
  assert.deepEqual(parseSimctlApps(listAppsOutput), [{bundleId: 'com.example.Demo', name: 'Demo App'}]);

  const adapter = createSimulator({
    findInput: async () => '/opt/axe',
    refuse: (code, message) => Object.assign(new Error(message), {code}),
    async run(file, args, options = {}) {
      calls.push([file, args, options.input]);
      if (file === '/opt/axe' && args.includes('settings') && args.includes('show')) {
        return {code: 0, stdout: JSON.stringify({data: {result: {appearance: 'dark', voiceOver: true}}})};
      }
      if (file === '/opt/axe') return {code: 0, stdout: ''};
      if (args[1] === 'list') return {code: 0, stdout: inventory};
      if (args[1] === 'listapps') return {code: 0, stdout: listAppsOutput};
      if (args[1] === 'ui' && args[3] === 'appearance' && args.length === 4) return {code: 0, stdout: 'dark\n'};
      if (args[1] === 'ui' && args[3] === 'content_size' && args.length === 4) return {code: 0, stdout: 'extra-large\n'};
      if (args[1] === 'spawn' && args.includes('log')) {
        return {code: 0, stdout: 'Timestamp Ty Process\n2026-12-08 Demo[12:1] hello world\n2026-12-08 Other[13:1] skip me\n'};
      }
      if (args[1] === 'io' && args.includes('screenshot')) {
        await writeFile(args.at(-1), png(1206, 2622));
      }
      return {code: 0, stdout: ''};
    },
  });

  const state = await adapter.act({action: 'getState', deviceId});
  assert.deepEqual(state, {
    platform: 'ios',
    appearance: 'dark',
    textSize: 'extra-large',
    voiceOver: true,
    apps: [{bundleId: 'com.example.Demo', name: 'Demo App'}],
    recording: null,
  });

  assert.deepEqual(await adapter.act({action: 'setLocation', deviceId, latitude: 37.7749, longitude: -122.4194}), {applied: true, latitude: 37.7749, longitude: -122.4194});
  assert.deepEqual(await adapter.act({action: 'setLocation', deviceId, clear: true}), {applied: true, cleared: true});
  assert.deepEqual(await adapter.act({action: 'setAppearance', deviceId, appearance: 'light'}), {applied: true, appearance: 'light'});
  assert.deepEqual(await adapter.act({action: 'setTextSize', deviceId, textSize: 'accessibility-large'}), {applied: true, textSize: 'accessibility-large'});
  assert.deepEqual(await adapter.act({action: 'setVoiceOver', deviceId, enabled: true}), {applied: true, voiceOver: true});
  assert.deepEqual(await adapter.act({action: 'openUrl', deviceId, url: 'myapp://settings', capture: false}), {applied: true, url: 'myapp://settings'});
  await assert.rejects(adapter.act({action: 'openUrl', deviceId, url: 'not a url'}), {code: 'BAD_REQUEST'});

  const payload = JSON.stringify({aps: {alert: 'Hi'}});
  assert.deepEqual(await adapter.act({action: 'push', deviceId, bundleId: 'com.example.Demo', payload}), {applied: true, bundleId: 'com.example.Demo'});
  await assert.rejects(adapter.act({action: 'push', deviceId, bundleId: 'com.example.Demo', payload: '{"noAps":true}'}), {code: 'BAD_REQUEST'});
  await assert.rejects(adapter.act({action: 'push', deviceId, bundleId: 'com.example.Demo', payload: '{bad json'}), {code: 'BAD_REQUEST'});

  assert.deepEqual(await adapter.act({action: 'shake', deviceId, capture: false}), {applied: true});
  assert.ok(calls.some(([, args]) => args.includes('com.apple.UIKit.SimulatorShake')));

  const logs = await adapter.act({action: 'logs', deviceId, query: 'hello'});
  assert.deepEqual(logs.lines, ['2026-12-08 Demo[12:1] hello world']);

  await adapter.act({action: 'relaunch', deviceId, bundleId: 'com.example.Demo'});
  assert.ok(calls.some(([, args]) => args[1] === 'terminate' && args[3] === 'com.example.Demo'));
  assert.ok(calls.some(([, args]) => args[1] === 'launch' && args[3] === 'com.example.Demo'));
});

test('Android ADB devices auto-detect seamlessly when adb is present and support tap, swipe, type, dark mode, deep link, GPS, and logcat', async () => {
  const adbDevices = [
    'List of devices attached',
    'emulator-5554          device product:sdk_gphone64_arm64 model:Pixel_9 device:emu64a transport_id:1',
    'offline-123            offline transport_id:2',
  ].join('\n');
  assert.deepEqual(parseAdbDevices(adbDevices), [
    {serial: 'emulator-5554', state: 'device', model: 'Pixel 9', emulator: true},
    {serial: 'offline-123', state: 'offline', model: 'offline-123', emulator: false},
  ]);
  assert.equal(escapeAndroidText('hello world & more'), 'hello%sworld%s\\&%smore');
  assert.equal(escapeAndroidText('line1\n;rm -rf /'), 'line1\\;rm%s-rf%s/');
  assert.equal(posixShellQuote("https://aux.app/?a=1&b='2'"), "'https://aux.app/?a=1&b='\\''2'\\'''");
  assert.equal(scaleToTextSize('1.3'), 'extra-extra-large');

  const adbCalls = [];
  const adapter = createSimulator({
    findAdb: async () => '/usr/local/bin/adb',
    refuse: (code, message) => Object.assign(new Error(message), {code}),
    async run(file, args) {
      if (file === '/usr/bin/xcrun') return {code: 0, stdout: inventory};
      adbCalls.push(args);
      if (args[0] === 'devices') return {code: 0, stdout: adbDevices};
      if (args.includes('ro.build.version.release')) return {code: 0, stdout: '15\n'};
      if (args.includes('ro.product.model')) return {code: 0, stdout: 'Pixel 9\n'};
      if (args.includes('ro.build.characteristics')) return {code: 0, stdout: 'emulator\n'};
      if (args.includes('wm')) return {code: 0, stdout: 'Physical size: 1080x2400\n'};
      if (args.includes('uimode') && args.length === 6) return {code: 0, stdout: 'Night mode: yes\n'};
      if (args.includes('font_scale') && args.includes('get')) return {code: 0, stdout: '1.15\n'};
      if (args.includes('packages')) return {code: 0, stdout: 'package:com.acme.android\n'};
      if (args.includes('logcat')) return {code: 0, stdout: '12-08 10:00:00.000 I/App: started\n12-08 10:00:01.000 E/App: boom\n'};
      if (args[2] === 'pull') await writeFile(args[4], png(1080, 2400));
      return {code: 0, stdout: ''};
    },
  });

  const listed = await adapter.list();
  assert.equal(listed.androidAvailable, true);
  const pixel = listed.devices.find(device => device.id === 'android:emulator-5554');
  assert.deepEqual(pixel, {
    id: 'android:emulator-5554', name: 'Pixel 9', runtime: 'Android 15',
    build: 'Emulator', model: 'Pixel 9', modelName: 'Pixel 9', family: 'Phone', platform: 'android', booted: true,
  });

  assert.deepEqual(await adapter.act({action: 'tap', deviceId: pixel.id, x: 0.5, y: 0.5, capture: false}), {applied: true});
  assert.ok(adbCalls.some(args => args.join(' ') === '-s emulator-5554 shell input tap 540 1200'));
  assert.deepEqual(await adapter.act({action: 'swipe', deviceId: pixel.id, x: 0.5, y: 0.8, toX: 0.5, toY: 0.2, durationMs: 250, capture: false}), {applied: true});
  assert.ok(adbCalls.some(args => args.join(' ') === '-s emulator-5554 shell input swipe 540 1919 540 480 250'));
  assert.deepEqual(await adapter.act({action: 'type', deviceId: pixel.id, text: 'hi aux\nnext\tcol', capture: false}), {applied: true});
  assert.ok(adbCalls.some(args => args.join(' ') === '-s emulator-5554 shell input text hi%saux'));
  assert.ok(adbCalls.some(args => args.join(' ') === '-s emulator-5554 shell input keyevent 66'));
  assert.ok(adbCalls.some(args => args.join(' ') === '-s emulator-5554 shell input keyevent 61'));
  assert.ok(adbCalls.some(args => args.join(' ') === '-s emulator-5554 shell input text col'));
  assert.deepEqual(await adapter.act({action: 'setAppearance', deviceId: pixel.id, appearance: 'dark'}), {applied: true, appearance: 'dark'});
  assert.deepEqual(await adapter.act({action: 'openUrl', deviceId: pixel.id, url: "https://aux.app/?a=1&b='2'"}), {applied: true, url: "https://aux.app/?a=1&b='2'"});
  assert.ok(adbCalls.some(args => args.join(' ') === "-s emulator-5554 shell am start -a android.intent.action.VIEW -d 'https://aux.app/?a=1&b='\\''2'\\'''"));
  await assert.rejects(adapter.act({action: 'openUrl', deviceId: pixel.id, url: 'https://aux.app; id'}), {code: 'BAD_REQUEST'});
  await assert.rejects(adapter.act({action: 'launch', deviceId: pixel.id, bundleId: '-bad;id'}));
  assert.deepEqual(await adapter.act({action: 'setLocation', deviceId: pixel.id, latitude: 37.77, longitude: -122.42}), {applied: true, latitude: 37.77, longitude: -122.42});
  assert.ok(adbCalls.some(args => args.join(' ') === '-s emulator-5554 emu geo fix -122.42 37.77'));

  const state = await adapter.act({action: 'getState', deviceId: pixel.id});
  assert.equal(state.appearance, 'dark');
  assert.equal(state.textSize, 'extra-large');
  assert.deepEqual(state.apps, [{bundleId: 'com.acme.android', name: 'android'}]);

  const logs = await adapter.act({action: 'logs', deviceId: pixel.id, query: 'boom'});
  assert.deepEqual(logs.lines, ['12-08 10:00:01.000 E/App: boom']);
  assert.equal(await adapter.bezel(pixel.id), null);
});

test('simulator stream deduplicates identical frames and supports Retina highRes + Android screencap streaming', async () => {
  const launched = [];
  const child = Object.assign(new EventEmitter(), {stdout: new PassThrough(), stderr: new PassThrough(), pid: 4242});
  const jpegA = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
  const jpegB = Buffer.from([0xff, 0xd8, 0x03, 0x04, 0xff, 0xd9]);
  const pack = buf => {
    const hdr = Buffer.alloc(4);
    hdr.writeUInt32BE(buf.length);
    return Buffer.concat([hdr, buf]);
  };
  let androidCount = 0;
  const streams = createSimulatorStreams({
    list: async () => ({
      available: true,
      devices: [
        {id: deviceId, name: 'iPhone', booted: true},
        {id: 'android:emulator-5554', name: 'Pixel', platform: 'android', booted: true},
      ],
    }),
    findInput: async () => '/opt/axe',
    captureAndroidPng: async () => png(1080, 2400 + (++androidCount)),
    processes: () => ({
      launch(file, args) { launched.push([file, args]); return child; },
      terminate: async () => {},
    }),
    toolEnv: async () => ({}),
    refuse: (code, message) => Object.assign(new Error(message), {code}),
    pollMs: 120,
  });

  try {
    const viewer = '11111111-1111-4111-8111-111111111111';
    const firstPromise = streams.read('u:s', {deviceId, viewerId: viewer, after: 0, highRes: true});
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(launched[0][1].includes('1'), 'highRes uses scale 1');
    child.stdout.write(pack(jpegA));
    const first = await firstPromise;
    assert.equal(first.sequence, 1);
    assert.equal(first.mimeType, 'image/jpeg');

    // Sending identical JPEG bytes should be deduplicated and time out with null rather than republishing.
    const dupPromise = streams.read('u:s', {deviceId, viewerId: viewer, after: 1, highRes: true});
    child.stdout.write(pack(jpegA));
    assert.equal(await dupPromise, null);

    // A distinct frame wakes the viewer immediately with sequence 2.
    const secondPromise = streams.read('u:s', {deviceId, viewerId: viewer, after: 1, highRes: true});
    child.stdout.write(pack(jpegB));
    const second = await secondPromise;
    assert.equal(second.sequence, 2);

    // Android stream returns PNG frames cleanly.
    const androidFrame = await streams.read('u:s', {deviceId: 'android:emulator-5554', viewerId: viewer, after: 0});
    assert.equal(androidFrame.sequence, 1);
    assert.equal(androidFrame.mimeType, 'image/png');
  } finally {
    await streams.stop();
  }
});

test('axeServe serializes concurrent startup, falls back to JSON one-shot displays, and validates push Simulator Target Bundle', async () => {
  // 1. Concurrent callers during slow axeServe startup await readyPromise before writing stdin.
  const stdinLines = [];
  let launches = 0;
  const serveChild = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: Object.assign(new PassThrough(), {
      write(chunk) {
        const text = String(chunk).trim();
        stdinLines.push(text);
        if (text.startsWith('displays')) {
          serveChild.stdout.write(`${JSON.stringify({data: {result: {activeScreen: {width: 400, height: 800, id: 1, uuid: 'u1'}}}})}\n`);
        } else {
          serveChild.stdout.write(`${JSON.stringify({data: {result: {ok: true}}})}\n`);
        }
        return true;
      },
      end() {},
    }),
    pid: 5511,
  });
  const oneShotCalls = [];
  let failServe = false;
  const adapter = createSimulator({
    findInput: async () => '/opt/axe',
    refuse: (code, message) => Object.assign(new Error(message), {code}),
    toolEnv: async () => ({}),
    processes: () => ({
      launch(file, args) {
        launches++;
        if (failServe) {
          const broken = Object.assign(new EventEmitter(), {stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), pid: 5512});
          setImmediate(() => broken.emit('exit', 1));
          return broken;
        }
        assert.deepEqual([file, ...args], ['/opt/axe', 'serve', '--udid', deviceId]);
        return serveChild;
      },
      terminate: async () => {},
    }),
    async run(file, args) {
      if (file === '/usr/bin/xcrun' && args[1] === 'list') return {code: 0, stdout: inventory};
      oneShotCalls.push([file, ...args]);
      if (args.includes('displays')) {
        assert.ok(args.includes('--output') && args.includes('json'), 'one-shot displays fallback must request JSON output');
        return {code: 0, stdout: JSON.stringify({data: {result: {activeScreen: {width: 400, height: 800, id: 1, uuid: 'u1'}}}})};
      }
      return {code: 0, stdout: ''};
    },
  });

  try {
    // Trigger two concurrent actions while axe serve has not emitted ready yet.
    const p1 = adapter.act({action: 'home', deviceId, capture: false});
    const p2 = adapter.act({action: 'home', deviceId, capture: false});
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(launches, 1, 'concurrent startup launches only one axe serve worker');
    assert.equal(stdinLines.length, 0, 'nothing written to stdin before ready line arrives');
    serveChild.stdout.write(`${JSON.stringify({command: 'serve', data: {result: {ready: true}}})}\n`);
    await Promise.all([p1, p2]);
    assert.deepEqual(stdinLines, ['button home', 'button home']);

    // 2. When axeServe fails, readActiveScreen falls back to one-shot `axe --output json displays`.
    failServe = true;
    serveChild.emit('exit', 1);
    await new Promise(resolve => setTimeout(resolve, 10));
    await adapter.act({action: 'tap', deviceId, x: 0.5, y: 0.5, capture: false});
    assert.ok(oneShotCalls.some(call => call[0] === '/opt/axe' && call.includes('--output') && call.includes('json') && call.includes('displays')));

    // 3. Invalid Simulator Target Bundle (flag injection) is rejected.
    await assert.rejects(
      adapter.act({action: 'push', deviceId, payload: JSON.stringify({aps: {alert: 'hi'}, 'Simulator Target Bundle': '--bad-flag'})}),
      {code: 'BAD_REQUEST'},
    );
  } finally {
    await adapter.stop();
  }
});
