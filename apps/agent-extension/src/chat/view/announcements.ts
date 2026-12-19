import type {Session} from '../session/store.ts';
import type {Row} from '../rows.ts';
import {plainText} from '../plain-text.ts';
import {t} from '../../strings/t.ts';
import {toolTitle} from './words.ts';

export const ANNOUNCEMENTS_KEY = 'aux.chat-screen-reader.v1';
export const ANNOUNCEMENT_GAP = 2_000;
export type AnnouncementLevel = 'status' | 'messages' | 'steps';
export const announcementLevel = (value: unknown): AnnouncementLevel => value === 'messages' || value === 'steps' ? value : 'status';

type Snapshot = {
  phase: 'idle' | 'running' | 'asked' | 'approval' | 'failed' | 'stopped';
  request: string | undefined;
  message: {id: string; text: string} | undefined;
  step: {id: string; text: string} | undefined;
};

/** Read from the real transcript even while a fold or virtualization hides the current step. */
export function activitySnapshot(session: Session | undefined, rows: readonly Row[], isStreaming: boolean, level: AnnouncementLevel = 'steps'): Snapshot {
  const waiting = session?.status === 'suspended' ? session.suspension : undefined;
  const last = rows.at(-1);
  const run = last?.type === 'assistant-activity' ? last : undefined;
  const tail = run?.items.at(-1);
  let phase: Snapshot['phase'] = 'idle';
  if (waiting) phase = waiting.kind === 'ask-user-question' ? 'asked' : 'approval';
  else if (isStreaming || session?.status === 'running') phase = 'running';
  else if (session?.status === 'interrupted' || session?.status === 'aborted' || (tail?.kind === 'error' && tail.stopReason === 'aborted')) phase = 'stopped';
  else if (last?.type === 'error' || tail?.kind === 'error' || session?.status === 'errored') phase = 'failed';
  const request = waiting ? waiting.suspensionId ?? waiting.id ?? waiting.toolCallId : undefined;
  if (level === 'status') return {phase, request, message: undefined, step: undefined};
  const tool = tail?.kind === 'steps' ? tail.steps.at(-1) : undefined;
  const step = level === 'steps' && phase === 'running' && tool?.kind === 'tool' && tool.state === 'running'
    ? {id: tool.id, text: toolTitle(tool).action || t('Running a tool')}
    : undefined;
  const content = run?.items.findLast(item => item.kind === 'content' && (!run.isStreaming || item !== tail));
  let message: Snapshot['message'];
  if (run && content?.kind === 'content') {
    const words = Array.from(plainText(content.text.slice(0, 2_000)).replace(/\s+/g, ' ').trim());
    if (words.length) message = {id: `${run.key}:${content.key}`, text: words.length > 280 ? `${words.slice(0, 280).join('')}…` : words.join('')};
  }
  return {phase, request, message, step};
}

const phaseWords = (phase: Snapshot['phase']) => {
  switch (phase) {
    case 'running': return t('Agent working.');
    case 'asked': return t('Agent has a question.');
    case 'approval': return t('Agent needs approval.');
    case 'failed': return t('Agent run failed.');
    case 'stopped': return t('Agent run stopped.');
    case 'idle': return t('Agent finished.');
  }
};

export function activitySince(previous: Snapshot | undefined, current: Snapshot, level: AnnouncementLevel) {
  const waiting = current.phase === 'approval' || current.phase === 'asked';
  const changed = previous?.phase !== current.phase || (waiting && previous.request !== current.request);
  const status = changed && (waiting || previous !== undefined);
  const canSpeakDetail = !!previous && !waiting && current.phase !== 'failed' && current.phase !== 'stopped';
  return {
    urgent: status && waiting ? phaseWords(current.phase) : undefined,
    status: status && !waiting ? phaseWords(current.phase) : undefined,
    message: canSpeakDetail && level !== 'status' && current.message?.id !== previous.message?.id ? current.message?.text : undefined,
    step: canSpeakDetail && level === 'steps' && current.step?.id !== previous.step?.id ? current.step?.text : undefined,
  };
}
