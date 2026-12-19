// A file of a Project on an SSH host, opened from the Project's page in Aux's Files editor: the
// editor a host chat's Code card uses, reading and saving the file in the Project's folder there (projects.hostFile,
// projects.saveHostFile), never a copy on this Mac, formatted and checked by the host's formatter and language servers as a
// host chat's editor is (projects.hostEditorTools and the rest). The page has no chat: it offers nothing that goes to one.
import {useMemo} from 'react';
import type {CodeApi} from '../chat/code/data.ts';
import {CodeHostContext, type FileHost} from '../chat/code/parts.tsx';
import {CodeFileView} from '../chat/code/QuickOpen.tsx';
import type {Daemon} from '../platform/daemon.ts';
import type {AppEnv} from './env.ts';

// The editor's calls, as the Project's procedures for its folder on the host.
const QUERIES: Readonly<Record<string, string>> = {file: 'projects.hostFile', editorTools: 'projects.hostEditorTools'};
const MUTATIONS: Readonly<Record<string, string>> = {saveFile: 'projects.saveHostFile', formatFile: 'projects.hostFormatFile',
  lspDiagnostics: 'projects.hostLspDiagnostics', lspHover: 'projects.hostLspHover', lspDefinition: 'projects.hostLspDefinition',
  lspReferences: 'projects.hostLspReferences'};

/** The editor's calls for a Project's file on its host: its read and save, and the host's formatter and language servers. */
export const hostFileApi = (daemon: Pick<Daemon, 'query' | 'mutate'>, accountId: number, projectId: string): CodeApi => ({
  accountId,
  query: async (procedure, input = {}) => {
    const path = QUERIES[procedure];
    if (!path) throw new Error(`A Project’s page has no ${procedure}.`);
    return await daemon.query(path, {accountId, projectId, ...input}) as never;
  },
  mutate: async (procedure, input = {}) => {
    const path = MUTATIONS[procedure];
    if (!path) throw new Error(`A Project’s page has no ${procedure}.`);
    return await daemon.mutate(path, {accountId, projectId, ...input}) as never;
  },
});

export default function ProjectHostFile({env, projectId, name, onClose}: {env: AppEnv; projectId: string; name: string; onClose(): void}) {
  const host = useMemo<FileHost>(() => ({
    api: hostFileApi(env.daemon, Number(env.accountId), projectId),
    // Its drafts and reads are the Project's own, apart from any chat's.
    sessionId: `project:${projectId}`,
    toast: (kind, title, action) => env.toaster.show({kind, title, ...(action ? {action} : {})}),
  }), [env, projectId]);
  return (
    <CodeHostContext value={host}>
      <div className="app-host-file">
        <CodeFileView path={name} openIn={undefined} onClose={onClose} />
      </div>
    </CodeHostContext>
  );
}
