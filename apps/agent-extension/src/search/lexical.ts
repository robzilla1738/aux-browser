export type LexicalTarget = {title: string; url?: string; path?: string; subtitle?: string; aliases?: readonly string[]};
export type PreparedQuery = {raw: string; normalized: string; compact: string; tokens: string[]};
export type PreparedLexicalTarget = {
  target: LexicalTarget;
  title: string;
  titleCompact: string;
  titleWords: string[];
  initials: string;
  host: string;
  hostCompact: string;
  brandLabel?: string;
  path: string;
  filePath: string;
  subtitle: string;
  haystack: string;
  aliases: string[];
  aliasWords: string[];
  haystackWords: string[];
};
export type LexicalMatch = {
  tier: 0 | 1 | 2 | 3 | 4 | 5 | 6;
  score: number;
  exact: boolean;
  prefix: boolean;
  wordPrefix: boolean;
  tokenCoverage: number;
  abbreviation: boolean;
  urlHostMatch: boolean;
  aliasMatch: boolean;
  position: number;
};

export const COMMAND_ALIASES: Readonly<Record<string, readonly string[]>> = {
  'settings': ['preferences', 'options', 'aux settings'],
  'bookmarks': ['favorites', 'saved sites'],
  'history': ['browsing history'],
  'downloads': ['downloaded files', 'recent downloads'],
  'extensions': ['extensions', 'add-ons', 'plugins'],
  'new tab': ['open tab', 'create tab'],
  'close tab': ['close current tab'],
  'reopen closed tab': ['recently closed', 'restore tab'],
  'split view': ['split tabs'],
  'settings: appearance': ['dark mode', 'light mode', 'theme', 'blur', 'frosted', 'sidebar theme', 'accent color', 'appearance'],
  'settings: security & privacy': ['privacy', 'ad blocker', 'block ads', 'cookies', 'trackers', 'tracker blocking', 'site settings'],
  'settings: models': ['api keys', 'openai', 'anthropic', 'claude', 'codex', 'ollama', 'model providers', 'models'],
  'settings: shortcuts': ['hotkeys', 'keybindings', 'keyboard shortcuts', 'shortcuts'],
  'settings: agent': ['permissions', 'sandbox', 'full access', 'auto approve', 'agent permissions'],
  'settings: general': ['updates', 'check for updates', 'default search engine', 'search engine', 'link routing', 'tab cleanup', 'preferred languages', 'reset ranking', 'reset search ranking'],
  'settings: memory': ['memories', 'context awareness', 'dreaming', 'memory settings'],
  'settings: mini popup': ['mini popup', 'launcher shortcut', 'global hotkey', 'global launcher hotkey'],
  'import from another browser': ['import bookmarks', 'import from chrome', 'import from arc', 'migrate safari', 'arc', 'chrome', 'safari'],
  'split side by side': ['split view', 'split panes', 'two panes', 'side by side'],
  'new incognito window': ['incognito', 'private window', 'private browsing'],
  'clear browsing data': ['clear cookies', 'clear cache', 'wipe cache', 'clear history', 'delete history'],
  'mute site audio': ['mute tab', 'mute site', 'silence audio', 'turn off sound', 'turn off tab sound'],
  'pin current tab': ['pin tab'],
  'hard reload page': ['hard reload', 'force refresh', 'reload without cache', 'bypass cache'],
  'screenshot': ['capture screen', 'capture page', 'snip page', 'take screenshot'],
  'developer tools': ['devtools', 'inspect element', 'web console'],
  'picture in picture': ['pip', 'pip video', 'floating video', 'pop out video'],
  'pop out element': ['float element', 'keep element on top', 'picture in picture element', 'pop out part of page', 'pin element', 'watch element'],
};

export const normalizeText = (text: string): string => text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

const TWO_PART_SUFFIXES = new Set(['co.uk', 'com.au', 'co.jp', 'org.uk', 'com.br', 'gov.uk', 'edu.au', 'co.nz', 'co.kr', 'com.cn', 'co.in', 'com.mx']);

export function wordsOf(text: string): string[] {
  const plain = text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  const spaced = plain.replace(/([\p{Ll}\p{Nd}])([\p{Lu}])/gu, '$1 $2').replace(/[^\p{L}\p{N}]+/gu, ' ').toLowerCase();
  return spaced.trim().split(/\s+/).filter(Boolean);
}

export function prepareQuery(raw: string): PreparedQuery {
  const normalized = normalizeText(raw).trim().replace(/\s+/g, ' ');
  return {raw, normalized, compact: normalized.replace(/\s+/g, ''), tokens: wordsOf(normalized)};
}

const hostAndPath = (url: string): {host: string; path: string} => {
  const match = /^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/?#]+)?([^#]*)/i.exec(url.trim());
  const host = (match?.[1] ?? '').split('@').pop()!.split(':')[0]!.replace(/^www\./, '');
  return {host, path: match?.[2] ?? ''};
};

export function prepareTarget(target: LexicalTarget): PreparedLexicalTarget {
  const title = normalizeText(target.title).trim().replace(/\s+/g, ' ');
  const titleWords = wordsOf(target.title);
  const {host, path} = hostAndPath(target.url ?? '');
  const subtitle = normalizeText(target.subtitle ?? '').trim().replace(/\s+/g, ' ');
  const aliases = [...target.aliases ?? [], ...COMMAND_ALIASES[title] ?? []].map(normalizeText);
  const normalizedHost = normalizeText(host);
  const labels = normalizedHost.split('.').filter(Boolean);
  const suffix2 = labels.slice(-2).join('.');
  const brandLabel = labels.length >= 3 && TWO_PART_SUFFIXES.has(suffix2) ? labels[labels.length - 3] : labels.length >= 2 ? labels[labels.length - 2] : undefined;
  const aliasWords = aliases.flatMap(wordsOf);
  return {
    target,
    title,
    titleCompact: title.replace(/\s+/g, ''),
    titleWords,
    initials: titleWords.map(word => word[0] ?? '').join(''),
    host: normalizedHost,
    hostCompact: normalizedHost.replace(/\./g, ''),
    brandLabel,
    path: normalizeText(path),
    filePath: normalizeText(target.path ?? ''),
    subtitle,
    haystack: [title, normalizedHost, normalizeText(path), normalizeText(target.path ?? ''), subtitle].filter(Boolean).join(' '),
    aliases,
    aliasWords,
    haystackWords: [...wordsOf([target.title, host, path, target.path ?? '', target.subtitle ?? ''].filter(Boolean).join(' ')), ...aliasWords],
  };
}

// The three buckets are also used in the router's training prefix.
export const routerLexicalTier = (tier: number): 0 | 1 | 2 => tier >= 5 ? 2 : tier >= 3 ? 1 : 0;

const startsWordPrefix = (word: string, token: string) => word.startsWith(token);
const covers = (tokens: readonly string[], words: readonly string[]) => tokens.every(token => words.some(word => startsWordPrefix(word, token)));
const coverageIn = (tokens: readonly string[], words: readonly string[]) =>
  tokens.length ? tokens.filter(token => words.some(word => startsWordPrefix(word, token))).length / tokens.length : 0;

const isSubsequence = (needle: string, haystack: string) => {
  if (needle.length < 2) return false;
  let at = 0;
  for (const character of haystack) if (character === needle[at] && ++at === needle.length) return true;
  return false;
};

const earliest = (values: readonly number[]) => values.filter(value => value >= 0).reduce((best, value) => Math.min(best, value), Number.MAX_SAFE_INTEGER);

export function scorePrepared(query: PreparedQuery, target: PreparedLexicalTarget): LexicalMatch {
  const q = query.normalized;
  const compact = query.compact;
  if (!q) return {tier: 0, score: 0, exact: false, prefix: false, wordPrefix: false, tokenCoverage: 0, abbreviation: false, urlHostMatch: false, aliasMatch: false, position: -1};
  const tokens = query.tokens;
  const positions = [target.title.indexOf(q), target.host.indexOf(q), target.path.indexOf(q), target.filePath.indexOf(q), target.subtitle.indexOf(q)];
  const position = earliest(positions);
  const titleCoverage = coverageIn(tokens, target.titleWords);
  const allCoverage = coverageIn(tokens, target.haystackWords);
  const tokenCoverage = Math.max(titleCoverage, allCoverage);
  let tier: LexicalMatch['tier'] = 0;

  const brandLabel = target.brandLabel;
  const exactHost = q === target.host || (!!brandLabel && q === brandLabel);
  const hostPrefix = target.host.split('.').filter(Boolean).length === 2 && target.host.startsWith(q) || !!brandLabel && brandLabel.startsWith(q);
  const exact = q === target.title || exactHost;
  const prefix = target.title.startsWith(q) || hostPrefix;
  const wordPrefix = tokens.length === 1 ? target.titleWords.some(word => startsWordPrefix(word, tokens[0]!)) : covers(tokens, target.titleWords);
  const wordCharacters = /[\p{L}\p{N}]/u;
  const containsAlias = (alias: string) => {
    if (alias.length < 4) return false;
    for (let at = q.indexOf(alias); at !== -1; at = q.indexOf(alias, at + 1)) {
      const before = q[at - 1] ?? '', after = q[at + alias.length] ?? '';
      if (!wordCharacters.test(before) && !wordCharacters.test(after)) return true;
    }
    return false;
  };
  const queryContainsAlias = target.aliases.some(containsAlias);
  const aliasExactOrPrefix = target.aliases.some(alias => alias === q || alias.startsWith(q)) || queryContainsAlias;
  const aliasSubstring = target.aliases.some(alias => alias.includes(q));
  const titleOrAliasCoverage = tokens.length >= 2 && covers(tokens, [...target.titleWords, ...target.aliasWords]);
  const abbreviation = compact.length >= 2 && target.initials.startsWith(compact);
  const urlHostMatch = exactHost || hostPrefix || target.host.includes(q);

  if (exact) tier = 6;
  else if (prefix || (tokens.length >= 2 && covers(tokens, target.titleWords))) tier = 5;
  else if ((tokens.length === 1 && wordPrefix) || (tokens.length >= 2 && tokenCoverage === 1) || aliasExactOrPrefix) tier = 4;
  else if (position !== Number.MAX_SAFE_INTEGER || (tokens.length >= 2 && tokenCoverage >= 0.5) || aliasSubstring) tier = 3;
  else if (abbreviation) tier = 2;
  else if (compact.length >= 2 && !q.includes(' ') && isSubsequence(compact, target.titleCompact)) tier = 1;

  const positionScore = position === Number.MAX_SAFE_INTEGER ? 0 : Math.max(0, 8 - position) / 10;
  const lengthScore = Math.max(0, 32 - target.title.length) / 32;
  const score = tier * 100 + tokenCoverage * 10 + positionScore + lengthScore;
  return {tier, score, exact, prefix, wordPrefix, tokenCoverage, abbreviation, urlHostMatch, aliasMatch: aliasExactOrPrefix || aliasSubstring || titleOrAliasCoverage, position: position === Number.MAX_SAFE_INTEGER ? -1 : position};
}

export const scoreLexical = (raw: string, target: LexicalTarget): LexicalMatch => scorePrepared(prepareQuery(raw), prepareTarget(target));
