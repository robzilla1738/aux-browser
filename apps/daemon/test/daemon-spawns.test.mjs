// Inside Aux the native policy refuses the daemon a direct start of a program (spawn EPERM): a daemon module runs one
// through the launcher it is given (provider-cli/process.mjs, code-git.mjs `run`, launch.ts `capture`), by its absolute
// path. Tests start programs directly, so a module that starts one itself passes them and fails only in the app, its
// fallback running unseen. No daemon module but those below may take a program-starting function from child_process.
import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const SRC = path.join(import.meta.dirname, '../src');
/** The modules that may start a program themselves: the launchers and the direct start tests use in their place. */
const LAUNCHERS = ['direct-launcher.ts', 'provider-cli/process.mjs', 'ssh/transport.ts', 'ssh/remote-workspace.ts'];
const STARTS_PROGRAMS = new Set(LAUNCHERS);

const sources = folder => readdirSync(folder, {withFileTypes: true}).flatMap(entry => {
  const file = path.join(folder, entry.name);
  if (entry.isDirectory()) return sources(file);
  return /\.(?:[cm]?js|ts)$/.test(entry.name) && !/\.test\.[cm]?[jt]s$/.test(entry.name) ? [file] : [];
});

test('no daemon module starts a program but through a launcher', () => {
  const starting = sources(SRC).filter(file => readFileSync(file, 'utf8').split('\n')
    .some(line => /['"](?:node:)?child_process['"]/.test(line) && !/^\s*(?:import|export)\s+type\b/.test(line)))
    .map(file => path.relative(SRC, file)).filter(file => !STARTS_PROGRAMS.has(file));
  assert.deepEqual(starting, [], 'these start programs directly; inside Aux that is spawn EPERM: use the daemon\'s launcher');
});
