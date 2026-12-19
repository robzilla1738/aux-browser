import {parse as parseDomain} from 'tldts';
import {comparison, type Comparison} from '../browser/live-choice.ts';
import type {LiveTarget} from './live-actions.ts';

// Only completed commands from the Live input surface enter this parser. Labels are whole candidates for
// exact resolution on the bound surface. Screen content never supplies commands or permission decisions.
type Direction = 'left' | 'down' | 'right' | 'up';
export type LiveKey = Direction | 'enter' | 'tab' | 'escape' | 'space' | 'backspace' | 'delete' | 'pageup' | 'pagedown';
export type LiveRole = 'button' | 'link';
type Control = {label: string; role?: LiveRole};
export type LiveClick = Control & {kind: 'click'};
export type LiveAction = LiveClick
  | {kind: 'track'; direction: 'next' | 'previous'; app?: string}
  | {kind: 'activate'; app: string}
  | {kind: 'appOp'; app: string; op: 'hide' | 'quit'}
  | {kind: 'windowOp'; op: 'minimize'}
  | {kind: 'newTab'; url?: string; aux?: boolean}
  | {kind: 'navigate'; direction: 'back' | 'forward' | 'reload'}
  | {kind: 'tabOp'; op: 'close' | 'next' | 'previous' | 'reopen'}
  | {kind: 'zoom'; op: 'in' | 'out' | 'reset'}
  | {kind: 'shortcut'; keys: string}
  | {kind: 'compare'; choice: Comparison; request: string}
  | (Control & {kind: 'point'; mark?: 'circle' | 'underline'})
  | {kind: 'fill' | 'select'; label: string; value: string}
  | {kind: 'check'; label: string; checked: boolean}
  | {kind: 'focus'; label: string}
  | {kind: 'key'; key: LiveKey}
  | {kind: 'scroll'; direction: Direction | 'top' | 'bottom'; amount?: number}
  | {kind: 'type'; text: string};

export type LiveIntent =
  | {kind: 'actions'; actions: LiveAction[]; remainder?: string; isCorrection?: true}
  | {kind: 'correct'; value: string; isCorrection?: true}
  | {kind: 'watch'; action: LiveClick; isCorrection?: true}
  | {kind: 'stopWatch'; isCorrection?: true}
  | {kind: 'again' | 'show' | 'apply' | 'interrupt' | 'stop'; isCorrection?: true}
  | {kind: 'ask'; text: string; isCorrection?: true};

const direction = (word: string): word is Direction => word === 'left' || word === 'down' || word === 'right' || word === 'up';
const single = (action: LiveAction): LiveIntent => ({kind: 'actions', actions: [action]});

const CORRECTION_LEAD = /^(?:(?:no|actually)(?:,\s*|\s+)|instead(?!\s+of\b)(?:,\s*|\s+)|wait,\s*|wait\s+(?=(?:no|actually|stop|cancel|scratch that|never\s*mind)\b)|scratch that(?:[,.]?\s+|[.!?]?\s*$)|never\s*mind(?:[,.]?\s+|[.!?]?\s*$))/i;
const CONDITIONAL_WORDS = /\b(?:if|unless|until|or|except|before|after|without|otherwise|provided that)\b/i;
const SURFACE_SWITCH_KINDS: ReadonlySet<LiveAction['kind']> = new Set(['activate', 'appOp', 'windowOp', 'newTab', 'tabOp', 'compare']);
const UNSAFE_BEFORE_REMAINDER: ReadonlySet<LiveAction['kind']> = new Set([...SURFACE_SWITCH_KINDS, 'click', 'navigate']);

const NAMED_KEYS: Readonly<Record<string, LiveKey>> = {
  enter: 'enter', return: 'enter', tab: 'tab', escape: 'escape', esc: 'escape',
  space: 'space', spacebar: 'space', backspace: 'backspace', delete: 'delete', del: 'delete',
  'page up': 'pageup', pageup: 'pageup', 'page down': 'pagedown', pagedown: 'pagedown',
};

const CHORD_MODIFIERS: Readonly<Record<string, string>> = {
  command: 'Meta', cmd: 'Meta', meta: 'Meta',
  control: 'Control', ctrl: 'Control',
  shift: 'Shift',
  option: 'Alt', opt: 'Alt', alt: 'Alt',
};

const CHORD_KEYS: Readonly<Record<string, string>> = {
  enter: 'Enter', return: 'Enter', tab: 'Tab', escape: 'Escape', esc: 'Escape',
  space: 'Space', spacebar: 'Space', backspace: 'Backspace', delete: 'Delete', del: 'Delete',
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
  home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown',
  plus: '=', minus: '-',
};

const SHORTCUT_PHRASES: Readonly<Record<string, string>> = {
  copy: 'Meta+c',
  paste: 'Meta+v',
  cut: 'Meta+x',
  undo: 'Meta+z',
  redo: 'Meta+Shift+z',
  'select all': 'Meta+a',
  save: 'Meta+s',
};

const MAX_SCROLL_AMOUNT = 20_000;
const SMALL_SCROLL_AMOUNT = 220;
const LARGE_SCROLL_AMOUNT = 1200;

function labelOf(value: string) {
  if (value.startsWith('"') && value.endsWith('"') || value.startsWith('“') && value.endsWith('”')) return value.slice(1, -1).trim();
  return value.trim();
}

function stripQuoted(value: string): string {
  return value.replace(/"[^"]*"|“[^”]*”/g, '');
}

/** True when raw text begins with an explicit correction cue before transcript cleanup strips it. */
export function hasCorrectionPrefix(text: string): boolean {
  return CORRECTION_LEAD.test(text.trimStart());
}

function stripCorrectionPrefixes(text: string): {input: string; isCorrection: boolean} {
  let input = text.trimStart();
  let isCorrection = false;
  for (let i = 0; i < 3; i++) {
    const match = CORRECTION_LEAD.exec(input);
    if (!match) break;
    isCorrection = true;
    input = input.slice(match[0].length).trimStart();
  }
  return {input, isCorrection};
}

function parseBareDomain(raw: string): string | undefined {
  const candidate = raw.replace(/[.!]+$/, '');
  if (!candidate || !candidate.includes('.') || candidate.toLowerCase() === 'aux.app') return undefined;
  if (/[\s@:\\"'`;&|$<>(){}[\]]/.test(candidate)) return undefined;
  if (candidate.startsWith('.') || candidate.endsWith('.') || candidate.startsWith('-') || candidate.includes('..')) return undefined;
  const parsed = URL.parse('https://' + candidate);
  if (!parsed || parsed.username || parsed.password) return undefined;
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(parsed.hostname)) return undefined;
  const domain = parseDomain(parsed.hostname);
  if (!domain.isIcann || !domain.domain || !domain.publicSuffix) return undefined;
  return parsed.href;
}

function parseChord(body: string): string | undefined {
  if (/["“”]/.test(body)) return undefined;
  const raw = body.trim().toLowerCase();
  if (!raw) return undefined;
  const normalized = raw.replace(/\bpage\s+up\b/g, 'pageup').replace(/\bpage\s+down\b/g, 'pagedown');
  const tokens = normalized.includes('+')
    ? normalized.split(/\s*\+\s*/).filter(Boolean)
    : CHORD_MODIFIERS[normalized.split(/\s+/, 1)[0] ?? ''] ? normalized.split(/\s+/).filter(Boolean) : [];
  if (tokens.length < 2) return undefined;
  const mods: string[] = [];
  for (let i = 0; i < tokens.length - 1; i++) {
    const mod = CHORD_MODIFIERS[tokens[i]!];
    if (!mod || mods.includes(mod)) return undefined;
    mods.push(mod);
  }
  const last = tokens.at(-1)!;
  let key = CHORD_KEYS[last];
  if (!key) {
    if (/^f(?:[1-9]|1[0-2])$/.test(last)) key = last.toUpperCase();
    else if (/^[a-z0-9\-=[\]/.,;'`\\]$/.test(last)) key = last;
    else return undefined;
  }
  return [...mods, key].join('+');
}

function parseScroll(phrase: string): LiveAction | undefined {
  switch (phrase) {
    case 'scroll to top': case 'scroll to the top': case 'scroll top':
    case 'back to top': case 'back to the top':
      return {kind: 'scroll', direction: 'top'};
    case 'scroll to bottom': case 'scroll to the bottom': case 'scroll bottom':
      return {kind: 'scroll', direction: 'bottom'};
  }
  if (!phrase.startsWith('scroll ')) return undefined;
  const rest = phrase.slice(7).trim();
  if (direction(rest)) return {kind: 'scroll', direction: rest};
  const small = /^(?:(?:a bit|a little|slightly)\s+(up|down|left|right)|(up|down|left|right)\s+(?:a bit|a little|slightly))$/.exec(rest);
  if (small) return {kind: 'scroll', direction: (small[1] ?? small[2]) as Direction, amount: SMALL_SCROLL_AMOUNT};
  const large = /^(?:(?:way|far|a lot)\s+(up|down|left|right)|(up|down|left|right)\s+(?:a lot|far|way))$/.exec(rest);
  if (large) return {kind: 'scroll', direction: (large[1] ?? large[2]) as Direction, amount: LARGE_SCROLL_AMOUNT};
  const numeric = /^(up|down|left|right)\s+(?:by\s+)?(\d+)(?:\s*(?:px|pixels?))?$/.exec(rest);
  if (numeric?.[1] && numeric[2]) {
    const amount = Number(numeric[2]);
    if (amount > 0 && amount <= MAX_SCROLL_AMOUNT) return {kind: 'scroll', direction: numeric[1] as Direction, amount};
  }
  return undefined;
}

type Segment = {text: string; sepBefore?: 'then' | 'and' | 'comma'; rawSepBefore?: string};

/** Splits outside double/curly quotes on `then`, `and`, and `, ` delimiters; stops at a literal `type ` clause. */
function splitClauses(input: string): Segment[] {
  const segments: Segment[] = [];
  let start = 0;
  let quote: '"' | '“' | undefined;
  let sepBefore: Segment['sepBefore'];
  let rawSepBefore: string | undefined;
  const push = (text: string) => {
    segments.push(sepBefore && rawSepBefore !== undefined ? {text, sepBefore, rawSepBefore} : {text});
  };

  for (let i = 0; i < input.length; i++) {
    if (i === start && /^type\s/i.test(input.slice(start))) break;
    const ch = input[i]!;
    if (quote) {
      if ((quote === '"' && ch === '"') || (quote === '“' && ch === '”')) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === '“') {
      quote = ch;
      continue;
    }
    const tail = input.slice(i);
    const thenMatch = /^(?:,\s*|\s+)(?:and\s+)?then\s+/i.exec(tail);
    if (thenMatch) {
      push(input.slice(start, i));
      sepBefore = 'then';
      rawSepBefore = thenMatch[0];
      i += thenMatch[0].length - 1;
      start = i + 1;
      continue;
    }
    const andMatch = /^(?:,\s*|\s+)and\s+/i.exec(tail);
    if (andMatch) {
      push(input.slice(start, i));
      sepBefore = 'and';
      rawSepBefore = andMatch[0];
      i += andMatch[0].length - 1;
      start = i + 1;
      continue;
    }
    const commaMatch = /^,\s+/.exec(tail);
    if (commaMatch) {
      push(input.slice(start, i));
      sepBefore = 'comma';
      rawSepBefore = commaMatch[0];
      i += commaMatch[0].length - 1;
      start = i + 1;
    }
  }
  push(input.slice(start));
  return segments;
}

function isBareDirection(clause: string): boolean {
  return direction(clause.trim().replace(/[.!]$/, '').toLowerCase());
}

function isPureDirectionSequence(input: string): boolean {
  const phrase = input.trimEnd().replace(/[.!]$/, '').trimEnd().toLowerCase().replace(/^(?:press|hit)\s+/, '');
  const words = phrase.split(/[\s,.]+/).filter(Boolean);
  return words.length > 0 && words.every(direction);
}

function tryCompound(input: string, text: string): LiveIntent | undefined {
  if (/^type\s/i.test(input) || isPureDirectionSequence(input)) return undefined;
  const segments = splitClauses(input);
  if (segments.length <= 1) return undefined;
  if (CONDITIONAL_WORDS.test(stripQuoted(input))) return {kind: 'ask', text};

  // Rejoin non-command fragments split by `and` / `, ` (e.g. "Fill Name with Jack and Jill, and click Save").
  const merged: Segment[] = [segments[0]!];
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg.sepBefore !== 'then') {
      const parsed = isBareDirection(seg.text) ? {kind: 'ask' as const, text: seg.text} : parseCommand(seg.text, seg.text);
      if (parsed.kind !== 'actions' || parsed.actions.length !== 1) {
        merged[merged.length - 1] = {
          ...merged[merged.length - 1]!,
          text: merged[merged.length - 1]!.text + (seg.rawSepBefore ?? ' ') + seg.text,
        };
        continue;
      }
    }
    merged.push(seg);
  }
  if (merged.length <= 1) return undefined;

  const actions: LiveAction[] = [];
  for (let i = 0; i < merged.length; i++) {
    const seg = merged[i]!;
    const clause = seg.text.trim();
    if (!clause || isBareDirection(clause)) return {kind: 'ask', text};
    const parsed = parseCommand(clause, clause);
    if (parsed.kind === 'actions' && parsed.actions.length === 1) {
      const action = parsed.actions[0]!;
      const hasMore = i < merged.length - 1;
      if (hasMore && SURFACE_SWITCH_KINDS.has(action.kind)) return {kind: 'ask', text};
      actions.push(action);
      continue;
    }
    // Only a `then` connector may hand a trailing non-local goal to the model.
    if (i > 0 && seg.sepBefore === 'then') {
      if (actions.some(a => UNSAFE_BEFORE_REMAINDER.has(a.kind))) return {kind: 'ask', text};
      const remainder = merged.slice(i).map((item, idx) => (idx === 0 ? item.text : (item.rawSepBefore ?? ' ') + item.text)).join('').trim();
      return remainder ? {kind: 'actions', actions, remainder} : {kind: 'ask', text};
    }
    return {kind: 'ask', text};
  }
  return actions.length > 1 ? {kind: 'actions', actions} : undefined;
}

export function parseLiveIntent(text: string): LiveIntent {
  const {input: rawInput, isCorrection} = stripCorrectionPrefixes(text);
  const attach = <T extends LiveIntent>(intent: T): T =>
    isCorrection || intent.kind === 'correct' || intent.kind === 'interrupt' || intent.kind === 'stopWatch'
      ? {...intent, isCorrection: true as const}
      : intent;

  if (!rawInput) return isCorrection ? {kind: 'interrupt', isCorrection: true} : {kind: 'ask', text};
  const input = rawInput.replace(/^(?:okay|ok|hey aux),?\s+/i, '').replace(/^please\s+/i, '');

  const compound = tryCompound(input, text);
  if (compound) return attach(compound);

  return attach(parseCommand(input, text));
}

function parseCommand(input: string, text: string): LiveIntent {
  // Treat everything after the first delimiter as literal, including whitespace, punctuation and command words.
  if (/^type\s./is.test(input)) return single({kind: 'type', text: input.slice(5)});

  const command = input.trimEnd().replace(/[.!]$/, '').trimEnd();
  const phrase = command.toLowerCase();
  switch (phrase) {
    case 'stop': case 'stop live': case 'stop slipstream': case 'exit slipstream': return {kind: 'stop'};
    case 'stop watching': case 'cancel watch': case 'stop watch': return {kind: 'stopWatch', isCorrection: true};
    case 'pause': case 'cancel': return {kind: 'interrupt', isCorrection: true};
    case 'again': case 'repeat': case 'do that again': return {kind: 'again'};
    case 'show me': return {kind: 'show'};
    case 'do that': return {kind: 'apply'};
    case 'next round': return single({kind: 'click', label: 'Next round'});
    case 'go back': case 'navigate back': case 'back a page': return single({kind: 'navigate', direction: 'back'});
    case 'go forward': case 'navigate forward': case 'forward a page': return single({kind: 'navigate', direction: 'forward'});
    case 'reload': case 'reload page': case 'reload this page': case 'reload the page':
    case 'refresh': case 'refresh page': case 'refresh this page': case 'refresh the page':
      return single({kind: 'navigate', direction: 'reload'});
    case 'close tab': case 'close this tab': case 'close the tab': return single({kind: 'tabOp', op: 'close'});
    case 'next tab': case 'switch to next tab': case 'switch to the next tab': case 'go to next tab':
      return single({kind: 'tabOp', op: 'next'});
    case 'previous tab': case 'prev tab': case 'switch to previous tab': case 'switch to the previous tab': case 'go to previous tab':
      return single({kind: 'tabOp', op: 'previous'});
    case 'reopen closed tab': case 'reopen the closed tab': case 'reopen last tab': case 'reopen tab':
      return single({kind: 'tabOp', op: 'reopen'});
    case 'zoom in': return single({kind: 'zoom', op: 'in'});
    case 'zoom out': return single({kind: 'zoom', op: 'out'});
    case 'reset zoom': case 'actual size': return single({kind: 'zoom', op: 'reset'});
    case 'minimize': case 'minimize window': case 'minimize this window': case 'minimize the window':
      return single({kind: 'windowOp', op: 'minimize'});
    case 'delete': return single({kind: 'key', key: 'delete'});
    case 'page up': return single({kind: 'key', key: 'pageup'});
    case 'page down': return single({kind: 'key', key: 'pagedown'});
  }
  const shortcut = SHORTCUT_PHRASES[phrase];
  if (shortcut) return single({kind: 'shortcut', keys: shortcut});

  const scroll = parseScroll(phrase);
  if (scroll) return single(scroll);

  const keyPress = /^(?:press|hit)\s+(.+)$/i.exec(command);
  if (keyPress?.[1] && !/["“”]/.test(keyPress[1])) {
    const namedKey = NAMED_KEYS[keyPress[1].trim().toLowerCase()];
    if (namedKey) return single({kind: 'key', key: namedKey});
    const chord = parseChord(keyPress[1]);
    if (chord) return single({kind: 'shortcut', keys: chord});
  }
  const keys = phrase.replace(/^(?:press|hit)\s+/, '');
  const words = keys.split(/[\s,.]+/).filter(Boolean);
  if (words.length > 0 && words.every(direction)) return {kind: 'actions', actions: words.map(key => ({kind: 'key', key}))};

  const choice = comparison(phrase);
  if (choice) return single({kind: 'compare', choice, request: text});
  const spoken = command
    .replace(/^(?:(?:can|could|would) you |please |I (?:want|need) you to )+/i, '')
    .replace(/\?$/, '').replace(/(?:,? please| for me)+$/i, '');
  if (/^(?:open|create|start)(?: a)? new (?:tab in aux|aux tab)$/i.test(spoken)) return single({kind: 'newTab', aux: true});
  if (/^(?:open|create|start)(?: a)? new tab$/i.test(spoken) || /^new tab$/i.test(spoken)) return single({kind: 'newTab'});

  const track = /^(?:(?:play|skip to|go to) )?(?:the )?(next|previous) (?:song|track)(?: (?:in|on) (.+))?$/i.exec(spoken);
  if (track) {
    const direction = track[1]!.toLowerCase() === 'next' ? 'next' : 'previous';
    if (!track[2]) return single({kind: 'track', direction});
    const app = labelOf(track[2].replace(/^(?:the )?(.+) app$/i, '$1'));
    if (app) return single({kind: 'track', direction, app});
  }

  // Preserve punctuation inside supplied HTTP(S) addresses, and support strict bare domain URLs.
  const navMatch = /^(?:open|visit|go to) ([^\s\\]+)$/i.exec(input.trimEnd())
    ?? /^(?:open|visit|go to) ([^\s\\]+)$/i.exec(spoken);
  if (navMatch?.[1]) {
    const rawTarget = navMatch[1];
    if (/^https?:\/\//i.test(rawTarget)) {
      const parsed = URL.parse(rawTarget);
      if (parsed && !parsed.username && !parsed.password) return single({kind: 'newTab', url: parsed.href});
      return {kind: 'ask', text};
    }
    const bareUrl = parseBareDomain(rawTarget);
    if (bareUrl) return single({kind: 'newTab', url: bareUrl});
  }

  const appOp = /^(hide|quit)\s+(.+)$/i.exec(spoken);
  if (appOp?.[1] && appOp[2]) {
    const op = appOp[1].toLowerCase() as 'hide' | 'quit';
    const rawApp = appOp[2].trim();
    const isExplicitApp = /^the (.+) app$/i.test(rawApp);
    if (op === 'quit' || isExplicitApp || !/^(?:the|this|that|all|my|a|an)\s+/i.test(rawApp)) {
      const app = labelOf(rawApp.replace(/^the (.+) app$/i, '$1'));
      if (app && !/[\\/:@]/.test(app) && !/\b(?:if|unless|then|and|except|without|instead of|only when)\b/i.test(app)) {
        return single({kind: 'appOp', app, op});
      }
    }
    return {kind: 'ask', text};
  }

  const activate = /^(?:open(?: up)?|launch|start|pull up|switch (?:over )?to|bring up|bring (?:me )?back to|go back to|show) (.+)$/i.exec(spoken)
    ?? /^(?:bring|move) (.+?) (?:to (?:the )?front|forward|up)$/i.exec(spoken);
  if (activate?.[1] && !/^show me\b/i.test(spoken)) {
    if (/^(?:the |a )?(?:new )?(?:tabs?|links?|pages?|websites?|files?|windows?|bookmarks?)\b/i.test(activate[1]) ||
        /\.\.|@/.test(activate[1]) ||
        (/(?:^www\.|[^\s.]\.[a-z0-9]{2,}\b)/i.test(activate[1]) && !/^[^\s.]+\.app$/i.test(activate[1].trim()))) return {kind: 'ask', text};
    const app = labelOf(activate[1].replace(/ on my (?:mac|computer)$/i, '').replace(/^(?:the )?(.+) app$/i, '$1'));
    if (app && !/[\\/:]/.test(app) && !/\b(?:if|unless|then|and|except|without|instead of|only when)\b/i.test(app)) {
      return single({kind: 'activate', app});
    }
    return {kind: 'ask', text};
  }
  const watch = /^keep clicking (.+) (?:whenever|each time|every time) it changes$/i.exec(command);
  if (watch?.[1]) {
    const label = labelOf(watch[1]);
    if (label) return {kind: 'watch', action: {kind: 'click', label}};
  }
  // Let the model interpret conditional edits and multi-clause requests. A quoted
  // value is literal, even if it contains conjunctions.
  if (/^(?:fill|change|set|make|choose|select) /i.test(command)
      && /\b(?:if|unless|until|then|otherwise|provided that|and (?:click|press|tap|submit|check|select|fill|change|set))\b/i.test(stripQuoted(command))) {
    return {kind: 'ask', text};
  }
  const replacement = /^(?:make|change) (?:it|that)(?: to)? (.+)$/i.exec(command);
  if (replacement?.[1]) return {kind: 'correct', value: labelOf(replacement[1]), isCorrection: true};
  const fill = /^(?:fill (.+?) with|(?:set|change) (.+?) to) (.+)$/i.exec(command);
  const field = fill?.[1] ?? fill?.[2];
  if (field && fill?.[3]) return single({kind: 'fill', label: labelOf(field), value: labelOf(fill[3])});
  const select = /^(?:choose|select) (.+?) (?:from|in) (.+)$/i.exec(command);
  if (select?.[1] && select[2]) return single({kind: 'select', label: labelOf(select[2]), value: labelOf(select[1])});
  // "Check the total on the screen" asks for an observation. Preserve quoted
  // labels, explicit checkboxes, and ordinary "check Remember me" commands.
  if (/^check (?:whether|if|how|what|why|when|where)\b/i.test(command)
      || (/^check .+ (?:on|in) (?:the|this|my) (?:screen|page|window|tab)\b/i.test(stripQuoted(command))
          && !/\b(?:checkbox|check box)\b/i.test(command))) return {kind: 'ask', text};
  const edit = /^(focus(?: on)?|check|uncheck) (.+)$/i.exec(command);
  if (edit?.[1] && edit[2]) {
    if (CONDITIONAL_WORDS.test(stripQuoted(edit[2]))) return {kind: 'ask', text};
    const label = labelOf(edit[2]), verb = edit[1].toLowerCase();
    return single(verb.startsWith('focus') ? {kind: 'focus', label} : {kind: 'check', label, checked: verb === 'check'});
  }
  const named = /^(click|press|tap|show me|point to|circle|highlight|underline)\s+(.+)$/i.exec(command);
  if (named?.[1] && named[2]) {
    if (CONDITIONAL_WORDS.test(stripQuoted(named[2]))) return {kind: 'ask', text};
    const explicit = /^(?:the )?(.+?) (button|link)$/i.exec(named[2]);
    const label = labelOf(explicit?.[1] ?? named[2]), verb = named[1].toLowerCase();
    const explicitRole = explicit?.[2]?.toLowerCase() as LiveRole | undefined;
    if (label) return single({
      kind: ['click', 'press', 'tap'].includes(verb) ? 'click' : 'point',
      label,
      ...(verb === 'circle' || verb === 'underline' ? {mark: verb} : {}),
      ...(explicitRole ? {role: explicitRole} : {}),
    });
  }
  return {kind: 'ask', text};
}

export interface LiveIntentDeps {
  /** Resolve against the current target and verify the result. Only return unresolved if nothing was dispatched.
   * Throw for any failed or uncertain effect. Never retry those via the provider. */
  perform(action: LiveAction, signal: AbortSignal): Promise<'done' | 'unresolved'>;
  /** Optional single-RT batch runner for consecutive local actions. */
  performBatch?(actions: readonly LiveAction[], signal: AbortSignal): Promise<'done' | 'unresolved'>;
  /** Observe and act in one tool call, keeping each new transition off the model and chat round trip. */
  watch?(action: LiveClick, signal: AbortSignal): Promise<'done' | 'unresolved'>;
  ask(text: string, signal: AbortSignal): Promise<void>;
  stop(): void;
}

export type LiveResult = 'done' | 'cancelled' | 'stopped';

function resolveActions(intent: LiveIntent, last: LiveAction | undefined): LiveAction[] | undefined {
  if (intent.kind === 'actions') return intent.actions;
  if (intent.kind === 'correct' && (last?.kind === 'fill' || last?.kind === 'select')) return [{...last, value: intent.value}];
  if (intent.kind === 'again' && last) return [last];
  if (intent.kind === 'show' && last?.kind === 'click') return [{...last, kind: 'point'}];
  if (intent.kind === 'apply' && last?.kind === 'point') return [{kind: 'click', label: last.label, ...last.role ? {role: last.role} : {}}];
  return undefined;
}

/** Single-lane coordinator preserved for existing callers and unit tests. */
export function createLiveIntent(deps: LiveIntentDeps) {
  let active: AbortController | undefined;
  let previous: LiveAction | undefined;
  let stopped = false;

  function interrupt() {
    const current = active;
    active = undefined;
    previous = undefined;
    current?.abort();
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    interrupt();
    deps.stop();
  }

  async function run(intent: LiveIntent, text: string, last: LiveAction | undefined, signal: AbortSignal) {
    if (intent.kind === 'watch' && deps.watch) {
      const result = await deps.watch(intent.action, signal);
      signal.throwIfAborted();
      if (result === 'unresolved') return deps.ask(text, signal);
      return;
    }
    const actions = resolveActions(intent, last);
    if (!actions) return deps.ask(text, signal);

    let remaining = intent.kind === 'actions' ? intent.remainder : undefined;
    let applied = false;
    if (actions.length > 1 && deps.performBatch) {
      signal.throwIfAborted();
      const result = await deps.performBatch(actions, signal);
      signal.throwIfAborted();
      if (result === 'unresolved') {
        if (intent.kind === 'actions') return deps.ask(text, signal);
        throw new Error('The selected target changed. Stopped before the next action.');
      }
      applied = true;
    } else {
      for (const action of actions) {
        signal.throwIfAborted();
        const result = await deps.perform(action, signal);
        signal.throwIfAborted();
        if (result === 'unresolved') {
          if (!applied && intent.kind === 'actions') return deps.ask(text, signal);
          throw new Error('The selected target changed. Stopped before the next action.');
        }
        applied = true;
      }
    }
    // Never re-submit the completed prefix, even when the rest needs reasoning.
    while (remaining) {
      signal.throwIfAborted();
      const next = parseLiveIntent(remaining);
      if (next.kind !== 'actions' || next.actions.length === 0) return deps.ask(remaining, signal);
      let stepApplied = false;
      for (const action of next.actions) {
        signal.throwIfAborted();
        const result = await deps.perform(action, signal);
        signal.throwIfAborted();
        if (result === 'unresolved') {
          if (!stepApplied) return deps.ask(remaining, signal);
          throw new Error('The selected target changed. Stopped before the next action.');
        }
        stepApplied = true;
      }
      remaining = next.remainder;
    }
    if (actions.length === 1 && !(intent.kind === 'actions' && intent.remainder)) previous = actions[0];
  }

  async function submit(text: string): Promise<LiveResult> {
    if (stopped) return 'stopped';
    if (!text.trim()) return 'cancelled';
    const intent = parseLiveIntent(text);
    if (intent.kind === 'stop') {
      stop();
      return 'stopped';
    }
    const last = previous;
    interrupt();
    if (intent.kind === 'interrupt' || intent.kind === 'stopWatch') return 'cancelled';
    const controller = new AbortController();
    active = controller;
    const {signal} = controller;
    const cancelled = Promise.withResolvers<void>();
    const onAbort = () => cancelled.resolve();
    signal.addEventListener('abort', onAbort, {once: true});
    const running = run(intent, text, last, signal);
    void running.catch(() => {});
    try {
      await Promise.race([cancelled.promise, running]);
      return signal.aborted ? 'cancelled' : 'done';
    } catch (error) {
      if (signal.aborted) return 'cancelled';
      previous = undefined;
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (active === controller) active = undefined;
    }
  }

  return {submit, interrupt, stop};
}

export type LiveTaskState = 'working' | 'done' | 'error' | 'watching';

export interface LiveTaskSnapshot {
  id: string;
  label: string;
  state: LiveTaskState;
  text: string;
}

export interface LiveCoordinatorDeps {
  perform(action: LiveAction, target: LiveTarget, signal: AbortSignal, progress: (text: string) => void): Promise<'done' | 'unresolved'>;
  performBatch?(actions: readonly LiveAction[], target: LiveTarget, signal: AbortSignal, progress: (text: string) => void): Promise<'done' | 'unresolved'>;
  watch?(action: LiveClick, target: LiveTarget, signal: AbortSignal, progress: (text: string) => void): Promise<'done' | 'unresolved'>;
  ask(text: string, target: LiveTarget, signal: AbortSignal, progress: (text: string) => void): Promise<string>;
  stop(): void;
  onTasksChange?(tasks: LiveTaskSnapshot[]): void;
  onStatus?(state: 'ready' | 'working' | 'done' | 'error', text: string): void;
  recentTaskTtlMs?: number;
}

export function actionSummary(action: LiveAction): string {
  switch (action.kind) {
    case 'point': return 'Showing ' + action.label;
    case 'click': return 'Clicked ' + action.label;
    case 'newTab': return 'Opened the tab';
    case 'navigate': return action.direction === 'back' ? 'Went back' : action.direction === 'forward' ? 'Went forward' : 'Reloaded the page';
    case 'tabOp': return action.op === 'close' ? 'Closed the tab' : action.op === 'next' ? 'Switched to next tab' : action.op === 'previous' ? 'Switched to previous tab' : 'Reopened closed tab';
    case 'zoom': return action.op === 'in' ? 'Zoomed in' : action.op === 'out' ? 'Zoomed out' : 'Reset zoom';
    case 'shortcut': return 'Sent shortcut';
    case 'track': return 'Sent ' + action.direction + ' track' + (action.app ? ' to ' + action.app : '');
    case 'activate': return 'Switched to ' + action.app;
    case 'appOp': return (action.op === 'hide' ? 'Hid ' : 'Quit ') + action.app;
    case 'windowOp': return 'Minimized the window';
    case 'fill': return 'Updated ' + action.label;
    case 'select': return 'Selected ' + action.value;
    case 'compare': return 'Selected the ' + (action.choice.rank === 'price' ? 'cheapest' : 'fastest') + ' ' + action.choice.group;
    default: return 'Action sent';
  }
}

function surfaceKeyOf(target: LiveTarget, action?: LiveAction): string {
  if (action && (action.kind === 'activate' || action.kind === 'appOp')) return 'app';
  if (target.browserTab) return `browser:${target.browserTab.windowId}:${target.browserTab.id}`;
  if (target.bundleId === 'dev.aux.browser') return target.windowId ? `browser:${target.windowId}` : 'browser';
  if (target.windowId) return `mac:${target.bundleId ?? ''}:${target.windowId}`;
  if (target.bundleId) return `mac:${target.bundleId}`;
  return 'global';
}

interface TrackedTask {
  id: string;
  kind: 'action' | 'ask' | 'watch';
  label: string;
  surface: string;
  state: LiveTaskState;
  text: string;
  controller: AbortController;
  cleanup?: ReturnType<typeof setTimeout>;
}

/** Smart concurrent multi-lane Slipstream coordinator:
 * - Fast local actions run immediately without killing or waiting behind LLM asks or watches.
 * - Independent LLM asks run concurrently on separate lanes.
 * - Same-surface non-correction local actions serialize FIFO per surface key.
 * - Explicit corrections abort active/conflicting non-watch tasks immediately without waiting for unwind.
 * - Watches live on their own lane until "Stop watching", "Stop", interrupt(), or cancelTask(id). */
export function createLiveCoordinator(deps: LiveCoordinatorDeps) {
  const ttlMs = deps.recentTaskTtlMs ?? 6_000;
  const tasks = new Map<string, TrackedTask>();
  const actionQueues = new Map<string, Promise<void>>();
  let nextId = 1;
  let previous: {action: LiveAction; source: string} | undefined;
  let turn = 0;
  let stopped = false;

  const isActive = (task: TrackedTask) => task.state === 'working' || task.state === 'watching';

  function emitTasks() {
    const list: LiveTaskSnapshot[] = [];
    for (const task of [...tasks.values()].sort((a, b) => Number(isActive(b)) - Number(isActive(a)))) {
      list.push({id: task.id, label: task.label, state: task.state, text: task.text});
      if (list.length >= 16) break;
    }
    deps.onTasksChange?.(list);
  }

  function removeTask(id: string) {
    const task = tasks.get(id);
    if (!task) return;
    if (task.cleanup) clearTimeout(task.cleanup);
    tasks.delete(id);
  }

  function activeTasks(): TrackedTask[] {
    return [...tasks.values()].filter(isActive);
  }

  function resumeStatus(idle: string) {
    const latest = activeTasks().at(-1);
    if (latest) deps.onStatus?.('working', latest.text);
    else deps.onStatus?.('ready', idle);
  }

  function cancelTask(id: string): boolean {
    const task = tasks.get(id);
    if (!task) return false;
    const wasActive = isActive(task);
    removeTask(id);
    if (wasActive) task.controller.abort();
    emitTasks();
    if (wasActive) resumeStatus('Paused');
    return true;
  }

  function abortTasks(predicate: (task: TrackedTask) => boolean): boolean {
    let aborted = false;
    for (const task of [...tasks.values()]) {
      if (!isActive(task) || !predicate(task)) continue;
      aborted = true;
      removeTask(task.id);
      task.controller.abort();
    }
    if (aborted) emitTasks();
    return aborted;
  }

  function interrupt() {
    previous = undefined;
    actionQueues.clear();
    for (const task of [...tasks.values()]) {
      removeTask(task.id);
      if (isActive(task)) task.controller.abort();
    }
    emitTasks();
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    interrupt();
    deps.stop();
  }

  function finishTask(task: TrackedTask, state: 'done' | 'error', message: string) {
    if (!tasks.has(task.id) || task.controller.signal.aborted) return;
    const hadMultiple = tasks.size > 1;
    task.state = state;
    task.text = message;
    if (hadMultiple && ttlMs > 0) {
      task.cleanup = setTimeout(() => {
        if (tasks.get(task.id) !== task) return;
        tasks.delete(task.id);
        emitTasks();
      }, ttlMs);
      task.cleanup.unref?.();
    } else {
      tasks.delete(task.id);
    }
    emitTasks();
    // Routine actions already have a receipt in Mini. Keep the HUD quiet,
    // or resume the still-active task instead of announcing idle.
    if (state === 'done' && task.kind === 'action') {
      if (activeTasks().length) resumeStatus('Ask Aux');
      else deps.onStatus?.('done', '');
    } else {
      deps.onStatus?.(state, message);
    }
  }

  function enqueueSurfaceAction(surface: string, isCorrection: boolean, signal: AbortSignal, work: () => Promise<void>): Promise<void> {
    if (isCorrection) actionQueues.delete(surface);
    const prior = actionQueues.get(surface);
    let release!: () => void;
    const slot = new Promise<void>(resolve => { release = resolve; });
    const nextTail = prior ? prior.then(() => slot) : slot;
    actionQueues.set(surface, nextTail);

    const run = async () => {
      try {
        signal.throwIfAborted();
        if (prior) {
          const aborted = Promise.withResolvers<void>();
          const onAbort = () => aborted.resolve();
          signal.addEventListener('abort', onAbort, {once: true});
          try {
            await Promise.race([prior, aborted.promise]);
          } finally {
            signal.removeEventListener('abort', onAbort);
          }
          signal.throwIfAborted();
        }
        await work();
      } finally {
        // Even a cancelled waiter must release its slot. Later commands
        // still wait for any earlier action that has not finished.
        release();
        void nextTail.then(() => {
          if (actionQueues.get(surface) === nextTail) actionQueues.delete(surface);
        });
      }
    };
    return run();
  }

  async function submit(text: string, target: LiveTarget = {}, options?: {forceCorrection?: boolean}): Promise<LiveResult> {
    if (stopped) return 'stopped';
    const trimmed = text.trim();
    if (!trimmed) return 'cancelled';
    const intent = parseLiveIntent(text);
    const submittedTurn = ++turn;
    const source = JSON.stringify([target.bundleId, target.pid, target.windowId, target.browserTab?.windowId, target.browserTab?.id, target.browserTab?.info?.targetId]);
    const last = previous?.source === source ? previous.action : undefined;
    previous = undefined;
    const isCorrection = Boolean(intent.isCorrection || options?.forceCorrection);

    if (intent.kind === 'stop') {
      stop();
      return 'stopped';
    }
    if (intent.kind === 'stopWatch') {
      const hadWatch = abortTasks(task => task.kind === 'watch');
      resumeStatus(hadWatch ? 'Stopped watching' : 'Paused');
      return hadWatch ? 'done' : 'cancelled';
    }
    if (intent.kind === 'interrupt') {
      const cancelledWork = abortTasks(task => task.kind !== 'watch');
      if (!cancelledWork) abortTasks(task => task.kind === 'watch');
      resumeStatus('Paused');
      return 'cancelled';
    }

    const taskTarget: LiveTarget = {...target};
    const resolvedActions = resolveActions(intent, last);

    const kind: TrackedTask['kind'] = intent.kind === 'watch' && deps.watch
      ? 'watch'
      : resolvedActions ? 'action' : 'ask';
    const surface = surfaceKeyOf(taskTarget, resolvedActions?.[0]);

    if (kind === 'watch') {
      // A replacement watch owns only its originating tab or Mac window.
      abortTasks(task => task.kind === 'watch' && task.surface === surface);
    } else if (isCorrection) {
      // Abort conflicting non-watch work on this surface (or most recent active non-watch task) immediately.
      const hadSameSurface = abortTasks(task => task.kind !== 'watch' && task.surface === surface);
      if (!hadSameSurface) {
        const latest = activeTasks().findLast(task => task.kind !== 'watch');
        if (latest) {
          removeTask(latest.id);
          latest.controller.abort();
          emitTasks();
        }
      }
      actionQueues.delete(surface);
    }

    const controller = new AbortController();
    const {signal} = controller;
    const initialText = kind === 'watch' ? 'Watching button' : kind === 'ask' ? 'Asking Aux…' : 'Working…';
    const task: TrackedTask = {
      id: `t${nextId++}`,
      kind,
      label: trimmed.length > 160 ? trimmed.slice(0, 159) + '…' : trimmed,
      surface,
      state: kind === 'watch' ? 'watching' : 'working',
      text: initialText,
      controller,
    };
    tasks.set(task.id, task);
    emitTasks();
    deps.onStatus?.('working', initialText);

    const progress = (message: string) => {
      if (signal.aborted || !tasks.has(task.id)) return;
      task.text = message;
      emitTasks();
      deps.onStatus?.('working', message);
    };

    const cancelled = Promise.withResolvers<void>();
    const onAbort = () => cancelled.resolve();
    signal.addEventListener('abort', onAbort, {once: true});

    const executeTask = async (): Promise<string> => {
      if (kind === 'watch' && intent.kind === 'watch' && deps.watch) {
        const result = await deps.watch(intent.action, taskTarget, signal, progress);
        signal.throwIfAborted();
        if (result === 'unresolved') {
          task.kind = 'ask';
          task.state = 'working';
          progress('Asking Aux…');
          return (await deps.ask(text, taskTarget, signal, progress)) || 'See chat';
        }
        return 'Stopped watching';
      }

      if (!resolvedActions) {
        return (await deps.ask(text, taskTarget, signal, progress)) || 'See chat';
      }

      let remaining = intent.kind === 'actions' ? intent.remainder : undefined;
      let fallbackToAsk: string | undefined;
      let summary = resolvedActions.length === 1 ? actionSummary(resolvedActions[0]!) : 'Actions completed';

      await enqueueSurfaceAction(surface, isCorrection, signal, async () => {
        let applied = false;
        if (resolvedActions.length > 1 && deps.performBatch) {
          signal.throwIfAborted();
          const result = await deps.performBatch(resolvedActions, taskTarget, signal, progress);
          signal.throwIfAborted();
          if (result === 'unresolved') {
            if (intent.kind === 'actions') { fallbackToAsk = text; return; }
            throw new Error('The selected target changed. Stopped before the next action.');
          }
          applied = true;
        } else {
          for (const action of resolvedActions) {
            signal.throwIfAborted();
            const result = await deps.perform(action, taskTarget, signal, progress);
            signal.throwIfAborted();
            if (result === 'unresolved') {
              if (!applied && intent.kind === 'actions') { fallbackToAsk = text; return; }
              throw new Error('The selected target changed. Stopped before the next action.');
            }
            applied = true;
            summary = actionSummary(action);
          }
        }
        while (remaining) {
          signal.throwIfAborted();
          const next = parseLiveIntent(remaining);
          if (next.kind !== 'actions' || next.actions.length === 0) {
            fallbackToAsk = remaining;
            return;
          }
          let stepApplied = false;
          for (const action of next.actions) {
            signal.throwIfAborted();
            const result = await deps.perform(action, taskTarget, signal, progress);
            signal.throwIfAborted();
            if (result === 'unresolved') {
              if (!stepApplied) { fallbackToAsk = remaining; return; }
              throw new Error('The selected target changed. Stopped before the next action.');
            }
            stepApplied = true;
            summary = actionSummary(action);
          }
          remaining = next.remainder;
        }
        if (submittedTurn === turn && resolvedActions.length === 1 && !(intent.kind === 'actions' && intent.remainder)) {
          previous = {action: resolvedActions[0]!, source};
        }
      });

      signal.throwIfAborted();
      if (fallbackToAsk !== undefined) {
        // Release the surface fast-action queue before running the LLM turn.
        task.kind = 'ask';
        progress('Asking Aux…');
        return (await deps.ask(fallbackToAsk, taskTarget, signal, progress)) || 'See chat';
      }
      return summary;
    };

    const running = executeTask();
    void running.catch(() => {});
    try {
      const answer = await Promise.race([
        cancelled.promise.then(() => undefined),
        running,
      ]);
      if (signal.aborted) {
        removeTask(task.id);
        return 'cancelled';
      }
      finishTask(task, 'done', answer ?? 'Done');
      return 'done';
    } catch (error) {
      if (signal.aborted) {
        removeTask(task.id);
        return 'cancelled';
      }
      finishTask(task, 'error', error instanceof Error ? error.message : 'Check the Slipstream chat');
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  return {
    submit,
    resumeStatus,
    cancelTask,
    interrupt,
    stop,
    tasks: (): LiveTaskSnapshot[] => [...tasks.values()].map(({id, label, state, text}) => ({id, label, state, text})),
  };
}
