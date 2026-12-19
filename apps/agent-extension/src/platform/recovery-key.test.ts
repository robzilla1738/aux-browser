import assert from 'node:assert/strict';
import {test} from 'node:test';
import {entropyToMnemonic, validateMnemonic} from '@scure/bip39';
import {wordlist} from '@scure/bip39/wordlists/english.js';
import {entropyOf, keyFileName, keyFileText, likelyRecoveryKeyIn, newRecoveryKey, RECOVERY_WORDS, recoveryKeyIn, recoveryKeyProblem} from './recovery-key.ts';

test('a recovery key is 12 words that give back its 16 bytes', () => {
  const key = newRecoveryKey();
  assert.equal(key.words.length, RECOVERY_WORDS);
  assert.equal(atob(key.entropyB64).length, 16);
  assert.equal(entropyOf(key.words), key.entropyB64);
  assert.equal(entropyOf(key.words.map(word => ` ${word.toUpperCase()} `)), key.entropyB64);
});

test('the BIP39 vector reads back, and a wrong word or count is refused', () => {
  const words = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'.split(' ');
  assert.equal(entropyOf(words), btoa(String.fromCharCode(...new Uint8Array(16))));
  assert.equal(entropyOf([...words.slice(0, 11), 'abandon']), undefined);
  assert.equal(entropyOf(words.slice(0, 11)), undefined);
});

test("the saved file is named for its day and holds the words twice", () => {
  const at = new Date('2026-11-13T21:05:00.000Z');
  const text = keyFileText('a b c d e f g h i j k l'.split(' '), at);
  assert.equal(keyFileName(at), 'aux-recovery-key-browser-2026-11-13.txt');
  assert.match(text, /^Aux browser data recovery key\n\nGenerated: 2026-11-13T21:05:00\.000Z\n\n/);
  assert.match(text, /BEGIN AUX BROWSER RECOVERY KEY\na b c d e f g h i j k l\nEND AUX BROWSER RECOVERY KEY\n\nRecovery key \(numbered\)\n\n {2}01\. a\n/);
  assert.match(text, / {2}12\. l\n$/);
});

test('the key is found in its saved file, its numbered list or a phrase, by its checksum', () => {
  const key = newRecoveryKey(), file = keyFileText(key.words, new Date('2026-12-04T10:00:00Z'));
  assert.deepEqual(recoveryKeyIn(file), key.words);
  assert.deepEqual(recoveryKeyIn(file.slice(file.indexOf('Recovery key (numbered)'))), key.words, 'the numbered list alone');
  assert.deepEqual(recoveryKeyIn(`My key: ${key.words.join('  ').toUpperCase()}.`.replace('.', '')), key.words);
  assert.equal(recoveryKeyIn('abandon '.repeat(12)), undefined, 'twelve list words that fail the checksum are no key');
  assert.equal(recoveryKeyIn(key.words.slice(0, 11).join(' ')), undefined);
  assert.equal(recoveryKeyIn(`${key.words.join(' ')} about`), undefined, 'twelve words inside a longer run are not sure to be the key');
  assert.deepEqual(likelyRecoveryKeyIn(`${key.words.join(' ')} about`), key.words, 'they are only a likely one');
});

test('a key whose neighbours in the file pass the checksum with its first eleven words is still read as itself', () => {
  // "key" and "end" are list words: the saved file's "… RECOVERY KEY", phrase, "END …" makes a run of fourteen, and for
  // one key in sixteen "key" and the first eleven words pass the checksum too.
  let words: string[] = [];
  for (let n = 0; ; n++) {
    words = entropyToMnemonic(new Uint8Array(16).fill(n % 256).map((byte, at) => (at === 0 ? n >> 8 : byte)), wordlist).split(' ');
    if (validateMnemonic(['key', ...words.slice(0, 11)].join(' '), wordlist)) break;
  }
  const file = keyFileText(words, new Date('2026-12-04T10:00:00Z'));
  assert.deepEqual(recoveryKeyIn(file), words);
  assert.deepEqual(recoveryKeyIn(file.slice(file.indexOf('BEGIN'), file.indexOf('Recovery key (numbered)'))), words, 'the copy-and-paste lines alone');
});

test('words that are not a key say what to fix', () => {
  const vector = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'.split(' ');
  assert.equal(recoveryKeyProblem(vector), undefined);
  assert.equal(recoveryKeyProblem([...vector.slice(0, 11), '']), 'One word is missing. Enter all 12 words of your recovery key.');
  assert.equal(recoveryKeyProblem(['', '', ...vector.slice(2)]), '2 words are missing. Enter all 12 words of your recovery key.');
  assert.equal(recoveryKeyProblem(['abandn', ...vector.slice(1)]), 'Word 1 isn’t a recovery key word. Check it against your saved key.');
  assert.equal(recoveryKeyProblem(['abandn', 'x', ...vector.slice(2)]), 'Words 1 and 2 aren’t recovery key words. Check them against your saved key.');
  assert.equal(recoveryKeyProblem([...vector.slice(0, 11), 'abandon']), 'These 12 words aren’t a recovery key. Check each word, and their order, against your saved key.');
});
