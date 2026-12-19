
export const LANGUAGE_CODES = 'ar bg bn cs da de el en es fi fr he hi hr hu id it ja kn ko lt mr nl no pl pt ro ru sk sl sv ta te th tr uk vi zh zh-Hant'.split(' ');

const TRADITIONAL = ['zh-hant', 'zh-tw', 'zh-hk', 'zh-mo'];
const ALIASES: Record<string, string> = {iw: 'he', in: 'id', nb: 'no', nn: 'no'};

/** The supported language a locale means, or undefined for a language outside the list. */
export function supportedLanguage(locale: string): string | undefined {
  const tag = locale.toLowerCase().replaceAll('_', '-');
  if (TRADITIONAL.some(prefix => tag === prefix || tag.startsWith(`${prefix}-`))) return 'zh-Hant';
  const first = tag.split('-')[0] ?? '';
  const code = ALIASES[first] ?? first;
  return LANGUAGE_CODES.includes(code) ? code : undefined;
}

/** As above, with English for an unknown language (the translate pill's rule). */
export const languageOf = (locale: string) => supportedLanguage(locale) ?? 'en';
