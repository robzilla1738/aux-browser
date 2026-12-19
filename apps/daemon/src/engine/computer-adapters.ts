import type {AgentTool} from '@earendil-works/pi-agent-core';
import {setTimeout as delay} from 'node:timers/promises';

/** Marks declarations replaced by the provider's computer toolset. */
export const NATIVE_MARK = '[aux-native-computer]';
export const ANTHROPIC_TOOLSET = 'computer_toolset_20260801';
/** The computer toolset's member names on the wire. */
export const ANTHROPIC_MEMBERS = ['screenshot', 'zoom', 'left_click', 'right_click', 'middle_click', 'double_click', 'triple_click', 'left_click_drag', 'mouse_move',
  'left_mouse_down', 'left_mouse_up', 'cursor_position', 'scroll', 'type', 'key', 'hold_key', 'wait'] as const;
const MEMBER_SET: ReadonlySet<string> = new Set(ANTHROPIC_MEMBERS);
const GEMINI_MODELS = new Set(['gemini-4-carbon', 'gemini-4-argon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3-flash-preview']);
const GEMINI_MEMBERS = ['click', 'double_click', 'triple_click', 'middle_click', 'right_click', 'move', 'type', 'drag_and_drop', 'wait', 'press_key', 'hotkey', 'take_screenshot', 'scroll'] as const;
const GEMINI_HELD_INPUT = ['mouse_down', 'mouse_up', 'key_down', 'key_up'];
const GEMINI_MEMBER_SET: ReadonlySet<string> = new Set(GEMINI_MEMBERS);

/** Which named provider API supports native computer calls for this model. */
export function nativeComputer(model: {id?: string; api?: string; provider?: string} | undefined): 'anthropic' | 'gemini' | undefined {
  if (!model?.id) return undefined;
  if (model.api === 'anthropic-messages' && /claude-(?:(?:fable|mythos)-5-[2-9]|(?:opus|sonnet|haiku)-5-[5-9])/.test(model.id.toLowerCase())) return 'anthropic';
  if (model.api === 'google-generative-ai' && model.provider === 'google' && GEMINI_MODELS.has(model.id)) return 'gemini';
}

/** One step on Aux's side: a Mac tool and its input, without the window (the adapter adds it). */
export type Step = {tool: 'mac_look' | 'mac_pointer' | 'mac_keys'; input: Record<string, unknown>} | {wait: number} | {unsupported: string} | {cursor: true};
type Point = [number, number];

/** xdotool's key names (Anthropic's, and the X11 names models use) and OpenAI's upper-case ones, as the Mac helper's. */
const KEY_NAMES: Readonly<Record<string, string>> = {
  return: 'return', enter: 'return', kp_enter: 'return', tab: 'tab', space: 'space', escape: 'escape', esc: 'escape', backspace: 'delete',
  delete: 'forwarddelete', del: 'forwarddelete', up: 'up', down: 'down', left: 'left', right: 'right', arrowup: 'up', arrowdown: 'down',
  arrowleft: 'left', arrowright: 'right', home: 'home', end: 'end', page_up: 'pageup', prior: 'pageup', pageup: 'pageup', page_down: 'pagedown',
  next: 'pagedown', pagedown: 'pagedown', minus: '-', equal: '=', comma: ',', period: '.', slash: '/', semicolon: ';', apostrophe: '\'', grave: '`',
  bracketleft: '[', bracketright: ']', backslash: '\\', plus: '=',
  super: 'cmd', super_l: 'cmd', super_r: 'cmd', meta: 'cmd', cmd: 'cmd', command: 'cmd', win: 'cmd', ctrl: 'ctrl', control: 'ctrl', control_l: 'ctrl', control_r: 'ctrl',
  alt: 'option', alt_l: 'option', alt_r: 'option', option: 'option', shift: 'shift', shift_l: 'shift', shift_r: 'shift', fn: 'fn',
};
/** One chord in the helper's form: `ctrl+shift+Tab` → `ctrl+shift+tab`, `Return` → `return`, `F5` → `f5`, `" "` → `space`. */
export function macChord(chord: string): string {
  if (chord === ' ') return 'space';
  if (chord === '+') return KEY_NAMES.plus!;
  const raw = chord.split('+');
  const parts: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const segment = raw[i]!;
    const isLast = i === raw.length - 1;
    if (isLast && segment === '' && raw.length >= 2 && raw[i - 1]!.trim() === '') {
      parts.push('plus');
      continue;
    }
    if (isLast && segment === ' ') {
      parts.push('space');
      continue;
    }
    const trimmed = segment.trim();
    if (trimmed) parts.push(trimmed);
  }
  return parts.map(part => {
    const lower = part.toLowerCase();
    return KEY_NAMES[lower] ?? lower;
  }).join('+');
}
const MODIFIERS = new Set(['cmd', 'shift', 'option', 'ctrl', 'fn']);
function pointerModifiers(text: string) {
  const names = macChord(text).split('+').filter(Boolean);
  return names.every(name => MODIFIERS.has(name)) ? [...new Set(names)] : undefined;
}

/** Pixels in a whole-window picture `frame` to window points. */
export function toWindow([x, y]: Point, frame: {width: number; height: number; region: number[]}): Point {
  const [left = 0, top = 0, width = frame.width, height = frame.height] = frame.region;
  return [left + x * width / frame.width, top + y * height / frame.height];
}

/** An Anthropic action as Aux's steps. `zoom`'s region and every coordinate are pixels of the latest whole screenshot,
 * `frame`; window points go to the tools. */
export function anthropicSteps(action: string, input: Record<string, unknown>, frame: {width: number; height: number; region: number[]} | undefined, cursor?: Point): Step[] {
  const at = (value: unknown): Point | undefined => Array.isArray(value) && value.length === 2 && value.every(Number.isFinite) && frame ? toWindow(value as Point, frame) : undefined;
  const needsFrame = 'Take a screenshot first: coordinates are pixels of the latest screenshot.';
  const clicks: Record<string, string> = {
    left_click: 'click', right_click: 'rightClick', middle_click: 'middleClick', double_click: 'doubleClick', triple_click: 'tripleClick',
  };
  const modifiers = typeof input.text === 'string' ? pointerModifiers(input.text) : [];
  const pointer = (kind: string, points: Point[], delta = {}) => !modifiers
    ? [{unsupported: 'Pointer modifiers are shift, ctrl, alt and super.'}]
    : [{tool: 'mac_pointer' as const, input: {kind, points, ...delta, ...(modifiers.length && {modifiers})}}];
  switch (action) {
    case 'screenshot': return [{tool: 'mac_look', input: {}}];
    case 'zoom': {
      const box = Array.isArray(input.region) && input.region.length === 4 ? input.region as number[] : undefined;
      const from = box && at([box[0]!, box[1]!]), to = box && at([box[2]!, box[3]!]);
      if (!from || !to) return [{unsupported: box ? needsFrame : 'zoom takes region [x0, y0, x1, y1].'}];
      return [{tool: 'mac_look', input: {region: [from[0], from[1], Math.max(1, to[0] - from[0]), Math.max(1, to[1] - from[1])]}}];
    }
    case 'left_click': case 'right_click': case 'middle_click': case 'double_click': case 'triple_click': {
      const point = input.coordinate === undefined ? cursor : at(input.coordinate);
      return point ? pointer(clicks[action]!, [point]) : [{unsupported: input.coordinate ? needsFrame : 'Move the pointer or give its click coordinates.'}];
    }
    case 'mouse_move': {
      const point = at(input.coordinate);
      return point ? [{tool: 'mac_pointer', input: {kind: 'move', points: [point]}}] : [{unsupported: needsFrame}];
    }
    case 'left_click_drag': {
      const from = at(input.start_coordinate), to = at(input.coordinate);
      return from && to ? pointer('drag', [from, to]) : [{unsupported: needsFrame}];
    }
    case 'scroll': {
      const point = input.coordinate === undefined ? cursor ?? (frame ? toWindow([frame.width / 2, frame.height / 2], frame) : undefined) : at(input.coordinate);
      if (!point) return [{unsupported: needsFrame}];
      // A wheel click scrolls about three lines: 50 points.
      const amount = (input.scroll_amount === undefined ? 3 : Number(input.scroll_amount)) * 50, direction = String(input.scroll_direction);
      if (!Number.isFinite(amount)) return [{unsupported: 'scroll_amount is the number of wheel clicks.'}];
      const delta = direction === 'up' ? {dy: -amount} : direction === 'down' ? {dy: amount} : direction === 'left' ? {dx: -amount} : direction === 'right' ? {dx: amount} : undefined;
      return delta ? pointer('scroll', [point], delta) : [{unsupported: 'scroll_direction is up, down, left or right.'}];
    }
    case 'type': return typeof input.text === 'string' && input.text ? [{tool: 'mac_keys', input: {text: input.text}}] : [{unsupported: 'type takes text.'}];
    case 'key': {
      if (typeof input.text !== 'string' || !input.text.trim()) return [{unsupported: 'key takes text, like "ctrl+s" or "Return".'}];
      const chords = input.text.trim().split(/\s+/).map(macChord), repeat = Math.max(1, Math.round(Number(input.repeat) || 1));
      return [{tool: 'mac_keys', input: {keys: Array.from({length: repeat}, () => chords).flat()}}];
    }
    case 'wait': return [{wait: Math.max(0, Number(input.duration ?? 1)) * 1000}];
    case 'cursor_position': return [{cursor: true}];
    case 'hold_key': {
      const key = typeof input.text === 'string' ? macChord(input.text) : '', holdMs = Number(input.duration) * 1000;
      return key && Number.isFinite(holdMs) && holdMs >= 0 ? [{tool: 'mac_keys', input: {keys: [key], holdMs}}] : [{unsupported: 'hold_key takes text and a duration in seconds.'}];
    }
    case 'left_mouse_down': case 'left_mouse_up':
      return [{unsupported: `${action} is unavailable on this helper. Use left_click_drag for a single drag.`}];
    default: return [{unsupported: `${action} is not a computer action.`}];
  }
}

/** OpenAI's `computer_call.actions` as Aux's steps: coordinates are pixels of the latest screenshot (`frame`). */
export function openAiActions(actions: readonly Record<string, unknown>[], frame: {width: number; height: number; region: number[]} | undefined): Step[] {
  const point = (x: unknown, y: unknown): Point | undefined => frame && Number.isFinite(x) && Number.isFinite(y) ? toWindow([x as number, y as number], frame) : undefined;
  return actions.flatMap((action): Step[] => {
    const held = Array.isArray(action.keys) && action.type !== 'keypress' && action.keys.length ? action.keys : undefined;
    if (held) return [{unsupported: `${action.type} with held keys needs pointer modifiers (protocol 6).`}];
    switch (action.type) {
      case 'screenshot': return [{tool: 'mac_look', input: {}}];
      case 'click': {
        const at = point(action.x, action.y), button = action.button ?? 'left';
        if (!at) return [{unsupported: 'Take a screenshot first.'}];
        return button === 'left' || button === 'right' ? [{tool: 'mac_pointer', input: {kind: button === 'left' ? 'click' : 'rightClick', points: [at]}}] : [{unsupported: `The ${button} button needs protocol 6.`}];
      }
      case 'double_click': { const at = point(action.x, action.y); return at ? [{tool: 'mac_pointer', input: {kind: 'doubleClick', points: [at]}}] : [{unsupported: 'Take a screenshot first.'}]; }
      case 'move': { const at = point(action.x, action.y); return at ? [{tool: 'mac_pointer', input: {kind: 'move', points: [at]}}] : [{unsupported: 'Take a screenshot first.'}]; }
      case 'scroll': {
        const at = point(action.x, action.y);
        return at ? [{tool: 'mac_pointer', input: {kind: 'scroll', points: [at], dx: Number(action.scroll_x) || 0, dy: Number(action.scroll_y) || 0}}] : [{unsupported: 'Take a screenshot first.'}];
      }
      case 'drag': {
        const path = Array.isArray(action.path) ? (action.path as {x: number; y: number}[]).map(each => point(each.x, each.y)) : [];
        return path.length >= 2 && path.every(Boolean) ? [{tool: 'mac_pointer', input: {kind: 'drag', points: path}}] : [{unsupported: 'drag takes a path of two or more points.'}];
      }
      case 'type': return typeof action.text === 'string' ? [{tool: 'mac_keys', input: {text: action.text}}] : [{unsupported: 'type takes text.'}];
      // OpenAI names the keys of one chord in a list: ["CTRL", "A"].
      case 'keypress': return Array.isArray(action.keys) && action.keys.length ? [{tool: 'mac_keys', input: {keys: [macChord((action.keys as string[]).join('+'))]}}] : [{unsupported: 'keypress takes keys.'}];
      case 'wait': return [{wait: 2000}];
      default: return [{unsupported: `${String(action.type)} is not a computer action.`}];
    }
  });
}

/** A Gemini `computer_use` call as Aux's steps: x and y on a 0-999 grid of the latest screenshot. */
export function geminiAction(name: string, args: Record<string, unknown>, frame: {width: number; height: number; region: number[]} | undefined): Step[] {
  const axis = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 1000;
  const point = (x: unknown, y: unknown): Point | undefined => frame && axis(x) && axis(y) ? toWindow([x / 1000 * frame.width, y / 1000 * frame.height], frame) : undefined;
  const missingPoint = {unsupported: frame ? 'Coordinates must be on Gemini’s 0–999 grid.' : 'Take a screenshot first.'};
  const pointer = (kind: string, at: Point | undefined, extra: Record<string, unknown> = {}): Step[] => at ? [{tool: 'mac_pointer', input: {kind, points: [at], ...extra}}] : [missingPoint];
  switch (name) {
    case 'take_screenshot': return [{tool: 'mac_look', input: {}}];
    case 'click': return pointer('click', point(args.x, args.y));
    case 'double_click': return pointer('doubleClick', point(args.x, args.y));
    case 'triple_click': return pointer('tripleClick', point(args.x, args.y));
    case 'middle_click': return pointer('middleClick', point(args.x, args.y));
    case 'right_click': return pointer('rightClick', point(args.x, args.y));
    case 'move': return pointer('move', point(args.x, args.y));
    case 'type': {
      const typed: Step[] = typeof args.text === 'string' ? [{tool: 'mac_keys', input: {text: args.text}}] : [{unsupported: 'type takes text.'}];
      return args.press_enter === true ? [...typed, {tool: 'mac_keys', input: {keys: ['return']}}] : typed;
    }
    case 'press_key': {
      const key = typeof args.key === 'string' ? macChord(args.key) : '';
      return key ? [{tool: 'mac_keys', input: {keys: [key]}}] : [{unsupported: 'press_key takes a key.'}];
    }
    case 'hotkey': return Array.isArray(args.keys) && args.keys.length && args.keys.every(key => typeof key === 'string' && macChord(key))
      ? [{tool: 'mac_keys', input: {keys: [macChord(args.keys.join('+'))]}}] : [{unsupported: 'hotkey takes a list of keys.'}];
    case 'scroll': {
      const amount = args.magnitude_in_pixels ?? 300;
      if (!axis(amount)) return [{unsupported: 'Scroll magnitude must be between 0 and 999.'}];
      const direction = args.direction;
      if (direction !== 'up' && direction !== 'down' && direction !== 'left' && direction !== 'right') return [{unsupported: 'scroll takes up, down, left or right.'}];
      // Convert the screenshot's pixels to the window points mac_pointer uses for its scroll delta.
      const horizontal = direction === 'left' || direction === 'right';
      const scale = frame ? (horizontal ? frame.region[2]! / frame.width : frame.region[3]! / frame.height) : 1;
      const delta = {[horizontal ? 'dx' : 'dy']: (direction === 'up' || direction === 'left' ? -1 : 1) * amount * scale};
      return pointer('scroll', point(args.x, args.y), delta);
    }
    case 'drag_and_drop': {
      const from = point(args.start_x, args.start_y), to = point(args.end_x, args.end_y);
      return from && to ? [{tool: 'mac_pointer', input: {kind: 'drag', points: [from, to]}}] : [missingPoint];
    }
    case 'wait': {
      const seconds = args.seconds ?? 1;
      return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 && seconds * 1000 <= 2 ** 31 - 1
        ? [{wait: seconds * 1000}] : [{unsupported: 'wait takes a nonnegative duration the system timer can represent.'}];
    }
    default: return [{unsupported: `${name} needs input this Mac helper does not have yet, or is a browser action: use the browser_ tools.`}];
  }
}

type Result = Awaited<ReturnType<AgentTool<any>['execute']>> & {isError?: boolean};
type Call = Parameters<AgentTool<any>['execute']>;
type WindowPicture = {width: number; height: number; region: number[]; frameId?: string; epoch?: number; sequence?: number; pid?: number};
type WindowTarget = {windowId?: number | undefined; frame?: WindowPicture | undefined};
const textResult = (text: string, isError = false): Result => ({content: [{type: 'text', text}], details: {}, ...isError ? {isError: true} : {}});
const NO_WINDOW = 'No Mac window yet. Use mac_open or mac_observe to select one, then take a screenshot.';
const sleep = (ms: number, signal?: AbortSignal) => delay(ms, undefined, {signal});

/** The window and whole-window picture the native tool acts on: the window any mac_ tool last worked in. */
export function computerTarget() {
  const state = {windowId: undefined as number | undefined, frame: undefined as WindowPicture | undefined, cursor: undefined as Point | undefined};
  let issued = 0, adopted = 0;
  return {
    state,
    begin: () => ++issued,
    /** Only newer calls can select a window. A resize error carries a usable
     * replacement picture even though no input reached the target. */
    saw(name: string, args: unknown, result: {details?: unknown; isError?: boolean} | undefined, order = ++issued) {
      const given = (args ?? {}) as {windowId?: number; region?: unknown; ref?: unknown; screen?: boolean; global?: boolean};
      type Picture = Partial<WindowPicture> & {windowId?: number; whole?: boolean};
      const details = (result?.details ?? {}) as Picture & {clipboard?: unknown; picture?: Picture; resized?: boolean; autoPicture?: number};
      if (!result || order < adopted || name === 'mac_windows' || given.screen || given.global || details.clipboard) return;
      const windowId = details.windowId ?? given.windowId;
      if (windowId === undefined || !Number.isSafeInteger(windowId) || windowId <= 0) return;
      if (result.isError && (!details.resized || windowId !== state.windowId)) return;
      adopted = order;
      if (windowId !== state.windowId || details.resized) { state.windowId = windowId; state.frame = undefined; state.cursor = undefined; }
      const picture = details.picture ?? details;
      const {width, height, region, frameId, epoch, sequence, pid} = picture;
      const whole = picture.whole ?? (name === 'mac_look' && !given.region && !given.ref || !!details.picture || !!details.resized || !!details.autoPicture);
      if (!whole || (picture.windowId !== undefined && picture.windowId !== windowId) ||
        !width || !height || width <= 0 || height <= 0 || !Array.isArray(region) || region.length !== 4 ||
        !region.every(Number.isFinite) || region[2]! <= 0 || region[3]! <= 0) return;
      const prior = state.frame;
      if (prior?.sequence !== undefined && sequence !== undefined && sequence < prior.sequence) return;
      if (prior && (prior.epoch !== epoch || prior.pid !== pid || prior.region.some((n, i) => n !== region[i]))) state.cursor = undefined;
      state.frame = {width, height, region, ...(frameId && {frameId}), ...epoch !== undefined && {epoch},
        ...sequence !== undefined && {sequence}, ...pid !== undefined && {pid}};
    },
  };
}

/** Anthropic's toolset as tools named by its members over the chat's mac_ tools. `tools` must hold mac_look, mac_pointer
 * and mac_keys; `target` is shared with the wrapped mac_ tools (`toolsForModel`). */
export function anthropicComputerTools(tools: readonly AgentTool<any>[], target: ReturnType<typeof computerTarget>, wait = sleep): AgentTool<any>[] {
  const byName = new Map(tools.map(tool => [tool.name, tool]));
  return ANTHROPIC_MEMBERS.map(member => nativeTool(member, async (...call) => {
    const {windowId, frame, cursor} = target.state;
    if (windowId === undefined && member !== 'wait') return textResult(NO_WINDOW, true);
    const args = (call[1] ?? {}) as Record<string, unknown>;
    const result = await runComputerSteps(anthropicSteps(member, args, frame, cursor), byName, target, {windowId, frame}, call, wait);
    if (result.isError || member !== 'screenshot') return result;
    const captured = target.state.frame;
    const size = captured ? `, ${captured.width}×${captured.height} pixels` : '';
    return {...result, content: [{type: 'text', text: `Window ${windowId}${size}: coordinates are pixels of this screenshot. The computer tool acts on the window you last opened or read with the mac_ tools.`},
      ...result.content.filter(part => part.type === 'image')]};
  }));
}

export function geminiComputerTools(tools: readonly AgentTool<any>[], target: ReturnType<typeof computerTarget>): AgentTool<any>[] {
  const byName = new Map(tools.map(tool => [tool.name, tool]));
  return GEMINI_MEMBERS.map(member => nativeTool(member, async (...call) => {
    const args = (call[1] ?? {}) as Record<string, unknown> & {safety_decision?: {decision?: unknown}};
    const decision = args.safety_decision?.decision;
    if (decision === 'require_confirmation' || decision === 'blocked') return textResult(`Gemini marked this action ${decision === 'blocked' ? 'blocked' : 'as requiring user confirmation'}. No action was taken.`, true);
    const {windowId, frame} = target.state;
    if (windowId === undefined) return textResult(NO_WINDOW, true);
    const result = await runComputerSteps(geminiAction(member, args, frame), byName, target, {windowId, frame}, call, sleep);
    if (result.isError || member === 'take_screenshot') return result;
    // A canvas drag already carries the fresh window. Reuse that exact image
    // only when it is still the coordinate basis for this action.
    const shown = result.details;
    if (shown?.whole && shown.captureAction === call[0] && shown.windowId === windowId && shown.frameId &&
        shown.frameId === target.state.frame?.frameId && result.content.some(part => part.type === 'image')) return result;
    const shot = await runComputerSteps([{tool: 'mac_look', input: {}}], byName, target, {windowId}, call, sleep);
    // The action already ran. Keep its successful result when a separate capture fails so a retry doesn't repeat it.
    return {content: [...result.content, ...shot.content], details: {...result.details, ...shot.details, ...shot.isError && {captureFailed: true},
      reads: [...result.details?.reads ?? [], ...shot.details?.reads ?? []]}};
  }));
}

function nativeTool(name: string, execute: AgentTool<any>['execute']): AgentTool<any> {
  return {name, label: name, executionMode: 'sequential', description: `${NATIVE_MARK} ${name}`,
    parameters: {type: 'object', properties: {}, additionalProperties: true} as never, execute};
}

async function runComputerSteps(steps: Step[], tools: ReadonlyMap<string, AgentTool<any>>, target: ReturnType<typeof computerTarget>,
  {windowId, frame}: WindowTarget, [id, , signal, update]: Call, wait: typeof sleep): Promise<Result> {
  const texts: string[] = [];
  let last: Result | undefined;
  const receipts: {operation: string; sent?: number; status: string}[] = [];
  for (const step of steps) {
    if ('unsupported' in step) return textResult(step.unsupported, true);
    if ('wait' in step) { await wait(step.wait, signal); texts.push(`Waited ${step.wait / 1000} s.`); continue; }
    if ('cursor' in step) {
      const at = target.state.cursor, frame = target.state.frame;
      texts.push(at && frame ? `The pointer is at (${Math.round((at[0] - frame.region[0]!) * frame.width / frame.region[2]!)}, ${Math.round((at[1] - frame.region[1]!) * frame.height / frame.region[3]!)}).` : 'The pointer has not been moved in this window yet.');
      continue;
    }
    const tool = tools.get(step.tool);
    if (!tool) return textResult(`${step.tool} is not available in this chat.`, true);
    const points = step.input.points as Point[] | undefined;
    // The Mac tool must check the original picture against the current window before sending pixel input.
    const input = {windowId, ...step.input, ...(step.tool === 'mac_pointer' && points && frame?.frameId && {
      frameId: frame.frameId,
      points: points.map(([x, y]) => [
        (x - frame.region[0]!) * frame.width / frame.region[2]!,
        (y - frame.region[1]!) * frame.height / frame.region[3]!,
      ]),
    })};
    const order = target.begin();
    let result: Result;
    const operation = step.input.text !== undefined ? 'type' : step.input.keys ? 'keys' : String(step.input.kind ?? step.tool);
    try {
      signal?.throwIfAborted();
      result = await tool.execute(id, input, signal, update);
    } catch (error) {
      const cancelled = signal?.aborted || error instanceof Error && error.name === 'AbortError';
      const message = error instanceof Error ? error.message : String(error);
      result = {...textResult(message, true), details: {cancelled, evidenceStatus: 'unknown'}};
    }
    target.saw(step.tool, input, result, order);
    const detail = result.details?.result ?? result.details;
    const sent = detail?.sent;
    if (result.isError && !receipts.length) return result;
    const status = detail?.cancelled ? 'cancelled' : detail?.evidenceStatus ?? (result.isError ? 'failed' : 'dispatched');
    receipts.push({operation, ...typeof sent === 'number' && {sent}, status});
    if (result.isError) {
      const completed = receipts.slice(0, -1).map(({operation, sent}) => operation === 'type' && sent !== undefined ? `Typed ${sent} characters.` : `Dispatched ${operation}.`);
      const summary = `${completed.join(' ')} Step ${receipts.length} (${operation}) ${status}. Check the current state before continuing from this step. Do not repeat the completed input.`;
      return {...result, content: [{type: 'text', text: summary}, ...result.content], details: {...result.details, steps: receipts}};
    }
    last = steps.length > 1 ? {...result, details: {...result.details, steps: receipts}} : result;
    if (points?.length) target.state.cursor = points.at(-1);
  }
  return last ? {...last, content: texts.length ? [...last.content, {type: 'text', text: texts.join('\n')}] : last.content} : textResult(texts.join('\n') || 'OK');
}

type Block = {type?: string; id?: string; name?: string; tool_use_id?: string; toolset_name?: string; description?: string};

/** Before the Google SDK serializes it, replace only Aux's native declarations with Google's computerUse entry. */
export function geminiToolset(payload: unknown): unknown {
  type GoogleTool = {functionDeclarations?: Block[]; computerUse?: {environment: string; excludedPredefinedFunctions: string[]}};
  const config = (payload as {config?: {tools?: GoogleTool[]}} | undefined)?.config;
  if (!Array.isArray(config?.tools)) return payload;
  const isNative = (block: Block) => GEMINI_MEMBER_SET.has(block.name ?? '') && block.description?.startsWith(NATIVE_MARK);
  if (!config.tools.some(tool => tool.functionDeclarations?.some(isNative))) return payload;
  config.tools = config.tools.flatMap(tool => {
    if (!tool.functionDeclarations?.some(isNative)) return [tool];
    const functionDeclarations = tool.functionDeclarations.filter(block => !isNative(block));
    return functionDeclarations.length ? [{...tool, functionDeclarations}] : [];
  });
  config.tools.push({computerUse: {environment: 'ENVIRONMENT_DESKTOP', excludedPredefinedFunctions: GEMINI_HELD_INPUT}});
  return payload;
}
/** pi-ai's Anthropic payload with the toolset: the member declarations (`NATIVE_MARK`) become one toolset entry, and the
 * calls and results of those members carry `toolset_name`. A payload without them is returned as it was. */
export function anthropicToolset(payload: unknown): unknown {
  const body = payload as {tools?: Block[]; messages?: {content?: unknown}[]} | undefined;
  if (!Array.isArray(body?.tools) || !body.tools.some(tool => tool.description?.startsWith(NATIVE_MARK))) return payload;
  body.tools = [...body.tools.filter(tool => !(MEMBER_SET.has(tool.name ?? '') && tool.description?.startsWith(NATIVE_MARK))), {type: ANTHROPIC_TOOLSET, configs: {zoom: {enabled: true}}} as Block];
  const calls = new Set<string>();
  for (const message of body.messages ?? []) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content as Block[]) {
      if (block.type === 'tool_use' && MEMBER_SET.has(block.name ?? '') && block.id) { block.toolset_name = 'computer'; calls.add(block.id); }
      if (block.type === 'tool_result' && block.tool_use_id && calls.has(block.tool_use_id)) block.toolset_name = 'computer';
    }
  }
  return payload;
}
