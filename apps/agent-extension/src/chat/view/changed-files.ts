import {createContext} from 'react';
import type {RunRecord} from '../runs.ts';

export type FileChange = {type: 'created' | 'updated'; path: string};
/** One app `meta.listOpenApps` names for a file. */
export type OpenApp = {appName: string; appPath: string; default?: boolean; iconDataUrl?: string};

/** What the page lets the transcript and the preview do with one of the chat's files, by its path from the chat's folder. */
export type FileActions = {
  open(path: string): void;
  /** The apps that can open the file, the default first; read again after a minute. */
  apps(path: string): Promise<OpenApp[]>;
  openWith(path: string, appPath: string): Promise<void>;
  /** Opens the file on this Mac in its default app. */
  openOnMac(path: string): Promise<void>;
  reveal(path: string): Promise<void>;
  copyFile(path: string): Promise<void>;
  copyPath(path: string): Promise<void>;
  rename(path: string, name: string): Promise<void>;
  remove(path: string): Promise<void>;
  /** An image file's bytes, for its thumbnail. */
  read(path: string, signal: AbortSignal): Promise<Blob>;
  toast(kind: 'success' | 'error', title: string): void;
};
export const FileActionsContext = createContext<FileActions | undefined>(undefined);
/** File paths of generated images already rendered inline in the current turn, so ChangedFiles skips duplicates. */
export const TurnInlineImagesContext = createContext<readonly string[] | undefined>(undefined);

const isChange = (value: unknown): value is {type?: unknown; path: string} => typeof value === 'object' && value !== null && typeof (value as {path?: unknown}).path === 'string';

/** A turn's changes, in the order the daemon gives them. */
export function changedFiles(run: RunRecord | undefined): FileChange[] {
  return (run?.filesChanged ?? []).flatMap(change => (isChange(change) ? [{type: change.type === 'created' ? 'created' : 'updated', path: change.path} as FileChange] : []));
}

/** The default app first, then the rest as listed. */
export const orderedApps = (apps: readonly OpenApp[]): OpenApp[] => [...apps.filter(app => app.default), ...apps.filter(app => !app.default)];

const IMAGE = /\.(png|jpe?g|gif|webp|avif|bmp|heic)$/i;
export const isImage = (path: string): boolean => IMAGE.test(path);
export const nameOf = (path: string): string => path.split('/').at(-1) ?? path;
