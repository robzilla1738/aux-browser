// Collapsible changed-file directory tree with optional hide-test-files filter and progressive 4-file batching.
import {ChevronDown, ChevronRight, FileCode, FlaskConical, Folder, FolderOpen, FolderTree, MessageSquare} from 'lucide-react';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {t} from '../../strings/t.ts';
import type {ChangedFileEntry} from './code.ts';
import {LineCounts} from './parts.tsx';

export const DIFF_BATCH_SIZE = 4;
export const HIDE_TESTS_KEY = 'aux.code.hideTestFiles';

const TEST_PATH_DIR = /(?:^|\/)(?:__tests__|__mocks__|tests?|specs?)\//i;
const TEST_FILE_SUFFIX = /(?:\.(?:test|spec|stories|e2e)\.[^./]+$|_test\.go$|Test\.(?:swift|kt|java|cs|py|rs)$)/;

/** Whether a repo-relative path is a test, spec, mock, or story file. */
export function isTestFile(path: string): boolean {
  return TEST_PATH_DIR.test(path) || TEST_FILE_SUFFIX.test(path);
}

export type DiffTreeNode =
  | {kind: 'dir'; name: string; path: string; children: DiffTreeNode[]}
  | {kind: 'file'; name: string; path: string; entry: ChangedFileEntry};

type MutableDir = {name: string; path: string; dirs: Map<string, MutableDir>; files: {name: string; path: string; entry: ChangedFileEntry}[]};

function compressDir(dir: MutableDir): DiffTreeNode {
  let current = dir;
  let label = dir.name;
  while (current.dirs.size === 1 && current.files.length === 0) {
    const [only] = current.dirs.values();
    current = only!;
    label = `${label}/${current.name}`;
  }
  const childDirs = [...current.dirs.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(compressDir);
  const childFiles: DiffTreeNode[] = [...current.files]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(file => ({kind: 'file', name: file.name, path: file.path, entry: file.entry}));
  return {kind: 'dir', name: label, path: current.path, children: [...childDirs, ...childFiles]};
}

/** Builds a compact hierarchical tree from changed files, compressing single-child folder chains. */
export function buildDiffTree(files: readonly ChangedFileEntry[]): DiffTreeNode[] {
  const root: MutableDir = {name: '', path: '', dirs: new Map(), files: []};
  for (const entry of files) {
    const parts = entry.path.split('/').filter(Boolean);
    const name = parts.pop() ?? entry.path;
    let folder = root;
    let prefix = '';
    for (const part of parts) {
      prefix = prefix ? `${prefix}/${part}` : part;
      let child = folder.dirs.get(part);
      if (!child) {
        child = {name: part, path: prefix, dirs: new Map(), files: []};
        folder.dirs.set(part, child);
      }
      folder = child;
    }
    folder.files.push({name, path: entry.path, entry});
  }
  const dirs = [...root.dirs.values()].sort((a, b) => a.name.localeCompare(b.name)).map(compressDir);
  const topFiles: DiffTreeNode[] = [...root.files]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(file => ({kind: 'file', name: file.name, path: file.path, entry: file.entry}));
  return [...dirs, ...topFiles];
}

/** Progressive 4-file batching: reveals the first 4 files immediately and advances in 4-file batches on scroll or request. */
export function useProgressiveBatch(total: number, resetKey: string, batchSize = DIFF_BATCH_SIZE) {
  const [limit, setLimit] = useState(batchSize);
  const lastKey = useRef(resetKey);
  if (lastKey.current !== resetKey) {
    lastKey.current = resetKey;
    if (limit !== batchSize) setLimit(batchSize);
  }
  const visibleCount = Math.min(total, Math.max(batchSize, limit));
  const remaining = Math.max(0, total - visibleCount);
  const loadMore = useCallback(() => {
    setLimit(current => Math.min(total, current + batchSize));
  }, [total, batchSize]);
  const revealIndex = useCallback((index: number) => {
    if (index < 0) return;
    setLimit(current => (index + 1 > current ? Math.ceil((index + 1) / batchSize) * batchSize : current));
  }, [batchSize]);
  const [sentinel, setSentinel] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!sentinel || remaining <= 0 || typeof IntersectionObserver !== 'function') return;
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) loadMore();
      },
      {rootMargin: '200px 0px'},
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [sentinel, remaining, loadMore]);
  return {visibleCount, remaining, loadMore, revealIndex, setSentinel};
}

function TreeBranch({
  node,
  depth,
  activePath,
  commentCounts,
  collapsed,
  onToggleDir,
  onSelectFile,
}: {
  node: DiffTreeNode;
  depth: number;
  activePath?: string | undefined;
  commentCounts: ReadonlyMap<string, number>;
  collapsed: ReadonlySet<string>;
  onToggleDir(path: string): void;
  onSelectFile(path: string): void;
}) {
  if (node.kind === 'dir') {
    const isOpen = !collapsed.has(node.path);
    return (
      <li role="treeitem" aria-expanded={isOpen} aria-selected={false} className="code-tree__item">
        <button
          type="button"
          className="code-row code-tree__row"
          style={{paddingInlineStart: `${8 + depth * 14}px`}}
          title={node.path}
          onClick={() => onToggleDir(node.path)}
        >
          {isOpen ? <ChevronDown size={13} strokeWidth={2} className="code-tree__chevron" aria-hidden /> : <ChevronRight size={13} strokeWidth={2} className="code-tree__chevron" aria-hidden />}
          {isOpen ? <FolderOpen size={14} strokeWidth={1.75} className="code-muted" aria-hidden /> : <Folder size={14} strokeWidth={1.75} className="code-muted" aria-hidden />}
          <span className="code-row__name aux-ltr">{node.name}</span>
        </button>
        {isOpen ? (
          <ul role="group" className="code-tree__group">
            {node.children.map(child => (
              <TreeBranch
                key={child.kind === 'dir' ? `d:${child.path}` : `f:${child.path}`}
                node={child}
                depth={depth + 1}
                activePath={activePath}
                commentCounts={commentCounts}
                collapsed={collapsed}
                onToggleDir={onToggleDir}
                onSelectFile={onSelectFile}
              />
            ))}
          </ul>
        ) : null}
      </li>
    );
  }
  const comments = commentCounts.get(node.path) ?? 0;
  const isSelected = activePath === node.path;
  return (
    <li role="treeitem" aria-selected={isSelected} className="code-tree__item">
      <button
        type="button"
        className="code-row code-tree__row"
        data-active={isSelected || undefined}
        style={{paddingInlineStart: `${22 + depth * 14}px`}}
        title={node.path}
        onClick={() => onSelectFile(node.path)}
      >
        <FileCode size={14} strokeWidth={1.75} className="code-muted" aria-hidden />
        <span className="code-row__name aux-ltr" data-deleted={node.entry.status === 'deleted' || undefined}>
          {node.name}
        </span>
        {comments > 0 ? (
          <span className="code-tree__comments code-tabular" title={t('Comments')}>
            <MessageSquare size={11} strokeWidth={2} aria-hidden />
            {comments}
          </span>
        ) : null}
        <LineCounts added={node.entry.added} removed={node.entry.removed} />
      </button>
    </li>
  );
}

/** Collapsible directory tree over changed files with optional hide-test-files toggle. */
export function DiffFileTree({
  files,
  hiddenTestCount,
  hideTests,
  onToggleHideTests,
  activePath,
  commentCounts,
  defaultOpen = false,
  onSelectFile,
}: {
  files: readonly ChangedFileEntry[];
  hiddenTestCount: number;
  hideTests: boolean;
  onToggleHideTests(): void;
  activePath?: string | undefined;
  commentCounts: ReadonlyMap<string, number>;
  defaultOpen?: boolean;
  onSelectFile(path: string): void;
}) {
  const [isOpen, setOpen] = useState(defaultOpen);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const tree = useMemo(() => buildDiffTree(files), [files]);
  const hasTests = hideTests ? hiddenTestCount > 0 : files.some(file => isTestFile(file.path));

  const toggleDir = (path: string) => {
    setCollapsed(current => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  return (
    <section className="code-tree" aria-label={t('Files')}>
      <div className="code-tree__head">
        <button type="button" className="code-tree__toggle" aria-expanded={isOpen} onClick={() => setOpen(value => !value)}>
          <ChevronRight className="code-chevron" data-open={isOpen || undefined} size={13} strokeWidth={2} aria-hidden />
          <FolderTree size={13} strokeWidth={1.75} aria-hidden />
          <span>{t('Files')}</span>
          <span className="code-muted code-tabular">{files.length}</span>
        </button>
        <span className="code-card__space" />
        {hasTests ? (
          <button
            type="button"
            className="code-tree__filter"
            aria-pressed={hideTests}
            onClick={onToggleHideTests}
          >
            <FlaskConical size={12} strokeWidth={1.75} aria-hidden />
            <span>{hideTests ? t('Tests hidden ({1})', hiddenTestCount) : t('Hide tests')}</span>
          </button>
        ) : null}
      </div>
      {isOpen ? (
        <ul role="tree" aria-label={t('Files')} className="code-tree__list">
          {tree.map(node => (
            <TreeBranch
              key={node.kind === 'dir' ? `d:${node.path}` : `f:${node.path}`}
              node={node}
              depth={0}
              activePath={activePath}
              commentCounts={commentCounts}
              collapsed={collapsed}
              onToggleDir={toggleDir}
              onSelectFile={onSelectFile}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
