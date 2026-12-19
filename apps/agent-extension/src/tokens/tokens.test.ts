import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

const css = readFileSync(new URL('./tokens.css', import.meta.url), 'utf8');
const declared = (token: string) => new RegExp(`^\\s*${token}:\\s*(.+);$`, 'm').exec(css)?.[1];

/** Aux's token, and the tint's property it reads first. */
const FROM_TINT: [string, string][] = [
  ['--aux-page', '--background'],
  ['--aux-popover', '--popover'],
  ['--aux-muted', '--muted'],
  ['--aux-secondary', '--secondary'],
  ['--aux-accent', '--accent'],
  ['--aux-border', '--border'],
  ['--aux-border-input', '--input'],
  ['--aux-brand', '--brand'],
  ['--aux-brand-content', '--brand-content'],
  ['--aux-surface-1', '--surface-primary'],
  ['--aux-sidebar', '--sidebar'],
  ['--aux-surface-2', '--surface-secondary'],
  ['--aux-surface-3', '--surface-tertiary'],
];
const TINT_NAMES = ['--background', '--web-content-background', '--sidebar', '--card', '--popover', '--muted', '--secondary', '--accent', '--border', '--input', '--brand', '--brand-content', '--surface-primary', '--surface-secondary', '--surface-tertiary'];

test('each token takes the tint’s property first and keeps its own value as the fallback', () => {
  for (const [token, tint] of FROM_TINT) assert.match(declared(token) ?? '', new RegExp(`^var\\(${tint}, .+\\)$`), `${token} does not read ${tint} first`);
});

test('a card takes the tint’s --card where it sets no --surface-primary (a themed dark window)', () => {
  assert.match(declared('--aux-surface-1') ?? '', /^var\(--surface-primary, var\(--card, .+\)\)$/);
});

test('the tint’s classes set the scheme, and the page’s own data-aux-scheme comes after them so it wins', () => {
  const at = (selector: string) => css.indexOf(`${selector} {\n  color-scheme:`);
  assert.ok(at(':root.dark') > 0 && at(':root.light') > 0);
  assert.ok(at(":root[data-aux-scheme='light']") > Math.max(at(':root.dark'), at(':root.light')));
});

test('the window’s material sets the glass: 80 or 96% opaque, 72% Frosted and 56% Transparent with a 28 px blur', () => {
  const rule = (selector: string) => new RegExp(`${selector.replace(/[()[\]]/g, '\\$&')} \\{([^}]+)\\}`).exec(css)?.[1] ?? '';
  assert.match(rule(":root[data-aux-glass='glass']"), /popover\) 72%[\s\S]+blur\(28px\) saturate\(1\.5\)/);
  assert.match(rule(":root[data-aux-glass='frosted']"), /popover\) 56%[\s\S]+blur\(28px\) saturate\(1\.5\)/);
  const glass = rule(":root:is([data-aux-style='glass'], [data-aux-style='glass-capsule'])");
  const capsule = rule(":root:is([data-aux-style='standard-capsule'], [data-aux-style='glass-capsule'])");
  assert.match(glass, /popover\) 96%/);
  assert.match(capsule, /--aux-radius-2xl: 24px/);
  assert.doesNotMatch(capsule, /--aux-glass-fill/);
  assert.match(css, /--aux-glass-fill: color-mix\(in oklab, var\(--aux-popover\) 80%, transparent\);\s*--aux-glass-blur: blur\(8px\);/);
});

test('a popup is the pane: the Space’s shade over a blur, one edge, corner and shadow, solid when asked', () => {
  const pane = /:where\((\.kit-menu[^)]+)\) \{([^}]+)\}/.exec(css);
  for (const popup of ['.kit-menu', '.kit-toast', '.composer-suggestions', '.nt-list', '.settings-search__results']) assert.ok(pane?.[1]!.split(', ').includes(popup), `${popup} is not a pane`);
  assert.match(pane?.[2] ?? '', /border: 1px solid var\(--aux-pane-edge\);\s+border-radius: calc\(var\(--aux-pane-radius\) \* var\(--aux-corner-extent\)\);\s+background: var\(--aux-pane-background\);[\s\S]+backdrop-filter: var\(--aux-pane-blur\);/);
  assert.equal(declared('--aux-pane-veil'), 'light-dark(color-mix(in oklab, var(--aux-page) 28%, transparent), color-mix(in oklab, var(--aux-page) 84%, transparent))');
  assert.match(css, /--aux-pane-blur: blur\(24px\) saturate\(1\.5\);/);
  assert.match(css, /@media \(prefers-reduced-transparency: reduce\), \(prefers-contrast: more\) \{\s+:root \{\s+--aux-pane-background: rgb\(from var\(--aux-popover\) r g b \/ 1\);\s+--aux-pane-blur: none;/);
  assert.match(pane?.[2] ?? '', /box-shadow: var\(--aux-pane-shadow\);/);
});

test('menus and select lists use the solid pane to keep text from showing through across layers', () => {
  const kit = readFileSync(new URL('../kit/kit.css', import.meta.url), 'utf8');
  const surface = readFileSync(new URL('../kit/menu-surface.css', import.meta.url), 'utf8');
  assert.match(kit, /@import "\.\/menu-surface\.css";/);
  const menu = /\.kit-menu \{([^}]+)\}/.exec(surface)?.[1] ?? '';
  const picker = /\.kit-select::picker\(select\) \{([^}]+background:[^}]+)\}/.exec(kit)?.[1] ?? '';
  assert.match(declared('--aux-pane-background-solid') ?? '', /var\(--aux-pane-lift\).*var\(--aux-pane-veil\).*rgb\(from var\(--aux-popover\) r g b \/ 1\)$/);
  for (const list of [menu, picker]) assert.match(list, /background: var\(--aux-pane-background-solid\);/);
  // A menu inherits the shared pane's outline and shadow. The native picker's pseudo-element repeats them.
  assert.match(menu, /backdrop-filter: none;/);
  const anchored = /\.kit-menu:is\(\[data-trigger-edge\], \.kit-menu--side\) \{([^}]+)\}/.exec(surface)?.[1] ?? '';
  assert.match(anchored, /background: var\(--aux-pane-background\);/);
  assert.match(anchored, /backdrop-filter: var\(--aux-pane-blur\);/);
  assert.doesNotMatch(menu, /border:|border-radius:|box-shadow:/);
  assert.doesNotMatch(picker, /backdrop-filter:/);
  assert.match(picker, /border: 1px solid var\(--aux-pane-edge\);\s+border-radius: calc\(var\(--aux-pane-radius\) \* var\(--aux-corner-extent\)\);/);
  assert.match(picker, /box-shadow: var\(--aux-pane-shadow\);/);
});

test('setup, a day page whatever the Mac says, sets every token the tint feeds, so none follows a dark window', () => {
  const setup = readFileSync(new URL('../setup/setup.css', import.meta.url), 'utf8');
  const lock = /:root:root:has\(\.setup\) \{([^}]+)\}/.exec(setup)?.[1] ?? '';
  const fed = [...FROM_TINT.map(([token]) => token), '--aux-web-content'];
  assert.deepEqual(fed.filter(token => !new RegExp(`^\\s*${token}:`, 'm').test(lock)), []);
});

test('no Aux stylesheet defines one of the tint’s names', () => {
  const root = path.join(import.meta.dirname, '..');
  const sheets = readdirSync(root, {recursive: true, encoding: 'utf8'}).filter(file => file.endsWith('.css'));
  const defining = sheets.flatMap(file => TINT_NAMES.filter(name => new RegExp(`^\\s*${name}:`, 'm').test(readFileSync(path.join(root, file), 'utf8'))).map(name => `${file} ${name}`));
  assert.deepEqual(defining, []);
});

test('every corner on Aux’s pages is continuous: a radius runs --aux-corner-extent, a pill or a circle is round', () => {
  const root = path.join(import.meta.dirname, '..');
  const sheets = readdirSync(root, {recursive: true, encoding: 'utf8'}).filter(file => file.endsWith('.css') && !file.startsWith('content'));
  const loose = sheets.flatMap(file => {
    const text = readFileSync(path.join(root, file), 'utf8');
    return [...text.matchAll(/^\s*(border(?:-[a-z]+)*-radius):\s*([^;{}]+);/gm)]
      .filter(({index, 2: value}) => {
        const block = text.slice(text.lastIndexOf('{', index), text.indexOf('}', index));
        return !(/^(0|0px|inherit|initial|unset)$/.test(value!) || value!.includes('/') || value!.includes('var(--aux-corner-extent)') || block.includes('corner-shape'));
      })
      .map(([line]) => `${file}: ${line.trim()}`);
  });
  assert.deepEqual(loose, []);
  assert.match(css, /:where\(\*\),\s+::before,\s+::after \{\s+corner-shape: var\(--aux-corner-shape\);/);
  // A select's list is a pseudo-element the universal rule does not reach; its rows sit in it, corners nested.
  assert.match(css, /^::picker\(select\) \{\s+corner-shape: var\(--aux-corner-shape\);/m);
});

test('the New Tab and Chats search fields share the tinted field surface, blur, and glass-sheen focus shadow', () => {
  const firstFrame = readFileSync(new URL('../newtab/first-frame.css', import.meta.url), 'utf8');
  const newtab = readFileSync(new URL('../newtab/newtab.css', import.meta.url), 'utf8');
  assert.equal(declared('--aux-field-ground'), 'var(--aux-web-content)');
  assert.match(declared('--aux-web-content') ?? '', /^var\(--web-content-background, /);
  assert.match(declared('--aux-card-wash') ?? '', /^light-dark\(var\(--aux-surface-1\), rgb\(255 255 255 \/ 10%\)\)$/);
  assert.match(declared('--aux-field-shadow-focus') ?? '', /^var\(--aux-glass-sheen\), 0 0 0 1px var\(--aux-border-surface\), var\(--aux-shadow-md\)$/);
  assert.match(css, /:where\(\.nt-card, \.composer-card\) \{[^}]*background: linear-gradient\(var\(--aux-card-wash\), var\(--aux-card-wash\)\), var\(--aux-field-ground\);[^}]*box-shadow: var\(--aux-field-shadow\);[^}]*backdrop-filter: var\(--aux-field-blur\);/);
  assert.match(firstFrame, /\.nt-card:focus-within,\s*\.nt-card\[data-initializing\] \{\s*box-shadow: var\(--aux-field-shadow-focus\);/);
  assert.match(newtab, /\.nt-chats__search \{[^}]*background: linear-gradient\(var\(--aux-card-wash\), var\(--aux-card-wash\)\), var\(--aux-field-ground\);[^}]*box-shadow: var\(--aux-field-shadow\);[^}]*backdrop-filter: var\(--aux-field-blur\);/);
  assert.match(newtab, /\.nt-chats__search:focus-within \{\s*box-shadow: var\(--aux-field-shadow-focus\);/);
});
