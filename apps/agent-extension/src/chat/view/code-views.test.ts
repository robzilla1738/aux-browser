// The pure parts of the coding views: a program's colours, a diff's files and lines, a CLI's edit as a diff and a
// command out of its login shell.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ToolStep} from '../rows.ts';
import {diffOf, editedLines, fileLocation} from '../steps.ts';
import {ansiSpans} from './ansi.ts';
import {diffFiles} from './diff.ts';
import {dataText, errorWords, shellExitCode, stepErrorView, structuredOutput, unwrappedOutput} from './step-presentation.ts';
import {shellCommand, toolTitle} from './words.ts';

const step = (name: string, args: Record<string, unknown>): ToolStep => ({kind: 'tool', id: 'c', name, arguments: args, state: 'done', result: undefined, interactions: []});

test("a program's colours and weights are kept, the rest of the terminal's language is not shown", () => {
  assert.deepEqual(ansiSpans('\x1b[32m4 passed\x1b[0m in \x1b[1;31m0.02s\x1b[22m!'), [{text: '4 passed', tone: 'green'}, {text: ' in '}, {text: '0.02s', tone: 'red', bold: true}, {text: '!', tone: 'red'}]);
  assert.deepEqual(ansiSpans('\x1b]0;title\x07\x1b[2Kdone\x1b[?25h'), [{text: 'done'}]);
  assert.deepEqual(ansiSpans('10%\r50%\r100%\nnext'), [{text: '100%\nnext'}], 'a line rewritten in place shows its last state');
  assert.deepEqual(['ok \x1b[31mred\x1b[0m tail \x1b[3', 'cut \x1b', 'set \x1b('].map(ansiSpans), [[{text: 'ok '}, {text: 'red', tone: 'red'}, {text: ' tail '}], [{text: 'cut '}], [{text: 'set '}]], 'an escape the output was cut off inside is not drawn');
  assert.deepEqual(ansiSpans('\x1b[38;5;9mbright\x1b[38;2;1;2;3mrgb\x1b[39mplain'), [{text: 'bright', tone: 'red'}, {text: 'rgbplain'}]);
});

test("a diff's files, each line numbered where it stands in the new file, and the lines left out between hunks", () => {
  const engine = 'Index: a.py\n===================================================================\n--- a.py\t\n+++ a.py\t\n@@ -1,3 +1,3 @@\n def f():\n-    return 1\n+    return 2\n \n@@ -10,1 +10,2 @@ def g():\n x = 1\n+y = 2\n';
  const [file] = diffFiles(engine, 'fallback');
  assert.deepEqual([file!.path, file!.added, file!.removed], ['a.py', 2, 1]);
  assert.deepEqual(file!.lines.map(line => (line.kind === 'gap' ? `~${line.text}` : `${line.kind[0]}${line.line ?? ''}:${line.text}`)), ['c1:def f():', 'r:    return 1', 'a2:    return 2', 'c3:', '~def g():', 'c10:x = 1', 'a11:y = 2'], "numbered in the new file, where a removed line has no number");
  const git = 'diff --git a/x.ts b/x.ts\nindex 1..2 100644\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/y.ts b/y.ts\nnew file mode 100644\n--- /dev/null\n+++ b/y.ts\n@@ -0,0 +1 @@\n+c\n';
  assert.deepEqual(diffFiles(git, '').map(each => [each.path, each.added, each.removed]), [['x.ts', 1, 1], ['y.ts', 1, 0]]);
  assert.deepEqual(diffFiles('--- a/old.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone', '').map(each => each.path), ['old.ts'], 'a deleted file is named by its old path');
  assert.deepEqual(diffFiles('@@\n-a\n+b', 'given.ts').map(each => [each.path, each.lines.map(line => line.kind === 'gap' ? '' : line.line)]), [['given.ts', [undefined, undefined]]], 'bare hunks have no numbers');
});

test("a coding CLI's edit is a diff of the lines it changed, with the lines both sides share as context", () => {
  const edit = step('edit_file', {file_path: '/r/a.py', old_string: 'def f(values):\n    return sum(values) / len(value)', new_string: 'def f(values):\n    if not values:\n        raise ValueError()\n    return sum(values) / len(values)'});
  assert.equal(diffOf(edit), '@@\n def f(values):\n-    return sum(values) / len(value)\n+    if not values:\n+        raise ValueError()\n+    return sum(values) / len(values)');
  assert.deepEqual(editedLines(edit), {added: 3, removed: 1});
  assert.equal(diffOf(step('edit_file', {path: 'a', edits: [{oldText: 'a\nb', newText: 'a\nc'}, {oldText: 'x', newText: 'y'}]})), '@@\n a\n-b\n+c\n@@\n-x\n+y');
  assert.equal(diffOf(step('edit_file', {path: 'a', diff: '@@ -1 +1 @@\n-x\n+y'})), '@@ -1 +1 @@\n-x\n+y', "the CLI's own diff");
  assert.equal(diffOf(step('edit_file', {path: 'a'})), '', 'an edit that says nothing of its change has no diff');
  assert.deepEqual(toolTitle(step('read_file', {file_path: '/r/notes/a.md'})), {action: 'Read', detail: 'a.md'});
});

test("a command is shown as it was meant, without the login shell a CLI runs it in", () => {
  assert.equal(shellCommand("/bin/zsh -lc 'rg -n TODO; cat stats.py'"), 'rg -n TODO; cat stats.py');
  assert.equal(shellCommand(`/bin/bash -lc "python3 -c 'print(\\"hi\\")' && echo \\$HOME"`), `python3 -c 'print("hi")' && echo $HOME`);
  assert.equal(shellCommand("bash -c 'it'\\''s'"), "it's");
  assert.equal(shellCommand(['git', 'status']), 'git status');
  assert.equal(shellCommand('npm test'), 'npm test');
  assert.deepEqual(toolTitle(step('bash', {command: "/bin/zsh -lc 'npm test'"})), {action: '', detail: 'npm test'});
  assert.deepEqual(toolTitle(step('bash', {command: 'npm test', description: 'Run the tests'})), {action: '', detail: 'Run the tests'});
});

test('a file a diff names opens where it is: in the folder the CLI ran in, or the file the tool wrote, not the chat\'s own folder', () => {
  const ran = (details: Record<string, unknown>): ToolStep => ({...step('edit_file', {path: 'src/a.ts'}), result: {role: 'toolResult', toolCallId: 'c', toolName: 'edit_file', content: [], isError: false, timestamp: 0, details}});
  assert.equal(fileLocation(ran({cwd: '/work/repo/'}), './src/a.ts'), '/work/repo/src/a.ts');
  assert.equal(fileLocation(ran({auxFile: {path: '/projects/site/src/a.ts'}}), 'src/a.ts'), '/projects/site/src/a.ts');
  assert.equal(fileLocation(ran({cwd: '/work/repo'}), '/elsewhere/b.ts'), '/elsewhere/b.ts', 'a full path is kept');
  assert.equal(fileLocation(ran({}), 'notes.md'), 'notes.md', 'with neither, the page takes it from the chat folder as before');
});

test("a tool's result reads as what it says: wrappers left out, JSON as names and values, an error in words", () => {
  const wrapped = JSON.stringify({content: JSON.stringify({mode: 'search', matches: [{tool: 'aux_settings'}]})});
  assert.equal(unwrappedOutput(wrapped), JSON.stringify({mode: 'search', matches: [{tool: 'aux_settings'}]}));
  assert.deepEqual(structuredOutput(wrapped), {mode: 'search', matches: [{tool: 'aux_settings'}]});
  assert.deepEqual([unwrappedOutput(JSON.stringify({content: [{type: 'text', text: 'hello'}]})), unwrappedOutput('{"content": "plain", "more": 1}'), structuredOutput('just text')], ['hello', '{"content": "plain", "more": 1}', undefined]);
  assert.deepEqual(dataText({key: 'defaultModel', value: {provider: 'meta', fastMode: false}}), ['key defaultModel', 'value', 'provider meta', 'fastMode false']);
  assert.equal(errorWords('Error: TabNotAttachedError: tab B2 is not attached: The target is outside its window.'), 'Tab B2 is not attached: The target is outside its window.');
  assert.deepEqual([errorWords(JSON.stringify({error: {message: 'not found'}})), errorWords('plain failure')], ['Not found', 'Plain failure']);
  // Multi-line REPL errors keep only the crisp lead line; trailing [Aux] page dumps and stack traces stay under Details.
  const replDump = 'Error: TypeError: page.waitForTimeout is not a function\n[Aux] The page changed — current state:\n<page-content trust="untrusted">\n- document: "Sign in | Cloudflare"\n</page-content>';
  assert.equal(errorWords(replDump), 'page.waitForTimeout is not a function');
  assert.equal(errorWords('Error: ReferenceError: foo is not defined\n    at <eval>:3:1\n    at async main (<eval>:10:3)'), 'Foo is not defined');
  assert.match(errorWords(`Error: ${'x'.repeat(300)}`), /^Xx{238}…$/);

  // Structured details from repl (#13) produce a clean headline and newline-preserving detail sections.
  const structuredStep: ToolStep = {
    ...step('repl', {title: 'Check dashboard'}),
    state: 'error',
    result: {
      role: 'toolResult', toolCallId: 'c', toolName: 'repl', isError: true, timestamp: 0,
      content: [{type: 'text', text: replDump}],
      details: {elapsedMs: 42, error: 'TypeError: page.waitForTimeout is not a function', errorName: 'TypeError', output: 'Checking Cloudflare...', notes: '[Aux] Current page: https://dash.cloudflare.com'},
    },
  };
  assert.deepEqual(stepErrorView(structuredStep, replDump), {
    words: 'page.waitForTimeout is not a function',
    detail: 'TypeError: page.waitForTimeout is not a function\n\nChecking Cloudflare...\n\n[Aux] Current page: https://dash.cloudflare.com',
    hasMore: true,
  });
  // Legacy transcripts without details.error still keep the concise lead line and reveal the full text under Details.
  const legacyStep: ToolStep = {...step('repl', {title: 'Check dashboard'}), state: 'error'};
  assert.deepEqual(stepErrorView(legacyStep, replDump), {
    words: 'page.waitForTimeout is not a function',
    detail: replDump,
    hasMore: true,
  });
  // Plain one-line errors without extra detail omit the Details toggle.
  assert.deepEqual(stepErrorView({...step('read_file', {path: 'a'}), state: 'error'}, 'Permission denied'), {
    words: 'Permission denied',
    detail: 'Permission denied',
    hasMore: false,
  });
});

test('shellExitCode distinguishes normal non-zero shell exits from timeouts, signals, sandbox refusals, and plain errors', () => {
  const bashStep = (state: ToolStep['state'], text: string, details?: Record<string, unknown>): ToolStep => ({
    ...step('bash', {title: 'Check Homebrew uv version', command: 'uv --version; ls /opt/homebrew/bin/colab'}),
    state,
    result: {role: 'toolResult', toolCallId: 'c', toolName: 'bash', content: text ? [{type: 'text', text}] : [], isError: state === 'error', timestamp: 0, ...(details ? {details} : {})},
  });
  assert.equal(shellExitCode(bashStep('done', 'uv 0.13.12\n\n[exit code 1]', {exitCode: 1})), 1);
  assert.equal(shellExitCode(bashStep('error', 'uv 0.13.12\n\n[exit code 1]', {exitCode: 1})), 1, 'legacy error-marked non-zero exit');
  assert.equal(shellExitCode(bashStep('error', 'uv 0.13.12\n\n[exit code 2]')), 2, 'text fallback when details.exitCode is absent');
  assert.equal(shellExitCode(bashStep('done', 'ok', {exitCode: 0})), undefined);
  assert.equal(shellExitCode(bashStep('error', 'timed out', {exitCode: 128, timedOut: true})), undefined);
  assert.equal(shellExitCode(bashStep('error', 'killed', {exitCode: 137, signal: 'SIGKILL'})), undefined);
  assert.equal(shellExitCode(bashStep('error', 'killed', {exitCode: 137, status: 'killed'})), undefined);
  assert.equal(shellExitCode(bashStep('error', 'touch: ~/Desktop/x: Operation not permitted\n\n[exit code 1]', {exitCode: 1})), undefined);
  assert.equal(shellExitCode(bashStep('error', 'make: *** No rule')), undefined, 'plain error without exit code keeps Error badge');
  assert.equal(shellExitCode({...step('read_file', {path: 'a'}), state: 'done', result: {role: 'toolResult', toolCallId: 'c', toolName: 'read_file', content: [{type: 'text', text: '[exit code 1]'}], isError: false, timestamp: 0, details: {exitCode: 1}}}), undefined);
});
