// The curation module's page lock (memoryCuration.mjs takes it before it writes or removes a page) as admitted work.
import type {WriteBoundary} from '../boundary.ts';
import type {lockFor as pageLockFor} from '../services/memory-files.ts';

/**
 * The page lock the curation module takes before it writes or removes a page, as admitted work. The module removes a
 * page (an expired daily page, or one curation's plan drops) with its own `rm` under this lock, and makes the page's
 * folder there too, so the hold is what puts them inside the write boundary: ownership is asserted and admission
 * checked when the lock is taken, and the boundary holds an awaited operation until it is released. The hold only ever
 * resolves, so a pass that fails is not unknown work at shutdown; a refused admission releases the page lock and fails
 * the write.
 */
export function admittedPageLock(boundary: Pick<WriteBoundary, 'awaited'>, lockFor: typeof pageLockFor) {
  return (file: string) => ({
    async acquire(): Promise<Disposable & {release(): void}> {
      const lock = await lockFor(file).acquire();
      let end!: () => void;
      const held = new Promise<void>(resolve => { end = resolve; });
      try {
        void boundary.awaited(() => held);
      } catch (error) {
        lock.release();
        throw error;
      }
      const release = () => {
        lock.release();
        end();
      };
      return {release, [Symbol.dispose]: release};
    },
  });
}
