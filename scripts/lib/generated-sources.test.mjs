// Sources written by the asset generators match what the generators write today.
import {execFileSync} from 'node:child_process';
import test from 'node:test';

const run = script => execFileSync(process.execPath, [new URL(`../${script}`, import.meta.url).pathname, '--check']);

test('the Computer Use cursor is the inner path of the arch mark', () => run('make-cursor-mark.mjs'));

test('the native Lucide icon tables match the locked lucide-react', () => run('make-native-lucide-icons.mjs'));
