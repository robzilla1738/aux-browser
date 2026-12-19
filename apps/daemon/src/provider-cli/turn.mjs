/* See THIRD_PARTY.md for applicable source credits. */
import {constants} from 'node:os';

export const PHASES = Object.freeze(['spawning', 'initializing', 'streaming', 'awaiting-approval', 'retrying', 'cancelling', 'ended']);
export const CAUSES = Object.freeze(['done', 'cancelled', 'failed', 'stalled', 'steered']);

const row = (phase, extra = {}) => Object.freeze({ready: phase, output: phase, tool: phase, hold: phase, idle: phase, retry: phase, settle: phase,
  cancel: 'cancelling', 'resume-lost': 'retrying', done: 'ended', fail: 'ended', exit: 'ended', ...extra});
/** {[phase]: {[event]: phase}}. next() applies the guards a table can't hold: approvals held or
 * answered switch `streaming` and `awaiting-approval`, a silence past the limit ends a live turn,
 * and a lost session after output ends it rather than retrying. */
export const MOVES = Object.freeze({
  spawning: Object.freeze({spawned: 'initializing', hold: 'spawning', cancel: 'ended', fail: 'ended'}),
  initializing: row('initializing', {ready: 'streaming', output: 'streaming', tool: 'streaming'}),
  streaming: row('streaming'),
  'awaiting-approval': row('awaiting-approval'),
  // The old attempt's own events are stale by then (its attempt number is behind).
  retrying: Object.freeze({spawned: 'initializing', hold: 'retrying', idle: 'retrying', cancel: 'ended', fail: 'ended'}),
  cancelling: Object.freeze({ready: 'cancelling', output: 'cancelling', tool: 'cancelling', hold: 'cancelling', idle: 'cancelling', cancel: 'cancelling',
    retry: 'cancelling', settle: 'cancelling', 'resume-lost': 'ended', done: 'ended', fail: 'ended', exit: 'ended'}),
  // Facts that still arrive after the end (the process exiting, a late hold or timer) change nothing.
  ended: Object.freeze({ready: 'ended', output: 'ended', tool: 'ended', hold: 'ended', idle: 'ended', cancel: 'ended', retry: 'ended', settle: 'ended',
    'resume-lost': 'ended', done: 'ended', fail: 'ended', exit: 'ended'}),
});

export const DEFAULTS = Object.freeze({idleMs: 10 * 60000, toolIdleMs: null, cancelGraceMs: 3000, settleMs: 3000});

export const initialState = () => Object.freeze({phase: 'spawning', attempt: 1, generation: 0, approvals: 0, running: 0, tools: 0, progressed: false,
  retryWaitMs: null, settling: null, steer: false, cause: null, event: null});

const STALLED = Object.freeze({type: 'error', code: 'stalled', message: 'The provider stopped responding.'});
const CANCELLED = Object.freeze({type: 'done', reason: 'cancelled'});
const STEERED = Object.freeze({type: 'done', reason: 'steered'});
const UNEXPECTED = Object.freeze({type: 'error', code: 'exit', message: 'The provider ended unexpectedly.'});

/** How long the turn may stay silent: not at all limited while Aux holds it (an approval card, one
 * of Aux's tools running) or while one of the CLI's own tools runs (by default), never shorter than the
 * provider's own retry wait, else the idle limit. A result that may not be final waits settleMs. */
export function silenceLimit(state, limits = DEFAULTS) {
  if (state.phase === 'cancelling') return limits.cancelGraceMs;
  if (state.approvals > 0 || state.running > 0) return null;
  if (state.settling) return limits.settleMs;
  const base = state.tools > 0 ? limits.toolIdleMs : limits.idleMs;
  if (base == null) return null;
  return state.retryWaitMs === null ? base : Math.max(base, state.retryWaitMs + limits.idleMs);
}

const LIVE_PHASES = new Set(['initializing', 'streaming', 'awaiting-approval']);

export function next(state, event, limits = DEFAULTS) {
  // A result from an older process attempt, or an older timer, is ignored, whatever the phase.
  if (event?.attempt !== undefined && event.attempt < state.attempt) return {state, effects: [], stale: true};
  if (event?.type === 'idle' && event.generation !== state.generation) return {state, effects: [], stale: true};
  const moves = MOVES[state.phase];
  if (!moves || !Object.hasOwn(moves, event?.type) || (event.attempt !== undefined && event.attempt !== state.attempt)) return {state, effects: [], illegal: true};
  if (state.phase === 'ended') return {state, effects: []};
  let s = {...state, phase: moves[event.type]};
  const effects = [];
  // While cancelling, only the cancel itself arms the grace timer: output can't keep extending it.
  const rearm = (force = false) => {
    if (s.phase === 'cancelling' && !force) return;
    s.generation = state.generation + 1;
    const ms = silenceLimit(s, limits);
    effects.push(ms === null ? {type: 'disarm'} : {type: 'arm', generation: s.generation, ms});
  };
  const end = (cause, terminal) => {
    s = {...s, phase: 'ended', cause, event: terminal, generation: state.generation + 1};
    effects.push({type: 'disarm'}, {type: 'end', cause, event: terminal});
  };
  const stopped = () => s.steer ? end('steered', STEERED) : end('cancelled', CANCELLED);
  // Approvals held or answered switch the live phase; initializing stays until the CLI answers.
  const shown = () => {
    if (!LIVE_PHASES.has(s.phase)) return;
    if (s.approvals > 0) s.phase = 'awaiting-approval';
    else if (s.phase === 'awaiting-approval') s.phase = 'streaming';
  };
  switch (event.type) {
    case 'spawned':
      s.tools = 0;
      rearm();
      break;
    case 'ready':
    case 'output':
      // New text or tool activity after a result that might have been the last: it wasn't. (Frames
      // without progress, such as lifecycle notices, follow every result and settle nothing.)
      if (event.progress) s = {...s, progressed: true, retryWaitMs: null, settling: null};
      shown();
      rearm();
      break;
    case 'retry':
      s.retryWaitMs = event.cleared ? null : Math.max(0, event.waitMs ?? 0);
      // A retry after a result that might have been the last: it wasn't (Pi retries after its agent_end).
      if (!event.cleared) s.settling = null;
      rearm();
      break;
    case 'settle':
      s.settling = event.event ?? {type: 'done', reason: 'end'};
      rearm();
      break;
    case 'tool':
      s.tools = Math.max(0, s.tools + (event.open ? 1 : -1));
      s = {...s, progressed: true, settling: null};
      shown();
      rearm();
      break;
    case 'hold':
      s.approvals = Math.max(0, event.approvals ?? 0);
      s.running = Math.max(0, event.running ?? 0);
      shown();
      if (LIVE_PHASES.has(s.phase)) rearm();
      break;
    case 'idle':
      if (state.phase === 'retrying') break;
      if (state.phase === 'cancelling') { effects.push({type: 'terminate', attempt: state.attempt}); break; }
      // The owner reports whether Aux holds the turn at the moment the timer fired.
      if (event.held || silenceLimit(s, limits) === null) { rearm(); break; }
      if (state.settling) { end('done', state.settling); break; }
      effects.push({type: 'terminate', attempt: state.attempt});
      end('stalled', STALLED);
      break;
    case 'cancel':
      if (state.phase === 'cancelling') { if (!event.steer) s.steer = false; break; }
      // A steer that restarts the turn ends it as `steered` (the caller sends the message next);
      // a Stop that follows it still wins.
      s.steer = event.steer === true;
      if (state.phase === 'spawning' || state.phase === 'retrying') {
        effects.push({type: 'terminate', attempt: state.attempt});
        end(s.steer ? 'steered' : 'cancelled', s.steer ? STEERED : CANCELLED);
        break;
      }
      // Ask the CLI to stop the turn itself; the grace timer then forces its process group down.
      effects.push({type: 'interrupt', attempt: state.attempt});
      rearm(true);
      break;
    case 'resume-lost':
      if (state.phase === 'cancelling') { stopped(); break; }
      // A CLI that can't find its earlier session starts once more, fresh, with the whole thread,
      // but only before it showed anything: never after a Stop, a rate limit or any other error.
      if (state.progressed) { end('failed', event.error ?? UNEXPECTED); break; }
      s = {...s, attempt: state.attempt + 1, tools: 0, generation: state.generation + 1};
      effects.push({type: 'disarm'}, {type: 'terminate', attempt: state.attempt}, {type: 'respawn', attempt: s.attempt});
      break;
    case 'done':
      if (state.phase === 'cancelling') stopped();
      else if (event.event?.reason === 'cancelled') end('cancelled', CANCELLED);
      else end('done', event.event ?? {type: 'done', reason: 'end'});
      break;
    case 'fail':
    case 'exit':
      if (state.phase === 'cancelling') stopped();
      else end('failed', event.error ?? UNEXPECTED);
      break;
  }
  return {state: Object.freeze(s), effects};
}

/** The machine's holder: dispatch() moves it and returns the effects to run. An illegal move
 * throws when `strict` (tests) and is logged once in production, holding the state. */
export function createTurnMachine({limits = DEFAULTS, strict = false, log = console} = {}) {
  let state = initialState();
  const logged = new Set();
  return {
    get state() { return state; },
    dispatch(event) {
      const result = next(state, event, limits);
      if (result.illegal) {
        const key = `${state.phase}:${event?.type}`;
        if (strict) throw Error(`Illegal CLI turn move: ${key}`);
        if (!logged.has(key)) { logged.add(key); log.warn?.('[provider-cli] illegal turn move held', key); }
        return [];
      }
      state = result.state;
      return result.effects;
    },
  };
}

/* See THIRD_PARTY.md for applicable source credits. */
export const FAILURE_CLASSES = Object.freeze(['auth', 'resume', 'stalled', 'exit', 'malformed', 'spawn', 'setup', 'refusal', 'missing', 'denied', 'cancelled', 'unknown']);
// `auth`: the CLI said itself, not in words, that its sign-in failed (Claude Code's `authentication_failed`).
const CLASS_OF_CODE = Object.freeze({auth: 'auth', resume: 'resume', stalled: 'stalled', exit: 'exit', incomplete: 'exit', malformed: 'malformed', spawn: 'spawn', 'mcp-setup': 'setup', refusal: 'refusal',
  missing: 'missing', denied: 'denied'});
// The CLI's own sign-in failures. A 401 from Aux's MCP endpoint is not one: it names MCP or Aux's server.
const SIGNED_OUT = /not (?:logged|signed) in|not authenticated|auth(?:entication)? required|log ?in required|run \S+ (?:auth )?login|\/login\b|invalid api key|please sign in|sign in with google|GEMINI_API_KEY|GOOGLE_API_KEY|AMP_API_KEY|no copilot (?:access|entitlement|subscription|token)|gh auth login|no api key found/i;
const AUX_TOOLS = /\bmcp\b|mcp__aux|\baux\b (?:tools?|server)/i;
export const signedOut = (message, rpcCode) => rpcCode === -32000 || (SIGNED_OUT.test(message ?? '') && !AUX_TOOLS.test(message ?? ''));

export function failureClass(event) {
  if (!event || event.type !== 'error') return event?.reason === 'cancelled' ? 'cancelled' : null;
  if (signedOut(event.message, event.rpcCode)) return 'auth';
  return CLASS_OF_CODE[event.code] ?? 'unknown';
}

export const FAILURES = Object.freeze(['usage_limit', 'signed_out', 'not_installed', 'resume_failed', 'transport', 'provider', 'unknown']);
const USAGE_LIMIT = /usage limit|rate limit|rate_limit|quota|too many requests|\b429\b|limit reached/i;
export const isoFromEpoch = seconds => Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : undefined;

export function failureOf(event, {notInstalled = false} = {}) {
  if (notInstalled) return {class: 'not_installed', retryable: false};
  if (event?.failure?.class) return event.failure;
  const kind = failureClass(event);
  if (kind === 'auth') return {class: 'signed_out', retryable: false};
  if (USAGE_LIMIT.test(event?.message ?? '')) {
    const resetAt = isoFromEpoch(Number(/\|(\d{9,})\s*$/.exec(event.message)?.[1]));
    return {class: 'usage_limit', retryable: true, ...(resetAt ? {resetAt} : {})};
  }
  if (kind === 'resume') return {class: 'resume_failed', retryable: true};
  if (kind === 'missing') return {class: 'not_installed', retryable: false};
  if (['stalled', 'exit', 'malformed', 'spawn', 'setup', 'denied'].includes(kind)) return {class: 'transport', retryable: true};
  if (kind === 'refusal' || (kind === 'unknown' && event?.code)) return {class: 'provider', retryable: false};
  return {class: 'unknown', retryable: false};
}

// The shell that starts every CLI (process.mjs) answers 127 for a program it can't find, 126 for one it can't run, and
// 128 + N for one a signal ended. macOS privacy protection (TCC) refuses a CLI a protected folder with EPERM, its
// sandbox a path with a deny.
const SIGNALS = Object.fromEntries(Object.entries(constants.signals).map(([name, number]) => [number, name]));
const PRIVACY_DENIED = /\bEPERM\b|Operation not permitted/;
const SANDBOX_DENIED = /\bsandbox\b[^\n]*\bden(?:y|ied)\b|\bdeny\(\d+\)/i;
const stderrTail = stderr => String(stderr ?? '').trim().split('\n').slice(-3).join(' ').slice(0, 500);
/** What a CLI's end says when it ended on its own before the turn did (`{exitCode, signal, error, stderr}`, process.mjs
 * `settled` and the CLI's error output): how it died and what to do about it, as an error event, or nothing where its
 * parser's own words say more (a clean exit, a sign-in that expired, a plain bad exit: exitError). The CLI's output
 * stays out of it. */
export function exitFailure({exitCode, signal, error, stderr} = {}, product = 'The provider') {
  // Error output says why only when the CLI failed: a clean exit's logs may mention a denial it got past.
  const reason = error?.code, output = exitCode === 0 ? '' : String(stderr ?? '');
  if (reason === 'ENOENT' || exitCode === 127)
    return {type: 'error', code: 'missing', message: `${product} couldn't start: its program is missing. Install it again, then check again in Settings › Models.`};
  if (reason === 'EACCES' || exitCode === 126)
    return {type: 'error', code: 'denied', message: `${product} couldn't start: macOS wouldn't run its program (permission denied). Install it again, then try again.`};
  if (SANDBOX_DENIED.test(output))
    return {type: 'error', code: 'denied', message: `${product} stopped: Aux's sandbox blocked it from a folder Aux keeps private. Work in another folder, then try again.`};
  if (reason === 'EPERM' || PRIVACY_DENIED.test(output))
    return {type: 'error', code: 'denied', message: `macOS didn't let ${product} open a file or folder. Allow Aux in System Settings › Privacy & Security › Files and Folders, or under Full Disk Access, then try again.`};
  if (signedOut(output)) return undefined;
  const killed = signal ?? (exitCode > 128 ? SIGNALS[exitCode - 128] : undefined);
  if (killed) return {type: 'error', code: 'exit', message: `${product} was stopped by ${killed}${killed === 'SIGKILL' ? ', often because the Mac was low on memory' : ''}. Try again.`};
  if (error) return {type: 'error', code: 'spawn', message: `${product} couldn't start: ${error.message}`};
  return undefined;
}
/** A CLI's plain bad exit, its error output's last lines as the detail; the parsers' end of a turn left open. */
export const exitError = ({exitCode, stderr, product}, fallback) => {
  const detail = stderrTail(stderr);
  if (exitCode === 0 || !product) return {type: 'error', code: exitCode === 0 ? 'incomplete' : 'exit', message: detail || fallback};
  return {type: 'error', code: 'exit', message: `${product} exited with code ${exitCode}${detail ? `: ${detail}` : '.'}`};
};

export const MAX_FAILURE_MESSAGE = 4096;
function redactUrl(match) {
  const trailing = /[),.;!?]+$/u.exec(match)?.[0] ?? '';
  const candidate = trailing ? match.slice(0, -trailing.length) : match;
  try {
    const url = new URL(candidate);
    url.username = ''; url.password = ''; url.search = ''; url.hash = '';
    return `${url}${trailing}`;
  } catch {
    return '[REDACTED_URL]';
  }
}
/** A provider's error text as it may be shown: control characters out, URLs without credentials or
 * queries, tokens and secrets redacted, at most `limit` characters. */
export function redactFailure(text, limit = MAX_FAILURE_MESSAGE) {
  const clean = [...String(text ?? '')].map(character => {
    const code = character.codePointAt(0);
    return code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f ? ' ' : character;
  }).join('')
    .replace(/\bhttps?:\/\/[^\s<>"']+/giu, redactUrl)
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/giu, '$1 [REDACTED]')
    .replace(/(["'][\w-]*(?:access[_-]?token|api[_-]?key|authorization|credential|password|secret|token)["']\s*:\s*["'])[^"']*(["'])/giu, '$1[REDACTED]$2')
    .replace(/((?<![\w-])[\w-]*(?:access[_-]?token|api[_-]?key|authorization|credential|password|secret|token)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu, '$1[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/gu, '[REDACTED]')
    .trim();
  if (clean.length <= limit) return clean;
  let end = Math.max(0, limit - 1);
  const last = clean.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${clean.slice(0, end)}…`;
}
