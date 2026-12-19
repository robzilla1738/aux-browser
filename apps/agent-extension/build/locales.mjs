import {existsSync, readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {keyOf} from '../src/strings/t.ts';

/** Original 9 non-English launch locales (always required on disk). */
export const BASELINE_LOCALES = Object.freeze(['es', 'fr', 'de', 'pt-BR', 'it', 'ja', 'ko', 'zh-CN', 'zh-TW']);

/** All 24 non-English full UI locales (25 UI languages with `en`).
 *  Tier 0 (`es-419`, `pt-PT`) are native Chromium locales only: Chrome `_locales` falls back
 *  `es-419` → `es` via `GetLineage()` and `pt-PT` → `pt` (aliased to `pt_BR` below).
 *  Uses Chromium 159 canonical `_locales` tags `he`, `nb`, `id` (never `iw`, `no`, `in`). */
export const ALL_LOCALES = Object.freeze([
  ...BASELINE_LOCALES,
  'ru', 'tr', 'pl', 'nl',
  'vi', 'id', 'uk', 'sv', 'da', 'nb', 'fi', 'th', 'cs',
  'ar', 'he',
]);

/** All 26 sorted `_locales/` folder names emitted once every target catalog is present (`en` + 24 + `pt` alias). */
export const EXPECTED_LOCALE_FOLDERS = Object.freeze(
  ['en', 'pt', ...ALL_LOCALES.map(locale => locale.replace('-', '_'))].sort(),
);

const DEFAULT_CATALOG_DIR = fileURLToPath(new URL('catalog', import.meta.url));
const MANIFEST = {description: 'Browsing agent for Aux browser', open_agent: 'Open your agent'};
const message = text => ({message: text.replaceAll('$', '$$$$')});
const read = (catalogDir, locale) => JSON.parse(readFileSync(path.join(catalogDir, `own-${locale}.json`), 'utf8'));

/** Discovers installed non-English catalogs in canonical `ALL_LOCALES` order.
 *  Rejects unknown `own-*.json` files (e.g. legacy `iw`/`no`/`in`) and requires all `ALL_LOCALES` by default. */
export function availableLocales(catalogDir = DEFAULT_CATALOG_DIR, {requireAll = true} = {}) {
  const known = new Set(['en', ...ALL_LOCALES]);
  const files = readdirSync(catalogDir).filter(file => /^own-.+\.json$/.test(file));
  for (const file of files) {
    const code = file.slice(4, -5);
    if (!known.has(code)) throw new Error(`unexpected catalog locale ${JSON.stringify(code)} in ${file}`);
  }
  const required = requireAll ? ALL_LOCALES : BASELINE_LOCALES;
  for (const locale of required) {
    if (!existsSync(path.join(catalogDir, `own-${locale}.json`))) {
      throw new Error(`missing required catalog own-${locale}.json in ${catalogDir}`);
    }
  }
  return ALL_LOCALES.filter(locale => existsSync(path.join(catalogDir, `own-${locale}.json`)));
}

function entries(table = {}) {
  return {
    ...Object.fromEntries(Object.entries(MANIFEST).map(([name, english]) => [name, message(table[keyOf(english)] ?? english)])),
    ...Object.fromEntries(Object.entries(table).map(([key, text]) => [key.replaceAll('.', '@'), message(text)])),
  };
}

export function localesFolder({catalogDir = DEFAULT_CATALOG_DIR, locales, requireAll = true} = {}) {
  const active = locales ?? availableLocales(catalogDir, {requireAll});
  const folders = {en: entries()};
  for (const locale of active) folders[locale.replace('-', '_')] = entries(read(catalogDir, locale));
  // Chromium falls back from pt-PT to pt via LanguageTag::GetLineage().
  return folders.pt_BR ? {...folders, pt: folders.pt_BR} : folders;
}
