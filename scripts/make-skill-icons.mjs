#!/usr/bin/env node
// Draws every built-in skill's icon as one Aux tile: a pearl squircle with one ink glyph. Brand skills take the
// brand's plain mark from Simple Icons (CC0) and the rest a Lucide glyph (ISC), both from the versions the Agent
// extension locks (apps/agent-extension/pnpm-lock.yaml); Slack takes the mark the extension draws itself. The file
// names and formats are the ones the skills' front matter names (vendor/aux-skills/builtin/*/SKILL.md). SVG tiles
// are written as text; JPEG tiles are captured in the guarded headless shell (scripts/lib/screenshot.mjs) and
// encoded with sips. The build's web step writes them into its own folder, and assembly ships them as
// builtin-skills/v1 in the extension.
//
//   node scripts/make-skill-icons.mjs <new output folder>
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {lucideNodes} from './lib/lucide.mjs';
import {repoRoot} from './lib/repo-root.mjs';
import {screenshot} from './lib/screenshot.mjs';

const EXTENSION = path.join(repoRoot, 'apps/agent-extension');
const SIMPLE_ICONS = path.join(EXTENSION, 'node_modules/simple-icons/icons');
const SIZE = 320;

// [file, glyph]: brand:<simple-icons slug>, lucide:<name>, slack or aux.
export const SKILLS = [
  ['1password.jpg', 'brand:1password'], ['airtable.svg', 'brand:airtable'], ['amazon.svg', 'lucide:shopping-cart'],
  ['apple-password.jpg', 'lucide:key-round'], ['asana.svg', 'brand:asana'], ['aux.svg', 'aux'], ['bitwarden.svg', 'brand:bitwarden'],
  ['captcha-resolver.jpg', 'lucide:shield-check'], ['chrome.jpg', 'lucide:app-window'], ['clickup.svg', 'brand:clickup'],
  ['confluence.svg', 'brand:confluence'], ['dashlane.svg', 'brand:dashlane'], ['discord.svg', 'brand:discord'], ['docx.jpg', 'lucide:file-text'],
  ['draft-preview.jpg', 'lucide:file-pen-line'], ['github.svg', 'brand:github'], ['google-accounts.jpg', 'brand:google'],
  ['google-calendar.svg', 'brand:googlecalendar'], ['google-docs.jpg', 'brand:googledocs'], ['google-drive.svg', 'brand:googledrive'],
  ['google-forms.svg', 'brand:googleforms'], ['google-gmail.jpg', 'brand:gmail'], ['google-search.jpg', 'lucide:search'],
  ['google-sheets.jpg', 'brand:googlesheets'], ['google-slides.svg', 'brand:googleslides'], ['image-generation.jpg', 'lucide:image-plus'],
  ['image-search.jpg', 'lucide:image-play'], ['imessage.svg', 'brand:imessage'], ['jira.svg', 'brand:jira'], ['kakaotalk.svg', 'brand:kakaotalk'],
  ['lastpass.svg', 'brand:lastpass'], ['linear.svg', 'brand:linear'], ['linkedin.svg', 'lucide:briefcase-business'],
  ['notification-activation.jpg', 'lucide:bell-ring'], ['notion.jpg', 'brand:notion'], ['notion.svg', 'brand:notion'], ['pdf.jpg', 'lucide:file-type'],
  ['pptx.jpg', 'lucide:presentation'], ['skill-creator.jpg', 'lucide:wand-sparkles'], ['slack.jpg', 'slack'], ['trello.svg', 'brand:trello'],
  ['visual-browsing.jpg', 'lucide:scan-eye'], ['visualize.jpg', 'lucide:chart-no-axes-combined'], ['x-twitter.svg', 'brand:x'],
  ['xlsx.svg', 'lucide:sheet'], ['youtube.jpg', 'brand:youtube'],
];

const INK = '#1A1B20';
const paths = (text, pattern) => [...text.matchAll(pattern)].map(match => `<path d="${match[1]}"/>`).join('');
const attrs = object => Object.entries(object).map(([key, value]) => `${key}="${value}"`).join(' ');

/** The glyph drawn in a 24-unit box. */
export function glyph(spec) {
  if (spec === 'aux') {
    const mark = readFileSync(path.join(repoRoot, 'assets/brand/arch-mark.svg'), 'utf8');
    return `<g transform="scale(.3)" fill="${INK}">${paths(mark, /<path d="([^"]+)"/g)}</g>`;
  }
  if (spec === 'slack') {
    const logo = readFileSync(path.join(EXTENSION, 'src/kit/logos/slack.ts'), 'utf8');
    return `<g transform="translate(2 2) scale(.05)" fill="${INK}">${paths(logo, /d: '([^']+)'/g)}</g>`;
  }
  const [kind, name] = spec.split(':');
  if (kind === 'lucide')
    return `<g fill="none" stroke="${INK}" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${
      lucideNodes(name).map(([tag, attributes]) => `<${tag} ${attrs(attributes)}/>`).join('')}</g>`;
  const file = path.join(SIMPLE_ICONS, `${name}.svg`);
  if (!existsSync(file)) throw Error(`Simple Icons ${name}: not in ${SIMPLE_ICONS} (run pnpm run setup)`);
  return `<g transform="translate(2 2) scale(.8333)" fill="${INK}">${paths(readFileSync(file, 'utf8'), / d="([^"]+)"/g)}</g>`;
}

/** The tile on a 36-unit canvas. `square` fills it edge to edge, for a JPEG whose frame rounds it. */
export function tile(spec, square) {
  const shape = square ? '<rect width="36" height="36" fill="url(#f)"/>'
    : '<rect width="36" height="36" rx="9" fill="url(#f)"/><rect x=".25" y=".25" width="35.5" height="35.5" rx="8.75" fill="none" stroke="#0B0C10" stroke-opacity=".08" stroke-width=".5"/>';
  return `<svg width="36" height="36" viewBox="0 0 36 36" fill="none" xmlns="http://www.w3.org/2000/svg">
<defs><linearGradient id="f" x1="0" y1="0" x2="0" y2="36" gradientUnits="userSpaceOnUse"><stop stop-color="#FFFFFF"/><stop offset="1" stop-color="#E7E8EE"/></linearGradient></defs>
${shape}
<g transform="translate(8.5 8.5) scale(.7917)">${glyph(spec)}</g>
</svg>
`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [output] = process.argv.slice(2);
  if (!output) throw Error('usage: make-skill-icons.mjs <new output folder>');
  if (existsSync(output)) throw Error(`Choose a new output folder: ${output} exists`);
  mkdirSync(output, {recursive: true});
  const work = mkdtempSync(path.join(tmpdir(), 'aux-skill-icons-'));
  try {
    for (const [file, spec] of SKILLS) {
      const target = path.join(output, file);
      if (file.endsWith('.svg')) {
        writeFileSync(target, tile(spec, false));
        continue;
      }
      const page = path.join(work, 'tile.html'), png = path.join(work, 'tile.png');
      writeFileSync(page, `<!doctype html><style>html,body{margin:0;width:${SIZE}px;height:${SIZE}px}` +
        `svg{width:${SIZE}px;height:${SIZE}px;display:block}</style>${tile(spec, true)}`);
      await screenshot({url: pathToFileURL(page).href, output: png, width: SIZE, height: SIZE, wait: 500});
      execFileSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '92', png, '--out', target], {stdio: 'ignore'});
    }
  } finally {
    rmSync(work, {recursive: true, force: true});
  }
  console.log(`${SKILLS.length} skill icons in ${output}`);
}
