// Settings › Developers and Skills & MCPs › Skills: the custom tools a workspace and the person's own folders define
// (.aux/tools/ and .opencode/tools/, `code.customTools`), and trusting a workspace's own in one switch (`code.setCustomToolsTrust`).
import type {Project} from './projects.ts';
import {t} from '../../strings/t.ts';

export type TrustStatus = 'trusted' | 'owner' | 'untrusted';
export type CustomTool = {name: string; filePath: string; source: 'project' | 'global'; description: string; trusted: boolean; error?: string};
export type CustomTools = {cwd: string | null; trustStatus: TrustStatus; fingerprint: string; tools: CustomTool[]};
export type TrustReply = {cwd: string; trusted: boolean; fingerprint: string};

/** A daemon from before custom tools answers null (or nothing like it): the section stays out of the page. */
export const isCustomTools = (reply: unknown): reply is CustomTools => {
  const found = reply as Partial<CustomTools> | null;
  return !!found && typeof found === 'object' && Array.isArray(found.tools) && typeof found.trustStatus === 'string';
};

/** An empty workspace is left out, so the daemon answers with the global tools alone. */
export const toolsInput = (accountId: number, cwd: string) => ({accountId, ...(cwd ? {cwd} : {})});

/** The folders of the projects still in use, each once, in their order. */
export const workspaceOptions = (projects: readonly Project[]): {value: string; label: string}[] => {
  const seen = new Set<string>();
  const options = [{value: '', label: t('No workspace')}];
  for (const project of projects) {
    const path = project.workspacePath?.trim();
    if (!path || project.archivedAt || seen.has(path)) continue;
    seen.add(path);
    options.push({value: path, label: project.name || path});
  }
  return options;
};

export const hasProjectTools = (found: CustomTools): boolean => !!found.cwd && found.tools.some(tool => tool.source === 'project');
export const trustWord = (status: TrustStatus): string => (status === 'owner' ? t('Owner-trusted') : status === 'trusted' ? t('Trusted') : t('Untrusted'));
export const trustNote = (status: TrustStatus): string =>
  status === 'owner' ? t('This folder is yours, so its tools always load.') : status === 'trusted' ? t('Its project tools load in chats here.') : t('Its project tools stay off until you trust this folder.');
export const sourceWord = (tool: CustomTool): string => (tool.source === 'project' ? t('Project') : t('Global'));
export const summaryLine = (found: CustomTools): string =>
  !found.tools.length ? t('No custom tools found.') : found.tools.length === 1 ? t('1 tool') : t('{1} tools', found.tools.length);
