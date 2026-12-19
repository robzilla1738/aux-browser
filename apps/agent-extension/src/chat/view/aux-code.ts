import {createContext} from 'react';
import {t} from '../../strings/t.ts';
import {activityLine} from './live-activity.ts';

/** An Aux Code agent's preview item: the fields the tab and the card read. */
export type AuxCodeAgent = {
  id: string;
  title?: string;
  cwd?: string;
  status?: string;
  waiting?: boolean;
  previewText?: string;
  model?: {provider: string; modelId: string} | null;
  createdAt?: string;
  updatedAt?: string;
  latestRun?: {startedAt?: string};
  trigger?: {starterId?: string} | null;
};
export type AgentStatus = 'starting' | 'working' | 'waiting' | 'needs-you' | 'done' | 'failed' | 'stopped';

export const STATUS_WORDS: Readonly<Record<AgentStatus, string>> = {starting: t('Starting'), working: t('Working'), waiting: t('Waiting'), 'needs-you': t('Needs you'), done: t('Done'), failed: t('Failed'), stopped: t('Stopped')};

/** The agents this chat started, newest first. */
export const agentsOf = (items: readonly AuxCodeAgent[], chatId: string): AuxCodeAgent[] =>
  items.filter(item => item.trigger?.starterId === chatId).toSorted((a, b) => (Date.parse(b.createdAt ?? '') || 0) - (Date.parse(a.createdAt ?? '') || 0));

export function statusOf(agent: AuxCodeAgent | undefined): AgentStatus {
  if (!agent) return 'starting';
  switch (agent.status) {
    case 'running':
      return 'working';
    case 'suspended':
      return 'needs-you';
    case 'interrupted':
    case 'aborted':
      return 'stopped';
    default:
      return agent.waiting ? 'waiting' : agent.status === 'errored' ? 'failed' : 'done';
  }
}

export function agentLine(status: AgentStatus, agent: AuxCodeAgent, calls: readonly unknown[]): string {
  switch (status) {
    case 'needs-you':
      return agent.previewText || t('Waiting for your answer');
    case 'stopped':
      return t('Stopped');
    case 'waiting':
      return agent.previewText || t('Waiting for its background work');
    case 'done':
      return agent.previewText?.replace(/\s+/g, ' ').trim() || t('Finished');
    default:
      return activityLine({isRunning: status === 'working' || status === 'starting', calls, hasFailed: status === 'failed', lastText: agent.previewText});
  }
}

/** The tab's second line is for an active agent: not one done or still starting. */
export const showsLine = (status: AgentStatus): boolean => status !== 'done' && status !== 'starting';

/** The folder an agent works in, by its last part. */
export const folderOf = (cwd: string | undefined): string => (cwd ?? '').replace(/\/+$/, '').split('/').at(-1) ?? '';

/** Whether any agent is still under way, so the list is read again each second. */
export const isUnderWay = (agents: readonly AuxCodeAgent[]): boolean => agents.some(agent => ['starting', 'working', 'waiting'].includes(statusOf(agent)));

/** The page's Aux Code agents for the hand-off card's status, and showing them all in the side panel where it has one. */
export type AuxCodeHost = {agents: readonly AuxCodeAgent[]; showAll?(): void};
export const AuxCodeContext = createContext<AuxCodeHost | undefined>(undefined);
