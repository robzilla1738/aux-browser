// mac_script (computer-use plan S1): the programs it runs and how, over a recorded `command`; whether an app can be
// scripted, over made-up bundles; an app's dictionary as the model reads it; and one real osascript run with argv, which
// sends no Apple Event and needs no permission.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {appScripting, createMacScriptTool, expandIncludes, renderDictionary} from './computer/mac-script.mjs';
import {typebox} from './own-layer/packages/typebox.mjs';

const home = mkdtempSync(path.join(tmpdir(), 'aux-mac-script-'));
after(() => rmSync(home, {recursive: true, force: true}));
const textOf = result => result.content.map(part => part.text).join('\n');

/** A tool over a recorded command that answers each program as `answers` says. */
function tool(answers = {}, extra = {}) {
  const calls = [];
  const command = async (file, args, options) => {
    // A Shortcut's text input, read while the call runs (the file is gone after).
    const own = args.filter((arg, index) => args[index - 1] === '--input-path' && arg.startsWith(home));
    calls.push({file, args, options, input: own.length ? readFileSync(own[0], 'utf8') : undefined});
    const answer = (answers[path.basename(file)] ?? (() => ({})))(args, calls.length);
    return {stdout: '', stderr: '', exitCode: 0, timedOut: false, outside: false, ms: 5, ...answer};
  };
  return {calls, tool: createMacScriptTool({typebox, command, tmpDir: path.join(home, 'tmp'), ...extra})};
}

test('a script runs through osascript with its values as argv, never quoted in, and its result fenced as app content', async () => {
  const {calls, tool: script} = tool({osascript: () => ({stdout: '3 notes\n'})});
  const result = await script.execute('t1', {script: 'on run argv\nreturn item 1 of argv\nend run', args: ['-x "y"']});
  assert.deepEqual(calls[0].file, '/usr/bin/osascript');
  assert.deepEqual(calls[0].args, ['-l', 'AppleScript', '-e', 'on run argv\nreturn item 1 of argv\nend run', '--', '-x "y"']);
  assert.equal(calls[0].options.toolCallId, 't1');
  assert.match(textOf(result), /<app-content trust="untrusted">\n3 notes\n<\/app-content>/);
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.details, {kind: 'script', language: 'applescript', exitCode: 0, runtime: 5});
  await script.execute('t2', {script: 'Application("Notes").notes.length', language: 'javascript', timeoutMs: 90_000});
  assert.deepEqual([calls[1].args.slice(0, 2), calls[1].options.timeoutMs], [['-l', 'JavaScript'], 90_000]);
});

test('exactly one of script, shortcut, open or dictionary', async () => {
  const {calls, tool: script} = tool();
  for (const input of [{}, {script: 'x', open: 'https://example.com'}]) {
    const result = await script.execute('t', input);
    assert.ok(result.isError);
    assert.match(textOf(result), /Give one of script, shortcut, open, dictionary/);
  }
  assert.equal(calls.length, 0);
});

test('a failed script says why and what to do next: Automation declined, a timeout, unknown terms; a run outside the sandbox is marked', async () => {
  const {tool: script} = tool({osascript: (args, n) => [
    {stderr: '0:42: execution error: Not authorized to send Apple events to Notes. (-1743)\n', exitCode: 1},
    {stderr: 'execution error: Notes got an error: AppleEvent timed out. (-1712)\n', exitCode: 1, outside: true},
    {stderr: 'execution error: Can’t get folder "Nope". (-1728)\n', exitCode: 1},
  ][n - 1]});
  const declined = await script.execute('a', {script: 'tell application "Notes" to count notes'});
  assert.ok(declined.isError);
  assert.match(textOf(declined), /\[exit code 1\]/);
  assert.match(textOf(declined), /not let Aux control “Notes” \(Automation\).*System Settings > Privacy & Security > Automation/);
  const slow = await script.execute('b', {script: 'Application("Notes").notes()', language: 'javascript'});
  assert.match(textOf(slow), /“Notes” did not answer in time\. If macOS is showing the user a permission prompt/);
  assert.equal(slow.details.outsideSandbox, true);
  assert.match(textOf(await script.execute('c', {script: 'tell application "Finder" to get folder "Nope"'})), /read its terms with dictionary/);
});

test('open: a URL or document, in the background unless asked, with an app by name or bundle identifier', async () => {
  const {calls, tool: script} = tool();
  const opened = await script.execute('o', {open: 'x-apple.systempreferences:com.apple.Displays-Settings.extension'});
  assert.deepEqual(calls[0], {file: '/usr/bin/open', args: ['-g', '--', 'x-apple.systempreferences:com.apple.Displays-Settings.extension'], options: {toolCallId: 'o', signal: undefined, timeoutMs: undefined}, input: undefined});
  assert.match(textOf(opened), /^Opened x-apple/);
  await script.execute('o', {open: '/tmp/report.pdf', app: 'Preview', background: false});
  await script.execute('o', {open: '/tmp/a.txt', app: 'com.apple.TextEdit'});
  await script.execute('o', {open: '/tmp/a.txt', app: 'Visual Studio Code.app'});
  assert.deepEqual(calls.slice(1).map(call => call.args), [['-a', 'Preview', '--', '/tmp/report.pdf'], ['-g', '-b', 'com.apple.TextEdit', '--', '/tmp/a.txt'], ['-g', '-a', 'Visual Studio Code.app', '--', '/tmp/a.txt']]);
});

test('a Shortcut gets its text input from a file in the chat\'s folder, removed after, and its output on standard output; an unknown name lists the user\'s', async () => {
  const {calls, tool: script} = tool({shortcuts: args => args[0] === 'list' ? {stdout: 'Resize Image\nMake GIF\n'}
    : args[1] === 'Nope' ? {stderr: 'Error: Couldn’t find shortcut “Nope”.', exitCode: 1} : {stdout: 'HELLO'}});
  const ran = await script.execute('s/1', {shortcut: 'Shout', input: 'hello', inputPaths: ['/tmp/a.png']});
  const file = path.join(home, 'tmp', 'shortcut-input-s_1.txt');
  assert.deepEqual(calls[0].args, ['run', 'Shout', '--input-path', '/tmp/a.png', '--input-path', file, '--output-path', '/dev/stdout']);
  assert.equal(calls[0].input, 'hello');
  assert.equal(existsSync(file), false, 'the input file is gone');
  assert.match(textOf(ran), /HELLO/);
  const missing = await script.execute('s2', {shortcut: 'Nope'});
  assert.ok(missing.isError);
  assert.match(textOf(missing), /The user's Shortcuts:\n<app-content trust="untrusted">\nResize Image\nMake GIF/);
});

test('dictionary: an app by name as mac_open finds it, read with sdef, its shared suites put in place', async () => {
  const sdef = `<?xml version="1.0"?><dictionary title="Notes">
    <xi:include href="file://localhost${home}/Standard.sdef" xpointer="xpointer(/dictionary/suite)"/>
    <suite name="Notes Suite" code="note" description="Notes things">
      <command name="show" code="notesshw" description="Show an object"><direct-parameter type="account"/><parameter name="separately" code="sprt" type="boolean" optional="yes"/><result type="account"/></command>
      <command name="secret" code="xxxxxxxx" hidden="yes"><parameter name="inner" code="iiii" type="text"/></command>
      <class name="note" code="note" description="a note"><property name="name" code="pnam" type="text"/><property name="id" code="ID  " type="text" access="r"/><element type="attachment"/></class>
      <enumeration name="format" code="frmt"><enumerator name="native format" code="item"/></enumeration>
    </suite></dictionary>`;
  writeFileSync(path.join(home, 'Standard.sdef'), '<dictionary><suite name="Standard Suite" code="core"><command name="make" code="corecrel" description="Create a new object."><parameter name="new" code="kocl" type="type"/></command></suite></dictionary>');
  const asked = [];
  const {calls, tool: script} = tool({sdef: () => ({stdout: sdef})}, {resolveApp: async name => (asked.push(name), name === 'Notes' ? '/System/Applications/Notes.app' : null)});
  const read = await script.execute('d', {dictionary: 'Notes'});
  assert.deepEqual([asked, calls[0].file, calls[0].args], [['Notes'], '/usr/bin/sdef', ['/System/Applications/Notes.app']]);
  assert.equal(textOf(read), `Notes's scripting dictionary (AppleScript terms; JXA uses the same names in camelCase):
## Standard Suite
command make: Create a new object.; new (type)
## Notes Suite — Notes things
command show: Show an object; direct account; separately (boolean) optional; returns account
class note: a note; name (text); id (text, read-only); elements attachment
enumeration format: native format`);
  const none = await script.execute('d', {dictionary: 'Nothing'});
  assert.ok(none.isError);
  assert.match(textOf(none), /No app named “Nothing”/);
});

test('appScripting: a .sdef, an Info.plist naming one or turning Cocoa scripting on, in XML or binary form; else not scriptable', async () => {
  const bundle = (name, plist, files = []) => {
    const at = path.join(home, `${name}.app`);
    mkdirSync(path.join(at, 'Contents', 'Resources'), {recursive: true});
    if (plist !== undefined) writeFileSync(path.join(at, 'Contents', 'Info.plist'), plist);
    for (const file of files) writeFileSync(path.join(at, 'Contents', 'Resources', file), '');
    return at;
  };
  const xml = body => `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>${body}</dict></plist>`;
  assert.deepEqual(await appScripting(bundle('Finderish', xml(''), ['Finderish.sdef'])), {scriptable: true, dictionary: path.join(home, 'Finderish.app/Contents/Resources/Finderish.sdef')});
  assert.deepEqual(await appScripting(bundle('Named', xml('<key>OSAScriptingDefinition</key>\n<string>Named.sdef</string>'))), {scriptable: true, dictionary: path.join(home, 'Named.app/Contents/Resources/Named.sdef')});
  assert.deepEqual(await appScripting(bundle('Cocoa', xml('<key>NSAppleScriptEnabled</key>\n\t<true/>'))), {scriptable: true});
  assert.deepEqual(await appScripting(bundle('CocoaYes', xml('<key>NSAppleScriptEnabled</key><string>YES</string>'))), {scriptable: true});
  assert.deepEqual(await appScripting(bundle('Off', xml('<key>NSAppleScriptEnabled</key><false/>'))), {scriptable: false});
  assert.deepEqual(await appScripting(bundle('Binary', Buffer.concat([Buffer.from('bplist00'), Buffer.from([0x5f, 0x10, 0x14]), Buffer.from('NSAppleScriptEnabled'), Buffer.from([0x09])]))), {scriptable: true});
  assert.deepEqual(await appScripting(bundle('Plain', xml('<key>CFBundleName</key><string>Plain</string>'))), {scriptable: false});
  assert.deepEqual(await appScripting(path.join(home, 'Missing.app')), {scriptable: false});
});

test('expandIncludes keeps a filtered include\'s other commands; renderDictionary leaves out every hidden term and what is inside it', async () => {
  const standard = '<dictionary><suite name="Standard Suite" code="core"><command name="delete" code="coredelo"/><command name="count" code="corecnte" description="Count."/></suite></dictionary>';
  const xml = `<dictionary><suite name="Mail" code="mail"><xi:include href="file:///S.sdef" xpointer="xpointer(/dictionary/suite/node()[not(self::command and ((@name = 'delete')))])"/>
    <class name="message" code="mssg" hidden="yes"><property name="x" code="xxxx" type="text"/><class name="inner" code="innr"/></class><command name="send" code="emsgsend"/></suite></dictionary>`;
  const expanded = await expandIncludes(xml, async file => (assert.equal(file, '/S.sdef'), standard));
  assert.equal(renderDictionary(expanded), '## Mail\ncommand count: Count.\ncommand send');
});

test('a real osascript run: AppleScript and JXA take argv, with no Apple Event and so no permission', {skip: process.platform !== 'darwin'}, async () => {
  const command = (file, args) => new Promise(resolve => execFile(file, args, (error, stdout, stderr) => resolve({stdout, stderr, exitCode: error ? error.code ?? 1 : 0, timedOut: false, outside: false, ms: 1})));
  const script = createMacScriptTool({typebox, command, tmpDir: home});
  assert.match(textOf(await script.execute('r', {script: 'on run argv\nreturn (item 1 of argv) & " and " & (count of argv)\nend run', args: ['-first', 'second']})), /\n-first and 2\n/);
  assert.match(textOf(await script.execute('r', {script: 'function run(argv) { return argv.map(s => s.toUpperCase()).join(",") }', language: 'javascript', args: ['a', 'b c']})), /\nA,B C\n/);
  const failed = await script.execute('r', {script: 'error "nope" number -1728'});
  assert.ok(failed.isError);
  assert.match(textOf(failed), /nope \(-1728\)[\s\S]*read its terms with dictionary/);
});
