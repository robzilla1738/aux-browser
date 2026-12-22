#!/usr/bin/env node
// Writes the native sidebar and menu icons as Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt) on
// its 24-unit grid at Aux's 1.75 stroke, one stroked path per icon, the way the footer + menu's
// icons already are (aux_new_menu_icons.inc). The Agent extension draws every icon from Lucide too
// (vendor/aux-icons), so the sidebar, its menus and Settings read as one family.
//
// The files are overlays in chromium/tree; chromium/stage.py writes them and their manifest digests.
//
//   node scripts/make-native-lucide-icons.mjs [--check]
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {lucideNodes} from './lib/lucide.mjs';
import {repoRoot} from './lib/repo-root.mjs';

const FOLDER = 'chrome/browser/ui/views/frame';
const check = process.argv.includes('--check');

// File → [icon, Lucide name], in file order. Exported names stay the ones the views include.
const FILES = {
  'aux_developer_bar_icons.inc': {about: 'Developer tools beside the page address', icons: [
    ['kDevInspectIcon', 'square-mouse-pointer'], ['kDevConsoleIcon', 'square-terminal'],
    ['kDevNetworkIcon', 'globe'], ['kDevMoreIcon', 'ellipsis'],
    ['kDevPreviewIcon', 'monitor-smartphone'],
    ['kDevServerIcon', 'server'],
    ['kDevTerminalIcon', 'terminal'],
    ['kDevProjectIcon', 'folder-code'],
    ['kDevFramedIcon', 'frame']]},
  'aux_primary_profile_menu_icons.inc': {about: 'The profile menu’s icons', icons: [
    ['kPrimaryEditIcon', 'pencil'], ['kPrimaryDeleteIcon', 'trash-2'], ['kPrimaryAllBookmarksIcon', 'book-marked'],
    ['kPrimaryNewTabIcon', 'plus'], ['kPrimaryNewProfileIcon', 'user-plus'], ['kPrimaryBookmarksIcon', 'bookmark'],
    ['kPrimaryDownloadsIcon', 'download'], ['kPrimaryExtensionsIcon', 'puzzle'], ['kPrimaryHistoryIcon', 'history'],
    ['kPrimaryDevelopersIcon', 'square-terminal'], ['kPrimaryIncognitoIcon', 'ghost'], ['kPrimaryReportBugIcon', 'bug']]},
  'aux_profile_indicator_context_icons.inc': {about: 'The Space menu’s icons', icons: [
    ['kIndicatorChangeIcon', 'smile'], ['kIndicatorSettingsIcon', 'settings'], ['kIndicatorSignOutIcon', 'log-out']]},
  'aux_chat_icons.inc': {about: 'A chat row’s pin, error and archive icons', icons: [
    ['kPinIcon', 'pin'], ['kErrorIcon', 'circle-alert'], ['kArchiveIcon', 'archive']]},
  'aux_new_chat_icon.inc': {about: 'The New Chat row’s icon', icons: [['kNewChatIcon', 'square-pen']]},
  'aux_vertical_bookmark_row_icons.inc': {about: 'A bookmark or tab with no favicon', icons: [['kPageIcon', 'file']]},
  'aux_footer_icons.inc': {about: 'The sidebar footer’s Downloads button, its mark for a finished download, and the + button', icons: [
    ['kFooterDownloadIcon', 'download'], ['kFooterDoneIcon', 'check'], ['kFooterPlusIcon', 'plus']]},
  'aux_ghost_icons.inc': {about: 'A Ghost’s mark, in Peek’s bar and the link menu', icons: [['kGhostIcon', 'ghost']]},
  'aux_bookmark_bubble_icons.inc': {about: 'The bookmark bubble’s folder menu', icons: [['kSelectChevronIcon', 'chevron-down']]},
  'aux_download_row_icons.inc': {about: 'A download row’s buttons, its kind and state glyphs, the finished check and the empty list’s glyph', icons: [
    ['kDownloadRevealIcon', 'folder-open'], ['kDownloadMoreIcon', 'ellipsis'], ['kDownloadFileIcon', 'file'],
    ['kDownloadImageIcon', 'file-image'], ['kDownloadVideoIcon', 'file-play'], ['kDownloadAudioIcon', 'file-music'],
    ['kDownloadTextIcon', 'file-text'], ['kDownloadCodeIcon', 'file-code'], ['kDownloadSheetIcon', 'file-spreadsheet'],
    ['kDownloadArchiveIcon', 'file-archive'], ['kDownloadDiskIcon', 'hard-drive'], ['kDownloadPackageIcon', 'package'],
    ['kDownloadKeyIcon', 'file-key'], ['kDownloadFailedIcon', 'file-x'], ['kDownloadDangerIcon', 'shield-alert'],
    ['kDownloadDoneIcon', 'check'], ['kDownloadEmptyIcon', 'download']]},
  'aux_site_panel_icons.inc': {about: 'The site panel’s tiles and its connection row', icons: [
    ['kAuxShareIcon', 'share'], ['kAuxMoreIcon', 'ellipsis'], ['kAuxShieldIcon', 'shield'],
    ['kAuxShieldOffIcon', 'shield-off'], ['kAuxInstallAppIcon', 'monitor-down'], ['kAuxOpenAppIcon', 'external-link'],
    ['kAuxSiteInfoIcon', 'info'], ['kAuxSiteLockIcon', 'lock'], ['kAuxSiteLockOpenIcon', 'lock-open']]},
  'aux_library_icons.inc': {about: 'The Library’s project folders', icons: [
    ['kLibraryProjectsIcon', 'folder']]},
  'aux_site_row_icons.inc': {about: 'The site panel’s setting rows and what trails their values', icons: [
    ['kSiteDarkPageIcon', 'moon'], ['kSiteSinceVisitIcon', 'history'], ['kSiteEngineIcon', 'globe'],
    ['kSiteStudioIcon', 'brush'], ['kSiteRowMenuIcon', 'chevron-down'],
    ['kSiteRowDisclosureIcon', 'chevron-right', {flipInRtl: true}], ['kSiteRowMoreIcon', 'ellipsis']]},
  'aux_tabs_header_icons.inc': {about: 'The Tabs header’s New Folder and Clear buttons', icons: [
    ['kTabsNewFolderIcon', 'folder-plus'], ['kTabsClearIcon', 'arrow-down']]},
  'aux_space_switcher_icons.inc': {about: 'The Space list’s mark for the current Space, its ⋯ menu, and reorder arrows', icons: [
    ['kSpaceCurrentIcon', 'check'], ['kSpaceMoreIcon', 'ellipsis'],
    ['kSpaceMoveUpIcon', 'arrow-up'], ['kSpaceMoveDownIcon', 'arrow-down']]},
  'aux_since_visit_icons.inc': {about: 'The address field’s Updated pill: the previous and next change', icons: [
    ['kSinceVisitPreviousIcon', 'chevron-up'], ['kSinceVisitNextIcon', 'chevron-down']]},
  'aux_capture_card_icons.inc': {about: 'The capture card’s Copy, Save, Show in Finder, Style, Screenshot settings and close buttons', icons: [
    ['kCaptureCopyIcon', 'copy'], ['kCaptureCopiedIcon', 'check'], ['kCaptureSaveIcon', 'download'],
    ['kCaptureRevealIcon', 'folder-open'], ['kCaptureStyleIcon', 'palette'], ['kCaptureSettingsIcon', 'settings'],
    ['kCaptureTableIcon', 'table'], ['kCaptureCloseIcon', 'x']]},
  'aux_element_popout_icons.inc': {about: 'A pop-out’s Back to tab, Close and Pick again, and Capture’s Pop out', icons: [
    ['kPopOutBackIcon', 'undo-2', {flipInRtl: true}], ['kPopOutCloseIcon', 'x'], ['kPopOutPickIcon', 'square-mouse-pointer'],
    ['kPopOutIcon', 'picture-in-picture-2']]},
  'aux_live_folder_icons.inc': {about: 'A live folder’s marks and the rows that make one', icons: [
    ['kLiveFeedIcon', 'rss'], ['kLiveGitHubIcon', 'git-pull-request'], ['kLiveErrorIcon', 'circle-alert']]},
};

const f = value => {
  const rounded = Math.round(value * 1000) / 1000;
  return `${Number.isInteger(rounded) ? rounded.toFixed(1) : String(rounded)}f`;
};

// SVG path data → absolute vector commands (every relative form resolved against the pen).
function pathCommands(d) {
  const tokens = [];
  const re = /([MmLlHhVvCcSsQqTtAaZz])|(-?(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?)/g;
  // Numbers stay text until read: an arc's flags are single digits that may run into what follows
  // ("0022" is 0, 0, 22; "01.5" is 0, 1.5), which reading them as numbers would lose.
  for (const [, command, number] of d.matchAll(re)) tokens.push({command, number});
  const out = [];
  let i = 0, command = null, x = 0, y = 0, startX = 0, startY = 0;
  const num = () => Number(tokens[i++].number);
  const flag = () => {
    const text = tokens[i].number;
    if (text.length === 1) { i++; return Number(text); }
    tokens[i] = {number: text.slice(1)};
    return Number(text[0]);
  };
  while (i < tokens.length) {
    if (tokens[i].command) command = tokens[i++].command;
    const rel = command === command.toLowerCase();
    const ox = rel ? x : 0, oy = rel ? y : 0;
    switch (command.toUpperCase()) {
      case 'M':
        x = ox + num(); y = oy + num(); startX = x; startY = y;
        out.push(['MOVE_TO', x, y]);
        command = rel ? 'l' : 'L';
        break;
      case 'L': x = ox + num(); y = oy + num(); out.push(['LINE_TO', x, y]); break;
      case 'H': x = (rel ? x : 0) + num(); out.push(['H_LINE_TO', x]); break;
      case 'V': y = (rel ? y : 0) + num(); out.push(['V_LINE_TO', y]); break;
      case 'C': {
        const a = [ox + num(), oy + num(), ox + num(), oy + num(), ox + num(), oy + num()];
        [x, y] = a.slice(4); out.push(['CUBIC_TO', ...a]); break;
      }
      case 'S': {
        const a = [ox + num(), oy + num(), ox + num(), oy + num()];
        [x, y] = a.slice(2); out.push(['CUBIC_TO_SHORTHAND', ...a]); break;
      }
      case 'Q': {
        const a = [ox + num(), oy + num(), ox + num(), oy + num()];
        [x, y] = a.slice(2); out.push(['QUADRATIC_TO', ...a]); break;
      }
      case 'T': x = ox + num(); y = oy + num(); out.push(['QUADRATIC_TO_SHORTHAND', x, y]); break;
      case 'A': {
        const rx = num(), ry = num(), rotation = num(), large = flag(), sweep = flag();
        x = ox + num(); y = oy + num();
        out.push(['ARC_TO', rx, ry, rotation, large, sweep, x, y]); break;
      }
      case 'Z': x = startX; y = startY; out.push(['CLOSE']); break;
      default: throw Error(`path command ${command}`);
    }
  }
  return out;
}

function elementCommands([tag, a]) {
  const n = key => Number(a[key] ?? 0);
  switch (tag) {
    case 'path': return pathCommands(a.d);
    case 'circle': return [['CIRCLE', n('cx'), n('cy'), n('r')]];
    case 'ellipse': return [['OVAL', n('cx'), n('cy'), n('rx'), n('ry')]];
    case 'rect': return [['ROUND_RECT', n('x'), n('y'), n('width'), n('height'), Number(a.rx ?? a.ry ?? 0)]];
    case 'line': return [['MOVE_TO', n('x1'), n('y1')], ['LINE_TO', n('x2'), n('y2')]];
    case 'polyline':
    case 'polygon': {
      const points = a.points.trim().split(/[\s,]+/).map(Number);
      const out = [['MOVE_TO', points[0], points[1]]];
      for (let k = 2; k < points.length; k += 2) out.push(['LINE_TO', points[k], points[k + 1]]);
      if (tag === 'polygon') out.push(['CLOSE']);
      return out;
    }
    default: throw Error(`Lucide element ${tag}`);
  }
}

function icon(name, lucide, {flipInRtl = false} = {}) {
  const lines = lucideNodes(lucide).flatMap(elementCommands)
    .map(([command, ...args]) => `    gfx::${command},${args.length ? ` ${args.map(f).join(', ')},` : ''}`);
  return [`// Lucide ${lucide}.`, `constexpr gfx::PathElement ${name}Path[] = {`, '    gfx::CANVAS_DIMENSIONS, 24.0f,',
    ...(flipInRtl ? ['    gfx::FLIPS_IN_RTL,'] : []),
    '    gfx::STROKE, 1.75f,', ...lines, '};', `const gfx::VectorIconRep ${name}Reps[] = {{${name}Path}};`,
    `const gfx::VectorIcon ${name}(${name}Reps, 1, "${name.startsWith('kAux') ? name : `kAux${name.slice(1)}`}");`].join('\n');
}

const work = mkdtempSync(path.join(tmpdir(), 'aux-lucide-'));
try {
  const stale = [];
  for (const [file, {about, icons}] of Object.entries(FILES)) {
    const text = [`// ${about}: Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt) on its 24-unit grid at`,
      '// Aux’s 1.75 stroke, one stroked path per icon. Written by scripts/make-native-lucide-icons.mjs.',
      '// clang-format off', ...icons.map(args => icon(...args)), '// clang-format on', ''].join('\n');
    if (check) {
      if (readFileSync(path.join(repoRoot, 'chromium/tree/overlay', FOLDER, file), 'utf8') !== text) stale.push(file);
      continue;
    }
    const target = path.join(work, FOLDER, file);
    mkdirSync(path.dirname(target), {recursive: true});
    writeFileSync(target, text);
    console.log(`${file}: ${icons.map(([, lucide]) => lucide).join(', ')}`);
  }
  if (stale.length) throw Error(`Out of date: ${stale.join(', ')}; run node scripts/make-native-lucide-icons.mjs`);
  if (!check) execFileSync('python3', ['-IB', path.join(repoRoot, 'chromium/stage.py'), work], {stdio: 'inherit'});
} finally {
  rmSync(work, {recursive: true, force: true});
}
