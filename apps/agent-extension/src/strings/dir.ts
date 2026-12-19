// UI text direction and language plumbing: resolves the active UI locale's direction (`ltr` | `rtl`) from
// `chrome.i18n.getMessage('@@bidi_dir')` with a fallback over `chrome.i18n.getUILanguage()` / `navigator.language`
// (covering `ar`, `he`, `iw`, etc.), and applies `dir` and BCP-47 `lang` to an extension document's root element.
// Kept dependency-free so lightweight pages (`aux-frame.html`, `aux-newtab.html`) stay within their script budgets.

export type Direction = 'ltr' | 'rtl';

/** ISO 639 primary language tags whose script is right-to-left (including legacy `iw` for Hebrew). */
const RTL_LANGUAGES = new Set(['ar', 'ckb', 'dv', 'fa', 'he', 'iw', 'ps', 'sd', 'ug', 'ur', 'yi']);

export type DirectionSource = {
  getMessage?(name: string): string;
  getUILanguage?(): string;
};

const defaultLanguage = (): string | undefined =>
  (globalThis as {chrome?: {i18n?: DirectionSource}}).chrome?.i18n?.getUILanguage?.() ??
  (typeof navigator !== 'undefined' ? navigator.language : undefined);

/** Normalizes a Chromium / navigator locale tag (`pt_BR`, `iw`, `zh_CN`) to BCP-47 (`pt-BR`, `he`, `zh-CN`). */
export function normalizeLanguageTag(raw: string | undefined): string | undefined {
  const cleaned = raw?.trim().replaceAll('_', '-');
  if (!cleaned) return undefined;
  const parts = cleaned.split('-').filter(Boolean);
  if (!parts.length) return undefined;
  let primary = parts[0]!.toLowerCase();
  // Legacy Chromium / ICU codes: `iw` is Hebrew (`he`), `in` is Indonesian (`id`).
  if (primary === 'iw') primary = 'he';
  else if (primary === 'in') primary = 'id';
  return [primary, ...parts.slice(1)].join('-');
}

/** True when a BCP-47 or Chromium locale tag (`ar`, `ar-SA`, `he`, `he_IL`, `iw`) is right-to-left. */
export function isRtlLanguage(language: string | undefined): boolean {
  if (!language) return false;
  const primary = language.trim().replaceAll('_', '-').split('-')[0]?.toLowerCase() ?? '';
  return RTL_LANGUAGES.has(primary);
}

/** The active UI's reading direction: Chromium's `@@bidi_dir` when present, else derived from the UI language. */
export function uiDirection(i18n?: DirectionSource): Direction {
  const source = i18n ?? (globalThis as {chrome?: {i18n?: DirectionSource}}).chrome?.i18n;
  let bidi: string | undefined;
  try {
    bidi = source?.getMessage?.('@@bidi_dir')?.toLowerCase();
  } catch {
    bidi = undefined;
  }
  if (bidi === 'rtl' || bidi === 'ltr') return bidi;
  const language = i18n ? source?.getUILanguage?.() : defaultLanguage();
  return isRtlLanguage(language) ? 'rtl' : 'ltr';
}

/** Whether an element (or the document root) is currently laid out right-to-left. */
export function isElementRtl(element?: Element | null): boolean {
  const scoped = element?.closest?.('[dir]')?.getAttribute('dir')?.toLowerCase();
  if (scoped === 'rtl') return true;
  if (scoped === 'ltr') return false;
  if (element && typeof getComputedStyle === 'function') {
    const dir = getComputedStyle(element).direction;
    if (dir === 'rtl') return true;
    if (dir === 'ltr') return false;
  }
  const rootDir = typeof document !== 'undefined' ? document.documentElement?.dir?.toLowerCase() : undefined;
  return rootDir === 'rtl';
}

/** Sets `dir` and `lang` on an extension document's root element (`<html>`). */
export function applyDocumentDirection(
  root: HTMLElement = document.documentElement,
  options?: {i18n?: DirectionSource; dir?: Direction; lang?: string},
): Direction {
  const source = options?.i18n ?? (globalThis as {chrome?: {i18n?: DirectionSource}}).chrome?.i18n;
  const lang = normalizeLanguageTag(options?.lang ?? (options?.i18n ? source?.getUILanguage?.() : defaultLanguage()));
  const dir: Direction = options?.dir ?? (options?.lang ? (isRtlLanguage(options.lang) ? 'rtl' : 'ltr') : uiDirection(options?.i18n));
  root.dir = dir;
  if (lang) root.lang = lang;
  return dir;
}

/** For dev previews (`aux-*-preview.html`): honours `?dir=rtl|ltr` and `?lang=<tag>` overrides, else uses UI locale. */
export function applyPreviewDirection(root: HTMLElement = document.documentElement, search: string = location.search): Direction {
  const params = new URLSearchParams(search);
  const rawDir = params.get('dir')?.toLowerCase();
  const dir = rawDir === 'rtl' || rawDir === 'ltr' ? rawDir : undefined;
  const lang = params.get('lang') ?? undefined;
  return applyDocumentDirection(root, {dir, lang});
}
