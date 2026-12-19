// Lightweight checkout-status hooks split out of CodeCard.tsx so ChatPage can observe repository status
// without eagerly pulling CodeCard, DiffReviewTools (18.8 KB CSS), ChangedFile, or git dialogs.
import {useEffect, useRef} from 'react';
import type {Subscribe} from '../../platform/event-bus.ts';
import {codePollDelay, type CodeStatus} from './code.ts';
import {invalidateCode, useCode} from './data.ts';
import {useCodeHost} from './parts.tsx';

/** The chat's repository status. `poll` says a card or drawer shows it, so it's read again on its own (E-1). */
export function useCodeStatus(isEnabled: boolean, poll: {isBusy: boolean; floor?: number} | null) {
  const {api, sessionId} = useCodeHost();
  const seen = useRef<{mark?: string; since?: number}>({});
  return useCode<CodeStatus>(api, sessionId, 'status', {}, {enabled: isEnabled, staleTime: 2_000, refetchOnFocus: !!poll, poll: poll ? read => codePollDelay(read, seen.current, poll.isBusy, poll.floor ?? 0, Date.now()) : null});
}

/** Observe the checkout and route preview requests even while the split is closed. */
export function useChatCode(subscribe: Subscribe | undefined) {
  const host = useCodeHost();
  const {api, sessionId} = host;
  const status = useCodeStatus(true, null).data;
  const pushed = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handledPreview = useRef<string | null>(null);
  // The daemon says the chat's folder changed: read its status now (OC-11); or that its preview logged new errors.
  useEffect(() => {
    if (!subscribe) return;
    const close = subscribe(['code:changed', 'session:preview-errors'], ({name, data}) => {
      if (data.sessionId !== sessionId) return;
      if (name === 'session:preview-errors') return invalidateCode(sessionId, ['previewErrors']);
      if (pushed.current) return;
      pushed.current = setTimeout(() => ((pushed.current = null), invalidateCode(sessionId, ['status'])), 250);
    });
    return () => {
      close();
      if (pushed.current) clearTimeout(pushed.current), (pushed.current = null);
    };
  }, [sessionId, subscribe]);
  // The agent's preview(url) opens beside the chat once, in the page that claims it first (E-17).
  useEffect(() => {
    const request = status?.preview;
    if (!request || handledPreview.current === request.id) return;
    handledPreview.current = request.id;
    api.mutate<{claimed: boolean; url?: string}>('previewClaim', {id: request.id}).then(({claimed, url}) => (claimed && url ? host.openBeside(url) : undefined), () => {});
  }, [api, host.openBeside, status?.preview]);
  return status;
}
