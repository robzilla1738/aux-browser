import assert from 'node:assert/strict';
import {test} from 'node:test';

const {createCloudAccount} = await import(new URL('../src/auth/cloud-account.ts', import.meta.url).href);

test('a refresh in flight is aborted and waited for; none starts after the stop', async () => {
  let session = {accessToken: 'old', refreshToken: 'r1', expiresAt: 0}, stored = 0, asked = 0;
  const registry = {
    reload() {}, getSession: () => session, setSession: (_id, next) => void (stored++, session = next),
    getAccount: () => ({id: 0, userId: 'u1'}), getAll: () => ({accounts: [{id: 0, userId: 'u1'}]}),
  };
  // The service never answers until the request is aborted.
  const service = {request: (_method, _path, {signal}) => (asked++, new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true})))};
  const account = createCloudAccount({registry, service, settings: () => ({get: () => undefined}), logger: {info() {}, warn() {}, error() {}}});
  const pending = account.getValidAccessToken(0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(asked, 1);
  await account.stop();
  // The stop's code too: a write that awaited the refresh ended as the stop asked, a known outcome (boundary.ts).
  await assert.rejects(pending, {message: 'Aux is shutting down', code: 'AUX_BACKGROUND_ADMISSION_CLOSED'});
  assert.equal(stored, 0, 'nothing is stored');
  await assert.rejects(account.getValidAccessToken(0), {message: 'Aux is shutting down', code: 'AUX_BACKGROUND_ADMISSION_CLOSED'});
  assert.equal(asked, 1, 'no request after the stop');
});
