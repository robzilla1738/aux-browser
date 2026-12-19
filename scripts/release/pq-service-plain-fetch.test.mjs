// Every first-party request from the daemon, the Agent extension and the CLI goes through the post-quantum service
// channel (packages/service-channel; the daemon's auth/service-fetch.ts, the extension's platform/service.ts, the CLI's
// serviceTransport). This fails on a plain `fetch` whose address names the Aux service or relay: its bearer, body and
// headers would leave in the clear at an address the build pins.
import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import {join, relative} from 'node:path';
import {test} from 'node:test';
import {repoRoot} from '../lib/repo-root.mjs';

const TREES = ['apps/daemon/src', 'apps/agent-extension/src', 'apps/remote-cli', 'apps/shared', 'packages/service-channel'];
const SOURCE = /\.(ts|tsx|mts|mjs|js)$/, TEST = /\.test\.|\/test\//;
/** Names that hold a first-party service address, in any of the clients, and the addresses themselves. */
const SERVICE_NAMES = ['SERVICE_API', 'SERVICE', 'RELAY_ORIGIN', 'AUX_SERVICE_API', 'apiOrigin', 'relayOrigin'];
const SERVICE_HOSTS = /\b(api|relay|dev-cloud)\.(withaux\.com|getaux\.co)\b/;
const PLAIN_FETCH = /(?<![\w.$])(?:globalThis\.|self\.|window\.)?fetch\(/g;

/** The text of a call's arguments, from just after its `(` to the matching `)`. */
function argumentsAt(text, open) {
  let depth = 1, at = open;
  while (depth && at < text.length) {
    const char = text[at++];
    if (char === '(') depth++;
    else if (char === ')') depth--;
  }
  return text.slice(open, at - 1);
}

/** The plain fetches in `text` whose arguments name a service address: directly, through one of SERVICE_NAMES, or through
 * a name this file binds to one of those. */
export function plainServiceFetches(text) {
  const names = new Set(SERVICE_NAMES);
  for (const [, name, value] of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]+)/g))
    if (SERVICE_HOSTS.test(value) || SERVICE_NAMES.some(service => new RegExp(`\\b${service}\\b`).test(value))) names.add(name);
  const mentions = new RegExp(`\\b(${[...names].map(name => name.replace(/\$/g, '\\$')).join('|')})\\b`);
  const found = [];
  for (const match of text.matchAll(PLAIN_FETCH)) {
    const args = argumentsAt(text, match.index + match[0].length);
    if (SERVICE_HOSTS.test(args) || mentions.test(args)) found.push({line: text.slice(0, match.index).split('\n').length, call: `${match[0]}${args.split('\n')[0]}`});
  }
  return found;
}

function* sources(directory) {
  for (const entry of readdirSync(directory, {withFileTypes: true})) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) { if (entry.name !== 'node_modules' && entry.name !== 'dist') yield* sources(path); }
    else if (SOURCE.test(entry.name) && !TEST.test(path)) yield path;
  }
}

test('no client sends a plain fetch to an Aux service address', () => {
  const found = [];
  for (const tree of TREES) for (const path of sources(join(repoRoot, tree)))
    for (const {line, call} of plainServiceFetches(readFileSync(path, 'utf8'))) found.push(`${relative(repoRoot, path)}:${line} ${call}`);
  assert.deepEqual(found, [], 'route these through the service channel (serviceFetch / the service transport)');
});

test('the check catches the plain fetches it exists for, and leaves the channel and local calls alone', () => {
  const caught = source => plainServiceFetches(source).length;
  assert.equal(caught("const SERVICE = typeof AUX_SERVICE_API === 'string' ? AUX_SERVICE_API : 'https://api.withaux.com';\nawait fetch(`${SERVICE}/api/v1/supporter/ref`, {headers});"), 1);
  assert.equal(caught('const answer = await globalThis.fetch(`${SERVICE_API}/collections/${encodeURIComponent(id)}/document`, {\n  headers});'), 1);
  assert.equal(caught("await fetch('https://relay.withaux.com/remote/hosts/x/auth', {method: 'POST'});"), 1);
  assert.equal(caught('const base = `${apiOrigin()}/api/v1`;\nawait fetch(`${base}/auth/me`);'), 1);
  assert.equal(caught('await serviceFetch(`${SERVICE_API}/collections/${id}/document`);'), 0);
  assert.equal(caught("await fetch('http://127.0.0.1:21520/health');\nawait transport.fetch(`${SERVICE_API}/x`);"), 0);
  assert.equal(caught('const plain = (input, init) => globalThis.fetch(input, init);'), 0);
});
