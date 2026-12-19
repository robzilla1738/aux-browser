import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {checkDist, dynamicClosureOf, findStaticCycles, pageFiles, pageProblems, REQUIRED, sheetFiles} from './check-dist.mjs';

const SOURCE = path.join(import.meta.dirname, '../src');

function dist(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'aux-dist-'));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), {recursive: true});
    writeFileSync(path.join(root, file), text);
  }
  return root;
}

const PAGE = '<script type="module" crossorigin src="./aux/page-abc.js"></script><link rel="stylesheet" href="./aux/page-abc.css">';

test('a page names its files and a clean dist is recorded', () => {
  assert.deepEqual(pageFiles(PAGE), ['aux/page-abc.js', 'aux/page-abc.css']);
  const record = checkDist(dist({'aux-page.html': PAGE, 'aux/page-abc.js': '', 'aux/page-abc.css': ''}));
  assert.deepEqual(record.pages, {'aux-page.html': ['aux/page-abc.js', 'aux/page-abc.css']});
  assert.deepEqual(Object.keys(record.sha256), ['aux-page.html', 'aux/page-abc.css', 'aux/page-abc.js']);
});

test("a build without main.html's route table fails", () => {
  const files = {'aux-page.html': PAGE, 'aux/page-abc.js': '', 'aux/page-abc.css': ''};
  assert.throws(() => checkDist(dist(files), {}, REQUIRED), /aux\/routes\.json is missing/);
  assert.doesNotThrow(() => checkDist(dist({...files, 'aux/routes.json': '{}'}), {}, REQUIRED));
});

test('a page is measured by the script it loads before first paint and held to its budget', () => {
  const files = {'aux-page.html': PAGE, 'aux/page-abc.js': 'x'.repeat(300), 'aux/page-abc.css': 'y'.repeat(900), 'aux/later-abc.js': 'z'.repeat(5000)};
  assert.deepEqual(checkDist(dist(files), {'aux-page.html': 300}).scriptBytes, {'aux-page.html': 300});
  assert.throws(() => checkDist(dist(files), {'aux-page.html': 299}), /300 bytes of script before first paint, over its budget of 299/);
});

test('a stylesheet must find every file it names, such as its fonts', () => {
  const css = "@font-face{src:url(./geist-abc.woff2) format('woff2')}.a{background:url(data:image/png;base64,AA)}.b{mask:url('../aux/glyph.svg')}";
  assert.deepEqual(sheetFiles('aux/page-abc.css', css), ['aux/geist-abc.woff2', 'aux/glyph.svg']);
  const files = {'aux-page.html': PAGE, 'aux/page-abc.js': '', 'aux/page-abc.css': css, 'aux/glyph.svg': ''};
  assert.throws(() => checkDist(dist(files)), /aux\/page-abc\.css: aux\/geist-abc\.woff2 is missing/);
  assert.doesNotThrow(() => checkDist(dist({...files, 'aux/geist-abc.woff2': ''})));
});

test('inline script, inline handlers and remote URLs are refused', () => {
  assert.equal(pageProblems('<script>x()</script>').length, 1);
  // A sandbox page has its own policy, which allows its inline script; a remote reference is still refused.
  assert.deepEqual([pageProblems('<script>x()</script>', true).length, pageProblems('<script src="https://cdn.example/x.js"></script>', true).length], [0, 1]);
  assert.equal(pageProblems('<body onload="x()">').length, 1);
  assert.equal(pageProblems('<script src="https://cdn.example/x.js"></script>').length, 1);
  assert.deepEqual(pageProblems(PAGE), []);
});

test('names that could collide with the extension\'s own files are refused', () => {
  assert.throws(() => checkDist(dist({'index.html': ''})), /only aux-<name>\.html/);
  assert.throws(() => checkDist(dist({'aux-page.html': '', 'assets/x.js': ''})), /not under aux\//);
  assert.throws(() => checkDist(dist({'aux-page.html': '', 'auxiliary/x.js': ''})), /not under aux\//);
  assert.throws(() => checkDist(dist({'aux-page.html': PAGE})), /is missing/);
});

const TINT = ['--background', '--web-content-background', '--sidebar', '--card', '--popover', '--muted', '--secondary', '--accent', '--border', '--input', '--brand', '--brand-content', '--surface-primary', '--surface-secondary', '--surface-tertiary'];
/** Set inline on a highlighted code token by Streamdown (its light colour) and Shiki (the dark theme's). */
const LIBRARY = ['--sdm-c', '--shiki-dark'];

test('every token a stylesheet uses is defined in tokens.css, or is one of the page tint’s, which the browser defines', () => {
  const sheets = readdirSync(SOURCE, {recursive: true}).filter(file => file.endsWith('.css')).map(file => readFileSync(path.join(SOURCE, file), 'utf8'));
  const defined = new Set([...TINT, ...LIBRARY, ...sheets.flatMap(sheet => [...sheet.matchAll(/(--aux-[a-z0-9-]+)\s*:/g)].map(([, name]) => name))]);
  const used = new Set(sheets.flatMap(sheet => [...sheet.matchAll(/var\((--[a-z0-9-]+)/g)].map(([, name]) => name)));
  assert.deepEqual([...used].filter(name => !defined.has(name)), []);
});

test('the dot operator of a tab title has a light face of its own, after Geist and before the system font', () => {
  const tokens = readFileSync(path.join(SOURCE, 'tokens/tokens.css'), 'utf8');
  const face = /@font-face\s*\{[^}]*'Aux Operators'[^}]*\}/.exec(tokens)?.[0] ?? '';
  assert.match(face, /src:\s*local\('Apple Symbols'\)/);
  assert.match(face, /unicode-range:\s*U\+22C5;/);
  assert.match(face, /font-weight:\s*100 900;/);
  assert.match(tokens, /--aux-font:\s*'Geist',\s*'Aux Operators',\s*system-ui/);
});

test('static JS import cycles in dist/aux/*.js are refused', () => {
  const root = dist({
    'aux-page.html': '<script type="module" src="./aux/a.js"></script>',
    'aux/a.js': 'import "./b.js";',
    'aux/b.js': 'import "./a.js";',
  });
  assert.equal(findStaticCycles(root, ['aux/a.js', 'aux/b.js']).length, 1);
  assert.throws(() => checkDist(root), /static JS import cycle/);
});

test('dynamic-import closures enforce JS and preloaded CSS budgets', () => {
  const entry = 'const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["./page-1.js","./shared-chat.css"])))=>i.map(i=>d[i]);const go=()=>p(()=>import(`./page-1.js`),__vite__mapDeps([0,1]));';
  const root = dist({
    'aux-newtab.html': '<script type="module" src="./aux/aux-newtab-1.js"></script>',
    'aux/aux-newtab-1.js': entry,
    'aux/page-1.js': 'import "./dep.js";' + 'a'.repeat(100),
    'aux/dep.js': 'b'.repeat(200),
    'aux/shared-chat.css': 'c'.repeat(150),
  });
  const closure = dynamicClosureOf(root, ['aux/aux-newtab-1.js'], 'page-');
  assert.deepEqual(closure, {target: 'page-1.js', jsCount: 2, jsBytes: 318, cssFiles: ['shared-chat.css'], cssBytes: 150});
  assert.doesNotThrow(() => checkDist(root, {}, [], [{page: 'aux-newtab.html', prefix: 'page-', jsBytes: 318, cssBytes: 150}]));
  assert.throws(() => checkDist(root, {}, [], [{page: 'aux-newtab.html', prefix: 'page-', jsBytes: 300, cssBytes: 150}]), /loads 318 bytes of JS, over its budget of 300/);
  assert.throws(() => checkDist(root, {}, [], [{page: 'aux-newtab.html', prefix: 'page-', jsBytes: 400, cssBytes: 100}]), /loads 150 bytes of CSS \(shared-chat\.css\), over its budget of 100/);
});
