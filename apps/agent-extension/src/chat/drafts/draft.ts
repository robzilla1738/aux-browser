
/** Each card's fence name, as the skill writes it. */
export const DRAFT_FENCES = ['gmail-draft', 'imessage-draft', 'linkedin-draft', 'slack-draft', 'calendar-event-draft', 'tweet', 'x-tweet-draft', 'linkedin-post', 'linkedin-post-draft'] as const;
export type DraftFence = (typeof DRAFT_FENCES)[number];

/** Other names a model writes for the same cards: the action confirmation's artifact types (prompts/tools.ts) and the
 * obvious variants. Matched without case, after trimming. */
const ALIASES: Readonly<Record<string, DraftFence>> = {
  'linkedin-message-draft': 'linkedin-draft',
  'slack-message-draft': 'slack-draft',
  'email-draft': 'gmail-draft',
  'mail-draft': 'gmail-draft',
  'imessage': 'imessage-draft',
  'message-draft': 'imessage-draft',
  'calendar-draft': 'calendar-event-draft',
  'event-draft': 'calendar-event-draft',
  'x-draft': 'x-tweet-draft',
  'x-post-draft': 'x-tweet-draft',
  'tweet-draft': 'x-tweet-draft',
  'twitter-draft': 'x-tweet-draft',
  'x-post': 'tweet',
  'x-tweet': 'tweet',
  'linkedin-draft-post': 'linkedin-post-draft',
};

/** The card a fence's language names, or undefined for any other fence. */
export function draftFence(language: string | undefined): DraftFence | undefined {
  const name = language?.trim().toLowerCase().replace(/[_\s]+/g, '-');
  if (!name) return undefined;
  return (DRAFT_FENCES as readonly string[]).includes(name) ? (name as DraftFence) : ALIASES[name];
}

// ---- Reading JSON as a model writes it

/** What `readJson` read: the value as far as it went; whether it stopped at something it could not read before the text
 * ended (`isBroken`: the text holds more than the value); and whether the text ended inside something (a string, a key,
 * a literal, an escape, a key with no value: `isCutOff`), as a block still streaming does. A block whose fence has
 * closed reads whole only when it is neither: a closer left off at the very end is all that is forgiven there. */
export type ReadJson = {value: unknown; isBroken: boolean; isCutOff: boolean};

const NOTHING = Symbol('nothing');
const ESCAPES: Readonly<Record<string, string>> = {n: '\n', r: '\r', t: '\t', b: '\b', f: '\f'};
/** Deeper than this is no draft: it stops as broken, before the reading could exhaust the stack. */
const MOST_DEPTH = 200;
/** After a string's quote and a comma, what can follow in an object: its closer, the end, or the next key (whole, or cut
 * off by the end) and its colon. */
const NEXT_MEMBER = /\s*(?:$|[}\]]|"(?:[^"\\\n]|\\.)*(?:"\s*(?::|$)|\\?$)|'(?:[^'\\\n]|\\.)*(?:'\s*(?::|$)|\\?$)|[A-Za-z_$][\w$-]*\s*(?::|$))/y;
/** In an array: its closer, the end, or the start of a value. */
const NEXT_ELEMENT = /\s*(?:$|[\]"'{[0-9tfn-])/y;
const LITERAL = /[\w.+-]+/y;
const BARE_KEY = /[A-Za-z_$][\w$-]*/y;
const follows = (pattern: RegExp, source: string, at: number) => ((pattern.lastIndex = at), pattern.test(source));
/** What `pattern` matches at `at`, or undefined. */
const matchAt = (pattern: RegExp, source: string, at: number) => ((pattern.lastIndex = at), pattern.exec(source)?.[0]);

/** A JSON object or array as a model writes it, read as far as it goes. Forgiven: a block cut off part way (one still
 * streaming: the cut is closed where it stands, an unfinished key, literal or escape dropped, an unfinished string
 * kept), trailing commas, single-quoted strings, bare keys, raw line breaks inside strings, and quotes inside a string
 * left unescaped. A quote ends a string only where what follows could follow it: a key's quote its colon; a value's the
 * closer of what holds it, the end, or a comma and then the next key and colon (in an array, the next value). So
 * `"Three words: "fast", "simple", "yours"."` is one string. Anything else stops the reading there, as broken. Text
 * that does not open with `{` or `[` gives undefined. */
export function readJson(text: string): ReadJson | undefined {
  const source = text.trim();
  if (!/^[[{]/.test(source)) return undefined;
  let at = 0;
  let depth = 0;
  let isCut = false;
  let isCutOff = false;
  let isBroken = false;
  const atEnd = () => at >= source.length;
  const skipSpace = () => {
    while (!atEnd() && /\s/.test(source[at]!)) at++;
  };
  /** Whether the end, or nothing but space then the end, follows. Sets the cut when it does. */
  const cutHere = () => (skipSpace(), atEnd() && (isCut = true));
  /** The end came inside something, so what was read of it may be short. */
  const cutOff = () => ((isCut = true), (isCutOff = true));

  /** A string from its opening quote. `closer`: `:` for a key, else the closer of the object or array it is in. */
  function string(closer: ':' | '}' | ']'): string {
    const quote = source[at++]!;
    let out = '';
    while (!atEnd()) {
      const char = source[at]!;
      if (char === '\\') {
        const escaped = source[at + 1];
        if (escaped === undefined) break;
        if (escaped === 'u') {
          const digits = source.slice(at + 2, at + 6);
          if (/^[0-9a-fA-F]{4}$/.test(digits)) {
            out += String.fromCharCode(parseInt(digits, 16));
            at += 6;
            continue;
          }
          if (at + 2 + digits.length >= source.length && /^[0-9a-fA-F]*$/.test(digits)) break;
        }
        out += ESCAPES[escaped] ?? escaped;
        at += 2;
        continue;
      }
      if (char === quote) {
        let next = at + 1;
        while (next < source.length && /\s/.test(source[next]!)) next++;
        const after = source[next];
        const ends = after === undefined || after === closer
          || (closer !== ':' && after === ',' && follows(closer === '}' ? NEXT_MEMBER : NEXT_ELEMENT, source, next + 1));
        if (ends) {
          at++;
          return out;
        }
      }
      out += char;
      at++;
    }
    cutOff();
    return out;
  }

  function literal(): unknown {
    const word = matchAt(LITERAL, source, at);
    if (!word) return ((isBroken = true), NOTHING);
    at += word.length;
    if (word === 'true' || word === 'false' || word === 'null') return JSON.parse(word);
    if (Number.isFinite(Number(word))) return Number(word);
    // Not a value yet: one still being written at the end, else not one at all.
    if (atEnd()) cutOff();
    else isBroken = true;
    return NOTHING;
  }

  function value(closer: '}' | ']'): unknown {
    if (cutHere()) return (cutOff(), NOTHING);
    const char = source[at]!;
    if (char === '{' || char === '[') {
      if (depth >= MOST_DEPTH) return ((isBroken = true), NOTHING);
      depth++;
      const read = char === '{' ? object() : array();
      depth--;
      return read;
    }
    if (char === '"' || char === "'") return string(closer);
    return literal();
  }

  /** After a member or an element: a separator, the closer, or the end. */
  const separated = (closer: string) => {
    if (cutHere()) return false;
    if (source[at] === ',') at++;
    else if (source[at] !== closer) isBroken = true;
    return !isBroken;
  };

  function object(): Record<string, unknown> {
    at++;
    const object: Record<string, unknown> = {};
    while (!cutHere()) {
      if (source[at] === '}') return (at++, object);
      if (source[at] === ',') {
        at++;
        continue;
      }
      let key: string;
      if (source[at] === '"' || source[at] === "'") {
        key = string(':');
        if (isCut) return object;
      } else {
        const bare = matchAt(BARE_KEY, source, at);
        if (!bare) return ((isBroken = true), object);
        at += bare.length;
        key = bare;
      }
      if (cutHere()) return (cutOff(), object);
      if (source[at] !== ':') return ((isBroken = true), object);
      at++;
      const member = value('}');
      // Its own member, as JSON.parse makes it: `__proto__` included, never the object's prototype.
      if (member !== NOTHING) Object.defineProperty(object, key, {value: member, enumerable: true, writable: true, configurable: true});
      if (isCut || isBroken || !separated('}')) return object;
    }
    return object;
  }

  function array(): unknown[] {
    at++;
    const array: unknown[] = [];
    while (!cutHere()) {
      if (source[at] === ']') return (at++, array);
      if (source[at] === ',') {
        at++;
        continue;
      }
      const element = value(']');
      if (element !== NOTHING) array.push(element);
      if (isCut || isBroken || !separated(']')) return array;
    }
    return array;
  }

  depth = 1;
  const read = source[0] === '{' ? object() : array();
  // Words after the whole value are more than it holds.
  if (!isCut && !isBroken && !cutHere()) isBroken = true;
  return {value: read, isBroken, isCutOff};
}

// ---- What a card shows

export type DraftKind = 'email' | 'message' | 'post' | 'event';
export type DraftPerson = {name?: string; handle?: string; headline?: string; avatarUrl?: string};
export type DraftMessage = {name?: string; isMe: boolean; text: string; time?: string};
export type DraftField = {name: 'to' | 'cc' | 'bcc' | 'subject' | 'channel' | 'time' | 'location' | 'calendar' | 'guests' | 'reminder'; value: string};
export type DraftStat = {name: 'replies' | 'reposts' | 'likes' | 'views' | 'reactions' | 'comments'; value: string};

export type Draft = {
  fence: DraftFence;
  kind: DraftKind;
  /** A draft to send or post, as against a preview of one that exists (`tweet`, `linkedin-post`). */
  isDraft: boolean;
  author?: DraftPerson;
  /** An event's title. */
  title?: string;
  fields: DraftField[];
  /** Earlier messages of the conversation, oldest first. */
  thread: DraftMessage[];
  body: string;
  /** An event's message to its guests (its `draft`), when it has a description too: shown and copied under its own name. */
  message?: string;
  attachments: string[];
  timestamp?: string;
  stats: DraftStat[];
  /** The most the destination takes, for the count under a post. */
  limit?: number;
  /** The block does not read whole as it stands: broken off at something unreadable, or ended inside a string, key or
   * value. Still streaming that is expected; a block whose fence has closed is then drawn as its code. */
  isBroken: boolean;
};

const KINDS: Readonly<Record<DraftFence, DraftKind>> = {
  'gmail-draft': 'email', 'imessage-draft': 'message', 'linkedin-draft': 'message', 'slack-draft': 'message', 'calendar-event-draft': 'event',
  'tweet': 'post', 'x-tweet-draft': 'post', 'linkedin-post': 'post', 'linkedin-post-draft': 'post',
};
const LIMITS: Partial<Record<DraftFence, number>> = {'tweet': 280, 'x-tweet-draft': 280, 'linkedin-post': 3_000, 'linkedin-post-draft': 3_000};

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : undefined);
const first = (object: Json, ...keys: string[]): string | undefined => {
  for (const key of keys) {
    const value = text(object[key]);
    if (value?.trim()) return value;
  }
  return undefined;
};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null || value === '' ? [] : [value]);
const words = (value: unknown): string[] => list(value).flatMap(item => {
  const each = isObject(item) ? first(item, 'name', 'email', 'address') : text(item);
  return each?.trim() ? [each.trim()] : [];
});
const handleOf = (value: string | undefined) => value?.trim().replace(/^@+/, '') || undefined;

function personOf(object: Json): DraftPerson | undefined {
  const source = isObject(object.profile) ? object.profile : isObject(object.author) ? object.author : object;
  const person: DraftPerson = {
    name: first(source, 'authorName', 'name', 'displayName') ?? first(object, 'authorName'),
    handle: handleOf(first(source, 'handle', 'username', 'screenName') ?? first(object, 'handle')),
    headline: first(source, 'headline') ?? first(object, 'headline'),
    avatarUrl: first(source, 'avatarUrl', 'avatar') ?? first(object, 'avatarUrl'),
  };
  return person.name || person.handle || person.headline ? person : undefined;
}

function threadOf(object: Json, me: string | undefined): DraftMessage[] {
  return list(object.messages).flatMap(item => {
    if (!isObject(item)) return [];
    const said = first(item, 'message', 'text', 'body');
    if (!said) return [];
    const sender = first(item, 'sender', 'name', 'from');
    const isMe = item.isMe === true || /^(me|you|self)$/i.test(sender ?? '') || (!!me && sender === me);
    return [{name: isMe || sender?.toLowerCase() === 'them' ? undefined : sender, isMe, text: said, time: first(item, 'timestamp', 'time')}];
  });
}

const STAT_NAMES = ['replies', 'reposts', 'likes', 'views', 'reactions', 'comments'] as const;
function statsOf(value: unknown): DraftStat[] {
  if (!isObject(value)) return [];
  const aliases: Record<string, DraftStat['name']> = {retweets: 'reposts', quotes: 'reposts', impressions: 'views'};
  const found = new Map<DraftStat['name'], string>();
  for (const [key, raw] of Object.entries(value)) {
    const name = (STAT_NAMES as readonly string[]).includes(key) ? (key as DraftStat['name']) : aliases[key];
    const shown = text(raw)?.trim();
    if (name && shown && !found.has(name)) found.set(name, shown);
  }
  return STAT_NAMES.flatMap(name => (found.has(name) ? [{name, value: found.get(name)!}] : []));
}

/** The card a block's text describes: `fence` from its language, `code` its text so far. A block that is not JSON is
 * taken as the draft's words alone; JSON that is not an object gives undefined. */
export function draftOf(fence: DraftFence, code: string): Draft | undefined {
  const read = readJson(code);
  if (read && !isObject(read.value)) return undefined;
  const object: Json = read ? (read.value as Json) : {body: code.trim()};
  const kind = KINDS[fence];
  const fields: DraftField[] = [];
  const field = (name: DraftField['name'], value: string | undefined) => (value?.trim() ? fields.push({name, value: value.trim()}) : undefined);
  const author = personOf(object);
  const body = (kind === 'event' ? first(object, 'description', 'draft', 'body') : first(object, 'body', 'draft', 'text', 'message', 'content')) ?? '';
  const message = kind === 'event' && first(object, 'description') ? first(object, 'draft') : undefined;
  let title: string | undefined;
  if (kind === 'email') {
    field('to', words(object.to).join(', '));
    field('cc', words(object.cc).join(', '));
    field('bcc', words(object.bcc).join(', '));
    field('subject', first(object, 'subject'));
  } else if (kind === 'message') {
    if (fence === 'slack-draft') {
      const channel = first(object, 'channel')?.trim().replace(/^#+/, '');
      const workspace = first(object, 'workspace');
      field('channel', [channel && `#${channel}`, workspace].filter(Boolean).join(' · '));
    } else field('to', words(object.to).join(', '));
  } else if (kind === 'event') {
    title = first(object, 'title', 'summary');
    field('time', first(object, 'time', 'when', 'start'));
    field('location', first(object, 'location'));
    field('calendar', first(object, 'calendarName', 'calendar'));
    field('guests', words(object.attendees).join(', '));
    field('reminder', first(object, 'reminder'));
  }
  const attachments = [...list(object.attachments), ...list(object.attachment), ...list(object.attachmentPath), ...list(object.attachmentPaths)]
    .flatMap(item => (typeof item === 'string' && item.trim() ? [item.trim()] : []));
  return {
    fence, kind, isDraft: fence !== 'tweet' && fence !== 'linkedin-post',
    author: kind === 'post' ? author : undefined,
    title, fields,
    thread: kind === 'message' ? threadOf(object, author?.name) : [],
    body, message, attachments,
    timestamp: kind === 'post' ? first(object, 'timestamp', 'time', 'createdAt') : undefined,
    stats: kind === 'post' ? statsOf(object.stats) : [],
    limit: LIMITS[fence],
    isBroken: !!read && (read.isBroken || read.isCutOff),
  };
}

/** Whether a draft has nothing to show yet: a block whose first characters are still arriving. */
export const isBlank = (draft: Draft | undefined): boolean =>
  !draft || (!draft.body && !draft.message && !draft.title && !draft.fields.length && !draft.thread.length && !draft.author && !draft.attachments.length);
