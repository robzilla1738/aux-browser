// Ref-counted @pierre/diffs Virtualizer per scroll container, enabled automatically for diffs over 200 lines.
import {Virtualizer, type FileDiffMetadata} from '@pierre/diffs';
import {useEffect, useState} from 'react';

export const VIRTUALIZE_DIFF_LINES = 200;

type Entry = {virtualizer: Virtualizer; refs: number};
const containerPool = new WeakMap<HTMLElement, Entry>();

/** Total rendered line count across all hunks of a parsed diff. */
export function diffLineCount(diff: Pick<FileDiffMetadata, 'hunks'>): number {
  let lines = 0;
  for (const hunk of diff.hunks) {
    lines += Math.max(hunk.unifiedLineCount ?? 0, hunk.splitLineCount ?? 0, hunk.deletionCount + hunk.additionCount);
  }
  return lines;
}

export function shouldVirtualizeDiff(diff: Pick<FileDiffMetadata, 'hunks'>): boolean {
  return diffLineCount(diff) > VIRTUALIZE_DIFF_LINES;
}

/** Acquires a shared Virtualizer bound to `container`; releases and cleans it up when the last consumer leaves. */
export function acquireDiffVirtualizer(container: HTMLElement): {virtualizer: Virtualizer; release(): void} {
  let entry = containerPool.get(container);
  if (!entry) {
    const virtualizer = new Virtualizer({overscrollSize: 600, intersectionObserverMargin: 400});
    virtualizer.setup(container);
    entry = {virtualizer, refs: 0};
    containerPool.set(container, entry);
  }
  entry.refs += 1;
  let released = false;
  return {
    virtualizer: entry.virtualizer,
    release() {
      if (released) return;
      released = true;
      const current = containerPool.get(container);
      if (!current || current !== entry) return;
      current.refs -= 1;
      if (current.refs <= 0) {
        containerPool.delete(container);
        current.virtualizer.cleanUp();
      }
    },
  };
}

/** Provides a ref-counted @pierre/diffs Virtualizer while `enabled` and a scroll container element is mounted. */
export function useDiffVirtualizer(container: HTMLElement | null | undefined, enabled: boolean): Virtualizer | undefined {
  const [virtualizer, setVirtualizer] = useState<Virtualizer>();
  useEffect(() => {
    if (!enabled || !container || typeof window === 'undefined' || typeof IntersectionObserver !== 'function') {
      setVirtualizer(undefined);
      return;
    }
    const handle = acquireDiffVirtualizer(container);
    setVirtualizer(handle.virtualizer);
    return () => {
      handle.release();
      setVirtualizer(undefined);
    };
  }, [container, enabled]);
  return virtualizer;
}
