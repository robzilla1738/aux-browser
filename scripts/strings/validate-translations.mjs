#!/usr/bin/env node
// Fast translation validator for Aux extension catalogs, native Chromium translation JSONs, and daemon tables.
//
// Usage:
//   node scripts/strings/validate-translations.mjs                          # check extension + native + daemon
//   node scripts/strings/validate-translations.mjs --extension [locale...]  # check apps/agent-extension/build/catalog/own-*.json
//   node scripts/strings/validate-translations.mjs --native [locale...]     # check scripts/strings/data/translations/*.json
//   node scripts/strings/validate-translations.mjs --file <path> --locale <l> [--source <en.json>]
//   node scripts/strings/validate-translations.mjs --file <native-l.json> --locale <l> --native-source <native-source-strings.json>
//   node scripts/strings/validate-translations.mjs --file <daemon-l.json> --locale <l> --daemon-source <daemon-source-strings.json>
//   node scripts/strings/validate-translations.mjs --backfill <backfill-existing-9.json> --native-source <native-source-strings.json>
//   node scripts/strings/validate-translations.mjs --daemon                 # check daemon handoff + rpc notice tables
//   node scripts/strings/validate-translations.mjs --strict-untranslated    # treat untranslated English leftovers as errors
//   node scripts/strings/validate-translations.mjs --fail-on-warn           # exit 1 on any warning too
//   node scripts/strings/validate-translations.mjs --json                   # machine-readable JSON report
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CATALOG_DIR = path.join(REPO, 'apps/agent-extension/build/catalog');
const NATIVE_DATA_DIR = path.join(REPO, 'scripts/strings/data');

/** Scripts required for non-Latin locales when translating multi-word English prose. */
export const NON_LATIN_SCRIPT_RE = Object.freeze({
  ar: /\p{Script=Arabic}/u,
  he: /\p{Script=Hebrew}/u,
  ja: /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u,
  ko: /\p{Script=Hangul}/u,
  ru: /\p{Script=Cyrillic}/u,
  th: /\p{Script=Thai}/u,
  uk: /\p{Script=Cyrillic}/u,
  'zh-CN': /\p{Script=Han}/u,
  'zh-TW': /\p{Script=Han}/u,
});

/** Script-hygiene forbidden characters per locale (e.g., Farsi letters in Arabic, Russian letters in Ukrainian). */
export const SCRIPT_FORBIDDEN = Object.freeze({
  ar: [{pattern: /[یکگچپژ]/u, reason: 'uses Farsi/Urdu glyph (ی/ک/گ/چ/پ/ژ) instead of Arabic'}],
  ru: [{pattern: /[іїєґІЇЄҐ]/u, reason: 'contains Ukrainian-only Cyrillic letter in Russian'}],
  uk: [{pattern: /[ыэъёЫЭЪЁ]/u, reason: 'contains Russian-only Cyrillic letter in Ukrainian'}],
});

/** Brand/product names that must remain in Latin script (never transliterated or translated away). */
export const NEVER_TRANSLATE_BRANDS = [
  'Aux',
  'Aux CLI',
  'Aux Code',
  'Aux Daemon',
  'Little Aux',
  'Lasso',
  'Remix',
  'Peek',
  'Chromium',
  'Finder',
  'macOS',
];

/** Exact standalone strings (product names, provider names, technical identifiers, key names, loanwords)
 *  that legitimately remain identical to English in any locale. */
export const IDENTICAL_ALLOWLIST = new Set([
  'Aux', 'Aux CLI', 'Aux Code', 'Aux Daemon', 'Aux {1}', 'Little Aux', 'Ask Aux', 'Lasso', 'Remix',
  'Remote Control', 'Muse', 'Duet', 'Peek', 'Chromium', 'Finder', 'macOS', 'GitHub', 'Slack',
  'Telegram', 'Discord', 'Linear', 'Cloudflare', 'Workers AI', '1Password', 'Claude Code', 'Codex',
  'Cursor', 'Cursor SDK', 'OpenCode', 'OpenCode Go', 'OpenCode Zen', 'Kiro', 'Kiro CLI', 'Pi',
  'Grok', 'Grok Bot', 'Copilot', 'Gemini', 'Ollama', 'OpenRouter', 'OpenAI', 'OpenAI Platform',
  'OpenAI Responses', 'OpenAI Chat Completions', 'Anthropic', 'Anthropic Messages', 'Claude Console',
  'Google AI Studio', 'Alibaba Cloud Model Studio', 'Command Code', 'Command Code Studio',
  'Meta Model API', 'MiMo Token Plan', 'Mistral AI Studio', 'Vercel AI Gateway', 'Moonshot AI',
  'DeepSeek Platform', 'MiniMax Platform', 'Xiaomi MiMo', 'Z.ai', 'Windows', 'Linux', 'iOS', 'iPadOS',
  'Tailscale Serve', 'Dynamic Type',
  'Copyright © 2026 Courson Digital LLC. All rights reserved.',
  'Streamable HTTP', 'Authorization=Bearer op://vault/item/field',
  'API', 'URL', 'ID', 'MCP', 'CLI', 'JSON', 'SQL', 'HTTP', 'HTTPS', 'SSH', 'OAuth', 'SSO', 'DNS',
  'CSV', 'PDF', 'SVG', 'PNG', 'JPEG', 'WebP', 'HTML', 'CSS', 'DOM', 'RAM', 'CPU', 'GPU', 'IP',
  'OK', 'Beta', 'Pro', 'Auto', 'Email', 'Wi-Fi', 'Cc', 'Bcc', 'Tab', 'Tabs', 'Chat', 'Chats',
  'Prompt', 'Prompts', 'Skill', 'Skills', 'Sandbox', 'Standard', 'Pause', 'Zoom', 'Reset',
  'Normal', 'Medium', 'Default', 'Compact', 'Minimal', 'System', 'Light', 'Dark', 'Manual',
  'Studio', 'Status', 'Log', 'Logs', 'Diff', 'Git', 'PR', 'PR #{1}', 'Issue #{1}', 'Webhook',
  'Space', 'Enter', 'Return', 'Shift', 'Control', 'Ctrl', 'Option', 'Alt', 'Command', 'Escape',
  'Esc', 'Delete', 'Backspace', 'Insert', 'Home', 'End', 'Fn', 'Page Up', 'Page Down', 'Caps Lock',
  'Aurora', 'Lagoon', 'Violet', 'Ember', 'Chrome', 'Capsule', 'Glass', 'Solid', 'Aura',
  'GitHub · {1}', '{1} · {2}', '{1} · {2} · {3}', '{1} → {2}', '{1}: {2}', '{1} pt', '{1} px',
  '{1} ms', '{1} s', '{1} KB', '{1} MB', '{1} GB', '{1}%', '{1} × {2} px', '{1} × {2} CSS px',
]);

/** Patterns for strings that are structurally non-translatable (filenames, domains, key chords, units). */
const NON_TRANSLATABLE_RE = [
  /^[A-Za-z0-9_.-]+\.(?:md|json|txt|sh|py|ts|tsx|js|mjs|css|html|yml|yaml|toml|svg|png)$/i,
  /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i,
  /^(?:Command|Ctrl|Control|Option|Alt|Shift|Fn)(?:[+\-](?:Command|Ctrl|Control|Option|Alt|Shift|Fn|[A-Za-z0-9\\\-/[\];',.=]|Space|Tab|Enter|Return|Esc|Escape|Delete|Backspace|Up|Down|Left|Right))+$/,
  /^(?:\{[^{}]+\}|\d+)(?:\s*[×x]\s*(?:\{[^{}]+\}|\d+))?(?:\s+(?:CSS\s+)?(?:px|pt|ms|s|KB|MB|GB|Hz))?$/i,
];

/** Suspicious phonetic transliterations or literal translations of the brand name "Aux". */
const BAD_AUX_TRANSLITERATION_RE = /(?:Аукс|Окс|أوكس|אוקס|オークス|옥스|奥克斯|奧克斯)/;

/** Common English function/UI words used to flag untranslated multi-word English prose in Latin-script locales. */
const ENGLISH_PROSE_WORDS = new Set([
  'the', 'this', 'that', 'these', 'those', 'your', 'you', 'from', 'with', 'without', 'into', 'onto',
  'about', 'before', 'after', 'when', 'where', 'which', 'while', 'because', 'unless', 'until',
  'could', 'cannot', 'can’t', "can't", 'doesn’t', "doesn't", 'don’t', "don't", 'won’t', "won't",
  'isn’t', "isn't", 'aren’t', "aren't", 'haven’t', "haven't", 'hasn’t', "hasn't", 'didn’t', "didn't",
  'would', 'should', 'must', 'will', 'choose', 'select', 'check', 'confirm', 'please', 'click',
  'enable', 'disable', 'settings', 'window', 'windows', 'browser', 'folder', 'folders', 'file',
  'files', 'delete', 'remove', 'cancel', 'save', 'close', 'open', 'reopen', 'refresh', 'reload',
  'continue', 'back', 'next', 'previous', 'earlier', 'later', 'available', 'unavailable',
  'connected', 'disconnected', 'signed', 'account', 'password', 'passwords', 'cookies', 'history',
  'bookmarks', 'extensions', 'provider', 'providers', 'model', 'models', 'preferred', 'allowed',
  'generate', 'regenerate', 'review', 'report', 'troubleshoot', 'troubleshooting', 'diagnostic',
  'diagnostics', 'background', 'service', 'network', 'paired', 'draft', 'feedback', 'describe',
  'happened', 'tried', 'outside', 'other', 'changed', 'merged', 'merge', 'blocked', 'behind',
  'pending', 'passed', 'failing', 'reading', 'order', 'revision', 'excerpts', 'answer',
  'question', 'wait', 'finish', 'starting', 'update', 'install', 'copy', 'move', 'moved',
]);

/** Protected proper names that may legitimately keep Chrome/Chromium in native Chromium translations. */
export const PROTECTED_CHROME_PROPER = /Chrome Web ?Store|Chrome Root (?:Store|Program)|Chrome ?OS|Chrome Apps?\b|Chrome Enterprise|Chrome Dino|Chrome for Testing|Chrome Browser Cloud|ChromeVox|Chromium Authors|Chromium open source|Chromium-Open-Source|Open-Source-Projekt Chromium/i;
const CHROME_PRODUCT_TOKEN = /(?<![A-Za-z])(?:Google Chrome|ChromiumOS|Chromium|Chrome)(?![A-Za-z])/g;

/** Language-aware `Aux` brand matchers allowing standard Finnish (`Auxin`/`Auxilta`/...) and Czech (`Auxu`/`Auxem`) inflections. */
const AUX_BRAND_RE_BY_LOCALE = Object.freeze({
  fi: /(?<![A-Za-z])Aux(?:in|iin|issa|ia|ista|illa|ille|ilta|isi|iksi|itta)?(?![A-Za-z])/,
  cs: /(?<![A-Za-z])Aux(?:u|em)?(?![A-Za-z])/,
});
const DEFAULT_AUX_BRAND_RE = /(?<![A-Za-z])Aux(?![A-Za-z])/;

/** Valid CLDR plural selectors. */
const CLDR_SELECTORS = new Set(['zero', 'one', 'two', 'few', 'many', 'other']);

/** CLDR integer plural categories expected when English uses a `#` plural form. */
export const CLDR_INTEGER_CATEGORIES = Object.freeze({
  ar: ['zero', 'one', 'two', 'few', 'many', 'other'],
  cs: ['one', 'few', 'other'],
  pl: ['one', 'few', 'many', 'other'],
  ru: ['one', 'few', 'many', 'other'],
  uk: ['one', 'few', 'many', 'other'],
});

/** Formal German address patterns (`Sie`/`Ihr`/`Ihnen`) that violate Aux's German `du` policy.
 *  Distinguishes formal `Sie` ("you") from sentence-initial `Sie` = "they" / feminine "it" (`die Datei`). */
const GERMAN_MID_SENTENCE_FORMAL = /(?<=[a-zäöüß,]\s)(?:Sie|Ihnen|Ihr|Ihre|Ihrem|Ihren|Ihrer|Ihres)\b/;
const GERMAN_VERB_SIE = /\b(?:Wählen|Öffnen|Klicken|Geben|Prüfen|Versuchen|Starten|Speichern|Bestätigen|Melden|Aktivieren|Deaktivieren|Fügen|Entfernen|Schließen|Aktualisieren|Laden|Suchen|Nutzen|Verwenden|können|müssen|haben|möchten|wollen|sollten|dürfen|finden|sehen|brauchen)\s+Sie\b/;
const GERMAN_START_SIE = /(?:^|[.!?\n]\s+)Sie\s+(?:können|müssen|haben|möchten|wollen|sollten|dürfen|finden|erhalten|brauchen|sehen|nutzen|verwenden|sind|werden)\b/;

export const STANDALONE_GLOSSARY = Object.freeze({
  Settings: {
    de: ['Einstellungen'], es: ['Configuración'], fr: ['Paramètres'], it: ['Impostazioni'],
    ja: ['設定'], ko: ['설정'], 'pt-BR': ['Configurações'], 'zh-CN': ['设置'], 'zh-TW': ['設定'],
    ru: ['Настройки'], tr: ['Ayarlar'], pl: ['Ustawienia'], nl: ['Instellingen'],
    vi: ['Cài đặt'], id: ['Setelan'], uk: ['Налаштування'], sv: ['Inställningar'],
    da: ['Indstillinger'], nb: ['Innstillinger'], fi: ['Asetukset'], th: ['การตั้งค่า'],
    cs: ['Nastavení'], ar: ['الإعدادات'], he: ['הגדרות'],
  },
  Memory: {
    de: ['Gedächtnis', 'Erinnerungen'], es: ['Memoria'], fr: ['Mémoire'], it: ['Memoria'],
    ja: ['メモリ'], ko: ['메모리'], 'pt-BR': ['Memória'], 'zh-CN': ['记忆'], 'zh-TW': ['記憶'],
    ru: ['Память'], tr: ['Bellek'], pl: ['Pamięć'], nl: ['Geheugen'],
    vi: ['Bộ nhớ'], id: ['Memori'], uk: ['Пам’ять', "Пам'ять"], sv: ['Minne'],
    da: ['Hukommelse'], nb: ['Minne'], fi: ['Muisti'], th: ['หน่วยความจำ'],
    cs: ['Paměť'], ar: ['الذاكرة'], he: ['זיכרון'],
  },
  Library: {
    de: ['Bibliothek'], es: ['Biblioteca'], fr: ['Bibliothèque'], it: ['Libreria'],
    ja: ['ライブラリ'], ko: ['라이브러리'], 'pt-BR': ['Biblioteca'], 'zh-CN': ['资料库'], 'zh-TW': ['資料庫'],
    ru: ['Библиотека'], tr: ['Kitaplık'], pl: ['Biblioteka'], nl: ['Bibliotheek'],
    vi: ['Thư viện'], id: ['Perpustakaan'], uk: ['Бібліотека'], sv: ['Bibliotek'],
    da: ['Bibliotek'], nb: ['Bibliotek'], fi: ['Kirjasto'], th: ['คลัง'],
    cs: ['Knihovna'], ar: ['المكتبة'], he: ['ספרייה'],
  },
  'Full access': {
    de: ['Vollzugriff'], es: ['Acceso total'], fr: ['Accès complet'], it: ['Accesso completo'],
    ja: ['フルアクセス'], ko: ['전체 액세스'], 'pt-BR': ['Acesso total'], 'zh-CN': ['完全访问权限'], 'zh-TW': ['完整存取權'],
    ru: ['Полный доступ'], tr: ['Tam erişim'], pl: ['Pełny dostęp'], nl: ['Volledige toegang'],
    vi: ['Toàn quyền truy cập'], id: ['Akses penuh'], uk: ['Повний доступ'], sv: ['Full åtkomst'],
    da: ['Fuld adgang'], nb: ['Full tilgang'], fi: ['Täydet oikeudet'], th: ['สิทธิ์เข้าถึงเต็มรูปแบบ'],
    cs: ['Plný přístup'], ar: ['وصول كامل'], he: ['גישה מלאה'],
  },
  'Read only': {
    ru: ['Только чтение'], tr: ['Salt okunur'], pl: ['Tylko do odczytu'], nl: ['Alleen-lezen'],
    vi: ['Chỉ đọc'], id: ['Hanya baca'], uk: ['Лише читання'], sv: ['Skrivskyddad'],
    da: ['Skrivebeskyttet'], nb: ['Skrivebeskyttet'], fi: ['Vain luku'], th: ['อ่านอย่างเดียว'],
    cs: ['Jen pro čtení'], ar: ['للقراءة فقط'], he: ['לקריאה בלבד'],
  },
  Spaces: {
    de: ['Bereiche'], es: ['Espacios'], fr: ['Espaces'], it: ['Spazi'],
    ja: ['スペース'], ko: ['스페이스'], 'pt-BR': ['Espaços'], 'zh-CN': ['空间'], 'zh-TW': ['空間'],
    ru: ['Пространства'], tr: ['Alanlar'], pl: ['Przestrzenie'], nl: ['Ruimtes'],
    vi: ['Không gian'], id: ['Ruang'], uk: ['Простори'], sv: ['Utrymmen'],
    da: ['Områder'], nb: ['Områder'], fi: ['Tilat'], th: ['พื้นที่ทำงาน', 'พื้นที่'],
    cs: ['Prostory'], ar: ['مساحات', 'المساحات'], he: ['מרחבים'],
  },
  'Smart Copy': {
    ru: ['Умное копирование'], tr: ['Akıllı kopyalama'], pl: ['Inteligentne kopiowanie'], nl: ['Slim kopiëren'],
    vi: ['Sao chép thông minh'], id: ['Salin cerdas'], uk: ['Розумне копіювання'], sv: ['Smart kopiering'],
    da: ['Smart kopiering'], nb: ['Smart kopiering'], fi: ['Älykäs kopiointi'], th: ['คัดลอกอัจฉริยะ'],
    cs: ['Chytré kopírování'], ar: ['نسخ ذكي'], he: ['העתקה חכמה'],
  },
  'Quick Window': {
    ru: ['Быстрое окно'], tr: ['Hızlı pencere'], pl: ['Szybkie okno'], nl: ['Snel venster'],
    vi: ['Cửa sổ nhanh'], id: ['Jendela cepat'], uk: ['Швидке вікно'], sv: ['Snabbfönster'],
    da: ['Hurtigvindue'], nb: ['Hurtigvindu'], fi: ['Pikaikkuna'], th: ['หน้าต่างด่วน'],
    cs: ['Rychlé okno'], ar: ['نافذة سريعة'], he: ['חלון מהיר'],
  },
  Sidebar: {
    ru: ['Боковая панель'], tr: ['Kenar çubuğu'], pl: ['Pasek boczny'], nl: ['Zijbalk'],
    vi: ['Thanh bên'], id: ['Bilah samping'], uk: ['Бічна панель'], sv: ['Sidofält'],
    da: ['Sidepanel'], nb: ['Sidepanel'], fi: ['Sivupalkki'], th: ['แถบด้านข้าง'],
    cs: ['Postranní panel'], ar: ['الشريط الجانبي'], he: ['סרגל צד'],
  },
  Bookmarks: {
    ru: ['Закладки'], tr: ['Yer işaretleri'], pl: ['Zakładki'], nl: ['Bladwijzers'],
    vi: ['Dấu trang'], id: ['Bookmark'], uk: ['Закладки'], sv: ['Bokmärken'],
    da: ['Bogmærker'], nb: ['Bokmerker'], fi: ['Kirjanmerkit'], th: ['บุ๊กมาร์ก'],
    cs: ['Záložky'], ar: ['الإشارات المرجعية'], he: ['סימניות'],
  },
  Downloads: {
    ru: ['Загрузки'], tr: ['İndirilenler'], pl: ['Pobrane'], nl: ['Downloads'],
    vi: ['Tệp đã tải xuống', 'Tải xuống'], id: ['Download'], uk: ['Завантаження'], sv: ['Nedladdningar'],
    da: ['Downloads'], nb: ['Nedlastinger'], fi: ['Lataukset'], th: ['ดาวน์โหลด'],
    cs: ['Stažené soubory'], ar: ['التنزيلات'], he: ['הורדות'],
  },
  Extensions: {
    ru: ['Расширения'], tr: ['Uzantılar'], pl: ['Rozszerzenia'], nl: ['Extensies'],
    vi: ['Tiện ích'], id: ['Ekstensi'], uk: ['Розширення'], sv: ['Tillägg'],
    da: ['Udvidelser'], nb: ['Utvidelser'], fi: ['Laajennukset'], th: ['ส่วนขยาย'],
    cs: ['Rozšíření'], ar: ['الإضافات'], he: ['תוספים'],
  },
});

/** Extract `{name}` extension placeholders in sorted order. */
export function extractCurlyPlaceholders(text) {
  return [...text.matchAll(/\{([^{}]+)\}/g)].map(m => m[0]).sort();
}

/** Extract inline backtick code spans (`...`). */
export function extractBacktickSpans(text) {
  return [...text.matchAll(/`([^`\n]+)`/g)].map(m => m[1]);
}

/** Extract markdown link URLs `[label](url)`. */
export function extractMarkdownUrls(text) {
  return [...text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)].map(m => m[1]);
}

/** Check balanced `{` and `}` braces (ignoring backtick spans). */
export function hasBalancedBraces(text) {
  let depth = 0;
  let inCode = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '`') { inCode = !inCode; continue; }
    if (inCode) continue;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

/** Check German formal address violations (`Sie`/`Ihr`/`Ihnen`). */
export function checkGermanDu(text, english = '') {
  const withoutCode = text.replace(/`[^`]+`/g, '');
  for (const re of [GERMAN_MID_SENTENCE_FORMAL, GERMAN_VERB_SIE]) {
    const match = re.exec(withoutCode);
    if (match) return `formal German address (${JSON.stringify(match[0].trim())}) — Aux uses informal "du"`;
  }
  const startMatch = GERMAN_START_SIE.exec(withoutCode);
  if (startMatch && /\b(?:you|your|you're|you’re|you'll|you’ll|you've|you’ve)\b/i.test(english) && !/\b(?:they|they're|they’re|they'll|they’ll)\b/i.test(english)) {
    return `formal German address (${JSON.stringify(startMatch[0].trim())}) — Aux uses informal "du"`;
  }
  return null;
}

/** Parse an ICU plural message `{VAR, plural, sel{body} ...}`.
 *  Returns `{varName, kind, branches: Map<string, string>, errors: string[]}` or `null` if text does not start an ICU plural. */
export function parseIcuPlural(text) {
  const trimmed = text.trim();
  const header = /^\{([A-Za-z0-9_]+)\s*,\s*([^,\s{}]+)\s*,/.exec(trimmed);
  if (!header) return null;
  const errors = [];
  const varName = header[1];
  const kind = header[2];
  if (kind !== 'plural' && kind !== 'select' && kind !== 'selectordinal') {
    errors.push(`invalid ICU message type ${JSON.stringify(kind)} (expected "plural")`);
    return {varName, kind, branches: new Map(), errors};
  }
  let i = header[0].length;
  const branches = new Map();
  const skipWs = () => { while (i < trimmed.length && /\s/.test(trimmed[i])) i++; };
  skipWs();
  while (i < trimmed.length && trimmed[i] !== '}') {
    if (trimmed.startsWith('offset:', i)) {
      const m = /^offset:\s*\d+/.exec(trimmed.slice(i));
      if (!m) { errors.push('malformed ICU offset'); break; }
      i += m[0].length;
      skipWs();
      continue;
    }
    const selMatch = /^(=\d+|[A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed.slice(i));
    if (!selMatch) {
      errors.push(`unexpected token in ICU plural near ${JSON.stringify(trimmed.slice(i, i + 20))}`);
      break;
    }
    const selector = selMatch[1];
    if (kind === 'plural' && !/^=\d+$/.test(selector) && !CLDR_SELECTORS.has(selector)) {
      errors.push(`invalid ICU plural selector ${JSON.stringify(selector)}`);
    }
    i += selector.length;
    skipWs();
    if (trimmed[i] !== '{') {
      errors.push(`expected '{' after ICU selector ${JSON.stringify(selector)}`);
      break;
    }
    i++;
    const bodyStart = i;
    let depth = 1;
    while (i < trimmed.length && depth > 0) {
      if (trimmed[i] === '{') depth++;
      else if (trimmed[i] === '}') depth--;
      if (depth > 0) i++;
    }
    if (depth !== 0) {
      errors.push(`unclosed '{' in ICU branch ${JSON.stringify(selector)}`);
      break;
    }
    const body = trimmed.slice(bodyStart, i);
    i++;
    if (branches.has(selector)) errors.push(`duplicate ICU selector ${JSON.stringify(selector)}`);
    branches.set(selector, body);
    skipWs();
  }
  if (i >= trimmed.length || trimmed[i] !== '}') {
    errors.push('missing closing "}" for ICU plural block');
  } else if (i !== trimmed.length - 1) {
    errors.push(`trailing text after ICU plural block: ${JSON.stringify(trimmed.slice(i + 1))}`);
  }
  if (kind === 'plural' && !branches.has('other')) {
    errors.push('ICU plural is missing required "other" branch');
  }
  return {varName, kind, branches, errors};
}

/** Check whether a string looks like an accidental untranslated English leftover. */
export function isSuspiciousUntranslated(english, translation, locale) {
  if (!english || !translation) return false;
  const trimmedEn = english.trim();
  const trimmedTr = translation.trim();
  if (IDENTICAL_ALLOWLIST.has(trimmedEn)) return false;
  if (NON_TRANSLATABLE_RE.some(re => re.test(trimmedEn))) return false;
  const cleanEn = trimmedEn
    .replace(/<ph\s+name="[A-Z0-9_]+"\s*(?:\/>|>.*?<\/ph>)/gs, ' ')
    .replace(/`[^`]+`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\{[^{}]+\}/g, ' ')
    .replace(/[⌘⌥⇧⌃↩→·…—–\-_/\\:;,.!?()"'“”‘’\[\]<>@#%^&*+=|~0-9]/g, ' ')
    .trim();
  if (!cleanEn) return false;
  const words = cleanEn.split(/\s+/).filter(Boolean);
  if (words.length === 0) return false;
  if (words.every(w => /^[A-Z0-9]+$/.test(w))) return false;
  if (trimmedTr === trimmedEn) {
    if (NON_LATIN_SCRIPT_RE[locale]) {
      if (words.length >= 2) return true;
      if (ENGLISH_PROSE_WORDS.has(words[0].toLowerCase())) return true;
      return false;
    }
    const lowerWords = words.map(w => w.toLowerCase());
    const proseHits = lowerWords.filter(w => ENGLISH_PROSE_WORDS.has(w)).length;
    if (words.length >= 2 && proseHits >= 1) return true;
    if (words.length >= 4 && words.some(w => /^[a-z]{3,}$/.test(w))) return true;
    return false;
  }
  const scriptRe = NON_LATIN_SCRIPT_RE[locale];
  if (scriptRe && words.length >= 3) {
    const proseHits = words.filter(w => ENGLISH_PROSE_WORDS.has(w.toLowerCase())).length;
    if (proseHits >= 2 && !scriptRe.test(trimmedTr)) return true;
  }
  return false;
}

/** Check script hygiene, brand rules, German `du`, and standalone glossary compliance. */
export function checkScriptAndGlossary(english, translation, locale, {checkStandaloneGlossary = true} = {}) {
  const errors = [];
  const warnings = [];
  if (translation.includes('\uFFFD')) errors.push('contains Unicode replacement character U+FFFD');
  if (/\b(?:TODO|FIXME|UNTRANSLATED)\b/.test(translation) && !/\b(?:TODO|FIXME|UNTRANSLATED)\b/.test(english)) {
    errors.push('contains placeholder marker (TODO/FIXME/UNTRANSLATED)');
  }
  for (const rule of SCRIPT_FORBIDDEN[locale] ?? []) {
    if (rule.pattern.test(translation)) errors.push(rule.reason);
  }
  const cleanEn = english.replace(/<ex>.*?<\/ex>/gs, '').replace(/<ph[^>]*>.*?<\/ph>/gs, '');
  if (/(?<![A-Za-z])Aux(?![A-Za-z])/.test(cleanEn) && BAD_AUX_TRANSLITERATION_RE.test(translation)) {
    errors.push('transliterated brand name "Aux" instead of keeping Latin "Aux"');
  }
  const auxBrandRe = AUX_BRAND_RE_BY_LOCALE[locale] ?? DEFAULT_AUX_BRAND_RE;
  if (/(?<![A-Za-z])Aux(?![A-Za-z])/.test(cleanEn) && cleanEn.trim().split(/\s+/).length <= 3
      && !auxBrandRe.test(translation)) {
    errors.push('dropped brand name "Aux" from short brand label');
  }
  if (locale === 'de') {
    const duIssue = checkGermanDu(translation, english);
    if (duIssue) warnings.push(duIssue);
  }
  if (checkStandaloneGlossary) {
    const allowed = STANDALONE_GLOSSARY[english.trim()]?.[locale];
    if (allowed && !allowed.some(term => term.toLowerCase() === translation.trim().toLowerCase())) {
      warnings.push(`glossary mismatch for ${JSON.stringify(english.trim())}: got ${JSON.stringify(translation.trim())}, expected ${allowed.map(t => JSON.stringify(t)).join(' or ')}`);
    }
  }
  return {errors, warnings};
}

/** Validate one extension catalog (`own-<locale>.json`) against `own-en.json`. */
export function validateExtensionCatalog(enCatalog, locale, trCatalog, {strictUntranslated = false, checkGlossary = true} = {}) {
  const errors = [];
  const warnings = [];
  if (!trCatalog || typeof trCatalog !== 'object' || Array.isArray(trCatalog)) {
    return {locale, errors: [{key: '*', message: 'catalog is not a JSON object'}], warnings};
  }
  const enKeys = Object.keys(enCatalog);
  const trKeys = Object.keys(trCatalog);
  const enSet = new Set(enKeys);
  const trSet = new Set(trKeys);

  for (const key of enKeys) {
    if (!trSet.has(key)) errors.push({key, message: 'missing key'});
  }
  for (const key of trKeys) {
    if (!enSet.has(key)) errors.push({key, message: 'extra key not in own-en.json'});
  }
  if (enKeys.length === trKeys.length && enKeys.every(k => trSet.has(k))) {
    const firstMismatch = enKeys.findIndex((k, idx) => trKeys[idx] !== k);
    if (firstMismatch !== -1) {
      errors.push({key: enKeys[firstMismatch], message: `key order differs from own-en.json at index ${firstMismatch} (got ${trKeys[firstMismatch]})`});
    }
  }

  for (const key of enKeys) {
    if (!trSet.has(key)) continue;
    const en = enCatalog[key];
    const tr = trCatalog[key];
    if (typeof tr !== 'string' || !tr.trim()) {
      errors.push({key, message: 'empty or non-string translation'});
      continue;
    }
    const enPh = extractCurlyPlaceholders(en);
    const trPh = extractCurlyPlaceholders(tr);
    if (enPh.join('\0') !== trPh.join('\0')) {
      errors.push({key, message: `placeholders differ: expected [${enPh.join(', ')}], got [${trPh.join(', ')}]`});
    }
    if (!hasBalancedBraces(tr) && hasBalancedBraces(en)) {
      errors.push({key, message: 'unbalanced curly braces'});
    }
    if (/\$\d/.test(tr) && !/\$\d/.test(en)) {
      errors.push({key, message: 'contains Chromium-style $N placeholder in extension catalog'});
    }
    const enCode = extractBacktickSpans(en);
    const trCode = extractBacktickSpans(tr);
    if (enCode.length !== trCode.length) {
      errors.push({key, message: `backtick code span count differs: expected ${enCode.length}, got ${trCode.length}`});
    } else if (enCode.length > 0) {
      const sortedEn = [...enCode].sort();
      const sortedTr = [...trCode].sort();
      if (sortedEn.join('\0') !== sortedTr.join('\0')) {
        errors.push({key, message: `inline code spans altered: expected ${JSON.stringify(sortedEn)}, got ${JSON.stringify(sortedTr)}`});
      }
    }
    if (tr.includes('\r')) errors.push({key, message: 'contains carriage return \\r'});
    const enNewlines = (en.match(/\n/g) ?? []).length;
    const trNewlines = (tr.match(/\n/g) ?? []).length;
    if (enNewlines !== trNewlines) {
      errors.push({key, message: `newline count differs: expected ${enNewlines}, got ${trNewlines}`});
    }
    if (/\\n/.test(tr) && !/\\n/.test(en)) {
      errors.push({key, message: 'contains literal escaped \\n instead of newline'});
    }
    const enUrls = extractMarkdownUrls(en);
    if (enUrls.length > 0 && enUrls.join('\0') !== extractMarkdownUrls(tr).join('\0')) {
      errors.push({key, message: 'markdown link URL altered'});
    }
    if ((en.match(/\*\*/g) ?? []).length !== (tr.match(/\*\*/g) ?? []).length) {
      errors.push({key, message: 'markdown bold (**) marker count differs'});
    }
    if (/<[a-zA-Z][^>]*>/.test(tr) && !/<[a-zA-Z][^>]*>/.test(en)) {
      errors.push({key, message: 'contains unexpected HTML/XML tag'});
    }
    const sg = checkScriptAndGlossary(en, tr, locale, {checkStandaloneGlossary: checkGlossary});
    for (const msg of sg.errors) errors.push({key, message: msg});
    for (const msg of sg.warnings) warnings.push({key, message: msg});
    if (isSuspiciousUntranslated(en, tr, locale)) {
      const item = {key, message: `possible untranslated English: ${JSON.stringify(en.slice(0, 80))}`};
      if (strictUntranslated) errors.push(item);
      else warnings.push(item);
    }
  }
  return {locale, keyCount: trKeys.length, errors, warnings};
}

/** Validate `.xtb` inner XML well-formedness and extract `<ph name="..." />` names. */
export function checkXtbXml(text) {
  const errors = [];
  const phNames = [];
  if (/<ph\s+name="([A-Z0-9_]+)"\s*>/.test(text)) {
    errors.push('placeholders must be self-closing empty elements: <ph name="NAME" />');
  }
  const stripped = text.replace(/<ph\s+name="([A-Z0-9_]+)"\s*\/>/g, (_, name) => {
    phNames.push(name);
    return '';
  });
  if (/[<>]/.test(stripped)) {
    const at = stripped.search(/[<>]/);
    errors.push(`invalid or unescaped XML markup near ${JSON.stringify(stripped.slice(Math.max(0, at - 10), at + 20))}`);
  }
  const badAmp = stripped.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, '');
  if (badAmp.includes('&')) {
    errors.push('unescaped "&" in .xtb XML text (must be &amp;)');
  }
  return {phNames, errors};
}

/** Extract `<ph name="..."` names from a `.grd` English message. */
export function extractGrdPhNames(english) {
  return [...english.matchAll(/<ph\s+name="([A-Z0-9_]+)"/g)].map(m => m[1]);
}

/** Validate a single native Chromium `.xtb` translation entry against its English `.grd` source. */
export function validateNativeEntry(key, english, translation, locale, {strictUntranslated = false, checkGlossary = true} = {}) {
  const errors = [];
  const warnings = [];
  if (typeof translation !== 'string' || !translation.trim()) {
    return {errors: [{key, message: 'empty or non-string translation'}], warnings};
  }
  const xml = checkXtbXml(translation);
  for (const err of xml.errors) errors.push({key, message: err});

  const enPh = extractGrdPhNames(english);
  const trPh = xml.phNames;
  const enIcu = parseIcuPlural(english);

  if (enIcu) {
    const enSet = [...new Set(enPh)].sort();
    const trSet = [...new Set(trPh)].sort();
    if (enSet.join('\0') !== trSet.join('\0')) {
      errors.push({key, message: `placeholder set differs: expected [${enSet.join(', ')}], got [${trSet.join(', ')}]`});
    }
    const trIcu = parseIcuPlural(translation);
    if (!trIcu) {
      errors.push({key, message: 'English is an ICU plural message, but translation is not valid {VAR, plural, ...}'});
    } else {
      for (const err of trIcu.errors) errors.push({key, message: err});
      if (trIcu.varName !== enIcu.varName) {
        errors.push({key, message: `ICU variable name changed: expected ${JSON.stringify(enIcu.varName)}, got ${JSON.stringify(trIcu.varName)}`});
      }
      if (enIcu.branches.has('=0') && !trIcu.branches.has('=0') && !(locale === 'ar' && trIcu.branches.has('zero'))) {
        warnings.push({key, message: 'English has =0 branch but translation omits =0'});
      }
      const enOther = enIcu.branches.get('other') ?? '';
      const trOther = trIcu.branches.get('other') ?? '';
      const stripPh = s => s.replace(/<ph\s+[^>]*?(?:\/>|>.*?<\/ph>)/gs, '');
      const enInnerVars = [...new Set([...stripPh(enOther).matchAll(/\{([A-Za-z0-9_]+)\}/g)].map(m => m[1]))].sort();
      const trInnerVars = [...new Set([...stripPh(trOther).matchAll(/\{([A-Za-z0-9_]+)\}/g)].map(m => m[1]))].sort();
      if (enInnerVars.join('\0') !== trInnerVars.join('\0')) {
        errors.push({key, message: `ICU "other" branch inner variables differ: expected [${enInnerVars.join(', ')}], got [${trInnerVars.join(', ')}]`});
      }
      if (enOther.includes('#') && !trOther.includes('#') && !trOther.includes(`{${enIcu.varName}}`)) {
        errors.push({key, message: 'ICU "other" branch is missing "#" count placeholder'});
      }
      const expectedCats = CLDR_INTEGER_CATEGORIES[locale];
      if (expectedCats && (enOther.includes('#') || enInnerVars.length > 0)) {
        const missingCats = expectedCats.filter(cat => !trIcu.branches.has(cat));
        if (missingCats.length) {
          warnings.push({key, message: `ICU plural for ${locale} is missing CLDR categories: ${missingCats.join(', ')}`});
        }
      }
    }
  } else {
    if ([...enPh].sort().join('\0') !== [...trPh].sort().join('\0')) {
      errors.push({key, message: `placeholders differ: expected [${[...enPh].sort().join(', ')}], got [${[...trPh].sort().join(', ')}]`});
    }
    if (/\$[1-9]/.test(translation) && enPh.length > 0) {
      errors.push({key, message: 'uses raw $N instead of <ph name="..." />'});
    }
  }

  // Branding leak check: if English itself does not mention Chrome/Chromium outside <ex>/<ph>, translation must not reintroduce it.
  const enWithoutEx = english.replace(/<ex>.*?<\/ex>/gs, '').replace(/<ph[^>]*>.*?<\/ph>/gs, '');
  if (!/Chrom(?:e|ium)/i.test(enWithoutEx)) {
    const trStripped = translation.replace(new RegExp(PROTECTED_CHROME_PROPER.source, 'gi'), '');
    CHROME_PRODUCT_TOKEN.lastIndex = 0;
    if (CHROME_PRODUCT_TOKEN.test(trStripped)) {
      errors.push({key, message: 'contains unreplaced "Chrome"/"Chromium" where English uses "Aux"'});
    }
    CHROME_PRODUCT_TOKEN.lastIndex = 0;
  }
  // Upstream Google support URL leak check.
  if (translation.includes('support.google.com') && !english.includes('support.google.com')) {
    errors.push({key, message: 'contains upstream support.google.com URL where English uses Aux docs'});
  }

  const sg = checkScriptAndGlossary(english, translation, locale, {checkStandaloneGlossary: checkGlossary});
  for (const msg of sg.errors) errors.push({key, message: msg});
  for (const msg of sg.warnings) warnings.push({key, message: msg});

  const checkEn = enIcu ? (enIcu.branches.get('other') ?? english) : english;
  const checkTr = enIcu ? (parseIcuPlural(translation)?.branches.get('other') ?? translation) : translation;
  if (isSuspiciousUntranslated(checkEn, checkTr, locale)) {
    const item = {key, message: `possible untranslated English: ${JSON.stringify(checkEn.trim().slice(0, 80))}`};
    if (strictUntranslated) errors.push(item);
    else warnings.push(item);
  }
  return {errors, warnings};
}

/** Validate a native translation JSON (`{key: translation}`) against either `translation-requests.json` or `native-source-strings.json`. */
export function validateNativeMap(sourceInput, locale, translations, {requireAll = true, strictUntranslated = false, checkGlossary = true, field = 'needed_locales'} = {}) {
  const errors = [];
  const warnings = [];
  if (!translations || typeof translations !== 'object' || Array.isArray(translations)) {
    return {locale, errors: [{key: '*', message: 'translation file is not a JSON object'}], warnings};
  }
  // Normalize either `{messages: [...]}` (native-source-strings.json) or `{key: {english, missing}}` (translation-requests.json).
  const sourceMap = Array.isArray(sourceInput?.messages)
    ? Object.fromEntries(sourceInput.messages.map(m => [m.key, {english: m.english, missing: m[field] ?? m.needed_locales ?? []}]))
    : sourceInput;

  // Build bare-name lookup table so `name@grit_id` requests match bare `name` keys (matching build_checkout_strings.py manual_lookup).
  const byBareName = new Map();
  for (const [key, entry] of Object.entries(sourceMap)) {
    const bare = key.includes('@') ? key.split('@', 1)[0] : key;
    if (!byBareName.has(bare)) byBareName.set(bare, entry);
  }
  const hasTranslation = key => key in translations || (key.includes('@') && key.split('@', 1)[0] in translations);

  if (requireAll) {
    for (const [key, entry] of Object.entries(sourceMap)) {
      const wanted = !entry.missing || entry.missing.includes(locale);
      if (wanted && !hasTranslation(key)) errors.push({key, message: 'missing translation'});
    }
  }
  for (const [key, text] of Object.entries(translations)) {
    const entry = sourceMap[key] ?? byBareName.get(key.includes('@') ? key.split('@', 1)[0] : key);
    if (!entry) {
      if (Array.isArray(sourceInput?.messages)) warnings.push({key, message: 'key not present in native-source-strings.json'});
      continue;
    }
    const english = typeof entry === 'string' ? entry : entry.english ?? entry.text ?? '';
    const result = validateNativeEntry(key, english, text, locale, {strictUntranslated, checkGlossary});
    errors.push(...result.errors);
    warnings.push(...result.warnings);
  }
  return {locale, keyCount: Object.keys(translations).length, errors, warnings};
}

/** Validate a translator's flat `daemon-<locale>.json` against `daemon-source-strings.json`. */
export function validateDaemonTranslationFile(daemonSource, locale, translations, {strictUntranslated = true} = {}) {
  const errors = [];
  const warnings = [];
  if (!translations || typeof translations !== 'object' || Array.isArray(translations)) {
    return {locale, errors: [{key: '*', message: 'daemon translation file is not a JSON object'}], warnings};
  }
  const entries = Object.values(daemonSource.files).flatMap(file => file.strings);
  const byKey = new Map(entries.map(e => [e.key, e]));
  for (const entry of entries) {
    if (!(entry.key in translations)) errors.push({key: entry.key, message: 'missing daemon translation key'});
  }
  for (const key of Object.keys(translations)) {
    if (!byKey.has(key)) errors.push({key, message: 'unexpected extra daemon key'});
  }
  for (const entry of entries) {
    if (!(entry.key in translations)) continue;
    const text = translations[entry.key];
    if (typeof text !== 'string' || !text.trim()) {
      errors.push({key: entry.key, message: 'empty or non-string daemon translation'});
      continue;
    }
    const expectedPh = extractCurlyPlaceholders(entry.english);
    const actualPh = extractCurlyPlaceholders(text);
    if (expectedPh.join('\0') !== actualPh.join('\0')) {
      errors.push({key: entry.key, message: `placeholders differ: expected [${expectedPh.join(', ')}], got [${actualPh.join(', ')}]`});
    }
    const sg = checkScriptAndGlossary(entry.english, text, locale, {checkStandaloneGlossary: false});
    for (const msg of sg.errors) errors.push({key: entry.key, message: msg});
    for (const msg of sg.warnings) warnings.push({key: entry.key, message: msg});
    if (isSuspiciousUntranslated(entry.english, text, locale)) {
      const item = {key: entry.key, message: `possible untranslated English: ${JSON.stringify(entry.english.slice(0, 80))}`};
      if (strictUntranslated) errors.push(item);
      else warnings.push(item);
    }
  }
  return {locale, keyCount: Object.keys(translations).length, errors, warnings};
}

/** Validate live daemon localization tables (`handoff.ts` and `rpc.mjs`). */
export async function validateDaemonTables(expectedLocales = null) {
  const errors = [];
  const warnings = [];
  const {HANDOFF_LABELS} = await import(new URL('../../apps/daemon/src/browse/handoff.ts', import.meta.url));
  const {noticeWords} = await import(new URL('../../apps/daemon/src/provider-cli/rpc.mjs', import.meta.url));

  const locales = expectedLocales ?? Object.keys(HANDOFF_LABELS);
  const enLabels = HANDOFF_LABELS.en;
  for (const locale of locales) {
    const labels = HANDOFF_LABELS[locale];
    if (!labels) {
      errors.push({key: `handoff:${locale}`, message: 'missing from HANDOFF_LABELS'});
      continue;
    }
    for (const field of ['title', 'continue', 'stop']) {
      if (typeof labels[field] !== 'string' || !labels[field].trim()) {
        errors.push({key: `handoff:${locale}.${field}`, message: 'empty label'});
      } else if (locale !== 'en') {
        const sg = checkScriptAndGlossary(enLabels[field], labels[field], locale, {checkStandaloneGlossary: false});
        for (const msg of sg.errors) errors.push({key: `handoff:${locale}.${field}`, message: msg});
        for (const msg of sg.warnings) warnings.push({key: `handoff:${locale}.${field}`, message: msg});
      }
    }
  }

  const probes = [
    {kind: 'model-not-offered', product: '__PROD__', wanted: '__WANT__', ran: '__RAN__', need: ['__PROD__', '__WANT__', '__RAN__']},
    {kind: 'model-rerouted', product: '__PROD__', wanted: '__WANT__', ran: '__RAN__', need: ['__PROD__', '__WANT__', '__RAN__']},
    {kind: 'login-moved', product: '__PROD__', from: '__FROM__', to: '__TO__', reason: 'limit', need: ['__PROD__', '__FROM__', '__TO__']},
    {kind: 'login-moved', product: '__PROD__', from: '__FROM__', to: '__TO__', reason: 'signed-out', need: ['__PROD__', '__FROM__', '__TO__']},
    {kind: 'images-left-out', product: '__PROD__', need: ['__PROD__']},
    {kind: 'work-moved', product: '__PROD__', renamed: [{from: '__A__', to: '__B__'}], environments: ['__ENV__'], need: ['__PROD__', '__A__', '__B__', '__ENV__']},
    {kind: 'extensions-off', product: '__PROD__', extension: '__EXT__', need: ['__PROD__', '__EXT__']},
  ];
  for (const locale of locales) {
    for (const probe of probes) {
      const out = noticeWords(probe, locale);
      if (!out?.title?.trim() || !out?.message?.trim()) {
        errors.push({key: `rpc:${locale}:${probe.kind}`, message: 'empty notice title or message'});
        continue;
      }
      for (const token of probe.need) {
        if (!out.message.includes(token)) {
          errors.push({key: `rpc:${locale}:${probe.kind}`, message: `missing interpolated value ${token}`});
        }
      }
      if (locale !== 'en') {
        const enOut = noticeWords(probe, 'en');
        if (out.title === enOut.title || out.message === enOut.message) {
          errors.push({key: `rpc:${locale}:${probe.kind}`, message: 'fell back to English (missing locale entry)'});
        }
        const sg = checkScriptAndGlossary(`${enOut.title} ${enOut.message}`, `${out.title} ${out.message}`, locale, {checkStandaloneGlossary: false});
        for (const msg of sg.errors) errors.push({key: `rpc:${locale}:${probe.kind}`, message: msg});
      }
    }
  }
  return {locale: 'daemon', errors, warnings};
}

function formatReport(results, {asJson = false, maxItems = 30} = {}) {
  const totalErrors = results.reduce((sum, r) => sum + r.errors.length, 0);
  const totalWarnings = results.reduce((sum, r) => sum + r.warnings.length, 0);
  if (asJson) {
    console.log(JSON.stringify({ok: totalErrors === 0, totalErrors, totalWarnings, results}, null, 2));
    return;
  }
  for (const r of results) {
    const tag = r.errors.length ? 'FAIL' : r.warnings.length ? 'WARN' : 'ok  ';
    console.log(`${tag} ${String(r.scope ?? '').padEnd(10)} ${String(r.locale).padEnd(8)} errors=${r.errors.length} warnings=${r.warnings.length}`);
    for (const err of r.errors.slice(0, maxItems)) console.log(`  ERROR [${err.key}] ${err.message}`);
    if (r.errors.length > maxItems) console.log(`  ... and ${r.errors.length - maxItems} more error(s)`);
    for (const warn of r.warnings.slice(0, maxItems)) console.log(`  WARN  [${warn.key}] ${warn.message}`);
    if (r.warnings.length > maxItems) console.log(`  ... and ${r.warnings.length - maxItems} more warning(s)`);
  }
  console.log(`\nSummary: ${totalErrors} error(s), ${totalWarnings} warning(s) across ${results.length} check(s).`);
}

async function cli(argv) {
  const flags = new Set(argv.filter(a => a.startsWith('--')));
  const valueFlags = new Set(['--file', '--locale', '--source', '--native-source', '--daemon-source', '--backfill']);
  const argValue = name => {
    const idx = argv.indexOf(name);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (valueFlags.has(argv[i])) { i++; continue; }
    if (!argv[i].startsWith('--')) positional.push(argv[i]);
  }
  const strictUntranslated = flags.has('--strict-untranslated');
  const failOnWarn = flags.has('--fail-on-warn');
  const asJson = flags.has('--json');
  const results = [];

  const backfillArg = argValue('--backfill');
  const fileArg = argValue('--file');
  const nativeSourceArg = argValue('--native-source');
  const daemonSourceArg = argValue('--daemon-source');

  if (backfillArg) {
    const backfill = JSON.parse(readFileSync(backfillArg, 'utf8'));
    const nativeSource = JSON.parse(readFileSync(nativeSourceArg, 'utf8'));
    for (const [locale, map] of Object.entries(backfill)) {
      results.push({
        scope: 'backfill',
        ...validateNativeMap(nativeSource, locale, map, {requireAll: true, strictUntranslated, field: 'missing_in_existing_9'}),
      });
    }
  } else if (fileArg && daemonSourceArg) {
    const locale = argValue('--locale') ?? path.basename(fileArg, '.json').replace(/^daemon-/, '');
    const data = JSON.parse(readFileSync(fileArg, 'utf8'));
    const source = JSON.parse(readFileSync(daemonSourceArg, 'utf8'));
    results.push({scope: 'daemon-tr', ...validateDaemonTranslationFile(source, locale, data, {strictUntranslated: true})});
  } else if (fileArg && nativeSourceArg) {
    const locale = argValue('--locale') ?? path.basename(fileArg, '.json').replace(/^native-/, '');
    const data = JSON.parse(readFileSync(fileArg, 'utf8'));
    const source = JSON.parse(readFileSync(nativeSourceArg, 'utf8'));
    results.push({scope: 'native', ...validateNativeMap(source, locale, data, {requireAll: !flags.has('--partial'), strictUntranslated})});
  } else if (fileArg) {
    const locale = argValue('--locale') ?? path.basename(fileArg, '.json').replace(/^own-/, '');
    const data = JSON.parse(readFileSync(fileArg, 'utf8'));
    const sourcePath = argValue('--source') ?? path.join(CATALOG_DIR, 'own-en.json');
    const source = JSON.parse(readFileSync(sourcePath, 'utf8'));
    const isExt = typeof Object.values(source)[0] === 'string' && !flags.has('--native');
    const res = isExt
      ? validateExtensionCatalog(source, locale, data, {strictUntranslated})
      : validateNativeMap(source, locale, data, {requireAll: !flags.has('--partial'), strictUntranslated});
    results.push({scope: isExt ? 'extension' : 'native', ...res});
  } else {
    const runAll = !flags.has('--extension') && !flags.has('--native') && !flags.has('--daemon');
    if (runAll || flags.has('--extension')) {
      const enCatalog = JSON.parse(readFileSync(path.join(CATALOG_DIR, 'own-en.json'), 'utf8'));
      const locales = positional.length
        ? positional
        : readdirSync(CATALOG_DIR).filter(f => /^own-.+\.json$/.test(f) && f !== 'own-en.json').map(f => f.slice(4, -5)).sort();
      for (const locale of locales) {
        const file = path.join(CATALOG_DIR, `own-${locale}.json`);
        if (!existsSync(file)) {
          results.push({scope: 'extension', locale, errors: [{key: '*', message: `missing ${file}`}], warnings: []});
          continue;
        }
        const tr = JSON.parse(readFileSync(file, 'utf8'));
        results.push({scope: 'extension', ...validateExtensionCatalog(enCatalog, locale, tr, {strictUntranslated})});
      }
    }
    if (runAll || flags.has('--native')) {
      const reqFile = argValue('--source') ?? path.join(NATIVE_DATA_DIR, 'translation-requests.json');
      const requests = JSON.parse(readFileSync(reqFile, 'utf8'));
      const trDir = path.join(NATIVE_DATA_DIR, 'translations');
      const locales = positional.length
        ? positional
        : readdirSync(trDir).filter(f => f.endsWith('.json') && !f.startsWith('daemon-') && !f.startsWith('native-')).map(f => f.slice(0, -5)).sort();
      for (const locale of locales) {
        const file = path.join(trDir, `${locale}.json`);
        if (!existsSync(file)) {
          results.push({scope: 'native', locale, errors: [{key: '*', message: `missing ${file}`}], warnings: []});
          continue;
        }
        const tr = JSON.parse(readFileSync(file, 'utf8'));
        results.push({scope: 'native', ...validateNativeMap(requests, locale, tr, {strictUntranslated})});
      }
    }
    if (runAll || flags.has('--daemon')) {
      results.push({scope: 'daemon', ...(await validateDaemonTables())});
    }
  }

  formatReport(results, {asJson});
  const totalErrors = results.reduce((sum, r) => sum + r.errors.length, 0);
  const totalWarnings = results.reduce((sum, r) => sum + r.warnings.length, 0);
  return totalErrors > 0 || (failOnWarn && totalWarnings > 0) ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(await cli(process.argv.slice(2)));
}
