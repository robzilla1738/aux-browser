// A post's length as X counts it: twitter-text 3.1.0's `parseTweet` weighted length (Copyright 2011 Twitter, Inc.,
// Apache License 2.0), ported rather than depended on (the package pulls in core-js 2 and twemoji-parser). The text is
// NFC-normalised; a link, with or without its `https://`, is 23 however long, its trailing punctuation left out as X
// leaves it out; an emoji is 2; a character in X's light ranges (Latin and the general punctuation) 1, any other 2.
// The one departure: emoji are found by Unicode's RGI list rather than twemoji-parser's 2019 one, so a newer emoji is
// counted once, as X counts it today.
import {X_COUNTRY_TLDS, X_GENERIC_TLDS} from './x-tlds.ts';

const LATIN_ACCENTS = String.raw`\xC0-\xD6\xD8-\xF6\xF8-\xFFĀ-ɏɓɔɖɗəɛɣɨɯɲʉʋʻ̀-ͯḀ-ỿ`;
const CYRILLIC = String.raw`Ѐ-ӿ`;
const DIRECTIONAL = String.raw`‪-‮؜‎‏⁦⁧⁨⁩`;
const INVALID = String.raw`￾﻿￿`;
const SPACES = String.raw`\x09-\x0D\x20\x85\xA0 ᠎ -     　`;
const PUNCT = String.raw`\!'#%&'\(\)*\+,\\\-\.\/:;<=>\?@\[\]\^_{|}~\$`;

const DOMAIN_CHAR = `[^${PUNCT}${SPACES}${INVALID}${DIRECTIONAL}]`;
const SUBDOMAIN = `(?:(?:${DOMAIN_CHAR}(?:[_-]|${DOMAIN_CHAR})*)?${DOMAIN_CHAR}\\.)`;
const DOMAIN_NAME = `(?:(?:${DOMAIN_CHAR}(?:-|${DOMAIN_CHAR})*)?${DOMAIN_CHAR}\\.)`;
const TLD_END = '(?=[^0-9a-zA-Z@+-]|$)';
const TLD = `(?:(?:${X_GENERIC_TLDS.join('|')})${TLD_END})|(?:(?:${X_COUNTRY_TLDS.join('|')})${TLD_END})|(?:xn--[\\-0-9a-z]+)`;
const DOMAIN = `(?:${SUBDOMAIN}*${DOMAIN_NAME}(?:${TLD}))`;
const PATH_CHAR = String.raw`[a-z${CYRILLIC}0-9!\*';:=\+,\.\$\/%#\[\]\-–_~@\|&${LATIN_ACCENTS}]`;
const BALANCED = String.raw`\((?:${PATH_CHAR}+|(?:${PATH_CHAR}*\(${PATH_CHAR}+\)${PATH_CHAR}*))\)`;
const PATH_END = String.raw`[\+\-a-z${CYRILLIC}0-9=_#\/${LATIN_ACCENTS}]|(?:${BALANCED})`;
const PATH = `(?:(?:${PATH_CHAR}*(?:${BALANCED}${PATH_CHAR}*)*${PATH_END})|(?:@${PATH_CHAR}+/))`;
const QUERY = String.raw`\?[a-z0-9!?\*'@\(\);:&=\+\$\/%#\[\]\-_\.,~|]*[a-z0-9\-_&=#\/]`;
const PRECEDING = `(?:[^A-Za-z0-9@＠$#＃${INVALID}]|[${DIRECTIONAL}]|^)`;

/** twitter-text's `extractUrl`: what precedes, then the link: its protocol, domain, port, path and query. */
const LINK = new RegExp(`(${PRECEDING})((https?:\\/\\/)?(${DOMAIN})(?::[0-9]+)?(\\/${PATH}*)?(${QUERY})?)`, 'gi');
/** A run of text between X's spaces: no link reaches across one (no part of a link takes a space). */
const WORD = new RegExp(`[^${SPACES}]+`, 'g');
/** A known top-level domain after a dot: a word without one holds no link. */
const HAS_TLD = new RegExp(`\\.(?:${TLD})`, 'i');
const ASCII_DOMAIN = new RegExp(`(?:(?:[\\-a-z0-9${LATIN_ACCENTS}]+)\\.)+(?:${TLD})`, 'gi');
const TCO = new RegExp(String.raw`^https?:\/\/t\.co\/([a-z0-9]+)(?:${QUERY})?`, 'i');
const EMOJI = new RegExp(String.raw`\p{RGI_Emoji}`, 'gv');

/** X's light ranges: a character in one weighs 1, any other 2. */
const LIGHT: readonly (readonly [number, number])[] = [[0, 4351], [8192, 8205], [8208, 8223], [8242, 8247]];

/** RFC 3492's encoding of one label's code points, as punycode.js `encode` gives it. */
function punycode(label: string): string {
  const points = [...label].map(char => char.codePointAt(0)!);
  const digit = (value: number) => String.fromCharCode(value + 22 + 75 * Number(value < 26));
  const adapt = (delta: number, count: number, first: boolean) => {
    let k = 0;
    for (delta = first ? Math.floor(delta / 700) : delta >> 1, delta += Math.floor(delta / count); delta > 455; k += 36) delta = Math.floor(delta / 35);
    return Math.floor(k + (36 * delta) / (delta + 38));
  };
  let output = points.filter(point => point < 0x80).map(point => String.fromCharCode(point)).join('');
  const basic = output.length;
  if (basic) output += '-';
  let [n, delta, bias, handled] = [0x80, 0, 72, basic];
  while (handled < points.length) {
    const next = Math.min(...points.filter(point => point >= n));
    delta += (next - n) * (handled + 1);
    n = next;
    for (const point of points) {
      if (point < n) delta++;
      if (point !== n) continue;
      let q = delta;
      for (let k = 36; ; k += 36) {
        const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias;
        if (q < t) break;
        output += digit(t + ((q - t) % (36 - t)));
        q = Math.floor((q - t) / (36 - t));
      }
      output += digit(q);
      bias = adapt(delta, handled + 1, handled === basic);
      delta = 0;
      handled++;
    }
    delta++;
    n++;
  }
  return output;
}

/** A domain X would link (twitter-text's `isValidUrl` and `idna.toAscii`): a punycode domain all ASCII, each label 1 to
 * 63 characters once encoded, and the link with its protocol at most 4096. */
function isLinkable(url: string, protocol: string, domain: string): boolean {
  if (domain.startsWith('xn--') && !new RegExp(ASCII_DOMAIN.source, 'i').test(domain)) return false;
  // punycode.js `toASCII` on each label: its own parts split at any full stop, encoded unless printable ASCII.
  const ascii = (label: string) => label.split(/[.\u3002\uFF0E\uFF61]/).map(part => (/[^\x20-\x7E]/.test(part) ? `xn--${punycode(part)}` : part)).join('.');
  return domain.split('.').every(label => ascii(label).length >= 1 && ascii(label).length <= 63) && protocol.length + url.length <= 4096;
}

/** Where each link starts, to where the count of it ends (twitter-text's `extractUrlsWithIndices`). Read a word at a
 * time, and only the words with a known top-level domain in them: the pattern is tried from each place a link could
 * start, so a long word of dots and no domain (`a.a.a.…`) cost it time in the square of its length. No part of a link
 * is a space, so the links found are the same. */
function links(text: string): Map<number, number> {
  const found = new Map<number, number>();
  for (const word of text.matchAll(WORD)) {
    if (!word[0].includes('.') || !HAS_TLD.test(word[0])) continue;
    // With the space before it, which the pattern takes as what precedes a link, as it does reading the whole text
    // (alone, a word's own first letter could be taken as that instead).
    const from = Math.max(word.index - 1, 0);
    linksIn(text.slice(from, word.index + word[0].length), from, found);
  }
  return found;
}

function linksIn(text: string, offset: number, found: Map<number, number>) {
  for (const match of text.matchAll(LINK)) {
    const [whole, before = '', url = '', protocol, domain = '', path] = match;
    let end = offset + match.index + whole.length;
    const start = end - url.length;
    if (!isLinkable(url, protocol || 'https://', domain)) continue;
    if (protocol) {
      const tco = TCO.exec(url);
      if (tco) {
        if (tco[1]!.length > 40) continue;
        end = start + tco[0].length;
      }
      found.set(start, end);
      continue;
    }
    // Without a protocol only the ASCII part of a domain is a link, and nothing after `-`, `_`, `.` or `/`.
    if (/[-_./]$/.test(before)) continue;
    let last: {at: number; length: number} | undefined;
    let asciiEnd = 0;
    for (const [ascii] of domain.matchAll(ASCII_DOMAIN)) {
      const asciiStart = domain.indexOf(ascii, asciiEnd);
      asciiEnd = asciiStart + ascii.length;
      last = {at: start + asciiStart, length: ascii.length};
      found.set(last.at, last.at + ascii.length);
    }
    // The last ASCII domain takes the path and query with it: the link X counts is that domain and what followed the
    // whole domain (`url.replace(domain, lastUrl.url)`), so the count skips that many characters.
    if (last && path) found.set(last.at, last.at + last.length + url.length - domain.length);
  }
}

const isSurrogatePair = (text: string, at: number) => {
  const high = text.charCodeAt(at), low = text.charCodeAt(at + 1);
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
};

/** A post's length as X counts it against its 280. */
export function postLength(body: string): number {
  const text = body.normalize('NFC');
  const linkEnds = links(text);
  const emojiEnds = new Map([...text.matchAll(EMOJI)].map(match => [match.index, match.index + match[0].length]));
  let length = 0;
  for (let at = 0; at < text.length; at++) {
    const end = linkEnds.get(at) ?? emojiEnds.get(at);
    if (end !== undefined) {
      length += linkEnds.has(at) ? 23 : 2;
      at = end - 1;
      continue;
    }
    const code = text.charCodeAt(at);
    if (isSurrogatePair(text, at)) at++;
    length += LIGHT.some(([from, to]) => code >= from && code <= to) ? 1 : 2;
  }
  return length;
}
