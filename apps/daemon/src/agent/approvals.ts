import path from 'node:path';
import {exactCommand} from '../../../shared/shell-command.ts';
import type {PermissionConfig, Rule} from '../engine/permissions.ts';
import {readOnlyCommand} from '../provider-cli/approval.mjs';

export const DECISIONS = ['once', 'always-for-this-chat', 'decline', 'cancel', 'reply'] as const;
export type Decision = typeof DECISIONS[number];
/** `grant`: what an "always" for a file keeps, the file itself (the default) or the folder it is in, as the card offers; or
 * `command`, the exact shell command alone, in the chat's Project (or the chat), asked no more in Auto (`exactCommandRule`). */
export type Grant = 'file' | 'folder' | 'command';
export interface ApprovalAnswer {verdict: 'allow' | 'deny'; always?: boolean; decision?: Decision; message?: string; grant?: Grant}

const MAX_MESSAGE = 4000, KEPT = 256;
/** A decision that refuses the call whatever `verdict` said. */
const REFUSING: ReadonlySet<Decision> = new Set(['decline', 'cancel', 'reply']);

/** An answer as the card sends it (4.1): `decision` and `message` are kept beside `verdict` and `always`; decline,
 * cancel and reply make it a deny; an unknown decision or an over-long message is refused. */
export function normaliseApprovalAnswer(input: {verdict?: unknown; always?: unknown; decision?: unknown; message?: unknown; grant?: unknown}): ApprovalAnswer {
  if (input.verdict !== 'allow' && input.verdict !== 'deny') throw new Error('An approval answer needs a verdict of allow or deny.');
  if (input.decision !== undefined && !DECISIONS.includes(input.decision as Decision)) throw new Error(`Unknown approval decision: ${String(input.decision)}`);
  if (input.message !== undefined && (typeof input.message !== 'string' || input.message.length > MAX_MESSAGE)) throw new Error('An approval reply is at most 4,000 characters.');
  const decision = input.decision as Decision | undefined;
  return {
    verdict: decision && REFUSING.has(decision) ? 'deny' : input.verdict,
    ...input.always === true ? {always: true} : {},
    ...decision ? {decision} : {},
    ...decision === 'reply' && typeof input.message === 'string' ? {message: input.message} : {},
    ...input.grant === 'folder' || input.grant === 'file' || input.grant === 'command' ? {grant: input.grant} : {},
  };
}

/** An answer to a request marked `once` (a Mac app, a routine, a sub-agent's): never a lasting grant, whatever the client sent. */
export function answeredOnce(request: unknown, response: unknown): unknown {
  if ((request as {once?: unknown} | null)?.once !== true || typeof response !== 'object' || response === null) return response;
  const {always: _always, grant, ...rest} = response as {always?: unknown; decision?: unknown; grant?: unknown};
  const kept = grant === undefined || grant === 'command' ? rest : {...rest, grant};
  return kept.decision === 'always-for-this-chat' ? {...kept, decision: 'once'} : kept;
}

/** Risks whose card grants nothing for later unless the request says it can (`canGrant`): a hand-off step (`needs-you`,
 * computer/handoff.mjs) is the person's every time, and what commits or a secret typed (computer/tools.mjs SITE_GRANTS) is
 * granted only for a site the request names. */
export const ALWAYS_ASK_RISKS: ReadonlySet<string> = new Set(['needs-you', 'consequential', 'credential']);

/** The standing allow an approval card offers, for a phone alert's actions (the phone's `standingAllowLabel`): none while the
 * card refuses Allow (`refused`); "Allow for this chat" on a CLI's action that offers it (`file` for a write, kept for that
 * file); Aux's own "Do not ask again" where the request can grant it (`always`). */
export function approvalStanding(request: unknown): {standing?: 'chat' | 'file' | 'always'; refused?: true} {
  const r = (request ?? {}) as {scope?: {type?: unknown; args?: Record<string, unknown>}; refusal?: unknown; canGrant?: unknown; once?: unknown; source?: unknown};
  // A request with nothing to approve draws no card, so no actions.
  if (!r.scope) return {};
  if (r.refusal !== undefined && r.refusal !== null) return {refused: true};
  const args = r.scope?.args ?? {}, cli = r.scope?.type === 'tool' ? args.auxApproval as {kind?: unknown; options?: unknown} | undefined : undefined;
  const offered = Array.isArray(cli?.options) ? cli.options : [];
  // A CLI's card is its answers other than a reply (chat-input-prompts.js CLI_APPROVAL_CHOICES); without one it's Aux's own.
  if (offered.some(option => option !== 'reply' && DECISIONS.includes(option as Decision)))
    return offered.includes('always-for-this-chat') ? {standing: cli?.kind === 'write' ? 'file' : 'chat'} : {};
  const canGrant = typeof r.canGrant === 'boolean' ? r.canGrant
    : r.once !== true && r.source == null && !ALWAYS_ASK_RISKS.has(typeof args.risk === 'string' ? args.risk : '');
  return canGrant ? {standing: 'always'} : {};
}

/** What the chat keeps of an answer to questions marked `secret: true` (a CLI's password field, Codex's `isSecret`): the
 * asker gets the value, and the chat's record, its clients and a later restart get this in its place. */
export const SECRET_ANSWER_KEPT = '(given privately)';
export function keptAnswer(request: unknown, response: unknown): unknown {
  if (response && typeof response === 'object' && ('mode' in response)) {
    const r = response as {mode?: unknown; value?: unknown; reference?: unknown};
    if (r.mode === 'cancel') return {mode: 'cancel', cancelled: true};
    if (r.mode === 'value' || r.mode === 'onepassword') return {mode: r.mode, provided: true, masked: SECRET_ANSWER_KEPT};
  }
  const questions = (request as {questions?: unknown} | null)?.questions, answers = (response as {answers?: unknown} | null)?.answers;
  if (!Array.isArray(questions) || !Array.isArray(answers) || !questions.some(question => (question as {secret?: unknown})?.secret === true)) return response;
  return {...response as object, answers: answers.map((answer, index) => (questions[index] as {secret?: unknown} | undefined)?.secret === true && answer && typeof answer === 'object'
    ? {...Object.fromEntries(Object.entries(answer).filter(([key]) => key !== 'selectedIndices')), answer: SECRET_ANSWER_KEPT} : answer)};
}

/** The daemon's private answer state: the value of a secret answer `keptAnswer` masked, by suspension id, held in this
 * process only (never the chat's record, transcript or clients), at most 256, the oldest dropped. A run that re-enters an
 * answered card (9.5) hands its asker the value from here, as 709 did, rather than the mask. */
const privateAnswers = new Map<string, unknown>();
export const secretAnswers = {
  keep(suspensionId: string, response: unknown): void {
    privateAnswers.delete(suspensionId);
    privateAnswers.set(suspensionId, response);
    if (privateAnswers.size > 256) privateAnswers.delete(privateAnswers.keys().next().value!);
  },
  /** The value for the suspension, else what its record kept. */
  given: (suspensionId: string, kept: unknown): unknown => privateAnswers.has(suspensionId) ? privateAnswers.get(suspensionId) : kept,
  forget: (suspensionId: string): void => void privateAnswers.delete(suspensionId),
};

/** The choices made on cards, by `<account>:<chat>:<tool call>`, at most 256, the oldest dropped; each taken once. */
export function approvalChoices() {
  const kept = new Map<string, ApprovalAnswer>();
  const key = (accountId: number, chatId: string, toolCallId: string) => `${accountId}:${chatId}:${toolCallId}`;
  return {
    keep(accountId: number, chatId: string, toolCallId: string, answer: ApprovalAnswer): void {
      if (!answer.decision) return;
      const at = key(accountId, chatId, toolCallId);
      kept.delete(at);
      kept.set(at, answer);
      while (kept.size > KEPT) kept.delete(kept.keys().next().value!);
    },
    take(accountId: number, chatId: string, toolCallId: string): ApprovalAnswer | undefined {
      const at = key(accountId, chatId, toolCallId), answer = kept.get(at);
      kept.delete(at);
      return answer;
    },
  };
}

export type PreExecution = undefined | {decision: 'always-for-this-chat'} | {block: true; reason: string; decision?: Decision; message?: string};

/** What the call's pre-execution check answers for an answered card (4.1). With no decision it is today's: run, or
 * blocked with `reason`. */
export function preExecutionAnswer(answer: ApprovalAnswer, reason: string): PreExecution {
  if (answer.verdict === 'allow') return answer.decision === 'always-for-this-chat' ? {decision: 'always-for-this-chat'} : undefined;
  return {block: true, reason, ...answer.decision && REFUSING.has(answer.decision) ? {decision: answer.decision, ...answer.message ? {message: answer.message} : {}} : {}};
}

/** The card a stopped call takes down (4.2): its id is the call's, or starts with `<call id>_` (a confirmation's). */
export const cardBelongsToCall = (suspensionId: string, toolCallId: string): boolean => suspensionId === toolCallId || suspensionId.startsWith(`${toolCallId}_`);

/** Tools whose calls only read (4.3). */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(['read_file', 'webfetch', 'websearch', 'get_time', 'memory_search', 'memory_read', 'history_search', 'history_read', 'session_search', 'lsp_symbols', 'lsp_hover', 'audio_brain_transcript', 'audio_brain_search', 'audio_brain_jump']);

/** Whether a permission request's scope only reads (4.3): a file read, a browser `read`, or a read-only tool. Its
 * suspension carries `readOnly: true`, the one kind `aux exec --allow` may approve with nobody watching. */
export function isReadOnlyScope(scope: {type?: string; mode?: string; action?: string; tool?: string} | undefined): boolean {
  if (!scope) return false;
  if (scope.type === 'file') return scope.mode === 'read';
  if (scope.type === 'browser') return scope.action === 'read';
  if (scope.type === 'tool') return READ_ONLY_TOOLS.has(String(scope.tool));
  return false;
}

const cliApproval = (args: unknown) => {
  const approval = (args as {auxApproval?: {source?: unknown; kind?: unknown; confined?: unknown}} | null | undefined)?.auxApproval;
  return approval?.source === 'cli' ? approval : undefined;
};
/** Whether a call is a local agent CLI's own action, asked through Aux (its arguments carry `auxApproval: {source: "cli"}`). */
export const isCliAction = (args: unknown): boolean => cliApproval(args) !== undefined;
/** The extra rule for a local agent CLI's own action (4.4): its shell command (a `bash` call carrying `auxApproval:
 * {source: "cli", kind: "command"}`) that doesn't only read, and an action Aux has no tool to check as (kind "tool", under
 * the CLI's own name for it), ask unless the chat is in Full access. In Auto, a command of a CLI whose process runs under
 * the launcher's sandbox profile (`confined`, provider-cli aux-daemon.mjs) has no extra rule: it is held to the profile as
 * Aux's own bash is, so Aux's own verdict for it stands. Undefined when no extra rule applies. */
export function cliCommandRule(tool: string, args: unknown, mode: 'read-only' | 'guard' | 'full-access'): {type: 'tool'; tool: string} | undefined {
  const approval = cliApproval(args), kind = approval?.kind;
  if (tool === 'bash' && kind === 'command' && readOnlyCommand((args as {command?: unknown}).command)) return undefined;
  if (tool === 'bash' && kind === 'command' && mode === 'guard' && approval?.confined === true) return undefined;
  return mode !== 'full-access' && (kind === 'tool' || (tool === 'bash' && kind === 'command')) ? {type: 'tool', tool} : undefined;
}

/** "Do not ask again for <command> in <Project>": the exact
 * command (`exactCommand`), never a prefix or a pattern. In a Project it is an approved rule of the account's that names
 * the Project, as computer/grants.mjs keeps a site's: no real call carries `project`, so it allows nothing by itself and
 * is matched only here. A chat in no Project keeps it as an approved rule of its own. It answers only in Auto. One given on
 * the card for a command the sandbox refused (`outside`) runs that command outside the sandbox, and only that card's. */
export function exactCommandRule(command: string, project?: string | null, outside = false): Rule {
  return {type: 'tool', tool: 'bash', args: {command: {$: 'eq', value: exactCommand(command)}, ...project ? {project: {$: 'eq', value: project}} : {},
    ...outside ? {outsideSandbox: {$: 'eq', value: true}} : {}}};
}
export interface ExactCommand {command: string; project: string | null; outside: boolean}
/** The exact command an approved rule keeps, its Project (`null` for a chat's own) and whether it is for outside the
 * sandbox, or undefined for any other rule. */
export function exactCommandOf(rule: unknown): ExactCommand | undefined {
  const {type, tool, args = {}} = (rule ?? {}) as {type?: unknown; tool?: unknown; args?: Record<string, {$?: unknown; value?: unknown}>};
  const {command, project, outsideSandbox, ...other} = args;
  if (type !== 'tool' || tool !== 'bash' || command?.$ !== 'eq' || typeof command.value !== 'string' || Object.keys(other).length) return undefined;
  if (project && (project.$ !== 'eq' || typeof project.value !== 'string')) return undefined;
  if (outsideSandbox && (outsideSandbox.$ !== 'eq' || outsideSandbox.value !== true)) return undefined;
  return {command: command.value, project: project ? project.value as string : null, outside: !!outsideSandbox};
}
export function runsInside(folder: string, root: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(folder));
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
/** Whether an approved rule allows exactly this command: the Project's, or one of the chat's own. */
export function exactCommandGranted(approved: readonly unknown[], command: string, project?: string | null, outside = false): boolean {
  const wanted = exactCommand(command);
  return approved.some(rule => {
    const kept = exactCommandOf(rule);
    return kept?.command === wanted && kept.outside === outside && (kept.project === null || kept.project === project);
  });
}
/** The permission with one more approved rule, unless it has it. */
export function withApproved(permission: PermissionConfig | undefined, rule: Rule): PermissionConfig {
  const approved = permission?.rules?.approved ?? [], same = JSON.stringify(exactCommandOf(rule) ?? rule);
  return approved.some(each => JSON.stringify(exactCommandOf(each) ?? each) === same) ? permission ?? {} : {...permission, rules: {...permission?.rules, approved: [...approved, rule]}};
}

export function denialReason(tool: string, answer?: ApprovalAnswer): string {
  if (!answer) return `Permission denied: ${tool} is blocked by policy.`;
  if (answer.decision === 'reply' && answer.message?.trim()) return `Permission denied: the user did not allow ${tool}. They replied: ${answer.message.trim()}`;
  if (answer.decision === 'cancel') return `Permission denied: the user cancelled ${tool}. Do not retry it; wait for the user.`;
  return `Permission denied: the user did not allow ${tool}.`;
}
