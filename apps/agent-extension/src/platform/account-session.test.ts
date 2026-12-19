// A report carries the signed-in account's session, so the service applies the account's limit; signed out it is anonymous.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DaemonError} from './daemon.ts';
import {sendFeedback, useServiceTrust} from './service.ts';

// This file's stand-in service is plain, whatever roots the build pins.
useServiceTrust([]);
import {accountSession} from './account-session.ts';

test('the session is the daemon’s answer for this profile’s account; signed out, away or slow there is none, and never a failure', async () => {
  const asked: [string, Record<string, string>][] = [];
  const daemon = (answer: () => Promise<unknown>) => async () => ({get: async (path: string, parameters: Record<string, string>) => (asked.push([path, parameters]), answer())});
  assert.equal(await accountSession(daemon(async () => ({accountId: 4, accessToken: 'session-1', expiresAt: 1}))), 'session-1');
  assert.deepEqual(asked, [['/auth/access-token', {}]]);
  // Signed out (the route's 401), a local account's empty answer, the daemon not loading, and one that never answers.
  assert.equal(await accountSession(daemon(async () => { throw new DaemonError('Sign in to continue.', 401); })), undefined);
  assert.equal(await accountSession(daemon(async () => ({accountId: 4, accessToken: ''}))), undefined);
  assert.equal(await accountSession(async () => { throw new TypeError('Failed to fetch'); }), undefined);
  const started = Date.now();
  assert.equal(await accountSession(daemon(() => new Promise(() => {})), 20), undefined);
  assert.ok(Date.now() - started < 1_000);
});

test('the form is posted with the session as its bearer when there is one, and with no credentials at all when there is none; a reference an older service sends is dropped', async t => {
  const sent: {url: string; headers: Record<string, string>; credentials: unknown}[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => (sent.push({url, headers: Object.fromEntries(new Headers(init.headers)), credentials: init.credentials}), Response.json({ok: true, reference: 'F-1'}, {status: 201}))) as typeof fetch;
  t.after(() => void (globalThis.fetch = realFetch));
  const form = new FormData();
  form.set('message', 'Hello');
  assert.deepEqual(await sendFeedback(form, 'session-1'), {ok: true});
  assert.deepEqual(await sendFeedback(form), {ok: true});
  assert.deepEqual(sent, [
    {url: 'https://api.withaux.com/api/v1/feedback', headers: {authorization: 'Bearer session-1'}, credentials: 'omit'},
    {url: 'https://api.withaux.com/api/v1/feedback', headers: {}, credentials: 'omit'},
  ]);
});
