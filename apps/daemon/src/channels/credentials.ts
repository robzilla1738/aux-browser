
export interface ConnectionCredentials {
  platform: 'slack' | 'telegram' | 'discord';
  botToken: string;
  applicationId?: string | undefined;
  publicKey?: string | undefined;
}

/** A credential check that failed: its message is the one the procedure answers. */
export class CredentialCheckFailed extends Error {}

const SLACK_SCOPES = ['assistant:write', 'chat:write', 'im:write', 'reactions:write', 'users:read', 'files:read', 'files:write', 'channels:read', 'channels:history',
  'groups:read', 'groups:history', 'im:history', 'mpim:read', 'mpim:history'];
/** How long a platform has to answer a check, so creating a connection never hangs on a stalled network. */
const CHECK_LIMIT_MS = 15_000;
/** Discord's Message Content intent: the privileged flag, or the limited one an unverified app gets. */
const MESSAGE_CONTENT = (1 << 18) | (1 << 19);

const fail = (message: string): never => {
  throw new CredentialCheckFailed(message);
};
const why = (error: unknown) => (error instanceof Error ? error.message : String(error));
async function asked(platform: string, request: () => Promise<Response>): Promise<Response> {
  try {
    return await request();
  } catch (error) {
    return fail(`${platform} bot credential check failed: ${why(error)}`);
  }
}
const json = async (response: Response): Promise<Record<string, unknown>> => {
  try {
    return await response.json() as Record<string, unknown>;
  } catch {
    return {};
  }
};

async function slack(token: string, fetchFn: typeof fetch) {
  const response = await asked('Slack', () => fetchFn('https://slack.com/api/auth.test', {method: 'POST', headers: {authorization: `Bearer ${token}`},
    signal: AbortSignal.timeout(CHECK_LIMIT_MS)}));
  const body = await json(response);
  if (!response.ok || body.ok !== true) fail(`Slack bot authentication failed: ${typeof body.error === 'string' ? body.error : `HTTP ${response.status}`}`);
  const granted = new Set((response.headers.get('x-oauth-scopes') ?? '').split(',').map(scope => scope.trim()).filter(Boolean));
  const missing = SLACK_SCOPES.filter(scope => !granted.has(scope));
  if (missing.length) fail(`missing_scope: Slack bot token is missing required scopes: ${missing.join(', ')}`);
}

async function telegram(token: string, fetchFn: typeof fetch) {
  const response = await asked('Telegram', () => fetchFn(`https://api.telegram.org/bot${token}/getMe`, {signal: AbortSignal.timeout(CHECK_LIMIT_MS)}));
  const body = await json(response);
  if (!response.ok || body.ok !== true) fail(`Telegram bot authentication failed: ${typeof body.description === 'string' ? body.description : `HTTP ${response.status}`}`);
  const bot = (body.result ?? {}) as {is_bot?: boolean; username?: string; can_join_groups?: boolean; can_read_all_group_messages?: boolean};
  if (!bot.is_bot || !bot.username) fail('telegram_bot_identity_invalid: Token is not for a named bot');
  if (!bot.can_join_groups) fail('telegram_groups_disabled: Group chats are disabled for this Telegram bot');
  if (!bot.can_read_all_group_messages) fail('telegram_privacy_mode: Turn off Privacy Mode in BotFather, then connect the bot again');
}

async function discord({botToken, applicationId, publicKey}: ConnectionCredentials, fetchFn: typeof fetch) {
  const response = await asked('Discord', () => fetchFn('https://discord.com/api/v10/oauth2/applications/@me', {headers: {authorization: `Bot ${botToken}`}, signal: AbortSignal.timeout(CHECK_LIMIT_MS)}));
  if (!response.ok) fail(`Discord bot authentication failed: HTTP ${response.status}`);
  const app = await json(response) as {id?: string; verify_key?: string; flags?: number};
  if (applicationId !== undefined && app.id !== applicationId) fail('discord_application_mismatch: Enter the Application ID for the bot you are connecting');
  if (publicKey !== undefined && app.verify_key?.toLowerCase() !== publicKey.toLowerCase()) fail('discord_public_key_mismatch: Enter the public key from the same Discord application as the token');
  if (!((app.flags ?? 0) & MESSAGE_CONTENT)) fail('discord_message_content_intent: Enable Message Content Intent in Discord, then reconnect');
}

/** Checks the credentials against the platform; throws {@link CredentialCheckFailed} with the check's message. */
export async function checkConnectionCredentials(credentials: ConnectionCredentials, fetchFn: typeof fetch = globalThis.fetch): Promise<void> {
  if (credentials.platform === 'slack') return slack(credentials.botToken, fetchFn);
  if (credentials.platform === 'telegram') return telegram(credentials.botToken, fetchFn);
  return discord(credentials, fetchFn);
}
