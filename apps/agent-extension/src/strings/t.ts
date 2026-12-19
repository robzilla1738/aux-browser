// Every string a page shows goes through `t`: its key in Aux's catalog is 'own.' and the first ten hex digits of
// the English text's sha256, the catalog's own rule (`frames/strings.ts`). A value goes in a `{1}`, `{2}` slot, as
// the catalog writes them. In the extension the catalog is chrome.i18n; elsewhere (a test, a preview) the English
// is shown. `build/catalog-additions.mjs` lists the keys the catalog does not have yet. `tSense` is for a word with
// two senses.

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** The sha256 of a text's UTF-8 bytes, as hex. Synchronous, so a string can be keyed where it is written. */
export function sha256(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const length = ((bytes.length + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(length);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(length - 4, bytes.length * 8);
  view.setUint32(length - 8, Math.floor(bytes.length / 0x20000000));
  const hash = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const rotate = (value: number, by: number) => (value >>> by) | (value << (32 - by));
  for (let block = 0; block < length; block += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(block + i * 4);
    for (let i = 16; i < 64; i++) w[i] = w[i - 16]! + (rotate(w[i - 15]!, 7) ^ rotate(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3)) + w[i - 7]! + (rotate(w[i - 2]!, 17) ^ rotate(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10));
    let [a, b, c, d, e, f, g, h] = hash as unknown as number[];
    for (let i = 0; i < 64; i++) {
      const first = (h! + (rotate(e!, 6) ^ rotate(e!, 11) ^ rotate(e!, 25)) + ((e! & f!) ^ (~e! & g!)) + K[i]! + w[i]!) >>> 0;
      const second = ((rotate(a!, 2) ^ rotate(a!, 13) ^ rotate(a!, 22)) + ((a! & b!) ^ (a! & c!) ^ (b! & c!))) >>> 0;
      [h, g, f, e, d, c, b, a] = [g, f, e, (d! + first) >>> 0, c, b, a, (first + second) >>> 0];
    }
    [a, b, c, d, e, f, g, h].forEach((value, i) => (hash[i] = hash[i]! + value!));
  }
  return Array.from(hash, word => word.toString(16).padStart(8, '0')).join('');
}

const keys = new Map<string, string>();
/** A string's key in the catalog. */
export const keyOf = (english: string): string => {
  let key = keys.get(english);
  if (!key) keys.set(english, (key = `own.${sha256(english).slice(0, 10)}`));
  return key;
};

type Catalog = {getMessage(name: string): string};
const catalog = (): Catalog | undefined => (globalThis as {chrome?: {i18n?: Catalog}}).chrome?.i18n;

const filled = (text: string, values: (string | number | undefined)[]): string =>
  values.length ? text.replace(/\{(\d+)\}/g, (slot, index: string) => (Number(index) <= values.length ? String(values[Number(index) - 1] ?? '') : slot)) : text;

/** The reader's language, for what the platform words itself (a language's name): the catalog's, else the page's. */
export const uiLanguage = (): string => (globalThis as {chrome?: {i18n?: {getUILanguage?(): string}}}).chrome?.i18n?.getUILanguage?.() ?? navigator.language;

/** A string as the reader's language has it: the catalog's translation of its English, else the English; `{1}`… filled from `values`. */
export function t(english: string, ...values: (string | number | undefined)[]): string {
  return filled(catalog()?.getMessage(keyOf(english).replace('.', '@')) || english, values);
}

/** The key of an English word in one of its senses: the sense is part of what is hashed, as gettext's context is. */
export const senseKeyOf = (sense: string, english: string): string => keyOf(`${sense}\u0004${english}`);

/** A word English spells one way for two things ("Period": a span of time, and the key) is translated by sense:
 * `tSense('keyboard key', 'Period')` has its own key, and so its own translation, apart from `t('Period')`. The English
 * shown is the word alone. Both arguments are written out, so `build/catalog-additions.mjs` can read them. */
export function tSense(sense: string, english: string, ...values: (string | number | undefined)[]): string {
  return filled(catalog()?.getMessage(senseKeyOf(sense, english).replace('.', '@')) || english, values);
}
