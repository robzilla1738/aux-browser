import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {JXA_IMAGE_PREVIEW, JXA_WATCH_PASTEBOARD, JXA_WRITE_PASTEBOARD} from './mac-scripts.ts';

// Exercise the real AppKit bridge without touching the Mac's clipboard or checking its frontmost app.
function isolated(script: string, args: string[], input?: string) {
  const source = script.replaceAll('$.NSPasteboard.generalPasteboard', 'pbTest')
    .replaceAll('$.NSWorkspace.sharedWorkspace.frontmostApplication', 'null')
    .replace('function run(', 'function exercise(');
  assert.doesNotMatch(source, /generalPasteboard|frontmostApplication/);
  const wrapper = `
    const pbTest = $.NSPasteboard.pasteboardWithUniqueName;
    function run(argv) {
      try { return exercise(argv); } finally { pbTest.releaseGlobally; }
    }`;
  return execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', source + wrapper, ...args],
    {encoding: 'utf8', input, timeout: 10_000}).trim();
}

test('Mini draws a thumbnail at display size without a second file', {skip: process.platform !== 'darwin'}, () => {
  const file = path.resolve(import.meta.dirname, '../../../../assets/brand/aux-icon-1024.png');
  const png = Buffer.from(isolated(JXA_IMAGE_PREVIEW, [file]), 'base64');
  assert.equal(png.toString('ascii', 1, 4), 'PNG');
  assert.equal(png.readUInt32BE(16), 512);
  assert.equal(png.readUInt32BE(20), 512);
  assert.equal(isolated(JXA_IMAGE_PREVIEW, ['/dev/null/missing.png']), '');
});

test('Mini reads only eligible changes and never writes ignored images', {skip: process.platform !== 'darwin'}, t => {
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-mini-test-'));
  t.after(async () => (await import('node:fs/promises')).rm(folder, {recursive: true, force: true}));
  const script = JXA_WATCH_PASTEBOARD.replace('for (;;) {', 'for (let n = 0; n < 4; n++) {').replace('delay(0.35);', `
    pb.clearContents;
    if (n === 0) {
      pb.setStringForType($('test.IGNORED'), $('org.nspasteboard.source'));
      const png = $.NSData.alloc.initWithBase64EncodedStringOptions('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=', 0);
      pb.setDataForType(png, $.NSPasteboardTypePNG);
    } else {
      if (n === 1) pb.setStringForType($('1'), $('org.nspasteboard.ConcealedType'));
      if (n === 2) pb.setStringForType($('test.allowed'), $('org.nspasteboard.source'));
      pb.setStringForType($('sample ' + n), $.NSPasteboardTypeString);
    }`);
  const changes = isolated(script, [folder, '["test.ignored"]']).split('\n').map(line => JSON.parse(line));
  assert.deepEqual(changes[0], {ready: true});
  assert.deepEqual(changes.slice(1).map(({app, text}) => [app, text]), [['test.allowed', 'sample 2'], ['', 'sample 3']]);
  assert.deepEqual(readdirSync(folder), []);
});

test('Mini pastes Unicode from stdin and leaves the previous copy intact on a missing image', {skip: process.platform !== 'darwin'}, () => {
  const text = '新しい 🍐\n'.repeat(24_000);
  const script = JXA_WRITE_PASTEBOARD.replace('function run()', 'function write()') + `
    function run() {
      pbTest.clearContents;
      pbTest.setStringForType($('previous'), $.NSPasteboardTypeString);
      const status = write();
      return JSON.stringify([status, ObjC.unwrap(pbTest.stringForType($.NSPasteboardTypeString))]);
    }`;
  assert.deepEqual(JSON.parse(isolated(script, [], JSON.stringify({text}))), ['ok', text]);
  assert.deepEqual(JSON.parse(isolated(script, [], JSON.stringify({image: '/dev/null/missing.png'}))), ['missing', 'previous']);
});
