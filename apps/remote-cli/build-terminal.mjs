#!/usr/bin/env node
// Bundles the terminal client (terminal/main.mjs and everything it imports, the shared stream and thinking-level code
// included) into the one file Aux CLI.app ships, Contents/Resources/terminal/aux-terminal.mjs, which the native aux runs
// with the app's own Node for `aux code`, `aux .`, `aux continue` and `aux sessions`.
//
//   node apps/remote-cli/build-terminal.mjs <output file>
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';

const [outfile] = process.argv.slice(2);
if (!outfile) throw new Error('usage: build-terminal.mjs <output file>');
const {buildSync} = createRequire(new URL('../daemon/package.json', import.meta.url))('esbuild');
buildSync({entryPoints: [fileURLToPath(new URL('./terminal/main.mjs', import.meta.url))], bundle: true, platform: 'node', target: 'node24',
  format: 'esm', outfile, legalComments: 'none', logLevel: 'error'});
