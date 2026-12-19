// Dynamic OOV pronunciation + English G2P fallback lexicon for Kokoro-82M v1.0 in sherpa-onnx v2.
// Ensures technical terms, acronyms, brand names (like "Aux"), and novel English words are spoken
// naturally instead of being silently dropped as out-of-vocabulary.
import {existsSync, readFileSync} from 'node:fs';
import {writeFile} from 'node:fs/promises';
import path from 'node:path';

/** Curated Misaki IPA entries for high-frequency brand & engineering terms missing from CMU/Misaki lexicons.
 * Every phoneme token here is verified present in Kokoro v1.0 `tokens.txt`. */
const BUILTIN_TECH_LEXICON: Readonly<Record<string, string>> = {
  aux: 'ˈ ɔ k s',
  oauth: 'ˈ O ˌ ɔ θ',
  trpc: 't ˌ i ɑ ɹ p ˌ i s ˈ i',
  json: 'ʤ ˈ A s ə n',
  jsonl: 'ʤ ˈ A s ə n ˌ ɛ l',
  sql: 's ˈ i k w ə l',
  sqlite: 's ˈ i k w ə l l ˌ I t',
  postgresql: 'p ˈ O s t ɡ ɹ ɛ s k j ˌ u ɛ l',
  postgres: 'p ˈ O s t ɡ ɹ ɛ s',
  api: 'ˈ A p ˌ i ˈ I',
  apis: 'ˈ A p ˌ i ˈ I z',
  cli: 's ˌ i ɛ l ˈ I',
  clis: 's ˌ i ɛ l ˈ I z',
  llm: 'ɛ l ɛ l ˈ ɛ m',
  llms: 'ɛ l ɛ l ˈ ɛ m z',
  onnx: 'ˈ ɑ n ɪ k s',
  macos: 'm ˈ æ k ˌ O ɛ s',
  ios: 'ˈ I ˌ O ɛ s',
  ipados: 'ˈ I p æ d ˌ O ɛ s',
  github: 'ɡ ˈ ɪ t h ˌ ʌ b',
  gitlab: 'ɡ ˈ ɪ t l ˌ æ b',
  pnpm: 'p ˌ i ɛ n p ˌ i ˈ ɛ m',
  npm: 'ɛ n p ˌ i ˈ ɛ m',
  npx: 'ɛ n p ˌ i ˈ ɛ k s',
  kubectl: 'k j ˈ u b k ə n t ɹ ˌ O l',
  kubernetes: 'k ˌ u b ə ɹ n ˈ ɛ ɾ i z',
  kokoro: 'k ˈ O k ə ɹ O',
  parakeet: 'p ˈ ɛ ɹ ə k ˌ i t',
  whisper: 'w ˈ ɪ s p ə ɹ',
  shadcn: 'ʃ ˈ æ d s ˌ i ɛ n',
  vite: 'v ˈ i t',
  url: 'j ˌ u ɑ ɹ ˈ ɛ l',
  urls: 'j ˌ u ɑ ɹ ˈ ɛ l z',
  http: 'A ʧ t ˌ i t ˌ i p ˈ i',
  https: 'A ʧ t ˌ i t ˌ i p ˌ i ˈ ɛ s',
  ssh: 'ɛ s ɛ s ˈ A ʧ',
  pdf: 'p ˌ i d ˌ i ˈ ɛ f',
  svg: 'ɛ s v ˌ i ʤ ˈ i',
  png: 'p ˌ i ɛ n ʤ ˈ i',
  jpg: 'ʤ ˈ A p ɛ ɡ',
  jpeg: 'ʤ ˈ A p ɛ ɡ',
  wav: 'w ˈ A v',
  mp3: 'ɛ m p ˌ i θ ɹ ˈ i',
  ai: 'ˈ A ˈ I',
  ui: 'j ˈ u ˈ I',
  ux: 'j ˈ u ˈ ɛ k s',
  tts: 't ˌ i t ˌ i ˈ ɛ s',
  stt: 'ɛ s t ˌ i t ˈ i',
  vad: 'v ˌ i A d ˈ i',
  cpu: 's ˌ i p ˌ i j ˈ u',
  gpu: 'ʤ ˌ i p ˌ i j ˈ u',
  wasm: 'w ˈ ɑ z ə m',
  webgpu: 'w ˈ ɛ b ʤ ˌ i p ˌ i j ˈ u',
  coreml: 'k ˈ ɔ ɹ ɛ m ˌ ɛ l',
  keychain: 'k ˈ i ʧ ˌ A n',
  xcode: 'ˈ ɛ k s k ˌ O d',
  swiftui: 's w ˈ ɪ f t j ˌ u ˈ I',
  nextjs: 'n ˈ ɛ k s t ʤ ˌ A ˈ ɛ s',
  nodejs: 'n ˈ O d ʤ ˌ A ˈ ɛ s',
  tsx: 't ˌ i ɛ s ˈ ɛ k s',
  jsx: 'ʤ ˌ A ɛ s ˈ ɛ k s',
  css: 's ˌ i ɛ s ˈ ɛ s',
  html: 'A ʧ t ˌ i ɛ m ˈ ɛ l',
  yaml: 'j ˈ æ m ə l',
  toml: 't ˈ ɑ m ə l',
  regex: 'ɹ ˈ ɛ ʤ ɛ k s',
  webhook: 'w ˈ ɛ b h ˌ ʊ k',
  webhooks: 'w ˈ ɛ b h ˌ ʊ k s',
  localhost: 'l ˈ O k ə l h ˌ O s t',
  worktree: 'w ˈ ɜ ɹ k t ɹ ˌ i',
  worktrees: 'w ˈ ɜ ɹ k t ɹ ˌ i z',
  cloudflare: 'k l ˈ W d f l ˌ ɛ ɹ',
  vercel: 'v ɜ ɹ s ˈ ɛ l',
  openai: 'ˈ O p ə n A ˈ I',
  anthropic: 'æ n θ ɹ ˈ ɑ p ɪ k',
  claude: 'k l ˈ ɔ d',
  codex: 'k ˈ O d ɛ k s',
  gemini: 'ʤ ˈ ɛ m ɪ n ˌ I',
  ollama: 'O l ˈ ɑ m ə',
  groq: 'ɡ ɹ ˈ ɑ k',
  elevenlabs: 'ɪ l ˈ ɛ v ə n l ˌ æ b z',
  mcp: 'ɛ m s ˌ i p ˈ i',
  sdk: 'ɛ s d ˌ i k ˈ A',
  dns: 'd ˌ i ɛ n ˈ ɛ s',
  tls: 't ˌ i ɛ l ˈ ɛ s',
  utf8: 'j ˌ u t ˌ i ɛ f ˈ A t',
  rgb: 'ɑ ɹ ʤ ˌ i b ˈ i',
  rtl: 'ɑ ɹ t ˌ i ˈ ɛ l',
  oklab: 'ˈ O k A l ˌ æ b',
};

const LETTER_NAMES: Readonly<Record<string, string>> = {
  a: 'A', b: 'b i', c: 's i', d: 'd i', e: 'i', f: 'ɛ f', g: 'ʤ i',
  h: 'A ʧ', i: 'I', j: 'ʤ A', k: 'k A', l: 'ɛ l', m: 'ɛ m', n: 'ɛ n',
  o: 'O', p: 'p i', q: 'k j u', r: 'ɑ ɹ', s: 'ɛ s', t: 't i', u: 'j u',
  v: 'v i', w: 'd ʌ b ə l j u', x: 'ɛ k s', y: 'w I', z: 'z i',
};

const DIGIT_WORDS: Readonly<Record<string, string>> = {
  '0': 'z ˈ i ɹ O', '1': 'w ˈ ʌ n', '2': 't ˈ u', '3': 'θ ɹ ˈ i', '4': 'f ˈ ɔ ɹ',
  '5': 'f ˈ I v', '6': 's ˈ ɪ k s', '7': 's ˈ ɛ v ə n', '8': 'ˈ A t', '9': 'n ˈ I n',
};

const lexiconCache = new Map<string, Set<string>>();

/** Loads the lowercase word set from installed Kokoro lexicon files (cached per directory). */
export function loadKokoroKnownWords(lexiconPaths: readonly string[]): Set<string> {
  const cacheKey = lexiconPaths.join('|');
  const existing = lexiconCache.get(cacheKey);
  if (existing) return existing;
  const known = new Set<string>();
  for (const file of lexiconPaths) {
    if (!existsSync(file)) continue;
    try {
      const content = readFileSync(file, 'utf8');
      let lineStart = 0;
      while (lineStart < content.length) {
        const lineEnd = content.indexOf('\n', lineStart);
        const end = lineEnd < 0 ? content.length : lineEnd;
        const space = content.indexOf(' ', lineStart);
        if (space > lineStart && space < end) {
          known.add(content.slice(lineStart, space).toLowerCase());
        }
        if (lineEnd < 0) break;
        lineStart = lineEnd + 1;
      }
    } catch {
      // Unreadable lexicon file; fall through cleanly.
    }
  }
  lexiconCache.set(cacheKey, known);
  return known;
}

/** Deterministic English Grapheme-to-Phoneme fallback emitting Kokoro Misaki IPA tokens. */
export function englishWordToKokoroPhones(rawWord: string): string {
  const lower = rawWord.toLowerCase().replace(/^'+|'+$/g, '');
  if (!lower) return '';
  if (BUILTIN_TECH_LEXICON[lower]) return BUILTIN_TECH_LEXICON[lower]!;

  // Pure short all-consonant acronym (e.g. "k8s", "xhr", "gyp") -> spell letters/digits.
  if (lower.length <= 5 && /^[a-z0-9]+$/.test(lower) && !/[aeiouy]/.test(lower)) {
    const spelled: string[] = [];
    for (const ch of lower) {
      if (LETTER_NAMES[ch]) spelled.push(LETTER_NAMES[ch]!);
      else if (DIGIT_WORDS[ch]) spelled.push(DIGIT_WORDS[ch]!);
    }
    if (spelled.length) return spelled.join(' ');
  }

  // Pure digit sequences -> read digit by digit so numbers are never silently dropped.
  if (/^\d+$/.test(lower)) {
    return [...lower].map(d => DIGIT_WORDS[d] ?? '').filter(Boolean).join(' ');
  }

  // Rule-based digraph + letter G2P into Kokoro Misaki IPA symbols.
  const phones: string[] = [];
  let i = 0;
  const n = lower.length;
  while (i < n) {
    const rest = lower.slice(i);
    if (rest.startsWith('tion')) { phones.push('ʃ', 'ə', 'n'); i += 4; continue; }
    if (rest.startsWith('sion')) { phones.push('ʒ', 'ə', 'n'); i += 4; continue; }
    if (rest.startsWith('ough')) { phones.push('O'); i += 4; continue; }
    if (rest.startsWith('igh')) { phones.push('I'); i += 3; continue; }
    if (rest.startsWith('tch')) { phones.push('ʧ'); i += 3; continue; }
    if (rest.startsWith('dge')) { phones.push('ʤ'); i += 3; continue; }
    if (rest.startsWith('sch')) { phones.push('s', 'k'); i += 3; continue; }
    if (rest.startsWith('ing') && i + 3 === n) { phones.push('ɪ', 'ŋ'); i += 3; continue; }

    const pair = lower.slice(i, i + 2);
    if (pair === 'ch') { phones.push('ʧ'); i += 2; continue; }
    if (pair === 'sh') { phones.push('ʃ'); i += 2; continue; }
    if (pair === 'th') { phones.push('θ'); i += 2; continue; }
    if (pair === 'ph') { phones.push('f'); i += 2; continue; }
    if (pair === 'wh') { phones.push('w'); i += 2; continue; }
    if (pair === 'ck') { phones.push('k'); i += 2; continue; }
    if (pair === 'ng') { phones.push('ŋ'); i += 2; continue; }
    if (pair === 'qu') { phones.push('k', 'w'); i += 2; continue; }
    if (pair === 'ee' || pair === 'ea' || pair === 'ie') { phones.push('i'); i += 2; continue; }
    if (pair === 'oo') { phones.push('u'); i += 2; continue; }
    if (pair === 'ou' || pair === 'ow') { phones.push('W'); i += 2; continue; }
    if (pair === 'oi' || pair === 'oy') { phones.push('ɔ', 'ɪ'); i += 2; continue; }
    if (pair === 'ai' || pair === 'ay') { phones.push('A'); i += 2; continue; }
    if (pair === 'au' || pair === 'aw') { phones.push('ɔ'); i += 2; continue; }
    if (pair === 'oa') { phones.push('O'); i += 2; continue; }
    if (pair === 'er' || pair === 'ir' || pair === 'ur') { phones.push('ɜ', 'ɹ'); i += 2; continue; }
    if (pair === 'ar') { phones.push('ɑ', 'ɹ'); i += 2; continue; }
    if (pair === 'or') { phones.push('ɔ', 'ɹ'); i += 2; continue; }
    // Collapse doubled consonants ("ll", "tt", "ss", "pp").
    if (pair.length === 2 && pair[0] === pair[1] && /[bcdfghjklmnpqrstvwxz]/.test(pair[0]!)) {
      i += 1;
      continue;
    }

    const ch = lower[i]!;
    const next = lower[i + 1] ?? '';
    if (DIGIT_WORDS[ch]) {
      phones.push(...DIGIT_WORDS[ch]!.split(' '));
      i += 1;
      continue;
    }
    switch (ch) {
      case 'a': phones.push(i + 2 === n && lower[i + 2] === 'e' ? 'A' : 'æ'); break;
      case 'b': phones.push('b'); break;
      case 'c': phones.push(next === 'e' || next === 'i' || next === 'y' ? 's' : 'k'); break;
      case 'd': phones.push('d'); break;
      case 'e':
        if (i === n - 1 && n > 2) break; // silent trailing e
        phones.push('ɛ');
        break;
      case 'f': phones.push('f'); break;
      case 'g': phones.push(next === 'e' || next === 'i' || next === 'y' ? 'ʤ' : 'ɡ'); break;
      case 'h': phones.push('h'); break;
      case 'i': phones.push('ɪ'); break;
      case 'j': phones.push('ʤ'); break;
      case 'k': phones.push('k'); break;
      case 'l': phones.push('l'); break;
      case 'm': phones.push('m'); break;
      case 'n': phones.push('n'); break;
      case 'o': phones.push(i === n - 1 ? 'O' : 'ɑ'); break;
      case 'p': phones.push('p'); break;
      case 'q': phones.push('k'); break;
      case 'r': phones.push('ɹ'); break;
      case 's': phones.push('s'); break;
      case 't': phones.push('t'); break;
      case 'u': phones.push('ʌ'); break;
      case 'v': phones.push('v'); break;
      case 'w': phones.push('w'); break;
      case 'x': phones.push('k', 's'); break;
      case 'y': phones.push(i === 0 ? 'j' : 'i'); break;
      case 'z': phones.push('z'); break;
      default: break;
    }
    i += 1;
  }

  return phones.join(' ');
}

/** Splits compound tokens (camelCase, snake_case, kebab-case) into pronounceable pieces while keeping known brand/tech terms intact. */
export function expandTextForKokoro(text: string): string {
  return text
    .replace(/[_/\\]+/g, ' ')
    .replace(/[A-Za-z0-9]+/g, token => {
      if (BUILTIN_TECH_LEXICON[token.toLowerCase()]) return token;
      return token
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
    })
    .replace(/\s+/g, ' ')
    .trim();
}

/** Builds a temporary OOV overlay lexicon file for any words in `text` missing from Kokoro's installed lexicons.
 * Returns the path to the generated overlay file, or `undefined` when every word is already covered. */
export async function buildKokoroOovLexiconFile(
  text: string,
  lexiconPaths: readonly string[],
  tempDir: string,
): Promise<string | undefined> {
  const known = loadKokoroKnownWords(lexiconPaths);
  const entries = new Map<string, string>();
  const words = text.match(/[A-Za-z0-9]+(?:['’][A-Za-z0-9]+)*/g) ?? [];
  for (const raw of words) {
    const key = raw.toLowerCase().replace(/’/g, "'");
    if (!key || entries.has(key)) continue;
    // Always override curated brand/tech terms if missing (e.g. "aux"), or generate G2P for unknown tokens.
    if (known.has(key) && !BUILTIN_TECH_LEXICON[key]) continue;
    const phones = englishWordToKokoroPhones(key);
    if (phones) entries.set(key, phones);
  }
  if (entries.size === 0) return undefined;
  const outPath = path.join(tempDir, 'oov-lexicon.txt');
  const lines = [...entries.entries()].map(([word, phones]) => `${word} ${phones}`).join('\n');
  await writeFile(outPath, `${lines}\n`, 'utf8');
  return outPath;
}
