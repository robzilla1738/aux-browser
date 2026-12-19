
/** `you` is the person, who reads the board but never posts or is addressed on it; `aux` writes the swarm's own lines. */
export const RESERVED_NAMES: ReadonlySet<string> = new Set(['all', 'here', 'coordinator', 'you', 'aux']);
export const RESERVED_CHANNELS: ReadonlySet<string> = new Set(['main', 'all', 'here']);
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const GROUP_RE = /^[a-z0-9][a-z0-9_-]{0,23}-\d+$/;
const CHANNEL_RE = /^[a-z][a-z0-9-]{0,23}$/;

/** Why a worker name can't be used, or undefined when it can. */
export function nameProblem(name: unknown): string | undefined {
  if (typeof name !== 'string' || !name) return 'name is required';
  if (!NAME_RE.test(name)) return 'worker names are lowercase, start with a letter or digit, and use at most 24 of a-z, 0-9, - and _';
  if (name === 'all' || name === 'here' || name === 'you' || name === 'aux') return `${name} is reserved`;
  if (name === 'coordinator' || name.startsWith('coordinator-')) return 'coordinator is reserved';
  return undefined;
}

/** Whether a name is one copy of a numbered group (`parser-2`). */
export const isGroupMember = (name: string) => GROUP_RE.test(name) && !RESERVED_NAMES.has(name.replace(/-\d+$/, ''));

/** Why a channel name can't be used, or undefined when it can. */
export function channelProblem(name: unknown): string | undefined {
  if (typeof name !== 'string' || !CHANNEL_RE.test(name)) return 'channel names are lowercase, start with a letter, and use at most 24 of a-z, 0-9 and -';
  if (RESERVED_CHANNELS.has(name)) return `${name} is reserved`;
  return undefined;
}

export interface Mentions {names: string[]; channels: string[]; all: boolean}

// Case-insensitive, at a word start; name characters end the match; `@all` is global and `@#channel` names a channel.
const MENTION_RE = /(^|[^\w@#])@(#?)([a-z0-9][a-z0-9_-]{0,63})/gim;

export function parseMentions(text: string): Mentions {
  const names = new Set<string>(), channels = new Set<string>();
  let all = false;
  for (const match of text.matchAll(MENTION_RE)) {
    const value = match[3]!.toLowerCase();
    if (match[2] === '#') channels.add(value);
    else if (value === 'all') all = true;
    else names.add(value);
  }
  return {names: [...names], channels: [...channels], all};
}

/** Whether parsed mentions address a member: by name, by its group's base name, or `@all`. */
export function mentionsMember(parsed: Mentions, name: string): boolean {
  if (parsed.all || parsed.names.includes(name)) return true;
  const base = name.replace(/-\d+$/, '');
  return base !== name && parsed.names.includes(base);
}

/** A `[done]` that closes the swarm: a line of the coordinator's that starts `[done]`, in a post that calls on nobody (no
 * `@all`, no channel, no name `isMember` knows). An `@` that reaches no member, an address or a package, is only text. */
export function isFinalDone(text: string, isMember: (name: string) => boolean = () => true) {
  if (!/^[ \t]*\[done\]/im.test(text)) return false;
  const parsed = parseMentions(text);
  return !parsed.all && !parsed.channels.length && !parsed.names.some(isMember);
}
