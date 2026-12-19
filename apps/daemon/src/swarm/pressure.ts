import type {SwarmBoard} from './board.ts';
import {availableBytes, LOW_STORAGE_BYTES} from './storage.ts';

type Reading = {availableGB: number; area: 'aux' | 'project'};
type Watch = {reading: Reading | undefined; timer?: ReturnType<typeof setTimeout>};
type Read = (folder: string) => Promise<number | undefined>;

/** Check the daemon's volume even when all worktrees are on external storage.
 * Never delay an RPC or write the warning to a disk that may already be full. */
export class SwarmPressure {
  readonly #watching = new Map<SwarmBoard, Watch>();
  readonly #read: Read;
  constructor(read: Read = availableBytes) {
    this.#read = read;
  }

  observe(board: SwarmBoard, changed: () => void) {
    const current = this.#watching.get(board);
    const active = !board.meta.archivedAt && !board.meta.done && !board.meta.stopped
      && Object.values(board.members).some(member => member.state === 'working');
    if (!active) {
      if (current) {
        clearTimeout(current.timer);
        this.#watching.delete(board);
      }
      return;
    }
    if (current) return current.reading;
    const watch: Watch = {reading: undefined};
    this.#watching.set(board, watch);
    const sample = async () => {
      const paths = new Set([board.dir, board.meta.folder, board.meta.cwd]);
      for (const member of Object.values(board.members)) {
        if (member.state !== 'killed') paths.add(member.workspace.path);
      }
      const readings = await Promise.all([...paths].filter((p): p is string => !!p).map(async folder => ({
        folder, bytes: await this.#read(folder).catch(() => undefined),
      })));
      if (this.#watching.get(board) !== watch) return;
      let lowest = LOW_STORAGE_BYTES;
      let next: Reading | undefined;
      for (const {folder, bytes} of readings) {
        if (bytes === undefined || bytes >= lowest) continue;
        lowest = bytes;
        next = {area: folder === board.dir ? 'aux' : 'project', availableGB: Math.floor(bytes / 100_000_000) / 10};
      }
      const prior = watch.reading;
      watch.reading = next;
      watch.timer = setTimeout(() => void sample(), 15_000);
      watch.timer.unref?.();
      if (prior?.area !== next?.area || prior?.availableGB !== next?.availableGB) changed();
    };
    void sample();
  }

  close() {
    for (const watch of this.#watching.values()) clearTimeout(watch.timer);
    this.#watching.clear();
  }
}
