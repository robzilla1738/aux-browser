// The same wire deltas form the live reply on screen and its reconnect checkpoint in the daemon.
export type TextBlock = {type: 'text'; text: string};
export type ThinkingBlock = {type: 'thinking'; thinking: string};
/** The wire text of a tool call whose arguments are still arriving. */
export type ToolCallBlock = {type: 'toolCall'; id: string; name: string; arguments: Record<string, unknown>; partialJson?: string};
export type Block = TextBlock | ThinkingBlock | ToolCallBlock;

export type ProviderSetting = {
  id: string;
  requested: string | null;
  advertised: boolean;
  sent: boolean;
  confirmed: string | null;
  status: 'confirmed' | 'inherited' | 'unavailable' | 'rejected' | 'different' | 'unconfirmed';
};
export type ProviderSettings = {provider: string; modelId: string; generation: string | null; version: string | null; settings: ProviderSetting[]};

/** `stopReason` reads "stop" from the start; `error` and `aborted` are a message that did not finish. */
export type AssistantMessage = {
  role: 'assistant';
  content: Block[];
  timestamp: number;
  stopReason: 'stop' | 'length' | 'toolUse' | 'error' | 'aborted';
  errorMessage?: string;
  api?: string;
  provider?: string;
  model?: string;
  usage?: {totalTokens?: number; cost?: {total?: number}};
  auxProviderSettings?: ProviderSettings;
  auxFallback?: {from: string; reason: 'rate_limit' | 'quota' | 'server' | 'cooldown'};
  auxContext?: {used: number; size: number};
  auxCostKind?: 'cli-estimate' | 'api-reported';
  [field: string]: unknown;
};
/** A CLI subagent's call, as Aux's step names it: the tool and what it was about (its path, address, setting or action). */
export type CliAgentCall = {name: string; arguments: Record<string, unknown>};
/** `work`: the calls a CLI subagent made, once it has ended. */
export type CliAgentActivity = {startedAt: number; steps: number; provider?: string; interrupted?: boolean; model?: {provider: string; modelId: string}; endedAt?: number; latestAction?: string; work?: CliAgentCall[]};
export type LiveCliAgent = {args: Record<string, unknown>; cliAgent: CliAgentActivity};

export type StreamCheckpoint = {
  cliAgents?: Readonly<Record<string, LiveCliAgent>>;
  runId: string | null;
  seq: number;
  live: AssistantMessage | null;
  retry?: {attempt: number; maxAttempts: number; delayMs: number; errorMessage: string};
  compaction?: {status: 'running' | 'failed'; errorMessage?: string};
};

export type AssistantDelta = (
  | {type: 'start' | 'text_start' | 'text_end' | 'thinking_start' | 'thinking_end' | 'toolcall_end'; contentIndex?: number}
  | {type: 'text_delta' | 'thinking_delta' | 'toolcall_delta'; contentIndex: number; delta: string}
  | {type: 'toolcall_start'; contentIndex: number; id?: string; toolName?: string; partial?: AssistantMessage}
  | {type: 'done'; reason: AssistantMessage['stopReason']}
  | {type: 'error'; reason: AssistantMessage['stopReason']; errorMessage?: string}
) & {usage?: AssistantMessage['usage']};

/** Each growing tool call's scanner, by the block it last read; it moves on to the block it grows, so an older block
 * grown again reads its text afresh. */
const scanners = new WeakMap<ToolCallBlock, ArgumentScanner>();
function scannerOf(block: ToolCallBlock): ArgumentScanner {
  const kept = scanners.get(block);
  if (kept) {
    scanners.delete(block);
    return kept;
  }
  const scanner = argumentScanner();
  scanner.feed(block.partialJson ?? '');
  return scanner;
}

/** The arriving message after one delta. The wire carries only deltas for an assistant reply, never the message. */
export function growAssistant(message: AssistantMessage, delta: AssistantDelta, options?: {parseToolArguments?: boolean}): AssistantMessage {
  const usage = delta.usage;
  if (usage && (usage.totalTokens !== message.usage?.totalTokens || usage.cost?.total !== message.usage?.cost?.total)) {
    message = {...message, usage};
  }
  if (delta.type === 'done') return {...message, stopReason: delta.reason};
  if (delta.type === 'error') return {...message, stopReason: delta.reason, ...(delta.errorMessage === undefined ? {} : {errorMessage: delta.errorMessage})};
  if (delta.contentIndex === undefined) return message;
  const content = [...message.content];
  const at = delta.contentIndex;
  const block = content[at];
  if (delta.type === 'text_start') content[at] = {type: 'text', text: ''};
  else if (delta.type === 'thinking_start') content[at] = {type: 'thinking', thinking: ''};
  else if (delta.type === 'toolcall_start') {
    // Packaged daemons also send the provider's original event, with the call in `partial`.
    const call = delta.partial?.content[at];
    const id = delta.id ?? (call?.type === 'toolCall' ? call.id : undefined);
    const name = delta.toolName ?? (call?.type === 'toolCall' ? call.name : undefined);
    if (!id || !name) return message;
    content[at] = {type: 'toolCall', id, name, arguments: {}, partialJson: ''};
  }
  else if (delta.type === 'text_delta' && block?.type === 'text') content[at] = {...block, text: block.text + delta.delta};
  else if (delta.type === 'thinking_delta' && block?.type === 'thinking') content[at] = {...block, thinking: block.thinking + delta.delta};
  else if (delta.type === 'toolcall_delta' && block?.type === 'toolCall') {
    // The arguments are the pieces joined, read as far as they can be on each one: the scanner goes on from where the
    // last piece left it, so a long argument costs its length once, not once per piece.
    const partialJson = (block.partialJson ?? '') + delta.delta;
    if (options?.parseToolArguments === false) content[at] = {...block, partialJson};
    else {
      const scanner = scannerOf(block);
      scanner.feed(delta.delta);
      const grown = {...block, partialJson, arguments: scanner.read() ?? block.arguments};
      scanners.set(grown, scanner);
      content[at] = grown;
    }
  } else return message;
  return {...message, content};
}

/** The arguments of a tool call from as much of their JSON text as has arrived, or nothing if it cannot be read yet. */
export function partialArguments(json: string): Record<string, unknown> | undefined {
  const scanner = argumentScanner();
  scanner.feed(json);
  return scanner.read();
}

type ObjectFrame = {kind: 'object'; value: Record<string, unknown>; state: 'key' | 'colon' | 'value' | 'afterValue'; afterComma: boolean; pairs: boolean; key: string};
type ArrayFrame = {kind: 'array'; value: unknown[]; state: 'value' | 'afterValue'; afterComma: boolean};

export type ArgumentScanner = {
  /** Reads the next piece of the JSON text: each character is read once, however many pieces it arrives in. */
  feed(piece: string): void;
  /** The arguments so far, as `partialArguments` reads the whole text: an open string is closed, a key without its value
   * left out (a key after its colon is null), what is open is closed; nothing while the first key is being written, or
   * while a number or literal cannot be read yet. What it finished is shared with the next reading, not copied. */
  read(): Record<string, unknown> | undefined;
  /** How many characters it has read. */
  readonly scanned: number;
};

const ESCAPED = new Map(Object.entries({'"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t'}));
const LITERALS = new Map<string, unknown>([['true', true], ['false', false], ['null', null]]);
const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const NOT_READ = Symbol('not read');
const literalOf = (token: string): unknown => (LITERALS.has(token) ? LITERALS.get(token) : NUMBER.test(token) ? Number(token) : NOT_READ);
const isSpace = (character: string) => character === ' ' || character === '\t' || character === '\n' || character === '\r';
const isHex = (code: number) => (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
/** A key as JSON.parse makes it: `__proto__` too is the object's own. */
function put(object: Record<string, unknown>, key: string, value: unknown) {
  if (key === '__proto__') Object.defineProperty(object, key, {value, enumerable: true, configurable: true, writable: true});
  else object[key] = value;
}

/** A tool call's arguments read as their JSON arrives, keeping its place between pieces so each delta costs only its own
 * length (and the copy of the objects still open), never the whole text again. Stricter than JSON.parse only in that it
 * stops at the first character no JSON could continue with. */
export function argumentScanner(): ArgumentScanner {
  const stack: (ObjectFrame | ArrayFrame)[] = [];
  let phase: 'start' | 'open' | 'done' | 'broken' = 'start';
  let root: Record<string, unknown> | undefined;
  /** The string being read, a key's or a value's: its text so far and an escape not yet complete. */
  let text: {isKey: boolean; read: string; escape: string} | undefined;
  /** A number, `true`, `false` or `null` being read. */
  let literal: string | undefined;
  let scanned = 0;

  const takesValue = () => stack.at(-1)?.state === 'value';
  const commit = (value: unknown) => {
    const frame = stack.at(-1);
    if (!frame) {
      root = value as Record<string, unknown>;
      phase = 'done';
      return;
    }
    if (frame.kind === 'object') {
      put(frame.value, frame.key, value);
      frame.pairs = true;
    } else frame.value.push(value);
    frame.state = 'afterValue';
    frame.afterComma = false;
  };
  /** One character outside a string or a literal; false when no JSON goes on this way. */
  function structural(character: string): boolean {
    if (isSpace(character)) return true;
    if (phase === 'done') return false;
    if (phase === 'start') {
      if (character !== '{') return false;
      stack.push({kind: 'object', value: {}, state: 'key', afterComma: false, pairs: false, key: ''});
      phase = 'open';
      return true;
    }
    const frame = stack.at(-1)!;
    switch (character) {
      case '{':
      case '[':
        if (!takesValue()) return false;
        stack.push(character === '{' ? {kind: 'object', value: {}, state: 'key', afterComma: false, pairs: false, key: ''} : {kind: 'array', value: [], state: 'value', afterComma: false});
        return true;
      case '}':
      case ']': {
        const closes = character === '}' ? frame.kind === 'object' && (frame.state === 'afterValue' || (frame.state === 'key' && !frame.afterComma))
          : frame.kind === 'array' && (frame.state === 'afterValue' || !frame.afterComma);
        if (!closes) return false;
        stack.pop();
        commit(frame.value);
        return true;
      }
      case ':':
        if (frame.kind !== 'object' || frame.state !== 'colon') return false;
        frame.state = 'value';
        return true;
      case ',':
        if (frame.state !== 'afterValue') return false;
        frame.state = frame.kind === 'object' ? 'key' : 'value';
        frame.afterComma = true;
        return true;
      case '"':
        if (frame.kind === 'object' && frame.state === 'key') text = {isKey: true, read: '', escape: ''};
        else if (takesValue()) text = {isKey: false, read: '', escape: ''};
        else return false;
        return true;
      default:
        if (!takesValue()) return false;
        literal = character;
        return true;
    }
  }

  function feed(piece: string) {
    let index = 0;
    while (index < piece.length && phase !== 'broken') {
      const character = piece[index]!;
      if (text) {
        if (text.escape === '\\') {
          const escaped = ESCAPED.get(character);
          if (character === 'u') text.escape = '\\u';
          else if (escaped === undefined) phase = 'broken';
          else (text.read += escaped), (text.escape = '');
        } else if (text.escape) {
          if (!isHex(piece.charCodeAt(index))) phase = 'broken';
          else if ((text.escape += character).length === 6) (text.read += String.fromCharCode(parseInt(text.escape.slice(2), 16))), (text.escape = '');
        } else if (character === '"') {
          const {isKey, read} = text;
          text = undefined;
          if (isKey) Object.assign(stack.at(-1)!, {key: read, state: 'colon'});
          else commit(read);
        } else if (character === '\\') text.escape = '\\';
        else {
          // A run of plain characters is taken at once.
          let end = index;
          for (let code = piece.charCodeAt(end); end < piece.length && code !== 34 && code !== 92 && code >= 32; code = piece.charCodeAt(++end));
          if (end === index) phase = 'broken';
          else {
            text.read += piece.slice(index, end);
            index = end;
            continue;
          }
        }
        index++;
        continue;
      }
      if (literal !== undefined) {
        if (!isSpace(character) && !'{}[]:,"'.includes(character)) {
          literal += character;
          index++;
          continue;
        }
        const value = literalOf(literal);
        literal = undefined;
        if (value === NOT_READ) {
          phase = 'broken';
          break;
        }
        commit(value);
      }
      if (!structural(character)) phase = 'broken';
      index++;
    }
    scanned += index;
  }

  function read(): Record<string, unknown> | undefined {
    if (phase === 'done') return root;
    if (phase !== 'open') return undefined;
    let child: unknown = NOT_READ;
    for (let depth = stack.length - 1; depth >= 0; depth--) {
      const frame = stack[depth]!;
      let pending = child;
      if (depth === stack.length - 1) {
        if (text && !text.isKey) pending = text.read;
        else if (literal !== undefined) {
          pending = literalOf(literal);
          if (pending === NOT_READ) return undefined;
        } else if (frame.kind === 'object' && frame.state === 'value') pending = null;
        // The first key of the arguments, until its value begins, is not yet anything.
        else if (depth === 0 && frame.kind === 'object' && !frame.pairs && (text || frame.state === 'colon')) return undefined;
      }
      if (frame.kind === 'array') child = pending === NOT_READ ? [...frame.value] : [...frame.value, pending];
      else {
        const value = {...frame.value};
        if (pending !== NOT_READ) put(value, frame.key, pending);
        child = value;
      }
    }
    return child as Record<string, unknown>;
  }

  return {feed, read, get scanned() { return scanned; }};
}
