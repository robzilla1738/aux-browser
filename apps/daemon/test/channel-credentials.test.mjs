import assert from 'node:assert/strict';
import {test} from 'node:test';

const {checkConnectionCredentials, CredentialCheckFailed} = await import('../src/channels/credentials.ts');

const answer = (body, {status = 200, headers = {}} = {}) => async () => new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json', ...headers}});
const refused = async () => { throw new Error('getaddrinfo ENOTFOUND'); };
const message = async (credentials, fetchFn) => {
  try {
    await checkConnectionCredentials(credentials, fetchFn);
    return 'passed';
  } catch (error) {
    assert.ok(error instanceof CredentialCheckFailed, error);
    return error.message;
  }
};
const SCOPES = 'assistant:write,chat:write,im:write,reactions:write,users:read,files:read,files:write,channels:read,channels:history,groups:read,groups:history,im:history,mpim:read,mpim:history';

test('Telegram: getMe decides; a bot must be named, join groups and read every group message', async () => {
  const bot = fields => answer({ok: true, result: {id: 1, is_bot: true, username: 'spec_bot', can_join_groups: true, can_read_all_group_messages: true, ...fields}});
  const telegram = {platform: 'telegram', botToken: '1:t'};
  assert.equal(await message(telegram, bot({})), 'passed');
  assert.equal(await message(telegram, bot({can_read_all_group_messages: false})), 'telegram_privacy_mode: Turn off Privacy Mode in BotFather, then connect the bot again');
  assert.equal(await message(telegram, bot({can_join_groups: false})), 'telegram_groups_disabled: Group chats are disabled for this Telegram bot');
  assert.equal(await message(telegram, bot({username: undefined})), 'telegram_bot_identity_invalid: Token is not for a named bot');
  assert.equal(await message(telegram, answer({ok: false, description: 'Unauthorized'}, {status: 401})), 'Telegram bot authentication failed: Unauthorized');
  assert.equal(await message(telegram, refused), 'Telegram bot credential check failed: getaddrinfo ENOTFOUND');
});

test('Slack: auth.test must be ok and the token must carry every scope Aux needs', async () => {
  const slack = {platform: 'slack', botToken: 'xoxb-1'};
  assert.equal(await message(slack, answer({ok: true}, {headers: {'x-oauth-scopes': SCOPES}})), 'passed');
  assert.equal(await message(slack, answer({ok: true}, {headers: {'x-oauth-scopes': SCOPES.replace(',files:write', '').replace(',mpim:history', '')}})),
    'missing_scope: Slack bot token is missing required scopes: files:write, mpim:history');
  assert.equal(await message(slack, answer({ok: false, error: 'invalid_auth'})), 'Slack bot authentication failed: invalid_auth');
  assert.equal(await message(slack, refused), 'Slack bot credential check failed: getaddrinfo ENOTFOUND');
});

test('Discord: the application must be the bot\'s, the public key its verify key in any case, and Message Content on', async () => {
  const discord = {platform: 'discord', botToken: 'd', applicationId: '42', publicKey: 'ABCD'};
  const app = fields => answer({id: '42', verify_key: 'abcd', flags: 1 << 19, ...fields});
  assert.equal(await message(discord, app({})), 'passed');
  assert.equal(await message(discord, app({id: '43'})), 'discord_application_mismatch: Enter the Application ID for the bot you are connecting');
  assert.equal(await message(discord, app({verify_key: 'ef01'})), 'discord_public_key_mismatch: Enter the public key from the same Discord application as the token');
  assert.equal(await message(discord, app({flags: 0})), 'discord_message_content_intent: Enable Message Content Intent in Discord, then reconnect');
  assert.equal(await message(discord, answer({}, {status: 401})), 'Discord bot authentication failed: HTTP 401');
});
