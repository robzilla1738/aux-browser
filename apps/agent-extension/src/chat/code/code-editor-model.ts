// The Files editor's state that lives outside CodeMirror: the answers the daemon gives it, unsaved
// drafts kept per chat and file, the line a file should open at, and the plain helpers the editor and its tests share.
import {useSyncExternalStore} from 'react';
import {chatStorageKey} from '../../platform/document-space.ts';
import {t} from '../../strings/t.ts';
import type {HighlightToken} from '../view/code-highlighter.ts';
import type {RepoFile} from './code.ts';

/** A file as `code.file` reads it for editing: `sha` names the version on disk, `writable` whether it can be saved
 * (never when `notUtf8`: its text would replace the bytes that aren't UTF-8). */
export type EditorFile = RepoFile & {sha?: string; writable?: boolean; binary?: boolean; notUtf8?: boolean};
/** A language server installed for a file that couldn't start, and what it said. */
export type ServerFailure = {server: string; reason: string};
/** What the editor can offer for a file; `languageServerUnavailable` when its language server couldn't start. */
export type EditorTools = {formatter: string | null; formatOnSave: boolean; languageServer: string | null; languageServerUnavailable?: ServerFailure};

/** Why the editor has no language server for a file: the one that couldn't start and its reason, when one didn't. */
export const noServerText = (failure: ServerFailure | undefined): string =>
  failure ? t('The {1} language server couldn’t start: {2}', failure.server, failure.reason) : t('No language server for this file.');
export type SaveAnswer = {path: string; sha?: string; text?: string; formatter?: string | null; formatError?: string; conflict?: true; missing?: true};
export type Severity = 'error' | 'warning' | 'info' | 'hint';
/** A language server's diagnostic: `line` and `character` 1-based, as are `endLine` and `endCharacter`. */
export type Diagnostic = {severity: Severity; line: number; character: number; endLine?: number; endCharacter?: number; message: string; source?: string; code?: string | number};
/** A definition or reference: `line` 1-based, `character` 0-based. `text` is the line, for a references row. */
export type Place = {path: string; inside: boolean; line: number; character: number; text?: string};
export type TurnProblems = {files: {path: string; problems: Diagnostic[]}[]};

/** Coloured stretches of a file's lines (`line` 0-based, `start`/`end` in UTF-16 units), neighbours of one colour joined. */
export function tokenRuns(lines: readonly (readonly HighlightToken[])[]): {line: number; start: number; end: number; light?: string; dark?: string}[] {
  const runs: {line: number; start: number; end: number; light?: string; dark?: string}[] = [];
  lines.forEach((tokens, line) => {
    let at = 0;
    for (const token of tokens) {
      const start = at;
      at += token.content.length;
      if ((!token.light && !token.dark) || start === at) continue;
      const last = runs.at(-1);
      if (last && last.line === line && last.end === start && last.light === token.light && last.dark === token.dark) last.end = at;
      else runs.push({line, start, end: at, ...(token.light ? {light: token.light} : {}), ...(token.dark ? {dark: token.dark} : {})});
    }
  });
  return runs;
}

/** The indent a file already uses: a tab, or the smallest run of leading spaces (2 by default). */
export function detectIndent(text: string): string {
  let tabs = 0, spaced = 0, smallest = 8;
  for (const line of text.split('\n', 2_000)) {
    if (line.startsWith('\t')) tabs++;
    else {
      const spaces = /^ +(?=\S)/.exec(line)?.[0].length ?? 0;
      if (spaces >= 2) (spaced++, smallest = Math.min(smallest, spaces));
    }
  }
  return tabs > spaced ? '\t' : ' '.repeat(spaced ? smallest : 2);
}

/** The one change that turns `before` into `after` (what they share at each end left alone), so a reload or a format
 * keeps the cursor and undo history where nothing moved. */
export function changeBetween(before: string, after: string): {from: number; to: number; insert: string} | null {
  if (before === after) return null;
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  return {from: start, to: before.length - end, insert: after.slice(start, after.length - end)};
}

// ---- Drafts: unsaved text kept per chat and file while the editor is closed, in this window's session storage.

type Draft = {text: string; baseSha: string | null};
const draftKey = (sessionId: string) => chatStorageKey('aux.code.drafts.v1.' + sessionId);
const drafts = new Map<string, Record<string, Draft>>();

function draftsOf(sessionId: string): Record<string, Draft> {
  const key = draftKey(sessionId);
  let found = drafts.get(key);
  if (!found) {
    try {
      found = JSON.parse(globalThis.sessionStorage?.getItem(key) ?? '{}') as Record<string, Draft>;
    } catch {
      found = {};
    }
    drafts.set(key, found);
  }
  return found;
}

export const readDraft = (sessionId: string, path: string): Draft | undefined => draftsOf(sessionId)[path];

/** Keeps (or with null, drops) a file's unsaved text. */
export function keepDraft(sessionId: string, path: string, draft: Draft | null): void {
  const all = draftsOf(sessionId);
  if (draft) all[path] = draft;
  else if (path in all) delete all[path];
  else return;
  try {
    const key = draftKey(sessionId);
    if (Object.keys(all).length) globalThis.sessionStorage?.setItem(key, JSON.stringify(all));
    else globalThis.sessionStorage?.removeItem(key);
  } catch {
    // Storage is full: the draft still lives in memory for as long as the page does.
  }
}

/** For tests: drop the in-memory draft cache without clearing `sessionStorage`, as a relaunch does. */
export const forgetDrafts = (): void => drafts.clear();

// ---- Where a file opens: a line asked for from Changes, a problem, a definition or ⌘P. Each request has its own number,
// so asking for the same place twice still moves there.

type LineRequest = {path: string; line: number; seq: number; at: number};
const requests = new Map<string, LineRequest>();
const listeners = new Set<() => void>();
let seq = 0;

/** Asks the chat's Files editor to show `path` at `line` (no line: none is pending). */
export function rememberFileTargetLine(sessionId: string, path: string, line: number | undefined): void {
  if (line && line >= 1) requests.set(sessionId, {path, line, seq: ++seq, at: Date.now()});
  else requests.delete(sessionId);
  listeners.forEach(listener => listener());
}

const subscribe = (listener: () => void) => (listeners.add(listener), () => void listeners.delete(listener));

/** The chat's latest line request, while it is fresh. */
export function useFileTargetLine(sessionId: string): LineRequest | undefined {
  const request = useSyncExternalStore(subscribe, () => requests.get(sessionId));
  return request && Date.now() - request.at < 15_000 ? request : undefined;
}
