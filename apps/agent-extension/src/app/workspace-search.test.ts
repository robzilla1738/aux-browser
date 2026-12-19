import assert from 'node:assert/strict';
import {test} from 'node:test';
import {nextSuggestions, workspaceDestination, workspaceSuggestions} from './workspace-search.ts';

test('the workspace sends terms to the profile’s search provider and keeps local HTTP addresses usable', () => {
  assert.deepEqual(workspaceDestination('github'), {query: 'github'});
  assert.deepEqual(workspaceDestination('site:getaux.co keyboard shortcuts'), {query: 'site:getaux.co keyboard shortcuts'});
  assert.deepEqual(workspaceDestination('192.168.1.50:5173'), {url: 'http://192.168.1.50:5173'});
  assert.deepEqual(workspaceDestination('192.168.1.50:443/login'), {url: 'http://192.168.1.50:443/login'});
  assert.deepEqual(workspaceDestination('192.168.1.50'), {url: 'https://192.168.1.50'});
  assert.deepEqual(workspaceDestination('0.0.0.0:3000'), {url: 'http://0.0.0.0:3000'});
  assert.deepEqual(workspaceDestination('https://192.168.1.50:5173'), {url: 'https://192.168.1.50:5173'});
  assert.deepEqual(workspaceDestination('example.com:8443'), {url: 'https://example.com:8443'});
  assert.equal(workspaceDestination('file:///private/example.html'), undefined);
  assert.equal(workspaceDestination('aux://settings'), undefined);
});

test('the workspace suggests distinct web destinations in the browser’s order', () => {
  const rows = workspaceSuggestions([
    {destinationUrl: 'https://github.com', description: 'GitHub'},
    {destinationUrl: 'about:blank'},
    {destinationUrl: 'https://github.com/', description: 'Duplicate'},
    {destinationUrl: 'https://example.com/search?q=github', isSearchType: true},
  ]);
  assert.deepEqual(rows.map(row => row.url), ['https://github.com/', 'https://example.com/search?q=github']);
});

test('a later answer keeps the destinations already listed in their places, and new ones come after them', () => {
  const page = (url: string) => ({destinationUrl: url});
  const showing = workspaceSuggestions([page('https://google.com/'), page('https://github.com/'), page('https://translate.example/'), page('https://pulls.example/')]);
  const rows = nextSuggestions(showing, [page('https://google.com/'), page('https://github.com/'), page('https://verify.example/'), page('https://translate.example/')]);
  assert.deepEqual(rows.map(row => row.url), ['https://google.com/', 'https://github.com/', 'https://translate.example/', 'https://verify.example/']);
});
