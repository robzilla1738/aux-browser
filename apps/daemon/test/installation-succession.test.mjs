// The background move to the installation's post-quantum key (src/auth/installation-succession.ts) against a service that
// does not have the rebind yet: it keeps trying, every hour at first and once a day after a day, and says so once.
import assert from 'node:assert/strict';
import {test} from 'node:test';

const {startInstallationSuccession, SUCCESSION_DAY_MS, SUCCESSION_RETRY_MS, SUCCESSION_START_MS} = await import(new URL('../src/auth/installation-succession.ts', import.meta.url).href);
const {ServiceError} = await import(new URL('../src/auth/service.ts', import.meta.url).href);

test('a service without the rebind: tried again hourly, daily after a day, logged once, and done once it answers', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const registrations = {primary: {installationScheme: 'p256_v1'}, successor: {installationScheme: 'pq_v1', ikSigKeyFingerprint: 'sha256:b'}};
  let answers = 'missing';
  const tries = [], warnings = [];
  const succession = startInstallationSuccession({
    identities: {registration: identity => registrations[identity], prepare() {}},
    account: {async rebind(id) {
      tries.push(Date.now());
      if (answers === 'missing') throw new ServiceError(404, 'Not found', 'NOT_FOUND');
    }},
    registry: {getAll: () => ({accounts: [{id: 0, mode: 'cloud', authStatus: 'active'}]}), getSession: () => ({}), onChange: () => () => {}},
    logger: {warn: message => warnings.push(message)},
  });
  t.after(() => succession.stop());
  const advance = async ms => {
    t.mock.timers.tick(ms);
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  };
  await advance(SUCCESSION_START_MS);
  for (const delay of SUCCESSION_RETRY_MS) await advance(delay);
  // Hourly until a day has passed since the first failure, then daily.
  while (Date.now() - tries[0] < SUCCESSION_DAY_MS) await advance(SUCCESSION_RETRY_MS.at(-1));
  const beforeDaily = tries.length;
  await advance(SUCCESSION_RETRY_MS.at(-1));
  assert.equal(tries.length, beforeDaily, 'no longer hourly');
  await advance(SUCCESSION_DAY_MS - SUCCESSION_RETRY_MS.at(-1));
  assert.equal(tries.length, beforeDaily + 1, 'daily');
  assert.ok(beforeDaily > 20);
  assert.equal(warnings.length, 1, 'the same refusal is logged once');
  answers = 'rebinds';
  await advance(SUCCESSION_DAY_MS);
  assert.equal(tries.length, beforeDaily + 2);
});
