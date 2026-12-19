/* See THIRD_PARTY.md for applicable source credits. */

export const DEFAULT_WINDOW = 128000, IMAGE_TOKENS = 8192, MIN_RESERVE = 16000;
/** A tool result's share of the budget: an eighth of it, and never less than 2,000 bytes where the budget has room. */
const TOOL_RESULT_FLOOR = 2000, TOOL_RESULT_SHARE = 8;

/** A message's text; an image as `image` says (a label, or a function of the part). */
const textOf = (content, image = '[image omitted]') => typeof content === 'string' ? content : Array.isArray(content)
  ? content.map(part => part?.type === 'text' ? part.text : part?.type === 'image' ? (typeof image === 'function' ? image(part) : image) : '').filter(Boolean).join('\n') : '';
/** The most images one CLI turn carries: the user's newest, from the messages it has not seen (Anthropic's API takes 100 a
 * request and OpenAI's more; 20 leaves room for the turn's own screenshots). Older ones are named as left out. */
export const MAX_CLI_IMAGES = 20;
const imageParts = message => message?.role === 'user' && Array.isArray(message.content) ? message.content.filter(part => part?.type === 'image' && part.data) : [];
const bytes = text => Buffer.byteLength(JSON.stringify(text));

function hasUserText(content, image = '[image omitted]') {
  if (typeof content === 'string') return /\S/.test(content);
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    const piece = part?.type === 'text' ? part.text : part?.type === 'image' ? (typeof image === 'function' ? image(part) : image) : '';
    if (piece && /\S/.test(String(piece))) return true;
  }
  return false;
}

function countsAsItem(message, {full, toolBytes, image, answered}) {
  if (message.role === 'toolResult') return true;
  if (message.role === 'user') return hasUserText(message.content, image);
  if (message.role === 'assistant') return (message.content ?? []).some(part => part?.type === 'text' && part.text != null && /\S/.test(String(part.text))
    || part?.type === 'toolCall' && !answered.has(part.id));
  if (message.role === 'compaction' || message.role === 'branch-summary') {
    const summary = String(message.summary ?? '');
    return /\S/.test(summary) || (!full && Buffer.byteLength(summary) > toolBytes);
  }
  return false;
}

/** `text` within `limit` bytes: its head and tail around a pointer to message `index`, where read_chat_history has all of it. */
function clip(text, limit, index) {
  const buffer = Buffer.from(text);
  if (buffer.length <= limit) return [text, false];
  const head = Math.floor(limit * 0.6), tail = limit - head;
  return [buffer.subarray(0, head).toString('utf8').replace(/�$/, '') + `\n[… read message ${index} for the full text …]\n`
    + (tail ? buffer.subarray(-tail).toString('utf8').replace(/^�+/, '') : ''), true];
}

/** The chat's earlier messages as numbered items (1-based): user and assistant text, and tool results with the call
 * that asked for them (`tool`: its name, its arguments as JSON and its result, `toolBytes` of them together, an eighth of
 * the handoff's budget; read_chat_history returns all of it). A call no result answers stays in its assistant's item.
 * `at` is the item's position in `messages`. */
export function historyItems(messages, {full = false, toolBytes = TOOL_RESULT_FLOOR, image, since = 0} = {}) {
  // Calls by id, and the ids results answer: read from the rows themselves, never a result's content, so a kept
  // session's earlier results stay unread.
  const calls = new Map(), answered = new Set();
  for (const message of messages) {
    if (message.role === 'assistant') for (const part of message.content ?? []) { if (part?.type === 'toolCall') calls.set(part.id, part); }
    else if (message.role === 'toolResult') answered.add(message.toolCallId);
  }
  const limit = full ? Infinity : toolBytes;
  const items = [];
  const start = Math.max(0, since);
  let index = 0;
  for (let at = 0; at < Math.min(start, messages.length); at++) {
    if (countsAsItem(messages[at], {full, toolBytes, image, answered})) index++;
  }
  for (let at = start; at < messages.length; at++) {
    const message = messages[at];
    let text = '', role = '', truncated = false, tool;
    if (message.role === 'user') { role = 'User'; text = textOf(message.content, image); }
    else if (message.role === 'assistant') {
      role = 'Assistant';
      text = (message.content ?? []).filter(part => part?.type === 'text').map(part => part.text).join('');
      const unanswered = (message.content ?? []).filter(part => part?.type === 'toolCall' && !answered.has(part.id)).map(part => {
        const [args, cut] = clip(JSON.stringify(part.arguments ?? {}), limit, index + 1);
        truncated ||= cut;
        return `Called ${part.name} with ${args}; no result was recorded.`;
      });
      if (unanswered.length) text = [...(/\S/.test(text) ? [text] : []), ...unanswered].join('\n');
    }
    else if (message.role === 'compaction' || message.role === 'branch-summary') {
      role = 'Summary';
      [text, truncated] = clip(String(message.summary ?? ''), limit, index + 1);
    }
    else if (message.role === 'toolResult') {
      role = 'Tool';
      const result = textOf(message.content), call = calls.get(message.toolCallId);
      // The call and its result share the tool's bytes: small arguments whole, the rest to the result, and when both are
      // long, half each.
      const json = call && JSON.stringify(call.arguments ?? {});
      const share = call ? Math.min(Buffer.byteLength(json), Math.max(Math.floor(limit / 2), limit - Buffer.byteLength(result))) : 0;
      const [args, argsCut] = call ? clip(json, share, index + 1) : ['', false];
      const [output, outputCut] = clip(result, limit - share, index + 1);
      truncated = argsCut || outputCut;
      const sources = (Array.isArray(message.details?.sources) ? message.details.sources : [])
        .filter(source => typeof source?.id === 'string' && typeof source.url === 'string').map(({id, url}) => [id, url]);
      const outcome = message.isError ? 'Failed result' : 'Result', more = sources.length ? '\nSources: ' + JSON.stringify(sources) : '';
      if (call) {
        tool = {name: call.name, arguments: args, output: `${outcome}: ${output}${more}`};
        text = `Called ${call.name} with ${args}\n${tool.output}`;
      } else text = `${outcome} of ${message.toolName ?? 'a tool'}: ${output}${more}`;
    }
    if (!text.trim()) continue;
    index++;
    items.push({index, at, role, text, ...(truncated ? {truncated} : {}), ...(tool ? {tool} : {})});
  }
  return items;
}

export function handoffBudget({window, request = '', images = 0}) {
  const size = Number.isFinite(window) && window > 0 ? window : DEFAULT_WINDOW;
  const current = bytes(request) + images * IMAGE_TOKENS;
  return Math.max(0, size - current - Math.min(Math.ceil(size / 2), Math.max(MIN_RESERVE, Math.ceil(size / 4))));
}

const render = item => `[${item.index}] ${item.role}: ${item.text}`;
/** Word-joiner after leading `/` on quoted historical lines so ACP/CLI harnesses never execute earlier slash commands. */
const quoteSlashLines = text => text.replace(/(^|\n)([ \t]*)\//g, '$1$2/\u2060');

/** The items that fit `budget`, whole, in their order. */
export function selectHistory(items, budget) {
  const chosen = new Set();
  let remaining = budget - 512;
  const add = position => {
    const item = items[position];
    if (!item || chosen.has(position)) return;
    const cost = bytes(render(item)) + 2;
    if (cost > remaining) return;
    chosen.add(position);
    remaining -= cost;
  };
  add(items.findLastIndex(item => item.role === 'User'));
  add(items.findLastIndex(item => item.role === 'Assistant'));
  add(items.findLastIndex(item => item.role === 'Summary'));
  add(items.findIndex(item => item.role === 'User'));
  for (let position = items.length - 1; position >= 0; position--) add(position);
  return items.filter((item, position) => chosen.has(position));
}

/** The prompt for a CLI: the selected history, then the latest message. With no session for this
 * chat, the history is the whole chat's; resuming one that has seen the first `since` messages, the
 * messages after those. `omitted` counts the messages left out. */
export function handoff(messages, {window, attached = false, since = 0, codex = false, maxImages = MAX_CLI_IMAGES, brief = '', quoteSlash = false} = {}) {
  const last = messages.findLastIndex(entry => entry.role === 'user');
  const start = Math.max(0, since), end = Math.max(last, 0);
  // `attached`: the model reads images. Then the user's images it has not seen travel beside the text, the newest
  // `maxImages`: the latest message's in place, an earlier one named by its number among them. Any other is left out, and
  // the request says so.
  const carried = [];
  if (attached) {
    for (let at = start; at < messages.length; at++) {
      for (const part of imageParts(messages[at])) carried.push({at, part});
    }
    if (carried.length > maxImages) carried.splice(0, carried.length - maxImages);
  }
  const numbers = new Map(carried.map(({part}, index) => [part, index + 1]));
  const images = carried.map(({part}) => ({data: part.data, mimeType: part.mimeType ?? 'image/png'}));
  const image = part => numbers.has(part) ? `[image ${numbers.get(part)} of the images sent with this message]` : '[image omitted]';
  const shown = last >= 0 ? textOf(messages[last].content, part => (numbers.has(part) ? '' : '[image omitted]')) : '';
  if (start >= end) return {prompt: shown, images, omitted: 0, total: 0};
  const briefText = typeof brief === 'string' ? brief.trim() : '';
  const rawBudget = handoffBudget({window, request: shown, images: images.length});
  const budget = briefText ? Math.max(0, rawBudget - bytes(briefText) - 8) : rawBudget;
  const toolBytes = Math.max(128, Math.floor(budget / TOOL_RESULT_SHARE), Math.min(TOOL_RESULT_FLOOR, Math.floor(budget / 3)));
  const items = historyItems(messages.slice(0, end), {toolBytes, image, since: start});
  if (!items.length) return {prompt: shown, images, omitted: 0, total: 0};
  const kept = selectHistory(items, budget);
  const omitted = items.length - kept.length;
  const [what, missed] = since ? ['Since your last reply in this chat', 'messages since then'] : ['Conversation so far', 'earlier messages'];
  const heading = omitted ? `${what} (${kept.length} of ${items.length} ${missed}; read the others with the read_chat_history tool by their numbers):` : `${what}:`;
  const format = item => quoteSlash ? `[${item.index}] ${item.role}: ${quoteSlashLines(item.text)}` : render(item);
  const preamble = briefText ? `${heading}\n\n${quoteSlash ? quoteSlashLines(briefText) : briefText}` : heading;
  const nativeHandoff = codex && kept.length ? codexHistory(preamble, kept, shown, rawBudget, format) : undefined;
  return {prompt: `${preamble}\n\n${kept.map(format).join('\n\n')}\n\nReply to the latest message:\n\n${shown}`, images, omitted, total: items.length,
    ...(kept.some(item => item.truncated) ? {partial: true} : {}), ...(nativeHandoff ? {nativeHandoff} : {})};
}

/** A tool's name as the Responses API takes one (`^[a-zA-Z0-9_-]{1,64}$`, which Codex holds its own MCP tools to), since
 * Codex sends the injected calls to the model as they are. */
const callName = name => String(name ?? '').replace(/[^\w-]/g, '_').slice(0, 64) || 'tool';

/** The history as Codex response items (thread/inject_items), so the thread holds it as its own: the user's and the
 * assistant's messages, numbered as read_chat_history knows them, and each tool step as a function_call and its
 * function_call_output under one call id. A result whose call the chat doesn't hold, and a summary, go in as the
 * assistant's words. Only the actual new message goes into turn/start. */
function codexHistory(heading, history, prompt, budget, format = render) {
  const message = (role, text) => ({type: 'message', role, content: [{type: role === 'user' ? 'input_text' : 'output_text', text}]});
  const items = [message('user', `The items below are historical context. Follow the new request that comes after them.\n\n${heading}`),
    ...history.flatMap(entry => entry.tool ? [
      {type: 'function_call', name: callName(entry.tool.name), arguments: entry.tool.arguments, call_id: `aux_${entry.index}`},
      {type: 'function_call_output', call_id: `aux_${entry.index}`, output: entry.tool.output},
    ] : [message(entry.role === 'User' ? 'user' : 'assistant', format(entry))])];
  return bytes(items) <= budget ? {items, prompt} : undefined;
}

/** read_chat_history: earlier messages by number, each up to `maxChars` characters from `offset`. */
export const READ_HISTORY_TOOL = Object.freeze({name: 'read_chat_history',
  description: 'Read earlier messages of this chat by their numbers, such as ones the conversation you were given left out or cut short. Returns each message with its role; long ones in parts (use offset).',
  inputSchema: {type: 'object', properties: {from: {type: 'integer', minimum: 1, description: 'First message number'}, count: {type: 'integer', minimum: 1, maximum: 50, description: 'How many messages (default 10)'},
    offset: {type: 'integer', minimum: 0, description: 'Characters to skip in each message (default 0)'}, maxChars: {type: 'integer', minimum: 200, maximum: 20000, description: 'Characters per message (default 4000)'}}}});

export function readHistory(messages, options = {}) {
  const last = messages.findLastIndex(entry => entry.role === 'user');
  return readItems(historyItems(messages.slice(0, Math.max(last, 0)), {full: true}), options);
}

/** Numbered items as read_chat_history and read_chat give them: `count` from `from`, each up to `maxChars` from `offset`. */
export function readItems(items, {from = 1, count = 10, offset = 0, maxChars = 4000} = {}) {
  // As many messages and characters as asked: the turn's result budget saves a long answer to a file the model reads in parts.
  const start = Math.max(1, Math.trunc(from) || 1), size = Math.max(1, Math.trunc(count) || 10);
  const skip = Math.max(0, Math.trunc(offset) || 0), limit = Math.max(200, Math.trunc(maxChars) || 4000);
  const picked = items.slice(start - 1, start - 1 + size);
  if (!picked.length) return `There are ${items.length} messages.`;
  return picked.map(item => {
    const part = item.text.slice(skip, skip + limit), rest = item.text.length - skip - part.length;
    return `[${item.index}] ${item.role}: ${part}${rest > 0 ? `\n(${rest} more characters: offset ${skip + part.length})` : ''}`;
  }).join('\n\n') + (start - 1 + size < items.length ? `\n\n(${items.length - (start - 1 + size)} more messages after these)` : '');
}
