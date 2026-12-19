import assert from 'node:assert/strict';
import test from 'node:test';
import {indexOf, search} from '../search.ts';
import {PAGES} from './definitions.ts';

test('Settings search finds the controls on their editing pages', () => {
  const index = indexOf(PAGES);
  for (const [query, page, title] of [
    ['backup model', 'model', 'Automatic model fallback'],
    ['API key', 'model', 'Providers'],
    ['heartbeat', 'routines', 'Heartbeat check-in'],
    ['warm agent', 'developers', 'Warm agent CLIs'],
    ['hooks', 'developers', 'Lifecycle hooks'],
    ['pair phone', 'developers', 'Remote Control'],
    ['keyboard shortcuts', 'shortcuts', 'Shortcuts'],
    ['adblock', 'privacy', 'Ad blocker'],
    ['system prompt', 'agents', 'Instructions'],
    ['custom tools', 'plugins/skills', 'Custom project tools'],
    ['MCP sync', 'plugins/mcps', 'Sync MCP servers across coding CLIs'],
  ] as const) {
    assert.ok(search(index, query).some(entry => entry.page === page && entry.title === title), query);
  }
  const hidden = indexOf(PAGES, ['plugins'], new Map([['developers', ['CLI process pool', 'Lifecycle hooks']]]));
  for (const title of ['Custom project tools', 'Trust project tools', 'Coding CLI MCP servers', 'Warm agent CLIs', 'Repository hooks']) {
    assert.equal(index.filter(entry => entry.title === title).length, 1, title);
    assert.equal(hidden.some(entry => entry.title === title), false, title);
  }
});
