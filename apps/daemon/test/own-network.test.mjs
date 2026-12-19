import assert from 'node:assert/strict';
import {test} from 'node:test';

const {isOwnNetworkHost} = await import('../src/net/own-network.ts');
const {isAllowedMcpUrl} = await import('../src/mcp/url.ts');
const {localServerRefusal} = await import('../src/models/manager.ts');
const extension = await import('../../agent-extension/src/platform/private-host.ts');

test('a local address is local however it is written, and a public one is not', () => {
  const local = ['localhost', 'aux.localhost', '127.0.0.1', '0.0.0.0', '10.1.2.3', '172.20.0.1', '192.168.1.10', '169.254.169.254', '100.101.102.103',
    '[::1]', '[::]', '[::ffff:127.0.0.1]', new URL('http://[::ffff:127.0.0.1]/').hostname, new URL('http://[::ffff:192.168.1.2]/').hostname, '[fd00::7]', '[fe80::1%25en0]',
    'nas', 'printer.local', 'box.lan', 'x.home.arpa', 'metadata.google.internal', 'mac.tail1234.ts.net'];
  const remote = ['example.com', '8.8.8.8', '[2001:4860::8888]', new URL('http://[::ffff:8.8.8.8]/').hostname, '172.32.0.1', '100.128.0.1', '1.2.3', '[::ffff:zz]'];
  for (const check of [isOwnNetworkHost, extension.isPrivateHost]) {
    for (const host of local) assert.equal(check(host), true, host);
    for (const host of remote) assert.equal(check(host), false, host);
  }
  assert.equal(new URL('http://[::ffff:127.0.0.1]:8080/').hostname, '[::ffff:7f00:1]', 'what a URL makes of a mapped address');
  for (const url of ['http://[::ffff:127.0.0.1]:8080/mcp', 'http://[::]:3000/mcp', 'http://169.254.169.254/x', 'https://example.com/mcp']) assert.equal(isAllowedMcpUrl(new URL(url)), true, url);
  assert.equal(isAllowedMcpUrl(new URL('http://example.com/mcp')), false);
  for (const base of ['http://[::ffff:127.0.0.1]:11434', 'http://[::ffff:192.168.1.5]:1234/v1', 'http://169.254.169.254:8000']) assert.equal(localServerRefusal(base), undefined, base);
});
