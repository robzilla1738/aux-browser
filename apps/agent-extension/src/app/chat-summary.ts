import {chipName, chipOf} from '../chat/composer/attachments.ts';
import type {Row} from '../chat/rows.ts';
import type {SubagentItem} from '../chat/view/subagents.ts';
import {t} from '../strings/t.ts';
import {fileTree, type FileNode} from './aside.ts';

/** The rows a section shows before its "View all". */
export const SHOWN_ROWS = 4;

/** Something the person gave the chat that can be opened again: a tab, a file it keeps under `attachments/`, another chat. */
export type ChatSource =
  | {kind: 'tab'; key: string; title: string; url: string; faviconUrl: string | undefined}
  | {kind: 'file'; key: string; name: string; path: string; mimeType: string}
  | {kind: 'chat'; key: string; name: string; chatId: string};

const STORED = /^(?:\.\/)?(attachments\/[^/\\\0]+)$/;

function sourceOf(attachment: Parameters<typeof chipOf>[0]): ChatSource | undefined {
  const chip = chipOf(attachment);
  if (chip.kind === 'tab') return chip.url ? {kind: 'tab', key: `tab:${chip.url}`, title: chip.title, url: chip.url, faviconUrl: chip.faviconUrl} : undefined;
  if (chip.kind === 'chat') return typeof attachment.chatId === 'string' ? {kind: 'chat', key: `chat:${attachment.chatId}`, name: chip.name, chatId: attachment.chatId} : undefined;
  const path = chip.kind === 'file' && typeof attachment.path === 'string' ? STORED.exec(attachment.path)?.[1] : undefined;
  return chip.kind === 'file' && path ? {kind: 'file', key: `file:${path}`, name: chipName(chip), path, mimeType: chip.mimeType} : undefined;
}

/** The tabs, files and chats attached to the chat's messages, newest first, each once. A selection, a folder or a model
 * names nothing the page can open again, so it is not a source here. */
export function sourcesOf(rows: readonly Row[]): ChatSource[] {
  const found = new Map<string, ChatSource>();
  for (const row of rows.toReversed())
    if (row.type === 'user-message')
      for (const attachment of row.attachments) {
        const source = sourceOf(attachment);
        if (source && !found.has(source.key)) found.set(source.key, source);
      }
  return [...found.values()];
}

export type OutputFile = {name: string; path: string; folder: string};

/** The files the chat wrote, in the order of their tree (folders first, an app bundle one file), each with its folder. */
export function outputFiles(paths: readonly string[]): OutputFile[] {
  const leaves = (nodes: FileNode[]): FileNode[] => nodes.flatMap(node => (node.children ? leaves(node.children) : [node]));
  return leaves(fileTree(paths)).map(({name, path}) => ({name, path, folder: path.slice(0, -name.length - 1)}));
}

/** The providers of the chat's sub-agents, each once, in the order they were started: the row's tiles, at most three. */
export const providersOf = (items: readonly SubagentItem[]): string[] => [...new Set(items.flatMap(item => (item.model ? [item.model.provider] : [])))].slice(0, 3);

/** The chat's sub-agents in one line: how many run, are done and failed, leaving out a count of none. */
export function subagentsLine(items: readonly SubagentItem[]): string {
  const running = items.filter(item => item.isRunning).length;
  const failed = items.filter(item => !item.isRunning && item.hasFailed).length;
  const done = items.length - running - failed;
  return [running && t('{1} running', running), done && t('{1} done', done), failed && t('{1} failed', failed)].filter(Boolean).join(' · ');
}
