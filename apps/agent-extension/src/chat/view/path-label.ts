/* See THIRD_PARTY.md for applicable source credits. */
import type {ToolStep} from '../rows.ts';

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The path as the reader should read it: relative to the step's folder when it lies inside it, else with the home folder
 * as `~` (Aux runs on a Mac, where every home is `/Users/<name>`). */
export function shownPath(step: ToolStep, path: string): string {
  const folder = text(step.result?.details?.cwd).replace(/\/+$/, '');
  if (folder && path.startsWith(`${folder}/`)) return path.slice(folder.length + 1);
  // A file in a chat's own task folder is Aux's place for it, which says nothing: the file is named alone, its whole
  // path in the label's tooltip.
  if (TASK_FOLDER.test(path)) return splitPath(path).name;
  return fromHome(path.replace(/^(?:\.\/)+/, ''));
}

/** Where Aux keeps a chat's files: `~/Library/Application Support/Aux/Tasks/aux-task-<id>/`. */
const TASK_FOLDER = /^\/Users\/[^/]+\/Library\/Application Support\/Aux[^/]*\/Tasks\/aux-task-[^/]+\//;

/** A path under the home folder, from `~`. */
export const fromHome = (path: string): string => path.replace(/^\/Users\/[^/]+(?=\/)/, '~');

/** Splits a path into its folder (with its last slash) and its name. */
export function splitPath(path: string): {folder: string; name: string} {
  const cut = path.lastIndexOf('/');
  return cut < 0 ? {folder: '', name: path} : {folder: path.slice(0, cut + 1), name: path.slice(cut + 1)};
}
