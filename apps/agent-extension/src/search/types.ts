import {base64ToBytes, bytesToBase64} from '../platform/base64.ts';

export const INTENT_LABELS = ['navigate_local', 'web_search', 'ask_aux', 'ask_page_context', 'command_or_setting', 'recall'] as const;
export type IntentLabel = (typeof INTENT_LABELS)[number];
export type IntentProbs = readonly [number, number, number, number, number, number];
export type LauncherSurface = 'cmd-t' | 'mini';
export type AppCategory = 'aux' | 'code' | 'files' | 'chat' | 'other';
export type InvokingApp = {bundleId: string; name: string};
export type SurfaceContext = {surface: LauncherSurface; pageAvailable: boolean; selectedTabCount: number; invokingApp?: InvokingApp; topLexicalTier: 0 | 1 | 2};
export type Sq8Vector = {vectorSq8: string; scale: number};
export type QuerySignalsReply = {available: true; intentProbs: [number, number, number, number, number, number]; vectorSq8: string; scale: number} | {available: false};
export type EmbedBatchReply = {available: boolean; vectors: Sq8Vector[]};
export type CandidateKind = 'open-tab' | 'aux-logical-tab' | 'aux-space' | 'bookmark' | 'history' | 'chat' | 'aux-command' | 'aux-settings' | 'aux-navigate' | 'aux-answer' | 'aux-ask-query' | 'aux-context-action' | 'routine' | 'app' | 'file' | 'memory' | 'extension' | 'recently-closed' | 'other';

export const FEATURE_NAMES = ['lexicalTier', 'exactMatch', 'prefixMatch', 'wordPrefixMatch', 'tokenCoverage', 'abbreviationMatch', 'urlHostMatch', 'aliasMatch', 'semanticCosine', 'frecency', 'prefixAffinity', 'recency', 'isOpenTab', 'isActiveSpace', 'isInstalledApp', 'isProjectFile', 'intentMatch', 'invokingAppAffinity'] as const;
type FeatureValue = number | boolean;
export type CandidateFeatures = Record<(typeof FEATURE_NAMES)[number], FeatureValue>;

const CODE_IDS = ['com.apple.dt.xcode', 'com.microsoft.vscode*', 'com.todesktop.230313mzl4w4u92', 'com.exafunction.windsurf', 'dev.zed.zed*', 'com.mitchellh.ghostty', 'com.googlecode.iterm2', 'com.apple.terminal', 'dev.warp.warp*', 'com.jetbrains.', 'com.sublimetext.'];
const FILE_IDS = ['com.apple.finder', 'com.apple.preview', 'com.apple.iwork.', 'md.obsidian', 'notion.id', 'com.apple.textedit'];
const CHAT_IDS = ['com.tinyspeck.slackmacgap', 'com.hnc.discord', 'com.apple.mobilesms', 'com.apple.mail', 'ru.keepcoder.telegram', 'net.whatsapp.whatsapp', 'com.microsoft.teams2', 'com.linear'];

const hasId = (bundleId: string, ids: readonly string[]) => ids.some(id => id.endsWith('*') ? bundleId.startsWith(id.slice(0, -1)) : id.endsWith('.') ? bundleId.startsWith(id) : bundleId === id || bundleId.startsWith(id + '.'));

export function appCategoryOf(bundleId: string | undefined): AppCategory {
  const id = bundleId?.toLowerCase() ?? '';
  if (id.startsWith('dev.aux.')) return 'aux';
  if (hasId(id, CODE_IDS)) return 'code';
  if (hasId(id, FILE_IDS)) return 'files';
  if (hasId(id, CHAT_IDS)) return 'chat';
  return 'other';
}

export const formatRouterContextPrefix = (ctx: SurfaceContext): string =>
  `[s=${ctx.surface} p=${ctx.pageAvailable ? 1 : 0} t=${Math.min(2, Math.max(0, ctx.selectedTabCount))} a=${appCategoryOf(ctx.invokingApp?.bundleId)} l=${ctx.topLexicalTier}]`;

export function decodeSq8(vectorSq8: string): Int8Array {
  const bytes = base64ToBytes(vectorSq8);
  return new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function encodeSq8(vec: Float32Array | readonly number[]): Sq8Vector {
  let maximum = 0;
  for (const value of vec) maximum = Math.max(maximum, Math.abs(value));
  const scale = maximum / 127;
  const bytes = new Int8Array(vec.length);
  if (scale) for (let at = 0; at < vec.length; at++) bytes[at] = Math.max(-127, Math.min(127, Math.round(vec[at]! / scale)));
  return {vectorSq8: bytesToBase64(new Uint8Array(bytes.buffer)), scale};
}

export function dotSq8(a: Int8Array, scaleA: number, b: Int8Array, scaleB: number): number {
  let sum = 0;
  for (let at = 0, count = Math.min(a.length, b.length); at < count; at++) sum += a[at]! * b[at]!;
  return scaleA * scaleB * sum;
}
