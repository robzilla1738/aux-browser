import {createHash} from 'node:crypto';
import {wrapAgentMessage} from './agent-message.ts';

const ID_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
/** A coding chat's id (13.1): the same for the same account, starting chat and tool call, so a retried call finds its chat,
 * and shaped as every chat id is (16 of `0-9a-zA-Z`, as Aux's `nanoid` makes them): a hash's bytes mapped as nanoid maps
 * random ones, the next round's hash taken while short. */
export function coderChatId(accountId: number, starterId: string, toolCallId: string): string {
  let id = '';
  for (let round = 0; id.length < 16; round++) {
    for (const byte of createHash('sha256').update(`${accountId}:${starterId}:${toolCallId}:${round}`).digest()) if ((byte & 63) < 62 && id.length < 16) id += ID_ALPHABET[byte & 63];
  }
  return id;
}

const RETRIES_MS = [5_000, 30_000, 120_000];
/** The sentence a report without text sends (13.1; words: DM-7). */
export const coderAnswered = (coderId: string) => `Aux Code ${coderId} finished its run: its last message to you is its answer.`;

type Report = {requestId: string; id?: string; status: string; text?: string; wake?: boolean};
type Chat = {id: string; title?: string | null; archivedAt?: unknown; trigger?: {type?: string; starterId?: string} | null; toolState?: Record<string, unknown> | null;
  steeringMessages?: {role?: string; metadata?: Record<string, unknown>}[]};
type SystemMessage = {role: 'system-message'; kind: string; content: string; metadata: Record<string, unknown>; timestamp: number};
export interface CoderReportDeps {
  get(accountId: number, id: string): Chat | undefined;
  update(accountId: number, id: string, fields: Record<string, unknown>): unknown;
  transcript(accountId: number, id: string): Promise<{role?: string; metadata?: Record<string, unknown>}[]>;
  /** Sends the starter a system message; `wake` starts a turn of an idle starter. */
  send(accountId: number, starterId: string, message: SystemMessage, wake: boolean): Promise<void>;
  whenRecovered(accountId: number): Promise<void>;
  /** Managed work: refused once closing (then no retry). */
  admitted(): boolean;
  later(work: () => unknown, ms: number): void;
  log(message: string, fields: Record<string, unknown>): void;
}

export function createCoderReports(deps: CoderReportDeps) {
  const draining = new Set<string>();
  const reportId = (report: Report) => report.id ?? report.requestId;
  const pending = (coder: Chat) => ((coder.toolState?.coder as {pendingReports?: Report[]} | undefined)?.pendingReports ?? []);

  async function deliverReports(accountId: number, coderId: string, starterId: string, attempt = 0): Promise<void> {
    await deps.whenRecovered(accountId);
    const key = `${accountId}:${coderId}`;
    if (draining.has(key)) return;
    draining.add(key);
    try {
      for (;;) {
        const coder = deps.get(accountId, coderId), report = coder && pending(coder)[0];
        if (!coder || !report) return;
        const id = reportId(report), starter = deps.get(accountId, starterId);
        // Already delivered: the starter's steering messages or transcript hold this coding chat's message with that id.
        const same = (message: {role?: string; metadata?: Record<string, unknown>}) => message.role === 'system-message' && message.metadata?.fromSessionId === coderId
          && (message.metadata.reportId ?? message.metadata.requestId) === id;
        const delivered = !!starter && ((starter.steeringMessages ?? []).some(same) || (await deps.transcript(accountId, starterId)).some(same));
        if (!delivered) {
          const metadata = {fromSessionId: coderId, fromTitle: coder.title ?? '', report: report.status, requestId: report.requestId, ...report.id ? {reportId: report.id} : {}};
          await deps.send(accountId, starterId, report.text
            ? {role: 'system-message', kind: 'agent_message', content: wrapAgentMessage({from: coderId, title: coder.title, relation: 'subagent', text: report.text}), metadata: {...metadata, text: report.text}, timestamp: Date.now()}
            : {role: 'system-message', kind: 'coder_answered', content: coderAnswered(coderId), metadata, timestamp: Date.now()}, report.wake !== false);
        }
        const now = deps.get(accountId, coderId);
        if (!now) return;
        const coderState = (now.toolState?.coder ?? {}) as {pendingReports?: Report[]};
        deps.update(accountId, coderId, {toolState: {...now.toolState, coder: {...coderState, pendingReports: (coderState.pendingReports ?? []).filter(entry => reportId(entry) !== id)}}});
      }
    } catch (error) {
      deps.log('[CoderReportHook] Coder report failed', {accountId, coderId, attempt, error});
      const starter = deps.get(accountId, starterId);
      if (starter && !starter.archivedAt && deps.admitted() && attempt < RETRIES_MS.length)
        deps.later(() => deliverReports(accountId, coderId, starterId, attempt + 1), RETRIES_MS[attempt]!);
    } finally {
      draining.delete(key);
    }
  }
  return {
    deliverReports,
    async resumeAll(accountId: number, coders: Chat[]) {
      await Promise.all(coders.filter(coder => coder.trigger?.starterId && pending(coder).length).map(coder => deliverReports(accountId, coder.id, coder.trigger!.starterId!)));
    },
  };
}
