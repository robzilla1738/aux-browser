// Compiles AuxStateHome.h as the release and as a development build: the
// release keeps the account's home and the team requirement; a development
// build takes only a private development home and any local signature.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const here = import.meta.dirname;
const out = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-state-home-')));
after(() => rmSync(out, {recursive: true, force: true}));
const options = process.platform === 'darwin' ? {} : {skip: 'macOS native daemon test'};

function decide(defines) {
  const harness = path.join(out, `harness${defines.length}`), home = path.join(out, `home${defines.length}`);
  mkdirSync(home, {mode: 0o700});
  execFileSync('xcrun', ['clang++', '-std=c++20', ...defines, '-I', path.join(here, '../src'),
    path.join(here, 'state-home-harness.cc'), '-o', harness]);
  const decided = JSON.parse(execFileSync(harness, [home], {encoding: 'utf8', timeout: 30_000}));
  // The requirement is one literal in the image, as assembly looks for it, never text composed at run time.
  assert.ok(readFileSync(harness).includes(Buffer.from(decided.requirement + '\0')), decided.requirement);
  return decided;
}

test('the helpers check their code against the whole requirement literal', options, () => {
  for (const [source, identifier] of [['../src/AuxAccountComputerUseHelper.mm.in', 'dev.aux.browser.daemon.computer-use'],
    ['../../memory-host/AuxAccountMemoryHelper.mm', 'dev.aux.browser.memory']]) {
    assert.match(readFileSync(path.join(here, source), 'utf8'),
      new RegExp(`SecRequirementCreateWithString\\(CFSTR\\(AUX_CODE_REQUIREMENT\\("${identifier.replaceAll('.', '\\.')}",`));
  }
});

test('the release keeps state in the account home and requires the team signature', options, () => {
  assert.deepEqual(decide([]), {unnamedIsAccount: true, privateHome: false, sharedHome: false, trailingSlash: false,
    accountHome: true, teamSigned: true, requirement: 'anchor apple generic and identifier "dev.aux.browser.memory" and certificate leaf[subject.OU] = "ABCDE12345"'});
});

test('a development build keeps state only in a private development home and takes a local signature', options, () => {
  assert.deepEqual(decide(['-DAUX_DEVELOPMENT_BUILD=1']), {unnamedIsAccount: false, privateHome: true,
    sharedHome: false, trailingSlash: false, accountHome: false, teamSigned: false, requirement: 'identifier "dev.aux.browser.memory"'});
});
