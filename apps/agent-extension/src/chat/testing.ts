// Builders for the chat tests: messages and stream frames in the shapes of messages.ts.
import type {AgentEvent, AssistantMessage, Block, Frame, Message, SteeringMessage, SystemMessage, ToolResultMessage, UserMessage} from './messages.ts';

export const user = (timestamp: number, content = `question ${timestamp}`, metadata?: UserMessage['metadata']): UserMessage => ({role: 'user', content, timestamp, ...(metadata ? {metadata} : {})});
export const assistant = (timestamp: number, content: Block[], more: Partial<AssistantMessage> = {}): AssistantMessage => ({role: 'assistant', content, timestamp, stopReason: 'stop', ...more});
export const text = (value: string): Block => ({type: 'text', text: value});
export const thinking = (value: string): Block => ({type: 'thinking', thinking: value});
export const call = (id: string, name: string, args: Record<string, unknown> = {}): Block => ({type: 'toolCall', id, name, arguments: args});
export const result = (toolCallId: string, output = 'ok', more: Partial<ToolResultMessage> = {}): ToolResultMessage => ({role: 'toolResult', toolCallId, toolName: 'tool', content: [{type: 'text', text: output}], isError: false, timestamp: 0, ...more});
export const steering = (id: string, timestamp: number, content = `steer ${id}`, after?: SteeringMessage['after']): SteeringMessage => ({role: 'steering', id, content, timestamp, ...(after ? {after} : {})});
export const system = (kind: string, timestamp: number): SystemMessage => ({role: 'system-message', kind, content: `${kind} content`, timestamp});
/** The record an interruption leaves: nothing in it, aborted, with an abort text. */
export const interruption = (timestamp: number): AssistantMessage => assistant(timestamp, [], {stopReason: 'aborted', errorMessage: 'Request was aborted'});

/** Frames of one run, numbered in order. */
export function framesOf(runId: string, events: AgentEvent[], firstSeq = 1): Frame[] {
  return events.map((event, index) => ({op: 'event', runId, seq: firstSeq + index, event}));
}

/** The events one assistant message arrives as: begun empty, grown block by block in pieces, ended. */
export function messageEvents(message: AssistantMessage): AgentEvent[] {
  const events: AgentEvent[] = [{type: 'message_start', message: {...message, content: [], stopReason: 'stop'}}, {type: 'message_update', assistantMessageEvent: {type: 'start'}}];
  const update = (assistantMessageEvent: Extract<AgentEvent, {type: 'message_update'}>['assistantMessageEvent']) => void events.push({type: 'message_update', assistantMessageEvent});
  message.content.forEach((block, contentIndex) => {
    if (block.type === 'toolCall') {
      update({type: 'toolcall_start', contentIndex, id: block.id, toolName: block.name});
      for (const piece of JSON.stringify(block.arguments).match(/.{1,7}/gs) ?? []) update({type: 'toolcall_delta', contentIndex, delta: piece});
      update({type: 'toolcall_end', contentIndex});
      return;
    }
    const kind = block.type === 'text' ? 'text' : 'thinking';
    update({type: `${kind}_start`, contentIndex});
    for (const piece of (block.type === 'text' ? block.text : block.thinking).match(/.{1,5}/gs) ?? []) update({type: `${kind}_delta`, contentIndex, delta: piece});
    update({type: `${kind}_end`, contentIndex});
  });
  update(message.stopReason === 'error' || message.stopReason === 'aborted' ? {type: 'error', reason: message.stopReason, ...(message.errorMessage ? {errorMessage: message.errorMessage} : {})} : {type: 'done', reason: message.stopReason});
  events.push({type: 'message_end', message});
  return events;
}

/** A whole run as the stream sends it, with the loop's own events the transcript must ignore in between. */
export function runFrames(runId: string, messages: Message[]): Frame[] {
  const events: AgentEvent[] = [{type: 'agent_start'}, {type: 'turn_start'}];
  for (const message of messages) {
    if (message.role === 'assistant') events.push(...messageEvents(message));
    else events.push({type: 'message_start', message}, {type: 'message_end', message});
    if (message.role === 'toolResult') events.push({type: 'tool_execution_end'}, {type: 'turn_end'});
  }
  events.push({type: 'agent_end'});
  return framesOf(runId, events);
}

/** A small repeatable random source, so a failing property test fails the same way every time. */
export function random(seed: number) {
  let state = seed >>> 0;
  const next = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  return {next, below: (limit: number) => Math.floor(next() * limit), pick: <Value>(values: readonly Value[]) => values[Math.floor(next() * values.length)]!};
}

/** A drag's DataTransfer as Chromium gives one for things dragged from the Finder: each a `file` item, a folder's entry a
 * directory, with the paths in `text/uri-list` (read only at the drop, as Chromium allows), or `via: 'file-path'` on
 * the File itself. `File` is the document's own. */
export function droppedTransfer({folders = [], files = [], via = 'uri-list', File: FileOf = File}: {folders?: readonly string[]; files?: readonly File[]; via?: 'uri-list' | 'file-path'; File?: typeof File} = {}) {
  const nameOf = (folder: string) => folder.split('/').filter(Boolean).at(-1)!;
  const folderFile = (folder: string) => Object.assign(new FileOf([], nameOf(folder)), via === 'file-path' ? {path: folder} : {});
  const items = [
    ...folders.map(folder => ({kind: 'file', type: '', getAsFile: () => folderFile(folder), webkitGetAsEntry: () => ({isDirectory: true, isFile: false, name: nameOf(folder), fullPath: `/${nameOf(folder)}`})})),
    ...files.map(file => ({kind: 'file', type: file.type, getAsFile: () => file, webkitGetAsEntry: () => ({isDirectory: false, isFile: true, name: file.name, fullPath: `/${file.name}`})})),
  ];
  const uris = via === 'uri-list' ? [...folders, ...files.map(file => `/Users/someone/Downloads/${file.name}`)].map(path => `file://${encodeURI(path)}`).join('\r\n') : '';
  return {types: ['Files', ...(uris ? ['text/uri-list'] : [])], files: [...folders.map(folderFile), ...files], items, dropEffect: 'none', effectAllowed: 'all',
    getData: (format: string) => (format === 'text/uri-list' ? uris : '')};
}

/** Dispatches a drag event (`dragenter`, `dragover`, `dragleave`, `drop`) carrying `transfer` at `target`, as the
 * browser does: bubbling and cancelable, with the element the pointer moves `to` for a leave. */
export function dragEvent(window: {Event: typeof Event}, type: string, target: EventTarget, transfer: object, to: EventTarget | null = null) {
  const event = new window.Event(type, {bubbles: true, cancelable: true});
  Object.defineProperties(event, {dataTransfer: {value: transfer}, relatedTarget: {value: to}});
  target.dispatchEvent(event);
  return event;
}
