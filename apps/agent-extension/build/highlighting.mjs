// The diff renderer (@pierre/diffs) asks shiki for every language and theme it has: 240 grammars and 75 themes, each
// its own chunk in the build. This plugin hands it the languages Aux carries (src/chat/code/languages.ts) and the two
// themes it draws with (Pierre's light and dark, and Shiki's GitHub pair for Markdown's code blocks), in place of `shiki`'s
// full bundle and `@pierre/theming/themes`.
// Every other import stays the packages' own, resolved from where @pierre/diffs would resolve it.
import path from 'node:path';
import {HIGHLIGHTED_LANGUAGES} from '../src/chat/code/languages.ts';

const SHIKI = '\0aux:shiki';
const THEMES = '\0aux:pierre-themes';
const WORKER_DIFFS = '\0aux:worker-diffs';
const WORKER_WASM = '\0aux:worker-shiki-wasm';
const WORKER_ONIGURUMA = '\0aux:worker-shiki-oniguruma';

function shikiModule(worker) {
  const languages = worker
    ? []
    : Object.entries(HIGHLIGHTED_LANGUAGES).map(([id, aliases]) => {
        const load = `() => import(${JSON.stringify(`shiki/langs/${id}.mjs`)})`;
        return [id, ...aliases].map(name => `${JSON.stringify(name)}: ${load}`).join(', ');
      });
  if (worker) {
    return `export * from 'shiki/core';
import {createBundledHighlighter, createSingletonShorthands, guessEmbeddedLanguages} from 'shiki/core';
import {createJavaScriptRegexEngine} from 'shiki/engine/javascript';
export {createJavaScriptRegexEngine};
export function createOnigurumaEngine() { throw new Error('shiki-wasm is not bundled in Aux workers'); }
export const bundledLanguages = {};
export const bundledThemes = {};
export const createHighlighter = createBundledHighlighter({langs: bundledLanguages, themes: bundledThemes, engine: () => createJavaScriptRegexEngine()});
export const {codeToHtml, codeToHast, codeToTokens, codeToTokensBase, codeToTokensWithThemes, getSingletonHighlighter, getLastGrammarState} = createSingletonShorthands(createHighlighter, {guessEmbeddedLanguages});
`;
  }
  return `export * from 'shiki/core';
import {createBundledHighlighter, createSingletonShorthands, guessEmbeddedLanguages} from 'shiki/core';
import {createOnigurumaEngine} from 'shiki/engine/oniguruma';
export {createJavaScriptRegexEngine} from 'shiki/engine/javascript';
export {createOnigurumaEngine};
export const bundledLanguages = {${languages.join(', ')}};
export const bundledThemes = {};
export const createHighlighter = createBundledHighlighter({langs: bundledLanguages, themes: bundledThemes, engine: () => createOnigurumaEngine(import('shiki/wasm'))});
export const {codeToHtml, codeToHast, codeToTokens, codeToTokensBase, codeToTokensWithThemes, getSingletonHighlighter, getLastGrammarState} = createSingletonShorthands(createHighlighter, {guessEmbeddedLanguages});
`;
}

/** Pierre's two themes through the theming package's own descriptors; workers receive pre-resolved themes from the page. */
function themesModule(themingDir, worker) {
  const module = name => JSON.stringify(path.join(themingDir, 'modules', name));
  if (worker) {
    return `import {createTheme} from ${module('createTheme.js')};
import {createThemeCollection} from ${module('createThemeCollection.js')};
export {createTheme};
export const pierreThemes = createThemeCollection({themes: []});
export const shikiThemes = createThemeCollection({themes: []});
`;
  }
  const theme = (name, colorScheme, displayName) =>
    `createTheme({name: '${name}', collection: 'pierre', colorScheme: '${colorScheme}', displayName: '${displayName}', load: () => import('@pierre/theme/${name}')})`;
  const shikiTheme = (name, colorScheme, displayName) =>
    `createTheme({name: '${name}', collection: 'shiki', colorScheme: '${colorScheme}', displayName: '${displayName}', load: () => import('shiki/themes/${name}.mjs')})`;
  return `import {createTheme} from ${module('createTheme.js')};
import {createThemeCollection} from ${module('createThemeCollection.js')};
export {createTheme};
export const pierreThemes = createThemeCollection({themes: [${theme('pierre-light', 'light', 'Pierre Light')}, ${theme('pierre-dark', 'dark', 'Pierre Dark')}]});
export const shikiThemes = createThemeCollection({themes: [${shikiTheme('github-light', 'light', 'GitHub Light')}, ${shikiTheme('github-dark', 'dark', 'GitHub Dark')}]});
`;
}

/** Minimal @pierre/diffs highlighter surface for markdown.worker.ts: avoids bundling diff rendering or grammar tables in the worker. */
function workerDiffsModule() {
  return `import {createHighlighterCore} from 'shiki/core';
import {createJavaScriptRegexEngine} from 'shiki/engine/javascript';
let highlighter;
const attachedThemes = new Set();
const attachedLanguages = new Set();
export function getSharedHighlighter() {
  return (highlighter ??= createHighlighterCore({themes: [], langs: [], engine: createJavaScriptRegexEngine()}));
}
export function attachResolvedThemes(themes, instance) {
  for (const theme of Array.isArray(themes) ? themes : [themes]) {
    if (!theme || typeof theme === 'string' || !theme.name || attachedThemes.has(theme.name)) continue;
    attachedThemes.add(theme.name);
    instance.loadThemeSync(theme);
  }
}
export function attachResolvedLanguages(languages, instance) {
  for (const lang of Array.isArray(languages) ? languages : [languages]) {
    if (!lang || !lang.name || attachedLanguages.has(lang.name)) continue;
    instance.loadLanguageSync(lang.data);
    instance.getLanguage(lang.name);
    attachedLanguages.add(lang.name);
  }
}
`;
}

export function highlighting({worker = false} = {}) {
  let anchors;
  return {
    name: 'aux-highlighting',
    enforce: 'pre',
    async buildStart() {
      const diffs = (await this.resolve('@pierre/diffs', path.join(import.meta.dirname, '..', 'package.json')))?.id;
      const theming = diffs && (await this.resolve('@pierre/theming/themes', diffs))?.id;
      if (!diffs || !theming) throw new Error('aux-highlighting: @pierre/diffs or @pierre/theming is not installed.');
      anchors = {diffs, theming};
    },
    async resolveId(source, importer) {
      if (worker && source === '@pierre/diffs/worker/worker.js') {
        const resolved = await this.resolve(source, importer, {skipSelf: true});
        return resolved ? {...resolved, moduleSideEffects: true} : null;
      }
      if (worker && source === '@pierre/diffs' && importer && path.basename(importer) === 'markdown.worker.ts') {
        return WORKER_DIFFS;
      }
      if (worker && source === 'shiki/wasm') return WORKER_WASM;
      if (worker && source === 'shiki/engine/oniguruma') return WORKER_ONIGURUMA;
      if (source === 'shiki') return SHIKI;
      if (source === '@pierre/theming/themes') return THEMES;
      if (importer === SHIKI || importer === WORKER_DIFFS) return this.resolve(source, anchors.diffs, {skipSelf: true});
      if (importer === THEMES) return path.isAbsolute(source) ? source : this.resolve(source, source.startsWith('shiki/') ? anchors.diffs : anchors.theming, {skipSelf: true});
      return null;
    },
    load(id) {
      if (id === SHIKI) return shikiModule(worker);
      if (id === THEMES) return themesModule(path.dirname(anchors.theming), worker);
      if (id === WORKER_DIFFS) return workerDiffsModule();
      if (id === WORKER_WASM) return `export default () => { throw new Error('shiki/wasm is not bundled in Aux workers'); };\n`;
      if (id === WORKER_ONIGURUMA) return `export function createOnigurumaEngine() { throw new Error('shiki-wasm is not bundled in Aux workers'); }\n`;
      return null;
    },
  };
}
