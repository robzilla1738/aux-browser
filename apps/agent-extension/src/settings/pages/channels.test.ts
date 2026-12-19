// Settings → Channels: the acceptance list of settings-channels.md that needs no screen.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectionPrompt, formErrors, formInput, guideAddress, senderLines, tabsOf, unconnected, usedLine, withAccess, type Connection, type Policy} from './channels.ts';

const connection = (more: Partial<Connection>): Connection => ({id: 'c1', displayName: 'Team bot', platform: 'slack', enabled: true, ...more});

test('a messenger with a connection is not offered again; a connection says when it was last used', () => {
  assert.deepEqual([unconnected([connection({}), connection({id: 'c2'})]), unconnected([])], [['telegram', 'discord'], ['slack', 'telegram', 'discord']]);
  assert.deepEqual([usedLine(connection({lastUsedAt: 5}), () => 'Nov 12'), usedLine(connection({}), () => '')], ['Last used at Nov 12', 'Never used']);
});

test('the credential fields’ rules; on an edit a blank token keeps the saved one', () => {
  assert.deepEqual(formErrors('slack', {botToken: 'xoxb-12345678901234567890', appToken: 'xapp-1'}, false), []);
  assert.deepEqual(formErrors('slack', {botToken: 'xoxb-short', appToken: 'nope'}, false), ['Bot Token must start with xoxb- and be at least 20 characters.', 'App Token must start with xapp-.']);
  assert.deepEqual(formErrors('discord', {botToken: 'x'.repeat(20), applicationId: '12a', publicKey: 'ab'.repeat(31)}, false), ['Application ID must be digits only.', 'Public Key must be exactly 64 hexadecimal characters.']);
  // A token's 1Password reference stands in for it; an id or key is no secret and takes none.
  assert.deepEqual(formErrors('slack', {botToken: 'op://Private/Slack bot/token', appToken: 'op://Private/Slack bot/app token'}, false), []);
  assert.deepEqual(formErrors('discord', {botToken: 'op://Private/Discord/token', applicationId: 'op://Private/Discord/id', publicKey: 'ab'.repeat(32)}, false), ['Application ID must be digits only.']);
  assert.deepEqual([formErrors('discord', {}, true), formErrors('discord', {applicationId: 'x'}, true), formErrors('telegram', {}, false).length], [[], ['Application ID must be digits only.'], 1]);
  assert.deepEqual(formInput({botToken: '  abc ', appToken: ''}, 'p1'), {projectId: 'p1', botToken: 'abc'});
});

test('Access writes both parts for Everyone, and the Pairing tab leaves with it', () => {
  const policy: Policy = {dm: {access: 'pairing'}, group: {access: 'disabled', requireMention: true}, delivery: {whileRunning: 'follow_up', interruptCommands: ['/stop'], debounceMs: 800}};
  const open = withAccess(policy, 'everyone');
  assert.deepEqual([open.dm.access, open.group, open.delivery, tabsOf(open), tabsOf(policy), tabsOf(undefined)], ['everyone', {access: 'everyone', requireMention: true}, policy.delivery, ['Options', 'Credentials'], ['Options', 'Pairing', 'Credentials'], ['Options', 'Pairing', 'Credentials']]);
  assert.deepEqual([withAccess(open, 'pairing').group.access, withAccess(policy, 'pairing').group.access], ['pairing', 'disabled']);
});

test('a sender’s row, and the connection prompt of a guide', () => {
  assert.deepEqual([senderLines('Jo', 'U123', 'Nov 12'), senderLines(null, 'U123', undefined)], [{title: 'Jo', detail: 'U123 · Nov 12'}, {title: 'U123', detail: ''}]);
  assert.deepEqual([connectionPrompt('# Guide\n\n```text\nConnect to {{email}} on {{deviceName}}.\n```\nMore.', 'a@b.c', 'Studio'), connectionPrompt('No block here.', 'a', 'b')], ['Connect to a@b.c on Studio.', undefined]);
  assert.equal(connectionPrompt('````text\nConnect to {email} on {host}.\n````', 'r+test@example.com', 'A $& B'), 'Connect to r+test@example.com on A $& B.');
  assert.equal(guideAddress('grok'), 'http://127.0.0.1:21520/help/channels-grok-bot.md');
});
