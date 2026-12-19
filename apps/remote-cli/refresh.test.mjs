import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

const home = mkdtempSync(path.join(tmpdir(), 'aux-cli-refresh-'));
process.env.AUX_CLI_HOME = home;
const {accessToken, attemptId, useServiceTrust} = await import('./aux.mjs');
// The stand-in API is plain, whatever roots the build pins.
useServiceTrust([]);
const auth = path.join(home, 'auth.json'), stored = () => JSON.parse(readFileSync(auth, 'utf8'));

/** The API stand-in: each request's body, and whether it is answered. */
function serve(t, answer) {
  const prior = {token: process.env.AUX_API_TOKEN, fetch: globalThis.fetch}, sent = [];
  delete process.env.AUX_API_TOKEN;
  t.after(() => { globalThis.fetch = prior.fetch; if (prior.token !== undefined) process.env.AUX_API_TOKEN = prior.token; });
  globalThis.fetch = async (url, init) => {
    assert.equal(new URL(url).pathname, '/auth/token/refresh');
    sent.push(JSON.parse(init.body));
    return answer(sent.length);
  };
  return sent;
}

test('runs at the same time make one attempt key for an auth.json without one, and send the same id for one token', async t => {
  writeFileSync(auth, JSON.stringify({accessToken: 'a0', refreshToken: 'r0', expiresAt: 0}));
  const writers = 4, ready = Promise.withResolvers();
  // Their first tries get no answer. Release all successful replies together
  // so the writes overlap even when one refresh starts before the others.
  const sent = serve(t, async n => {
    if (n <= writers) throw new TypeError('fetch failed');
    if (n === writers * 2) ready.resolve();
    await ready.promise;
    return Response.json({accessToken: 'a1', refreshToken: 'r1', expiresIn: 900});
  });
  assert.deepEqual(await Promise.all(Array.from({length: writers}, () => accessToken())), Array(writers).fill('a1'));
  const {attemptKey} = stored();
  assert.match(attemptKey, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(sent.map(body => [body.refreshToken, body.attempt]), Array(writers * 2).fill(['r0', attemptId(attemptKey, 'r0')]));
  // The key stays with the rotated tokens, and names the next token's refresh.
  assert.deepEqual([stored().refreshToken, stored().attemptKey], ['r1', attemptKey]);
  assert.equal(statSync(auth).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(home), ['auth.json']);
});

test('a malformed attempt key is made again, and a lock left by a run that died is taken over', async t => {
  writeFileSync(auth, JSON.stringify({accessToken: 'a0', refreshToken: 'r0', expiresAt: 0, attemptKey: 'short'}));
  writeFileSync(`${auth}.lock`, '');
  const old = new Date(Date.now() - 60_000);
  utimesSync(`${auth}.lock`, old, old);
  const sent = serve(t, () => Response.json({accessToken: 'a1', refreshToken: 'r1', expiresIn: 900}));
  assert.equal(await accessToken(), 'a1');
  const {attemptKey} = stored();
  assert.match(attemptKey, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(sent[0].attempt, attemptId(attemptKey, 'r0'));
});
