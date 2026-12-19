import type {WriteBoundary} from '../../boundary.ts';
import {writeNewSessionFile} from '../../tools/session-tmp.ts';
import type {AskFirstContext, Card, CdpClient} from './client.ts';
import {ownScripts} from './rules.ts';

/** The chat now: `finalConfirm` is `runtimeConfig.finalConfirm`; `headless` is the engine's own test (no one to ask). */
export interface AskFirstChat {finalConfirm: boolean; readOnly: boolean; headless: boolean}

/**
 * `chat()` reads the chat's row now; `step()` the REPL step running; `suspend` raises an `action-confirmation` card and
 * answers the person's reply; `sessionDir` is the chat's folder. `raw` is the unwrapped client, for Aux's own host read.
 */
export function askFirstContext({chat, step, suspend, alwaysAllowed, grantAlways, sessionDir, boundary, raw, onIllegalWatch}: {
  chat(): AskFirstChat | undefined;
  step(): {stepId: string; toolCallId: string; signal?: AbortSignal} | undefined;
  suspend?(card: Card, signal?: AbortSignal): Promise<unknown>;
  alwaysAllowed?: AskFirstContext['alwaysAllowed'];
  grantAlways?: AskFirstContext['grantAlways'];
  sessionDir: string;
  boundary: Pick<WriteBoundary, 'awaited'>;
  raw: CdpClient;
  onIllegalWatch?: AskFirstContext['onIllegalWatch'];
}): AskFirstContext & {own: ReturnType<typeof ownScripts>} {
  const own = ownScripts();
  return {
    own,
    active() {
      const now = chat();
      return !!now && now.finalConfirm && !now.readOnly && !now.headless;
    },
    // Read only is the chat's access, not a setting of Ask first's: it holds with no one to ask too. A chat whose row is gone
    // (deleted while its REPL step still runs) has no access left to read, so nothing of the agent's reaches a page.
    readOnly: () => chat()?.readOnly !== false,
    step,
    ...suspend ? {ask: async (card: Card, signal?: AbortSignal) => {
      const answer = await suspend(card, signal);
      if (!answer || typeof answer !== 'object' || !('verdict' in answer)) return {confirmed: false};
      if (answer.verdict === 'confirm') {
        const always = ('always' in answer && answer.always === true) || ('decision' in answer && answer.decision === 'always-for-this-chat');
        return {confirmed: true, ...always ? {always: true} : {}};
      }
      const instruction = (answer.verdict === 'deny' || answer.verdict === 'cancel') && 'instruction' in answer && typeof answer.instruction === 'string' ? answer.instruction : undefined;
      return {confirmed: false, ...(instruction ? {instruction} : {})};
    }} : {},
    ...alwaysAllowed ? {alwaysAllowed} : {},
    ...grantAlways ? {grantAlways} : {},
    // The chat's commands can write in its folder: the picture is made new, through no link (tools/session-tmp.ts).
    saveScreenshot: (cardId, png) => boundary.awaited(async () => writeNewSessionFile(sessionDir, ['artifacts', '.confirm'], `confirm-${cardId.slice(-12)}.png`, png)),
    ownScript: source => own.isOwn(source),
    host: async sessionId => {
      try {
        const reply = await raw.send('Runtime.evaluate', {expression: 'location.hostname', returnByValue: true}, sessionId) as {result?: {value?: unknown}};
        return typeof reply.result?.value === 'string' ? reply.result.value : '';
      } catch {
        return '';
      }
    },
    ...onIllegalWatch ? {onIllegalWatch} : {},
  };
}
