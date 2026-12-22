import type {KeyValue, ProfileStore} from '../env.ts';
import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';

export type Theme = 'system' | 'light' | 'dark';
export const asTheme = (value: unknown): Theme => (value === 'light' || value === 'dark' ? value : 'system');
export const SCHEME_STORE_KEY = 'aux.browserColorScheme.v2';

/** Where a chosen theme is kept for pages that draw before the browser answers: the extension's `localStorage` `theme`,
 * which New Tab's first frame reads, and the profile's copy, which the other pages follow. */
export type ThemeStores = {localStorage: KeyValue; profile: ProfileStore | undefined};

/** Applies a theme to this document, with transitions off for that one change, and keeps it for the other pages. Every
 * place that sets the browser's scheme calls it: Appearance, and setup's Customize appearance. */
export function applyTheme(stores: ThemeStores, theme: Theme) {
  const root = document.documentElement;
  const resolved = theme === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : theme;
  root.dataset.auxSwitching = '';
  root.classList.remove('light', 'dark');
  root.classList.add(resolved);
  if (theme === 'system') delete root.dataset.auxScheme;
  else root.dataset.auxScheme = theme;
  void getComputedStyle(root).color;
  delete root.dataset.auxSwitching;
  if (theme === 'system') stores.localStorage.removeItem('theme');
  else stores.localStorage.setItem('theme', theme);
  void stores.profile?.set(SCHEME_STORE_KEY, theme);
}

export const ROWS = {
  theme: {title: t('Mode'), description: t('Light, dark, or the same as the system.'), terms: ['theme', 'dark mode', 'light mode']},
  darkPages: {title: t('Dark pages'), description: t('Darken bright websites. Pages with their own dark theme stay as they are.')},
  style: {title: t('Style'), description: t('The depth of the browser frame.')},
  capsule: {title: t('Capsule'), description: t('Round the frame, tabs and controls.')},
  zoom: {title: t('Zoom level')},
  fullUrl: {title: t('Always show full URL'), description: t('Show the complete address in the URL bar.')},
  // Shown only in a window whose Space has its own theme: that is the theme in view, so it is the one this page edits.
  spaceTheme: {title: t('This Space’s theme'), description: t('The colors below change this Space only. Other Spaces keep the default theme.'), terms: ['colors', 'colours', 'aura', 'gradient', 'preset', 'space']},
  spaceThemeColors: {title: t('Colors for this Space'), description: t('Pick a theme for this Space, or customize it below.')},
  chatWidth: {title: t('Chat width')},
  chatLineHeight: {title: t('Line height'), terms: ['line spacing', 'message spacing', 'readability']},
  // New Tab's hints (newtab/hints.ts): New chat at Home's head, Chats at its foot.
  newTabHints: {title: t('New Tab hints'), description: t('Show New chat and Chats at the top and bottom of New Tab. A swipe or scroll reaches them either way.'), terms: ['new tab', 'new chat', 'chats', 'chevron', 'arrow', 'hint']},
  defaultTheme: {title: t('Default theme'), description: t('The colors every Space uses unless it has its own theme. Right-click a Space to give it one.'), terms: ['colors', 'colours', 'aura', 'gradient', 'preset']},
  themeColors: {title: t('Colors'), description: t('The first is the ground; the last lights the window.')},
  themeEffect: {title: t('Effect'), description: t('Flat paints the ground alone. Aura lights the window from a corner.'), terms: ['aurora', 'gradient', 'glow', 'flat']},
  auraHeight: {title: t('Height'), description: t('How high the light rises.'), terms: ['aurora', 'gradient']},
  auraSpread: {title: t('Spread'), description: t('How far the light reaches across.')},
  auraGlow: {title: t('Glow'), description: t('How bright the light is.')},
  auraOrigin: {title: t('Origin'), description: t('Where the light rises from.')},
  auraRim: {title: t('Rim light'), description: t('A soft line of light along the top edge.')},
  tintStrength: {title: t('Tint strength'), description: t('How strongly the colors tint the window.')},
  grain: {title: t('Grain'), description: t('A fine texture over the colors.')},
  savePreset: {title: t('My Themes'), description: t('Keep custom themes in the gallery to reuse across Spaces.'), terms: ['preset', 'custom theme', 'saved theme']},
  themeFile: {title: t('Theme file'), description: t('Share this theme as a file, or open one.')},
  resetTheme: {title: t('Reset theme'), description: t('Go back to Aux’s own colors and light.')},
  sidebarNavigation: {title: t('Navigation in sidebar'), description: t('Keep the address and navigation controls in the open sidebar.')},
  minimal: {title: t('Minimal browser UI'), description: t('Hide the sidebar so the page fills the window. Hover the left edge to bring it back. Ctrl-Command-S.')},
  pullToRefresh: {title: t('Pull down to refresh'), description: t('At the top of a page, pull down with two fingers and let go to reload it.'), terms: ['reload', 'refresh', 'trackpad', 'gesture', 'swipe', 'scroll']},
  // Peek: a link previewed in a panel over the page, kept as a tab with Command-O.
  peekShiftClick: {title: t('Open Peek when clicking links with Shift held'), description: t('Shift-click a link to preview it over the page. Command-O keeps it as a tab.'), terms: ['preview', 'link preview', 'shift-click']},
  peekOtherSites: {title: t('Open Peek for links to other sites'), description: t('Links that open another site in a new tab, as in mail and chat, preview in Peek instead.'), terms: ['preview', 'new tab', 'external links']},
  peekLinks: {title: t('Open every link in Peek'), description: t('Every link you click previews in Peek first.')},
  littleAuxLinks: {title: t('Open links from other apps in Little Aux'), description: t('Links from other apps open in a small window you can move into a Space.')},
  tabStyle: {title: t('Tab style')},
  transparency: {title: t('Transparency'), description: t('Choose the window material for any frame style.')},
  blur: {title: t('Blur'), description: t('How much the window blurs what is behind it.')},
  sidebarOpacity: {title: t('Sidebar opacity'), description: t('Adjust how much shows through the transparent sidebar.')},
  appIcon: {title: t('App icon'), description: t('Shown in the Dock while Aux is open.')},
  shrinkTabs: {title: t('Shrink tabs to fit'), description: t('Tabs shrink to fit as the tab bar fills up.')},
  addressPosition: {title: t('URL bar position'), terms: ['address bar', 'location bar', 'omnibox'], description: t('Choose where the URL bar sits in the sidebar.')},
  newTabPosition: {title: t('New tab position'), description: t('Choose where new tabs are added in the sidebar.')},
  sidebarBookmarks: {title: t('Bookmarks in the sidebar'), description: t('Show your bookmarks above your tabs.')},
  spacesAtBottom: {title: t('Spaces at the bottom'), description: t('Show Space icons at the bottom. Swipe left or right over the lower quarter of the sidebar to switch Spaces.'), terms: ['spaces', 'switcher', 'sidebar', 'bottom', 'swipe', 'gesture']},
  switcherOrder: {title: t('Tab switcher order'), description: t('Choose how tabs are ordered when switching.')},
  appPreviews: {title: t('Web app previews'), description: t('Rest the pointer on a pinned tab to glance at it. Pinned mail shows unread messages, and a pinned calendar shows your next meetings with Join.'), terms: ['hover', 'preview', 'pinned tabs', 'gmail', 'calendar', 'meetings', 'unread']},
  macCalendars: {title: t('Calendars on This Mac'), description: t('Show meetings from macOS Calendar, including its Google, Exchange and iCloud accounts.'), terms: ['calendar', 'macos calendar', 'meetings', 'google calendar', 'exchange', 'outlook', 'icloud', 'join']},
  previewCalendars: {title: t('Calendars by Address'), description: t('For calendars that aren’t on this Mac. Each is read from this Mac by its private iCal address.'), terms: ['ical', 'ics', 'webcal', 'google calendar', 'outlook', 'fastmail', 'proton']},
  advanced: {title: t('Advanced')},
} as const;

export const FRAME_KEYS = ['sidebarNavigation', 'minimal', 'peekLinks', 'littleAuxLinks'] as const;
/** Frame switches an older browser doesn't report: their rows show only when it does. */
export const LATER_FRAME_KEYS = ['peekShiftClick', 'peekOtherSites', 'pullToRefresh'] as const;
export type FrameKey = (typeof FRAME_KEYS)[number] | (typeof LATER_FRAME_KEYS)[number];

/** Where the sidebar's URL bar sits: at the top above the pins, or in the list right above Tabs. */
export type AddressPosition = 'top' | 'tabs';
export const ADDRESS_POSITIONS = [
  {value: 'top', label: t('At top')},
  {value: 'tabs', label: t('Above tabs')},
] as const;

export const SECTIONS = {theme: t('Theme'), customize: t('Customize theme'), window: t('Window'), tabs: t('Tabs'), sidebar: t('Sidebar and window'), chat: t('Chat'), peek: t('Peek'), browsing: t('Browsing')};

export const APPEARANCE: PageDefinition = {
  page: 'appearance',
  title: t('Appearance'),
  sections: [
    {title: SECTIONS.theme, fields: [ROWS.spaceTheme, ROWS.defaultTheme]},
    {title: SECTIONS.customize, fields: [ROWS.themeColors, ROWS.themeEffect, ROWS.auraHeight, ROWS.auraSpread, ROWS.auraGlow, ROWS.auraOrigin, ROWS.auraRim, ROWS.tintStrength, ROWS.grain, ROWS.savePreset, ROWS.themeFile, ROWS.resetTheme]},
    {title: SECTIONS.window, fields: [ROWS.theme, ROWS.style, ROWS.capsule, ROWS.transparency, ROWS.blur, ROWS.sidebarOpacity, ROWS.appIcon]},
    {title: SECTIONS.tabs, fields: [ROWS.tabStyle, ROWS.shrinkTabs, ROWS.newTabPosition, ROWS.switcherOrder, ROWS.newTabHints, ROWS.appPreviews, ROWS.macCalendars, ROWS.previewCalendars]},
    {title: SECTIONS.sidebar, fields: [ROWS.sidebarNavigation, ROWS.minimal, ROWS.addressPosition, ROWS.sidebarBookmarks, ROWS.spacesAtBottom, ROWS.fullUrl]},
    {title: SECTIONS.chat, fields: [ROWS.chatWidth, ROWS.chatLineHeight]},
    {title: SECTIONS.peek, fields: [ROWS.peekShiftClick, ROWS.peekOtherSites, ROWS.peekLinks]},
    {title: SECTIONS.browsing, fields: [ROWS.darkPages, ROWS.zoom, ROWS.pullToRefresh, ROWS.littleAuxLinks, ROWS.advanced]},
  ],
};

export const ZOOM_FACTORS = [0.25, 1 / 3, 0.5, 2 / 3, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5] as const;
export const zoomPercent = (factor: number): number => Math.round(factor * 100);

/** The listed factor nearest the stored one; the select shows its percentage and a choice writes it exactly. */
export const nearestZoom = (factor: number): number => ZOOM_FACTORS.reduce((nearest, candidate) => (Math.abs(candidate - factor) < Math.abs(nearest - factor) ? candidate : nearest));

export const DARK_PAGES = [
  {value: 0, label: t('Off')},
  {value: 1, label: t('On when Aux is dark')},
  {value: 2, label: t('Always')},
] as const;

export type FrameStyle = 'standard' | 'glass';
export type WindowStyle = FrameStyle | 'standard-capsule' | 'glass-capsule';
export const windowStyle = (style: FrameStyle, capsule: boolean): WindowStyle => (capsule ? `${style}-capsule` : style);
export type TabStyle = 'vertical' | 'horizontal';
export type Transparency = false | true | 'frosted';

export const STYLES = [
  {value: 'standard', label: t('Standard')},
  {value: 'glass', label: t('Glass')},
] as const;
export const TAB_STYLES = [
  {value: 'vertical', label: t('Vertical'), tooltip: t('Vertical tabs. Shows tabs in the left sidebar')},
  {value: 'horizontal', label: t('Horizontal'), tooltip: t('Horizontal tabs. Shows tabs in the top bar')},
] as const;
export const TRANSPARENCIES = [
  {value: false, label: t('Solid'), tooltip: t('Use an opaque window in the theme color')},
  {value: true, label: t('Transparent'), tooltip: t('Show the desktop through a tinted window')},
  {value: 'frosted', label: t('Frosted'), tooltip: t('Blur the desktop behind the frame and Aux pages')},
] as const;

/** The rows that follow the tab style, in the second group. */
export const tabRows = (style: TabStyle): readonly (keyof typeof ROWS)[] => (style === 'horizontal' ? ['shrinkTabs'] : ['addressPosition', 'newTabPosition', 'sidebarBookmarks', 'spacesAtBottom']);

/** The edge lights: the file name's part, and the name shown. */
export const EDGE_LIGHTS = [
  {file: 'aurora', name: t('Aurora')},
  {file: 'lagoon', name: t('Lagoon')},
  {file: 'violet', name: t('Violet')},
  {file: 'ember', name: t('Ember')},
  {file: 'chrome', name: t('Chrome')},
] as const;
/**
 * The ten app icons in index order: 2k is edge light k on the dark tile, 2k+1 the same on the light tile.
 * The grid fills column by column, so each edge light is a column with its dark tile on top.
 */
export const APP_ICONS = EDGE_LIGHTS.flatMap(({file, name}, light) => [
  {index: light * 2, label: name, file: `${file}-dark.png`},
  {index: light * 2 + 1, label: t('{1} light', name), file: `${file}-light.png`},
]);

/** A calendar web app previews read, as the browser shows it to Settings: never its address, which holds its key. */
export type PreviewCalendar = {id: string; host: string; name: string};
export const previewCalendars = (value: unknown): PreviewCalendar[] =>
  Array.isArray(value)
    ? value.filter((each): each is PreviewCalendar => typeof each?.id === 'string' && typeof each.host === 'string' && typeof each.name === 'string')
    : [];

/** macOS Calendar as web app previews read it: whether Aux may, and then its calendars with the person's choice of each. */
export type MacCalendarAccess = 'notDetermined' | 'denied' | 'restricted' | 'granted';
export type MacCalendar = {id: string; title: string; account: string; color: string; on: boolean};
export type MacCalendars = {access: MacCalendarAccess; calendars: MacCalendar[]};
const ACCESS: readonly MacCalendarAccess[] = ['notDetermined', 'denied', 'restricted', 'granted'];
/** The browser's answer, kept to its shape: an unknown access is not yet asked, and calendars show only once allowed. */
export function macCalendars(value: unknown): MacCalendars {
  const reply = value as {access?: unknown; calendars?: unknown} | null | undefined;
  const access = ACCESS.find(each => each === reply?.access) ?? 'notDetermined';
  const calendars =
    access === 'granted' && Array.isArray(reply?.calendars)
      ? reply.calendars
          .filter((each): each is MacCalendar => typeof each?.id === 'string' && typeof each.title === 'string' && typeof each.account === 'string' && typeof each.on === 'boolean')
          .map(({id, title, account, color, on}) => ({id, title, account, color: typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color) ? color : '', on}))
      : [];
  return {access, calendars};
}

/** A calendar's subscription address as the browser takes it: https, or webcal(s) read over https. */
export function calendarAddress(text: string): string | undefined {
  try {
    const url = new URL(text.trim().replace(/^webcals?:/i, 'https:'));
    return url.protocol === 'https:' && url.hostname ? url.href : undefined;
  } catch {
    return undefined;
  }
}
