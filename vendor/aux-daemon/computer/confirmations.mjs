import {originOf} from './guard.mjs';

/** The `confirmations` mode a release surface is created with: "ask" when the run isn't read-only and its
 * questions can be answered: the chat is trusted, it acts without Ask before acting (D-5: a page on this Mac or its
 * network is a site like any other there, attended or not, D-6), or CU-5's approval flow is attached (a `confirm` that
 * asks the user) for an attended run; otherwise "refuse", and the bridge refuses at once without asking anyone. */
export const confirmationsMode = ({confirm, unattended = false, readOnly = false, trusted = false, asksFirst = true} = {}) =>
  (!readOnly && (trusted || !asksFirst || (typeof confirm === 'function' && !unattended)) ? 'ask' : 'refuse');

/** `approved(origin)`: the person already said yes to this site in the chat (Aux's own card for it), so the browser's
 * question is answered with that yes instead of a second card, attended or not. */
export function guardConfirmations({bridge, chatId, surfaceId, confirm, audit = () => {}, unattended = false, readOnly = false, trusted = false, asksFirst = true, approved = () => false}) {
  const record = entry => audit({chat: chatId, surfaceId, ...entry});
  async function decide({dialogId, origin, reason}) {
    record({confirmation: 'requested', dialogId, origin, reason});
    // Only an exact origin can be shown to the user and named back in the answer.
    const exact = typeof origin === 'string' && originOf(origin) === origin;
    let granted = false, by;
    if (!exact) by = 'malformed-origin';
    else if (readOnly) by = 'read-only';
    else if (trusted) { granted = true; by = 'full-access'; }
    // D-5: without Ask before acting, this Mac's and its network's pages are acted on like any other site's.
    else if (!asksFirst) { granted = true; by = 'auto'; }
    else if (approved(origin)) { granted = true; by = 'user-before'; }
    else if (!confirm || unattended) by = 'unattended';
    else {
      try {
        granted = (await confirm({preview: `Let Aux act on ${origin}`, reason: 'Pages on this computer (localhost) need your yes before Aux acts on them', risk: 'consequential', origin})) === true;
      } catch { granted = false; }
      by = 'user';
    }
    record({confirmation: 'decided', dialogId, origin, granted, by});
    try {
      const {handled} = await bridge.call('respond', {chat: chatId, surfaceId, dialogId, accept: granted, ...(granted && {origin})});
      if (!handled) record({confirmation: 'not-handled', dialogId, origin});
    } catch (error) {
      record({confirmation: 'respond-failed', dialogId, origin, code: error.code ?? null});
    }
  }
  return bridge.onEvent((event, params) => {
    if (params?.surfaceId !== surfaceId) return;
    if (event === 'confirmationRequested') decide(params);
    else if (event === 'confirmationAnswered') record({confirmation: 'answered', dialogId: params.dialogId, origin: params.origin, granted: params.granted, by: params.by});
  });
}
