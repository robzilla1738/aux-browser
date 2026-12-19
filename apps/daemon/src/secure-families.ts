export const SECURE_STORE_FAILED = 'Secure storage operation failed';
/** The most a value may be, read or saved (bytes). */
export const MAX_SECURE_VALUE = 16_384;

const ACCOUNT = /^(0|[1-9][0-9]*)$/, MCP_NAME = /^[0-9A-Za-z_-]{1,32}$/, UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const account = (text: string | undefined) => !!text && ACCOUNT.test(text) && Number(text) <= Number.MAX_SAFE_INTEGER;
const suffix = (key: string, prefix: string) => key.startsWith(prefix) && account(key.slice(prefix.length));

/** Whether the native store takes `key`: non-empty, at most 512 bytes, plain ASCII (1 to 127), and of a family. */
export function allowedSecureKey(key: unknown): boolean {
  if (typeof key !== 'string' || !key || key.length > 512 || ![...key].every(char => char.charCodeAt(0) >= 1 && char.charCodeAt(0) <= 127)) return false;
  if (suffix(key, 'aux.csk_') || suffix(key, 'aux.credentials_') || suffix(key, 'aux.models_') || suffix(key, 'aux.session.v1_')) return true;
  if (key === 'aux.remote.v1.identity' || suffix(key, 'aux.remote.v1.devices_')) return true;
  const mcp = key.split(':');
  if (mcp.length === 3 && mcp[0] === 'mcp') return mcp[1] === 'index' ? account(mcp[2]) : account(mcp[1]) && MCP_NAME.test(mcp[2]!);
  if (mcp.length === 4 && mcp[0] === 'mcp' && mcp[1] === 'v2') return mcp[2] === 'index' ? account(mcp[3]) : account(mcp[2]) && /^[0-9a-f]{64}$/.test(mcp[3]!);
  const channel = key.split('.');
  if (channel.length !== 7 || channel[0] !== 'aux' || channel[1] !== 'channel' || channel[2] !== 'v1') return false;
  const [, , , user, uuid, platform, secret] = channel as [string, string, string, string, string, string, string];
  return user.startsWith('u') && account(user.slice(1)) && UUID.test(uuid) && ['slack', 'telegram', 'discord'].includes(platform) && (secret === 'bot' || (secret === 'app' && platform === 'slack'));
}

/** Names retaining their original `mcp:<n>:<name>` key. Other non-empty names use the versioned digest family. */
export const mcpSecureName = (name: string) => allowedSecureKey(`mcp:0:${name}`);

/** Throws the native's one error for a key outside the families. */
export function assertSecureKey(key: unknown) {
  if (!allowedSecureKey(key)) throw new Error(SECURE_STORE_FAILED);
}
