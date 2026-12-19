import assert from 'node:assert/strict';
import {test} from 'node:test';
const {appCsp} = await import(new URL('../src/mcp/apps.ts', import.meta.url).href);

test('an MCP App resource\'s declared https and own-network http origins pass, anything else is left out', () => {
  assert.equal(appCsp(undefined), undefined);
  assert.equal(appCsp({ui: {csp: {resourceDomains: ['http://cdn.example', 'http://*.example.com', 'javascript:alert(1)', '*', 'https://', 'https://user@a.example', 'https://a.example?q=1', 'https://a.example; script-src *']}}}), undefined);
  assert.deepEqual(appCsp({ui: {csp: {resourceDomains: ['https://cdn.example.com', 'https://*.fonts.example', 'https://CDN.example.com', 'https://a.example/path', 'https://localhost:3000', 'https://[::1]:8443', 'https://nas:8443'],
    connectDomains: ['https://api.example.com:8443', 'http://app.localhost:3000', 'http://box.lan:8080', 'http://box.home.arpa', 'http://box.internal', 'http://box.ts.net', 'http://[fd00::1]:8080', 'http://[fe80::1]:8080', 'http://nas:8080', 42]}}}),
    {resourceDomains: ['https://cdn.example.com', 'https://*.fonts.example', 'https://localhost:3000', 'https://[::1]:8443', 'https://nas:8443'],
      connectDomains: ['https://api.example.com:8443', 'http://app.localhost:3000', 'http://box.lan:8080', 'http://box.home.arpa', 'http://box.internal', 'http://box.ts.net', 'http://[fd00::1]:8080', 'http://[fe80::1]:8080', 'http://nas:8080']});
});
