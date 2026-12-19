import {t} from '../../strings/t.ts';

export const GITHUB_TASK_STORAGE = 'aux.githubTasks.v1';
export const GITHUB_TASK_FRESH_MS = 10 * 60_000;
export const githubDraftId = (value: string | null) => value && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(value) ? value : undefined;

export function githubTaskUrl(value: string | undefined) {
  const url = value && URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port || url.username || url.password) return undefined;
  const match = /^\/([a-z\d-]+)\/([a-z\d_.-]+)\/(pull|issues)\/([1-9]\d{0,9})(?:\/|$)/i.exec(url.pathname);
  if (!match || !['pull', 'issues'].includes(match[3]!)) return undefined;
  url.search = '';
  if (url.href.length > 2048) return undefined;
  return {url: url.href, pullRequest: match[3] === 'pull', label: `${match[1]}/${match[2]}#${match[4]}`};
}

export function githubProjectLink(value: string | undefined): string | undefined {
  const url = value && URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port || url.username || url.password ||
    !/^\/[a-z\d-]+\/[a-z\d_.-]+(?:\/(?:tree|blob|pull)\/.+)?\/?$/i.test(url.pathname)) return undefined;
  url.search = '';
  url.hash = '';
  return url.href.length <= 2048 ? url.href : undefined;
}

export type GitHubDraft = {id: string; url: string; pullRequest: boolean; label: string; selected: string; at: number};

export type GitHubDraftHandoff = GitHubDraft & {accountId: number; spaceId?: string};

export function githubDraftText(draft: GitHubDraft) {
  const source = draft.pullRequest ? t('GitHub pull request {1}', draft.label) : t('GitHub issue {1}', draft.label);
  const quote = draft.selected ? `\n\n${t('Selected from GitHub')}\n${draft.selected.split('\n').map(line => `> ${line}`).join('\n')}` : '';
  return `${source}\n${draft.url}${quote}\n\n`;
}
