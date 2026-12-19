// A development build runs beside an installed Aux: the browser names its ports, and its daemon is signed ad hoc.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ConfigError, readConfig} from '../src/config.ts';
import {AUX_DAEMON_REQUIREMENT, daemonRequirement} from '../src/server/port-owner.ts';

const none = () => undefined, home = {AUX_HOME: '/tmp/aux-development-build'};

test('the browser\'s DevTools host is the one the browser names, on loopback only, and the release one by default', () => {
  assert.equal(readConfig(home, none).browserCdpHost, '127.0.0.1:45203');
  assert.equal(readConfig({...home, AUX_BROWSER_CDP_HOST: '127.0.0.1:45303'}, none).browserCdpHost, '127.0.0.1:45303');
  for (const refused of ['localhost:45303', '0.0.0.0:45303', '127.0.0.1', '127.0.0.1:0', '127.0.0.1:045303', '127.0.0.1:65536', '127.0.0.1:45303/x', 'example.com:45303', ''])
    assert.throws(() => readConfig({...home, AUX_BROWSER_CDP_HOST: refused}, none), ConfigError, refused);
});

test('a development daemon owns a listener by its identifier alone; a release one by its team, as before', () => {
  assert.equal(AUX_DAEMON_REQUIREMENT, 'never', 'an unsigned build owns nothing');
  assert.equal(daemonRequirement(undefined, true), 'never');
  assert.equal(daemonRequirement('ABCDE12345', false), 'anchor apple generic and identifier "dev.aux.browser.daemon" and certificate leaf[subject.OU] = "ABCDE12345"');
  assert.equal(daemonRequirement('ABCDE12345', true), 'identifier "dev.aux.browser.daemon"');
});
