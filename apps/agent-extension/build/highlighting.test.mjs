// The diff renderer's highlighter (build/highlighting.mjs): the languages Aux carries highlight, any other file shows
// plain, the names agree with shiki's own, and Pierre gets its light and dark themes only.
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, before, test} from 'node:test';
import {highlighting} from './highlighting.mjs';
import {HIGHLIGHTED_LANGUAGES, diffLanguage} from '../src/chat/code/languages.ts';

let vite, shiki, diffs, langs, themes;
// The vite server and the libraries the tests read, loaded once before them: taking @pierre/diffs, shiki and its
// language list through vite is nearly all of this file's time (about a second idle, past the 10 s a test has on a
// loaded Mac). A hook with a timeout of its own is not counted against the first test's.
before(async () => {
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '..'), appType: 'custom', logLevel: 'error', plugins: [highlighting()],
    server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const load = id => vite.ssrLoadModule(id);
  const anchor = (await vite.pluginContainer.resolveId('@pierre/diffs', path.join(import.meta.dirname, '../package.json'))).id;
  [shiki, diffs, langs, themes] = await Promise.all([load('shiki'), load('@pierre/diffs'),
    vite.pluginContainer.resolveId('shiki/langs', anchor).then(({id}) => load(id)), load('@pierre/theming/themes')]);
}, {timeout: 120_000});
after(() => vite?.close());

test('a listed language highlights; one Aux does not carry is not there to load', async () => {
  const theme = shiki.createCssVariablesTheme();
  const highlighter = await shiki.createHighlighter({langs: ['python'], themes: [theme], engine: shiki.createJavaScriptRegexEngine()});
  // With no time limit on the line: shiki stops a line at 500 ms by default and leaves the rest plain, and the first line's
  // time includes compiling the grammar's patterns, which a loaded Mac took longer than that to do.
  const [line] = highlighter.codeToTokensBase('def answer(): return 42', {lang: 'py', theme: theme.name, tokenizeTimeLimit: 0});
  assert.ok(new Set(line.map(token => token.color)).size > 2, 'python is drawn in more than two colours');
  assert.equal(shiki.bundledLanguages.cobol, undefined);
  await assert.rejects(shiki.createHighlighter({langs: ['cobol'], themes: [], engine: shiki.createJavaScriptRegexEngine()}));
});

test("a file's diff language: its own when carried, plain text otherwise", async () => {
  const of = name => diffLanguage(diffs.getFiletypeFromFileName(name));
  assert.deepEqual(['main.py', 'run.sh', 'app.tsx', 'BUILD.gn', 'deck.cob', 'notes.txt'].map(of), ['python', 'zsh', 'tsx', 'text', 'text', 'text']);
});

test("each language and its other names are shiki's own", async () => {
  const known = new Map(langs.bundledLanguagesInfo.map(info => [info.id, info.aliases ?? []]));
  for (const [id, aliases] of Object.entries(HIGHLIGHTED_LANGUAGES)) assert.deepEqual(aliases, known.get(id), id);
});

test("Pierre's themes are its light and dark, Shiki's are GitHub's pair for Markdown's code, and they load", async () => {
  const {pierreThemes, shikiThemes} = themes;
  assert.deepEqual(pierreThemes.getThemes().map(theme => theme.name), ['pierre-light', 'pierre-dark']);
  assert.deepEqual(shikiThemes.getThemes().map(theme => theme.name), ['github-light', 'github-dark']);
  assert.equal((await pierreThemes.getThemes()[1].load()).name, 'pierre-dark');
  assert.equal((await shikiThemes.getThemes()[1].load()).name, 'github-dark');
});

test('worker mode keeps worker bundles grammar-free, preserves pierre worker sideEffects, and highlights pre-resolved assets', async () => {
  const {createServer} = await import('vite');
  const root = path.join(import.meta.dirname, '..');
  const workerVite = await createServer({configFile: false, root, appType: 'custom', logLevel: 'error', plugins: [highlighting({worker: true})],
    server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  try {
    const [workerShiki, workerThemes, pierreEntry] = await Promise.all([
      workerVite.ssrLoadModule('shiki'),
      workerVite.ssrLoadModule('@pierre/theming/themes'),
      workerVite.pluginContainer.resolveId('@pierre/diffs/worker/worker.js', path.join(root, 'src/chat/code/pierre-worker-entry.ts')),
    ]);
    assert.deepEqual(Object.keys(workerShiki.bundledLanguages), []);
    assert.deepEqual(workerThemes.pierreThemes.getThemes(), []);
    assert.deepEqual(workerThemes.shikiThemes.getThemes(), []);
    assert.equal(pierreEntry?.moduleSideEffects, true);

    const workerDiffsId = await workerVite.pluginContainer.resolveId('@pierre/diffs', path.join(root, 'src/chat/view/markdown.worker.ts'));
    const workerDiffs = await workerVite.ssrLoadModule(workerDiffsId.id);
    const [tLight, tDark, pyLang] = await Promise.all([
      diffs.resolveTheme('github-light'),
      diffs.resolveTheme('github-dark'),
      diffs.resolveLanguage('python'),
    ]);
    const hl = await workerDiffs.getSharedHighlighter();
    workerDiffs.attachResolvedThemes([tLight, tDark], hl);
    workerDiffs.attachResolvedLanguages([pyLang], hl);
    const out = hl.codeToTokens('def answer(): return 42', {lang: 'python', themes: {light: 'github-light', dark: 'github-dark'}});
    assert.ok(out.tokens[0].some(token => token.htmlStyle?.color && token.htmlStyle?.['--shiki-dark']));
  } finally {
    await workerVite.close();
  }
});
