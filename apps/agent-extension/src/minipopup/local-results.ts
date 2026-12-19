import type {Daemon} from '../platform/daemon.ts';

export type LocalResult = {kind: 'app' | 'file'; path: string; title: string; key: string; bundleId?: string; icon?: string};

export async function listLauncherApps(daemon: Daemon): Promise<LocalResult[]> {
  return await daemon.query('launcher.apps') as LocalResult[];
}

export async function searchLauncherFiles(daemon: Daemon, query: string, signal: AbortSignal): Promise<LocalResult[]> {
  return await daemon.query('launcher.files', {query}, signal) as LocalResult[];
}

export async function actOnLocalResult(daemon: Daemon, item: LocalResult, action: 'open' | 'reveal'): Promise<void> {
  await daemon.mutate('launcher.act', {action, kind: item.kind, path: item.path, key: item.key});
}

/** Feed a selected file through the exact composer path used by a drop, including image and binary attachments. */
export async function launcherFile(daemon: Daemon, item: LocalResult): Promise<File> {
  const response = await daemon.post('/launcher/selection', {action: 'attach', kind: item.kind, path: item.path, key: item.key});
  if (!response.ok) {
    const reply = await response.json().catch(() => undefined) as {error?: {message?: string}} | undefined;
    throw new Error(reply?.error?.message || response.statusText);
  }
  return new File([await response.blob()], item.title);
}
