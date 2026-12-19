/** Needs-you handoff (plan CU-6 slice 3): when a step needs the person, sign-in, a code, a CAPTCHA,
 * a password, a control Aux can't operate, the screen or a window in another Space, the agent asks
 * through the chat's approval card in its needs-you form. The turn holds there, with nothing in
 * flight, while the person takes over in the agent's tab or the app; "Done" resumes it, "Skip"
 * drops the step, and a reply tells the agent what to do instead. Never offered to unattended runs. */
import {reply} from '../tools/common.mjs';

export const NEEDS_YOU = Object.freeze({
  'sign-in': 'it needs you to sign in',
  'two-factor': 'it needs a code only you can get',
  captcha: 'the site wants a person to prove they are human',
  credential: 'it needs a password, code or card number you haven\'t given in this chat',
  'unsupported-control': "Aux can't operate this control",
  'needs-screen': 'this step needs the screen, and Aux works in the background',
  'open-space': "this step needs a window in that Space, and Aux doesn't open one",
  other: 'only you can do this step',
});

/** No one can answer this run: the CLI started it and no person has written in the chat since. */
export const isUnattendedRun = (t, context) =>
  t.isHeadlessSessionTrigger(context.session.trigger) && t.GlobalAgentSessionServer?.isAttended?.(context.accountId, context.session.id) !== true;

/** A reply typed in the needs-you card reaches the agent as the user's own message (a steer): models
 * rightly distrust a tool result that reports what the user said. Not awaited: the steer lands after
 * the tool's result, and the turn can't move on while the tool waits. The message has the shape
 * sessions.steer sends; a bare string is dropped by the agent. */
export function sayAsUser(t, context, text) {
  const message = {role: 'user', content: [{type: 'text', text}], timestamp: Date.now()};
  try { t?.GlobalAgentSessionServer?.steer(context.accountId, context.session.id, message)?.catch?.(() => {}); } catch {}
}

/** bringForward(context, where): with Settings' "Bring the app forward", shows the user the Mac app the step names. */
export function createHandoffTool({typebox: T, tools: t, bringForward = async () => false}) {
  let parameters;
  return context => {
    parameters ??= T.Object({
      reason: T.Union(Object.keys(NEEDS_YOU).map(reason => T.Literal(reason))),
      step: T.String({minLength: 1, maxLength: 300, description: 'What the user should do, in a short imperative sentence, like "Sign in to example.com".'}),
      where: T.Optional(T.String({maxLength: 120, description: 'Where: the site or Mac app, like "example.com" or "Notes".'})),
    });
    return {
      name: 'computer_handoff', label: 'computer_handoff', executionMode: 'sequential',
      description: 'Hand one step to the user and wait: sign-in, a two-factor code, a CAPTCHA, a password or payment field, a control Aux can\'t operate, a step that needs the screen, or a window in another Space. Never hand off opening or finding a Mac app: mac_open does that. The turn pauses until they answer. Done means they say they did it; observe again and verify before continuing. Skip means leave that step out. A reply is the user\'s own instruction, typed in Aux; follow it.',
      parameters,
      async execute(id, {reason, step, where}, signal) {
        signal?.throwIfAborted();
        if (isUnattendedRun(t, context))
          return {content: [{type: 'text', text: `This step needs the user (${step}), and no one is watching this run. Stop and report what is left.`}], details: {needsYou: {reason, step, outcome: 'unattended'}}, isError: true};
        const why = `${NEEDS_YOU[reason] ?? NEEDS_YOU.other}${where ? ` (${where})` : ''}`;
        await bringForward(context, where);
        const answer = await context.suspend('approval', id, {scope: {type: 'tool', tool: 'computer_handoff', args: {action: step, why, risk: 'needs-you'}}});
        const message = typeof answer.message === 'string' ? answer.message.trim() : '';
        if (answer.verdict === 'allow')
          return reply(`The user took over and says this is done: ${step}. Observe again and check it before you continue.`, {needsYou: {reason, step, outcome: 'done'}});
        if (answer.decision === 'reply' && message) {
          sayAsUser(t, context, message);
          return reply(`The user did not do the step and replied in Aux's needs-you card, in their own words: ${message}`, {needsYou: {reason, step, outcome: 'replied', message}});
        }
        return reply(`The user skipped this step: ${step}. Don't attempt it; continue with what you can, and say what is left.`, {needsYou: {reason, step, outcome: 'skipped'}});
      },
    };
  };
}

/** The user took over with the tab's take-over control (selecting the tab only lets them watch, D-4). Aux sends nothing
 * more there and asks in the needs-you form; Done hands it back. Never asked of unattended runs, which stop instead. (A Mac app
 * the user is using is not a take-over: the agent keeps working in it.)
 * → {outcome: 'done' | 'skipped' | 'replied', message?} */
export async function askTakeOver(context, id, {tool, where, tools: t}) {
  const answer = await context.suspend('approval', id, {scope: {type: 'tool', tool, args: {
    action: `Finish what you're doing in the agent's tab (${where})`, why: "you took over the agent's tab, so Aux paused", risk: 'needs-you'}}});
  const message = typeof answer.message === 'string' ? answer.message.trim() : '';
  if (answer.verdict === 'allow') return {outcome: 'done'};
  if (answer.decision !== 'reply' || !message) return {outcome: 'skipped'};
  sayAsUser(t, context, message);
  return {outcome: 'replied', message};
}
