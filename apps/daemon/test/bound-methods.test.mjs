// Every DevTools method the daemon sends a page through a chat's browser task is one the worker carries
// (worker/relay.ts ALLOWED_METHODS); the rest it refuses as "Browser task method is unavailable". The stand-in browser
// refuses them too, so a test on it can't hide one; this reads the sources, so one no test exercises is caught as well.
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {REPO} from './helpers.mjs';
import {ALLOWED_METHODS} from './browser-standin.mjs';

const SRC = path.join(REPO, 'apps/daemon/src');
// What goes through the bound client: the browser world, the browsing layer, the REPL, Ask first, and the tools and views
// that read through a chat's task. The capture toolbar, Context Awareness and a profile's window (bound-actions.ts) use the
// browser's own connection instead.
const BOUND = ['browser', 'browse', 'repl', 'agent/ask-first'].flatMap(dir => readdirSync(path.join(SRC, dir)).filter(name => name.endsWith('.ts')).map(name => `${dir}/${name}`))
  .filter(file => !['browser/browser-cdp.ts', 'browser/bound-actions.ts'].includes(file)).concat(['tools/rendered-search.ts', 'tools/websearch.ts', 'remote/live-view.ts', 'engine/toolset.ts']);
// A command, not an event: the first string of a call that sends one (`send(…)`, `#to(session, …)`, `raw(…)`), or a list a loop sends.
const SENT = /(?:\bsend|#to|\braw|#intercept)\(\s*(?:[\w.#]+\s*,\s*)?['"`]([A-Z][A-Za-z]+\.[a-z][A-Za-z]+)['"`]|for \(const method of \[([^\]]+)\]\)/g;

test('every DevTools method the daemon sends through a task is one the worker carries', () => {
  const local = new Set([...readFileSync(path.join(SRC, 'browser/bound-actions.ts'), 'utf8').matchAll(/case '([A-Z]\w+\.\w+)':/g)].map(match => match[1]));
  assert.ok(local.has('Target.attachToTarget') && local.has('Browser.getVersion'), 'the methods the bound client answers itself were read');
  const sent = new Map();
  for (const file of BOUND) for (const match of readFileSync(path.join(SRC, file), 'utf8').matchAll(SENT)) {
    for (const method of match[1] ? [match[1]] : [...match[2].matchAll(/'([A-Z]\w+\.\w+)'/g)].map(item => item[1])) (sent.get(method) ?? sent.set(method, new Set()).get(method)).add(file);
  }
  assert.ok(sent.has('Runtime.evaluate') && sent.has('Page.navigate') && sent.has('Network.enable'), 'the scan finds what it should');
  const refused = [...sent].filter(([method]) => !local.has(method) && !ALLOWED_METHODS.has(method)).map(([method, files]) => `${method} (${[...files].join(', ')})`);
  assert.deepEqual(refused, []);
});
