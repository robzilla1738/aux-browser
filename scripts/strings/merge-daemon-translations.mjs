#!/usr/bin/env node
// Merges translator `scripts/strings/data/translations/daemon-<locale>.json` files into
// `apps/daemon/src/browse/handoff.ts` (HANDOFF_LABELS) and `apps/daemon/src/provider-cli/rpc.mjs` (NOTICE_WORDS).
//
// Usage:
//   node scripts/strings/merge-daemon-translations.mjs [--dir <dir>] [--write] [locale...]
// Without --write, prints a dry-run summary and validates generated code without modifying files.
import {existsSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_TR_DIR = path.join(REPO, 'scripts/strings/data/translations');
const HANDOFF_PATH = path.join(REPO, 'apps/daemon/src/browse/handoff.ts');
const RPC_PATH = path.join(REPO, 'apps/daemon/src/provider-cli/rpc.mjs');

export const DAEMON_TARGET_LOCALES = Object.freeze([
  'ru', 'tr', 'pl', 'nl',
  'vi', 'id', 'uk', 'sv', 'da', 'nb', 'fi', 'th', 'cs',
  'ar', 'he',
]);

const REQUIRED_KEYS = Object.freeze([
  'handoff.title', 'handoff.continue', 'handoff.stop',
  'model-not-offered.title', 'model-not-offered.sentence1', 'model-not-offered.sentence2',
  'model-rerouted.title', 'model-rerouted.sentence1',
  'login-moved.title', 'login-moved.sentence1_limit', 'login-moved.sentence1_signed_out',
  'images-left-out.title', 'images-left-out.sentence1',
  'work-moved.title', 'work-moved.sentence1', 'work-moved.sentence2_renamed', 'work-moved.sentence3_environments',
  'extensions-off.title', 'extensions-off.sentence1',
]);

const PLACEHOLDER_EXPR = Object.freeze({
  product: 'p',
  wanted: 'n.wanted',
  ran: 'n.ran',
  from: 'n.from',
  to: 'n.to',
  renamed: 'renames(n.renamed)',
  environments: 'list(n.environments)',
  extension: 'n.extension',
});

const keyLiteral = locale => (/^[a-z]+$/.test(locale) ? locale : `'${locale}'`);
const singleQuoted = text => `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\r', '\\r').replaceAll('\n', '\\n')}'`;

/** Renders a `{placeholder}` template string into a JS backtick template literal. */
export function toTemplateLiteral(text, allowedPlaceholders) {
  const seen = new Set();
  const escaped = text.replaceAll('\\', '\\\\').replaceAll('`', '\\`').replaceAll('${', '\\${');
  const rendered = escaped.replace(/\{([a-z_]+)\}/g, (full, name) => {
    if (!allowedPlaceholders.includes(name) || !(name in PLACEHOLDER_EXPR)) {
      throw new Error(`unexpected placeholder ${full} (allowed: ${allowedPlaceholders.join(', ')})`);
    }
    seen.add(name);
    return `\${${PLACEHOLDER_EXPR[name]}}`;
  });
  for (const name of allowedPlaceholders) {
    if (!seen.has(name)) throw new Error(`missing required placeholder {${name}} in ${JSON.stringify(text)}`);
  }
  return `\`${rendered}\``;
}

/** Validates one flat 19-key daemon translation object. */
export function assertDaemonEntries(locale, data) {
  for (const key of REQUIRED_KEYS) {
    if (typeof data?.[key] !== 'string' || !data[key].trim()) {
      throw new Error(`${locale}: missing or empty key ${JSON.stringify(key)}`);
    }
  }
}

/** Builds formatted source lines for HANDOFF_LABELS and each of the 6 NOTICE_WORDS tables. */
export function formatDaemonEntries(locale, data) {
  assertDaemonEntries(locale, data);
  const k = keyLiteral(locale);
  return {
    HANDOFF_LABELS: `  ${k}: {title: ${singleQuoted(data['handoff.title'])}, continue: ${singleQuoted(data['handoff.continue'])}, stop: ${singleQuoted(data['handoff.stop'])}},`,
    MODEL_WORDS: `  ${k}: [${singleQuoted(data['model-not-offered.title'])}, (p, n) => ${toTemplateLiteral(data['model-not-offered.sentence1'], ['product', 'wanted'])}, (p, n) => n.ran && ${toTemplateLiteral(data['model-not-offered.sentence2'], ['ran'])}],`,
    REROUTED_WORDS: `  ${k}: [${singleQuoted(data['model-rerouted.title'])}, (p, n) => ${toTemplateLiteral(data['model-rerouted.sentence1'], ['product', 'wanted', 'ran'])}],`,
    LOGIN_WORDS: `  ${k}: [${singleQuoted(data['login-moved.title'])}, (p, n) => n.reason === 'limit' ? ${toTemplateLiteral(data['login-moved.sentence1_limit'], ['product', 'from', 'to'])} : ${toTemplateLiteral(data['login-moved.sentence1_signed_out'], ['product', 'from', 'to'])}],`,
    IMAGES_WORDS: `  ${k}: [${singleQuoted(data['images-left-out.title'])}, p => ${toTemplateLiteral(data['images-left-out.sentence1'], ['product'])}],`,
    WORK_MOVED_WORDS: [
      `  ${k}: [${singleQuoted(data['work-moved.title'])}, p => ${toTemplateLiteral(data['work-moved.sentence1'], ['product'])},`,
      `    (p, n) => n.renamed?.length ? ${toTemplateLiteral(data['work-moved.sentence2_renamed'], ['renamed'])} : '',`,
      `    (p, n) => n.environments?.length ? ${toTemplateLiteral(data['work-moved.sentence3_environments'], ['environments'])} : ''],`,
    ].join('\n'),
    EXTENSIONS_WORDS: `  ${k}: [${singleQuoted(data['extensions-off.title'])}, (p, n) => ${toTemplateLiteral(data['extensions-off.sentence1'], ['product', 'extension'])}],`,
  };
}

/** Inserts or replaces a locale entry inside a named `const NAME = ... { ... };` block. */
export function upsertTableEntry(source, tableName, locale, entryText) {
  const startRe = new RegExp(`(?:export\\s+)?const\\s+${tableName}\\b[^=]*=\\s*(?:Object\\.freeze\\()?\\{`);
  const startMatch = startRe.exec(source);
  if (!startMatch) throw new Error(`could not locate table ${tableName}`);
  const bodyStart = startMatch.index + startMatch[0].length;
  const closeToken = startMatch[0].includes('Object.freeze(') ? '\n});' : '\n};';
  const bodyEnd = source.indexOf(closeToken, bodyStart);
  if (bodyEnd < 0) throw new Error(`could not locate end of table ${tableName}`);

  const body = source.slice(bodyStart, bodyEnd);
  const k = keyLiteral(locale).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const existingRe = new RegExp(`\\n  ${k}:[\\s\\S]*?(?=\\n  (?:'?[a-z]{2}(?:-[A-Za-z0-9]+)?'?:)|$)`);
  const nextBody = existingRe.test(body)
    ? body.replace(existingRe, `\n${entryText}`)
    : `${body}\n${entryText}`;
  return source.slice(0, bodyStart) + nextBody + source.slice(bodyEnd);
}

/** Applies a map of `{locale: daemonEntries}` onto `handoff.ts` and `rpc.mjs` text. */
export function applyDaemonTranslations(handoffSource, rpcSource, byLocale) {
  let nextHandoff = handoffSource;
  let nextRpc = rpcSource;
  for (const [locale, data] of Object.entries(byLocale)) {
    const formatted = formatDaemonEntries(locale, data);
    nextHandoff = upsertTableEntry(nextHandoff, 'HANDOFF_LABELS', locale, formatted.HANDOFF_LABELS);
    for (const table of ['MODEL_WORDS', 'REROUTED_WORDS', 'LOGIN_WORDS', 'IMAGES_WORDS', 'WORK_MOVED_WORDS', 'EXTENSIONS_WORDS']) {
      nextRpc = upsertTableEntry(nextRpc, table, locale, formatted[table]);
    }
  }
  return {handoff: nextHandoff, rpc: nextRpc};
}

function cli(argv) {
  const write = argv.includes('--write');
  const dirIdx = argv.indexOf('--dir');
  const dir = dirIdx >= 0 ? path.resolve(argv[dirIdx + 1]) : DEFAULT_TR_DIR;
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dir') { i++; continue; }
    if (!argv[i].startsWith('--')) positional.push(argv[i]);
  }
  const locales = positional.length
    ? positional
    : DAEMON_TARGET_LOCALES.filter(loc => existsSync(path.join(dir, `daemon-${loc}.json`)));
  if (!locales.length) {
    const found = existsSync(dir) ? readdirSync(dir).filter(f => f.startsWith('daemon-')) : [];
    console.log(`no daemon-<locale>.json files found in ${dir} (found: ${found.length})`);
    return 0;
  }
  const byLocale = {};
  for (const locale of locales) {
    const file = path.join(dir, `daemon-${locale}.json`);
    byLocale[locale] = JSON.parse(readFileSync(file, 'utf8'));
  }
  const {handoff, rpc} = applyDaemonTranslations(readFileSync(HANDOFF_PATH, 'utf8'), readFileSync(RPC_PATH, 'utf8'), byLocale);
  if (write) {
    writeFileSync(HANDOFF_PATH, handoff);
    writeFileSync(RPC_PATH, rpc);
  }
  console.log(`${write ? 'merged' : 'dry-run ok'}: ${locales.length} daemon locale(s) (${locales.join(', ')})`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(cli(process.argv.slice(2)));
}
