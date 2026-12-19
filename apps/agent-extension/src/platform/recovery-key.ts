import {entropyToMnemonic, mnemonicToEntropy, validateMnemonic} from '@scure/bip39';
import {wordlist} from '@scure/bip39/wordlists/english.js';
import {t} from '../strings/t.ts';
import {bytesToBase64} from './base64.ts';

export const RECOVERY_WORDS = 12;
const LISTED = new Set(wordlist);

const numbered = (index: number) => String(index + 1).padStart(2, '0');

/** A fresh key: its words to show and save, and the bytes to send once they are confirmed. */
export function newRecoveryKey(): {words: string[]; entropyB64: string} {
  const entropy = crypto.getRandomValues(new Uint8Array(16));
  return {words: entropyToMnemonic(entropy, wordlist).split(' '), entropyB64: bytesToBase64(entropy)};
}

/** The bytes of twelve typed words, or undefined when they are not a recovery key (a wrong word or checksum). */
export function entropyOf(words: readonly string[]): string | undefined {
  const phrase = words.map(word => word.trim().toLowerCase()).join(' ');
  if (words.length !== RECOVERY_WORDS || !validateMnemonic(phrase, wordlist)) return undefined;
  return bytesToBase64(mnemonicToEntropy(phrase, wordlist));
}

/** A text's words, lower case, without the numbers a list puts before them ("01.", "1)", "12"). */
export const wordsIn = (text: string): string[] => text.toLowerCase().split(/\s+/).filter(token => token && !/^\d+[.):]?$/.test(token));

const isKey = (words: readonly string[]) => words.length === RECOVERY_WORDS && words.every(word => LISTED.has(word)) && validateMnemonic(words.join(' '), wordlist);

/** A text's runs of list words, in order: a key's neighbours that are list words too join its run. */
function listRuns(text: string): string[][] {
  const runs: string[][] = [[]];
  for (const word of wordsIn(text)) {
    if (LISTED.has(word)) runs.at(-1)!.push(word);
    else if (runs.at(-1)!.length) runs.push([]);
  }
  return runs;
}

/** The recovery key in a text, where it stands on its own: Aux's saved file, a pasted phrase, or the words typed out with
 * their numbers. Nothing is guessed, and a key's neighbours are never taken into it: list words stand next to it in the
 * saved file ("… recovery KEY", the phrase, "END …"). So, in order: a line that is the key and nothing else (the file's
 * copy-and-paste line, a pasted phrase); else a run of exactly twelve list words between other text (the file's numbered
 * list). A key found here can be sent at once. */
export function recoveryKeyIn(text: string): string[] | undefined {
  return text.split(/\r?\n/).map(wordsIn).find(isKey) ?? listRuns(text).find(isKey);
}

/** Twelve words in a longer run of list words whose checksum holds: the first such, a likely key to fill the fields with
 * and check, never to send unseen, since one window in sixteen of any run of list words passes the checksum by chance. */
export function likelyRecoveryKeyIn(text: string): string[] | undefined {
  for (const run of listRuns(text))
    for (let at = 0; at + RECOVERY_WORDS <= run.length; at++) if (isKey(run.slice(at, at + RECOVERY_WORDS))) return run.slice(at, at + RECOVERY_WORDS);
  return undefined;
}

/** Why typed words are not a recovery key, in words that say what to fix; undefined when they are one. */
export function recoveryKeyProblem(fields: readonly string[]): string | undefined {
  const words = fields.map(word => word.trim().toLowerCase());
  const missing = RECOVERY_WORDS - words.filter(Boolean).length;
  if (missing > 0) return missing === 1 ? t('One word is missing. Enter all 12 words of your recovery key.') : t('{1} words are missing. Enter all 12 words of your recovery key.', missing);
  const unknown = words.flatMap((word, at) => (LISTED.has(word) ? [] : [String(at + 1)]));
  if (unknown.length === 1) return t('Word {1} isn’t a recovery key word. Check it against your saved key.', unknown[0]);
  if (unknown.length) return t('Words {1} aren’t recovery key words. Check them against your saved key.', new Intl.ListFormat(undefined, {type: 'conjunction'}).format(unknown));
  return validateMnemonic(words.join(' '), wordlist) ? undefined : t('These 12 words aren’t a recovery key. Check each word, and their order, against your saved key.');
}

export const keyFileName = (generatedAt: Date): string => `aux-recovery-key-browser-${generatedAt.toISOString().slice(0, 10)}.txt`;

export const keyFileText = (words: readonly string[], generatedAt: Date): string =>
  [
    'Aux browser data recovery key',
    '',
    `Generated: ${generatedAt.toISOString()}`,
    '',
    'Use this key to recover your encrypted Aux browser data.',
    'Keep this file somewhere safe outside this device.',
    'Anyone with this key and access to your Aux account can recover this browser data.',
    '',
    'Copy/paste recovery key',
    'BEGIN AUX BROWSER RECOVERY KEY',
    words.join(' '),
    'END AUX BROWSER RECOVERY KEY',
    '',
    'Recovery key (numbered)',
    '',
    ...words.map((word, index) => `  ${numbered(index)}. ${word}`),
    '',
  ].join('\n');
