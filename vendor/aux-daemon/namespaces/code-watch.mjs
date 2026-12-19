/* See THIRD_PARTY.md for applicable source credits. */
import {watch} from 'node:fs';

function nativeWatchFs() {
  try {
    const utilities = process._linkedBinding?.('aux_macos_utilities_builtin');
    return typeof utilities?.watchFs === 'function' ? utilities.watchFs.bind(utilities) : undefined;
  } catch {
    return undefined;
  }
}

function relativePosixPath(canonicalRoot, eventPath) {
  const root = canonicalRoot.length > 1 && canonicalRoot.endsWith('/') ? canonicalRoot.slice(0, -1) : canonicalRoot;
  if (eventPath === root) return '';
  if (root === '/') return eventPath.startsWith('/') ? eventPath.slice(1) : undefined;
  return eventPath.startsWith(`${root}/`) ? eventPath.slice(root.length + 1) : undefined;
}

/** One watch per folder, shared by every chat reading it; `changed(root, changes)` and `notify(accountId, sessionId)` run on
 * a debounced change, and `key` names a chat. */
export function createFolderWatch({changed, notify, key, watchFs = nativeWatchFs()}) {
  const useWatchFs = typeof watchFs === 'function' ? watchFs : undefined;
  /* See THIRD_PARTY.md for applicable source credits. */
  const fsWatchers = new Map(), rootsByChat = new Map();
  const ignored = /(^|\/)(node_modules|\.next|\.turbo|\.cache|out|dist|build|target|\.build|\.venv)(\/|$)|^\.git\/(objects|logs|lfs|modules|worktrees|aux-worktrees|aux-checkpoint-indexes|aux-worktree-cache)(\/|$)|^\.git\/.*\.lock$/;
  const metadata = /^\.git(\/|$)/;
  let sweep, stopped = false;
  const close = (root, entry) => {
    if (fsWatchers.get(root) !== entry) return;
    clearTimeout(entry.timer);
    entry.watcher.close();
    fsWatchers.delete(root);
    for (const id of entry.chats.keys()) rootsByChat.delete(id);
    if (!fsWatchers.size) { clearInterval(sweep); sweep = undefined; }
  };
  const unwatch = (accountId, sessionId) => {
    const id = key(accountId, sessionId), root = rootsByChat.get(id), entry = fsWatchers.get(root);
    if (!entry) return;
    rootsByChat.delete(id);
    entry.chats.delete(id);
    if (!entry.chats.size) close(root, entry);
  };
  const MAX_BATCH_PATHS = 256;
  const record = (root, current, event, rawFile) => {
    const file = String(rawFile ?? '').replaceAll('\\', '/');
    if (ignored.test(file)) return;
    const isMeta = !file || metadata.test(file);
    current.metadata ||= !file || (metadata.test(file) && file !== '.git/index');
    current.files ||= !file || file === '.git/index' || file.endsWith('.gitignore') || (event === 'rename' && !metadata.test(file));
    if (!file || file === '.git/index' || file.endsWith('.gitignore')) {
      current.fullRescan = true;
    } else if (!isMeta) {
      const bucket = event === 'rename' ? current.renamePaths : current.changedPaths;
      if (bucket.size >= MAX_BATCH_PATHS) current.fullRescan = true;
      else bucket.add(file);
    }
    if (current.timer) return;
    current.timer = setTimeout(() => {
      current.timer = null;
      const changes = {
        metadata: current.metadata,
        files: current.files,
        fullRescan: current.fullRescan,
        renamePaths: [...current.renamePaths],
        changedPaths: [...current.changedPaths],
      };
      current.metadata = current.files = current.fullRescan = false;
      current.renamePaths.clear();
      current.changedPaths.clear();
      changed(root, changes);
      for (const chat of current.chats.values()) notify(chat.accountId, chat.sessionId);
    }, 400);
    current.timer.unref?.();
  };
  const watchFolder = (root, accountId, sessionId) => {
    if (stopped) return false;
    const id = key(accountId, sessionId);
    if (rootsByChat.get(id) !== root) unwatch(accountId, sessionId);
    let entry = fsWatchers.get(root);
    if (!entry) {
      const current = {watcher: null, chats: new Map(), timer: null, metadata: false, files: false, fullRescan: false, renamePaths: new Set(), changedPaths: new Set()};
      if (useWatchFs) {
        let handle;
        try {
          handle = useWatchFs([root], {latencyMs: 100, fileEvents: true, watchRoot: true, persistent: false}, batch => {
            if (fsWatchers.get(root) !== current) return;
            const canonicalRoot = handle?.paths?.[0] ?? root;
            if (batch.mustRescan) {
              record(root, current, 'rename', '');
              return;
            }
            for (const ev of batch.events) {
              if (ev.mustScanSubDirs || ev.rootChanged) {
                record(root, current, 'rename', '');
                continue;
              }
              const rel = relativePosixPath(canonicalRoot, ev.path);
              if (rel === undefined) continue;
              record(root, current, (ev.created || ev.removed || ev.renamed) ? 'rename' : 'change', rel);
            }
          });
        } catch { return false; }
        current.watcher = {close: () => handle.stop()};
      } else {
        let watcher;
        try { watcher = watch(root, {recursive: true, persistent: false}); } catch { return false; }
        watcher.on('change', (event, name) => record(root, current, event, name));
        watcher.on('error', () => close(root, current));
        current.watcher = watcher;
      }
      entry = current;
      fsWatchers.set(root, entry);
      if (!sweep) {
        sweep = setInterval(() => {
          const expired = Date.now() - 90_000;
          for (const item of fsWatchers.values()) {
            for (const chat of item.chats.values()) if (chat.at < expired) unwatch(chat.accountId, chat.sessionId);
          }
        }, 30_000);
        sweep.unref?.();
      }
    }
    rootsByChat.set(id, root);
    entry.chats.set(id, {accountId, sessionId, at: Date.now()});
    return true;
  };
  const isWatching = root => fsWatchers.has(root);
  const stop = () => {
    stopped = true;
    for (const [root, entry] of fsWatchers) close(root, entry);
  };
  return {watchFolder, unwatch, isWatching, stop};
}
