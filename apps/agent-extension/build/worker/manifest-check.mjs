#!/usr/bin/env node
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

/** Chromium's message name rule (extensions/common/message_bundle.cc): letters, digits, `_` and `@`. */
export const MESSAGE_NAME = /^[A-Za-z0-9_@]+$/;
const PLACEHOLDER = /\$([A-Za-z0-9_@]+)\$/g;
const MSG = /__MSG_([A-Za-z0-9_@]+)__/g;

// net/base/filename_util_icu.cc IsSafePortablePathComponent, with base::i18n::IsFilenameLegal's sets
// (base/i18n/file_util_icu.cc), base::IsReservedNameOnWindows (base/files/file_util.cc) and
// IsShellIntegratedExtension (net/base/filename_util_internal.cc). SanitizeGeneratedFileName's changes (trailing
// dots and spaces, leading dots, separators) are all refused by the first two sets already. The Windows-only
// short-name (8.3 with `~`) rule is left out: Aux runs on macOS.
const ILLEGAL_ANYWHERE = /["*/:<>?\\|]|\p{Cc}|\p{Cf}|\p{Noncharacter_Code_Point}/u;
const ILLEGAL_AT_ENDS = /^[\p{White_Space}.~]|[\p{White_Space}.~]$/u;
const DEVICES = new Set(['con', 'prn', 'aux', 'nul', ...[1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap(n => [`com${n}`, `lpt${n}`]), 'clock$']);
const MAGIC_NAMES = new Set(['desktop.ini', 'thumbs.db', 'conin$', 'conout$']);
const SHELL_EXTENSIONS = new Set(['local', 'lnk', 'scf', 'url']);

/** A Windows device or shell name: case-insensitive, trailing dots and spaces ignored, with or without an extension. */
export function isReservedName(name) {
  const trimmed = name.toLowerCase().replace(/[ .]+$/, '');
  return DEVICES.has(trimmed) || DEVICES.has(trimmed.split('.')[0]) || MAGIC_NAMES.has(trimmed);
}

/** One folder or file name Chromium accepts in an extension's resource path. */
export function isSafePortablePathComponent(name) {
  const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
  return (
    name !== '' &&
    name.isWellFormed() &&
    !ILLEGAL_ANYWHERE.test(name) &&
    !ILLEGAL_AT_ENDS.test(name) &&
    !SHELL_EXTENSIONS.has(extension) &&
    !(extension.startsWith('{') && extension.endsWith('}')) &&
    !isReservedName(name)
  );
}

/** Why Chromium refuses a declared resource path (extension.cc ContainsReservedCharacters), or undefined. A leading
 * `/` is dropped as `GetResource` drops it; `.`, `..` and empty components are refused by the component rule. */
export function unsafePathReason(file) {
  if (typeof file !== 'string') return 'is not a string';
  if (file.includes('\\')) return 'has a backslash';
  const bad = file.replace(/^\//, '').split('/').filter(component => !isSafePortablePathComponent(component));
  return bad.length ? `has ${bad.map(component => JSON.stringify(component)).join(', ')}, a name Chromium refuses in a resource path${bad.some(isReservedName) ? ' (a Windows device name)' : ''}` : undefined;
}

/** Every resource path the manifest declares, with where it is declared. Patterns with `*` are matched, not loaded. */
export function declaredPaths(manifest) {
  const found = [];
  const add = (where, value) => {
    if (typeof value === 'string') found.push([where, value]);
    else if (value && typeof value === 'object' && !Array.isArray(value)) for (const [key, inner] of Object.entries(value)) add(`${where}.${key}`, inner);
  };
  const each = (where, list) => (Array.isArray(list) ? list : []).forEach((value, index) => add(`${where}[${index}]`, value));
  add('background.service_worker', manifest.background?.service_worker);
  add('background.page', manifest.background?.page);
  each('background.scripts', manifest.background?.scripts);
  (manifest.content_scripts ?? []).forEach((script, index) => {
    each(`content_scripts[${index}].js`, script.js);
    each(`content_scripts[${index}].css`, script.css);
  });
  add('icons', manifest.icons);
  for (const key of ['action', 'browser_action', 'page_action']) {
    add(`${key}.default_icon`, manifest[key]?.default_icon);
    add(`${key}.default_popup`, manifest[key]?.default_popup);
  }
  add('side_panel.default_path', manifest.side_panel?.default_path);
  add('chrome_url_overrides', manifest.chrome_url_overrides);
  add('options_page', manifest.options_page);
  add('options_ui.page', manifest.options_ui?.page);
  add('devtools_page', manifest.devtools_page);
  each('sandbox.pages', manifest.sandbox?.pages);
  (manifest.declarative_net_request?.rule_resources ?? []).forEach((rule, index) => add(`declarative_net_request.rule_resources[${index}].path`, rule?.path));
  (manifest.web_accessible_resources ?? []).forEach((entry, index) => each(`web_accessible_resources[${index}].resources`, (entry?.resources ?? []).filter(resource => typeof resource !== 'string' || !resource.includes('*'))));
  return found;
}

const read = (file, problems) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (failure) {
    problems.push(`${path.basename(path.dirname(file))}/${path.basename(file)}: not JSON (${failure.message.split('\n')[0]})`);
    return undefined;
  }
};

/** One locale's messages: the name rule, Chromium's case-insensitive uniqueness, the shape, and placeholders. */
export function messageProblems(locale, messages) {
  const problems = [];
  if (typeof messages !== 'object' || messages === null || Array.isArray(messages)) return [`${locale}: messages.json is not an object`];
  const seen = new Map();
  for (const [name, entry] of Object.entries(messages)) {
    if (!MESSAGE_NAME.test(name)) problems.push(`${locale}: message name ${JSON.stringify(name)} has a character Chromium refuses (only letters, digits, _ and @)`);
    const folded = name.toLowerCase();
    if (seen.has(folded)) problems.push(`${locale}: ${JSON.stringify(name)} and ${JSON.stringify(seen.get(folded))} are the same name to Chromium (names are case-insensitive)`);
    seen.set(folded, name);
    if (typeof entry?.message !== 'string') {
      problems.push(`${locale}: ${JSON.stringify(name)} has no string "message"`);
      continue;
    }
    for (const [, placeholder] of entry.message.matchAll(PLACEHOLDER)) {
      const defined = Object.keys(entry.placeholders ?? {}).map(key => key.toLowerCase());
      if (!defined.includes(placeholder.toLowerCase())) problems.push(`${locale}: ${JSON.stringify(name)} uses $${placeholder}$ with no such placeholder`);
    }
  }
  return problems;
}

/** Every path the manifest declares is one Chromium accepts; the files it needs at load (the worker, content
 * scripts, the default locale) are there. */
export function checkExtension(dist) {
  const problems = [];
  const manifest = read(path.join(dist, 'manifest.json'), problems);
  if (!manifest) return problems;
  for (const [where, file] of declaredPaths(manifest)) {
    const reason = unsafePathReason(file);
    if (reason) problems.push(`${where} ${JSON.stringify(file)} ${reason}`);
  }
  const exists = file => existsSync(path.join(dist, file)) && statSync(path.join(dist, file)).isFile();
  const worker = manifest.background?.service_worker;
  if (worker !== undefined && (typeof worker !== 'string' || !exists(worker))) problems.push(`background.service_worker ${JSON.stringify(worker)} is not a file in the folder`);
  for (const [index, script] of (manifest.content_scripts ?? []).entries())
    for (const file of [...(script.js ?? []), ...(script.css ?? [])]) if (!exists(file)) problems.push(`content_scripts[${index}] names ${JSON.stringify(file)}, which is not in the folder`);
  const locales = path.join(dist, '_locales');
  const names = existsSync(locales) ? readdirSync(locales).filter(locale => existsSync(path.join(locales, locale, 'messages.json'))) : [];
  if (manifest.default_locale && !names.includes(manifest.default_locale)) problems.push(`default_locale ${JSON.stringify(manifest.default_locale)} has no _locales/${manifest.default_locale}/messages.json`);
  if (!manifest.default_locale && names.length) problems.push('_locales exists but manifest.json has no default_locale');
  const bundles = {};
  for (const locale of names) {
    const messages = read(path.join(locales, locale, 'messages.json'), problems);
    if (messages === undefined) continue;
    bundles[locale] = messages;
    problems.push(...messageProblems(locale, messages));
  }
  // A __MSG_x__ in the manifest must be in the default locale, or the extension does not load.
  const fallback = bundles[manifest.default_locale] ?? {};
  const known = new Set(Object.keys(fallback).map(name => name.toLowerCase()));
  for (const [, name] of JSON.stringify(manifest).matchAll(MSG)) if (!known.has(name.toLowerCase())) problems.push(`manifest.json uses __MSG_${name}__, which the default locale lacks`);
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problems = checkExtension(process.argv[2]);
  for (const problem of problems) console.log(`problem: ${problem}`);
  console.log(problems.length ? `${problems.length} problem(s): Chromium would refuse this folder` : 'ok: Chromium would load this folder');
  process.exitCode = problems.length ? 1 : 0;
}
