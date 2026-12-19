import type {Item, RecentFile, Section} from './items.ts';
import type {Text} from './strings.ts';

export type Receipt = {id: string; filename: string; phase: string};
export type PreparedRename = {downloadId: string; filename: string; mime: string; sourceHost: string; extension: string; capability: string; accountId?: number};

export type FilesView =
  | {kind: 'list'; files: RecentFile[]; receipts: Receipt[]}
  | {kind: 'rename'; prepared: PreparedRename}
  | {kind: 'done'; filename: string; receiptId: string; isUndone: boolean};

// Cc is control characters, Cf the invisible format ones (direction overrides, zero-width joiners).
const UNSAFE_IN_A_NAME = /[/\\:\p{Cc}\p{Cf}]/u;

export const isValidStem = (stem: string) => stem.length > 0 && stem.length <= 100 && stem === stem.trim() && !stem.startsWith('.') && !UNSAFE_IN_A_NAME.test(stem);

export const stemOf = ({filename, extension}: PreparedRename) => (extension && filename.endsWith(extension) ? filename.slice(0, -extension.length) : filename);

export function fileSections(view: FilesView, query: string, text: Text): Section[] {
  if (view.kind === 'rename') {
    const {prepared} = view;
    const rows: Item[] = [
      {id: 'aux-rename-apply', kind: 'aux-rename-apply', title: text('useName', `${query}${prepared.extension}`), actionLabel: text('actionApply')},
      ...(Number.isInteger(prepared.accountId)
        ? [{id: 'aux-rename-suggest', kind: 'aux-rename-suggest', title: text('suggestName'), subtitle: text('suggestNameSubtitle'), actionLabel: text('actionSuggest')} as const]
        : []),
      {id: 'aux-rename-cancel', kind: 'aux-files-list', title: text('cancelRename')},
      {id: 'aux-rename-drag', kind: 'aux-rename-drag', title: text('dragOriginal'), subtitle: text('dragOriginalSubtitle'), actionLabel: text('actionDrag')},
    ];
    return [{id: 'aux-rename', title: text('renameFile', prepared.filename), items: rows}];
  }
  if (view.kind === 'done')
    return [
      {
        id: 'aux-renamed',
        title: view.isUndone ? text('nameRestored') : text('renamedTo', view.filename),
        items: [
          ...(view.isUndone ? [] : [{id: 'aux-rename-undo', kind: 'aux-rename-undo', title: text('undoRename'), actionLabel: text('actionUndo')} as const]),
          {id: 'aux-files-list', kind: 'aux-files-list', title: text('backToRecentFiles')},
        ],
      },
    ];
  const needle = query.trim().toLocaleLowerCase();
  const title = text('recentFiles');
  const files: Item[] = view.files
    .filter(file => file.name.toLocaleLowerCase().includes(needle))
    .map(file => ({
      id: `aux-file:${file.id}`,
      kind: 'aux-file',
      file,
      title: file.name,
      subtitle: file.available ? file.sourceHost : text('movedOrUnavailable'),
      actionLabel: text(file.source === 'chosen' ? 'actionShow' : 'actionRename'),
    }));
  const receipts: Section[] = view.receipts.map(receipt =>
    receipt.phase === 'complete'
      ? {id: `aux-receipt:${receipt.id}`, title: text('sectionRecentRename'), items: [{id: `aux-receipt-undo:${receipt.id}`, kind: 'aux-receipt-undo', receiptId: receipt.id, title: text('undoFile', receipt.filename), actionLabel: text('actionUndo')}]}
      : {id: `aux-receipt:${receipt.id}`, title: text('sectionRenameRecovery'), items: [{id: `aux-receipt-note:${receipt.id}`, kind: 'note', title: receipt.filename, subtitle: text(receipt.phase === 'needs-review' ? 'renameNeedsReview' : 'renameNeedsRecovery')}]},
  );
  return [
    {id: 'aux-files-back', title, items: [{id: 'aux-files-back', kind: 'aux-files-back', title: text('backToCommands')}]},
    ...(files.length ? [{id: 'aux-files', title, items: files}] : []),
    ...receipts,
  ];
}
