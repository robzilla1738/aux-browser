
export const webMcpFrames = Symbol('WebMCP frame sessions');
type Send = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

export interface WebMcpPage {
  [webMcpFrames]?(): FrameTarget[];
  ensureAttached?(): Promise<void>;
  url(): string;
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
}
export interface WebMcpTool {name: string; title?: string; description: string; inputSchema?: unknown; detailsAvailable?: boolean; annotations?: {readOnly?: boolean; untrustedContent?: boolean; consequential?: boolean};
  frame: string; frameUrl: string}
type FrameDocument = {id: string; url: string; urlFragment?: string | undefined; loaderId?: string | undefined};
type FrameTarget = FrameDocument & {send: Send; session?: string};
type FrameTree = {frame: FrameDocument; childFrames?: FrameTree[]};
type Listed = {available: boolean; tools: Omit<WebMcpTool, 'frame' | 'frameUrl'>[]};

const FRAME_MS = 5000, CALL_MS = 60_000, PAGE_SIZE = 100;
const within = <T>(work: Promise<T>, ms: number, message: string) => {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]).finally(() => clearTimeout(timer));
};

/** In a frame's isolated world: whether it has the API, and its tools as the page describes them. */
export async function listFrameTools(detailName?: string, namesOnly = false): Promise<Listed> {
  const holder = globalThis as unknown as {document?: {modelContext?: unknown}; navigator?: {modelContext?: unknown}; window?: unknown};
  const api = (holder.document?.modelContext ?? holder.navigator?.modelContext) as {getTools?: () => unknown; listTools?: () => unknown; tools?: unknown} | undefined;
  if (!api) return {available: false, tools: []};
  const raw = typeof api.getTools === 'function' ? await api.getTools() : typeof api.listTools === 'function' ? await api.listTools() : api.tools;
  const list = (Array.isArray(raw) ? raw : raw instanceof Map ? [...raw.values()] : raw && typeof raw === 'object' ? Object.values(raw) : []) as Record<string, unknown>[];
  const tools = list.filter(tool => tool && typeof tool.name === 'string' && (!tool.window || tool.window === holder.window) && (detailName === undefined || tool.name === detailName)).map(tool => {
    if (namesOnly) return {name: tool.name as string, description: ''};
    const hints = (tool.annotations ?? {}) as Record<string, unknown>, flag = (...names: string[]) => names.some(name => hints[name] === true || tool[name] === true);
    const annotations = {...flag('readOnlyHint', 'readOnly') ? {readOnly: true} : {}, ...flag('untrustedContentHint', 'untrustedContent') ? {untrustedContent: true} : {},
      ...flag('consequentialHint', 'destructiveHint', 'consequential') ? {consequential: true} : {}};
    const description = String(tool.description ?? '');
    let inputSchema = tool.inputSchema, detailsAvailable = detailName === undefined && description.length > 1000;
    if (inputSchema !== undefined) {
      try {
        const json = JSON.stringify(inputSchema);
        if (detailName === undefined && json.length > 32_000) { detailsAvailable = true; inputSchema = undefined; }
      } catch { inputSchema = undefined; }
    }
    return {name: tool.name as string, ...typeof tool.title === 'string' ? {title: tool.title} : {}, description: detailName === undefined ? description.slice(0, 1000) : description,
      ...detailsAvailable ? {detailsAvailable} : {}, ...inputSchema === undefined ? {} : {inputSchema}, ...Object.keys(annotations).length ? {annotations} : {}};
  });
  return {available: true, tools};
}

/** In the frame's main world, on its current document: runs the page's own tool. */
async function runPageTool(name: string, input: unknown, inputFormat: 'object' | 'json'): Promise<unknown> {
  const holder = globalThis as unknown as {document?: {modelContext?: unknown}; navigator?: {modelContext?: unknown}; window?: unknown};
  const api = (holder.document?.modelContext ?? holder.navigator?.modelContext) as {getTools?: () => Promise<{name: string; window?: unknown}[]>;
    executeTool?: (tool: unknown, input: unknown) => unknown; invokeTool?: (name: string, input: unknown) => unknown} | undefined;
  if (!api) throw new Error('This page publishes no WebMCP tools.');
  if (typeof api.executeTool === 'function' && typeof api.getTools === 'function') {
    // Chromium takes the registered Tool object in the very world that invokes it. Its `executeTool(tool, inputObject)`
    // carries the input to the tool as JSON itself and hands the tool the parsed object, so JSON text goes as the object it encodes.
    const tool = (await api.getTools()).find(candidate => candidate.name === name && (!('window' in candidate) || candidate.window === holder.window));
    if (!tool) throw new Error(`WebMCP tool "${name}" is no longer available in this frame.`);
    return api.executeTool(tool, typeof input === 'string' ? JSON.parse(input) : input);
  }
  const argument = inputFormat === 'json' && typeof input !== 'string' ? JSON.stringify(input) : input;
  if (typeof api.executeTool === 'function') return api.executeTool(name, argument);
  if (typeof api.invokeTool === 'function') return api.invokeTool(name, argument);
  throw new Error('This page publishes no way to run its WebMCP tools.');
}

const flatten = (tree: FrameTree, out: FrameDocument[] = []) => {
  out.push(tree.frame);
  for (const child of tree.childFrames ?? []) flatten(child, out);
  return out;
};
const sessionDocuments = async (send: Send) => {
  const {frameTree} = await send('Page.getFrameTree') as {frameTree: FrameTree};
  return flatten(frameTree);
};
const frameTargets = async (page: WebMcpPage): Promise<FrameTarget[]> => {
  await page.ensureAttached?.();
  if (page[webMcpFrames]) return page[webMcpFrames]();
  const send = page.send.bind(page);
  return (await sessionDocuments(send)).map(frame => ({...frame, send}));
};
const sameDocument = (before: FrameDocument, after: FrameDocument | undefined) => !!after && before.id === after.id &&
  before.url === after.url && before.urlFragment === after.urlFragment && before.loaderId === after.loaderId;

const evaluateIn = async (send: Send, contextId: number, source: string) => {
  const reply = await send('Runtime.evaluate', {expression: source, contextId, returnByValue: true, awaitPromise: true}) as {result?: {value?: unknown}; exceptionDetails?: {exception?: {description?: string}; text?: string}};
  if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description?.split('\n')[0] ?? reply.exceptionDetails.text ?? 'The page script failed.');
  return reply.result?.value;
};

/** The REPL's `webmcp` global. */
export function createWebMcp(currentPage: () => WebMcpPage | null) {
  const worlds = new WeakMap<WebMcpPage, Map<string, {frame: FrameTarget; context: Promise<number>}>>();
  const pageOf = (page?: WebMcpPage | null) => {
    const found = page ?? currentPage();
    if (!found) throw new Error('No page is attached. Use attachBrowserTab(targetId) or openTab(url).');
    return found;
  };
  /** Every frame's tools, each frame asked within 5 s; a frame's label is its address, numbered when two share it. */
  async function collect(page: WebMcpPage, {complete = true, frame: selected, frameId, name, namesOnly = false}: {complete?: boolean; frame?: string | undefined; frameId?: string; name?: string | undefined; namesOnly?: boolean}) {
    const frames = await frameTargets(page), counts = new Map<string, number>(), seen = new Map<string, number>();
    const cache = worlds.get(page) ?? new Map<string, {frame: FrameTarget; context: Promise<number>}>();
    worlds.set(page, cache);
    const current = new Map(frames.map(frame => [frame.id, frame]));
    for (const [id, entry] of cache) {
      const live = current.get(id);
      if (!sameDocument(entry.frame, live) || entry.frame.session !== live?.session) cache.delete(id);
    }
    for (const frame of frames) counts.set(frame.url, (counts.get(frame.url) ?? 0) + 1);
    const answers: ({frame: FrameTarget; label: string; listed: Listed; contextId?: number} | undefined)[] = new Array(frames.length);
    let scheduled = 0;
    let wake: (() => void) | undefined;
    const firstAvailable = new Promise<void>(resolve => { wake = resolve; });
    const all = Promise.all(frames.map(async (frame, position) => {
      const index = (seen.get(frame.url) ?? 0) + 1;
      seen.set(frame.url, index);
      const label = (counts.get(frame.url) ?? 0) > 1 ? `${frame.url} (frame ${index})` : frame.url;
      if ((selected !== undefined && label !== selected && frame.url !== selected) || (frameId !== undefined && frame.id !== frameId)) return;
      scheduled++;
      let entry = cache.get(frame.id);
      try {
        const answer = await within((async () => {
          if (!entry) {
            const context = frame.send('Page.createIsolatedWorld', {frameId: frame.id, worldName: 'aux-webmcp'})
              .then(reply => (reply as {executionContextId: number}).executionContextId);
            entry = {frame, context};
            if (frame.loaderId) cache.set(frame.id, entry);
          }
          const executionContextId = await entry.context;
          const listed = await evaluateIn(frame.send, executionContextId, `(async () => (${String(listFrameTools)})(${JSON.stringify(name) ?? 'undefined'}, ${namesOnly}))()`) as Listed;
          return {frame, label, listed, contextId: executionContextId};
        })(), FRAME_MS, 'timed out');
        answers[position] = answer;
        if (answer.listed.tools.length) wake?.();
      } catch {
        if (cache.get(frame.id) === entry) cache.delete(frame.id);
        answers[position] = {frame, label, listed: {available: false, tools: []}};
      }
    }));
    if (complete) await all;
    else await Promise.race([all, firstAvailable]);
    const settled = answers.filter(answer => answer !== undefined);
    return {answers: settled, pending: scheduled - settled.length};
  }
  return {
    async list(page?: WebMcpPage, options: {complete?: boolean; offset?: number; frame?: string; name?: string} = {}) {
      const {offset = 0, frame, name} = options;
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('WebMCP list offset must be a nonnegative integer.');
      const found = pageOf(page);
      const {answers, pending: unfinished} = await collect(found, {complete: Boolean(options.complete || options.offset !== undefined || name !== undefined), frame, name});
      const current = new Map((await frameTargets(found)).map(frame => [frame.id, frame]));
      const live = answers.filter(answer => sameDocument(answer.frame, current.get(answer.frame.id)) && answer.frame.session === current.get(answer.frame.id)?.session);
      const pending = unfinished + answers.length - live.length;
      const all = live.flatMap(({frame, label, listed}) => listed.tools.map(tool => ({...tool, frame: label, frameUrl: frame.url})));
      const tools = all.slice(offset, offset + PAGE_SIZE), omitted = Math.max(0, all.length - offset - tools.length);
      return {available: live.some(answer => answer.listed.available), tools, omitted, pending,
        // A partial list can still gain tools ahead of those shown. Start its complete listing at zero.
        nextOffset: pending ? 0 : omitted ? offset + tools.length : null};
    },
    async call(name: unknown, input?: unknown, {page, frame, timeout = CALL_MS, inputFormat = 'object'}: {page?: WebMcpPage; frame?: string; timeout?: number; inputFormat?: 'object' | 'json'} = {}) {
      if (typeof name !== 'string' || !name) throw new Error('webmcp.call needs a tool name');
      const found = pageOf(page), {answers} = await collect(found, {frame, namesOnly: true});
      const matches = answers.filter(answer => answer.listed.tools.some(tool => tool.name === name));
      if (!matches.length) {
        const names = [...new Set(answers.flatMap(answer => answer.listed.tools.map(tool => tool.name)))];
        throw new Error(`No WebMCP tool named "${name}".${names.length ? ` Available: ${names.join(', ')}.` : ' This page publishes no WebMCP tools.'}`);
      }
      if (matches.length > 1) throw new Error(`WebMCP tool "${name}" is in several frames; pass { frame }: ${matches.map(match => match.label).join(', ')}`);
      const target = matches[0]!, ms = Math.max(1, Number(timeout) || CALL_MS);
      const timeoutMessage = `WebMCP tool "${name}" timed out after ${ms} ms`;
      const handles: {send: Send; objectId: string}[] = [];
      let finished = false, dispatched = false;
      const release = ({send, objectId}: {send: Send; objectId: string}) => {
        // When the frame has detached Chromium has already released its handles.
        void Promise.resolve().then(() => send('Runtime.releaseObject', {objectId})).catch(() => {});
      };
      const retain = (send: Send, objectId: string) => {
        if (finished) release({send, objectId});
        else handles.push({send, objectId});
      };
      const unchanged = async (frame: FrameTarget) => sameDocument(frame, (await sessionDocuments(frame.send).catch(() => [])).find(item => item.id === frame.id));
      /** The frame's document in its main world, or nothing when the frame has since moved to another document. */
      const bind = async ({frame, contextId}: {frame: FrameTarget; contextId?: number}) => {
        try {
          // Through an isolated world's node, resolved without a world.
          const {result} = await frame.send('Runtime.evaluate', {expression: 'document', contextId, returnByValue: false}) as {result: {objectId: string}};
          retain(frame.send, result.objectId);
          if (finished) return;
          const {node} = await frame.send('DOM.describeNode', {objectId: result.objectId}) as {node: {backendNodeId: number; documentURL?: string}};
          if (finished) return;
          const {object} = await frame.send('DOM.resolveNode', {backendNodeId: node.backendNodeId}) as {object: {objectId: string}};
          retain(frame.send, object.objectId);
          if (finished) return;
          // A frame id survives navigation: the listed address and loader must still be the document resolved.
          const same = await unchanged(frame) && (node.documentURL === undefined || node.documentURL === frame.url + (frame.urlFragment ?? ''));
          return same ? object.objectId : undefined;
        } catch (error) {
          // A navigation or process swap ends the old document's world and its frame route.
          if (await unchanged(frame)) throw error;
          return undefined;
        }
      };
      /** The same frame's current document, when it publishes the tool too. */
      const relisted = async () => {
        const {answers} = await collect(found, {frameId: target.frame.id, namesOnly: true});
        const current = answers.find(answer => answer.contextId !== undefined && answer.listed.tools.some(tool => tool.name === name));
        if (!current) throw new Error(`The frame of WebMCP tool "${name}" moved to a document that publishes no such tool.`);
        return current;
      };
      const run = async () => {
        for (let entry: {frame: FrameTarget; contextId?: number} = target; !finished;) {
          const objectId = await bind(entry);
          if (finished) return;
          if (objectId === undefined) { entry = await relisted(); continue; }
          let sent: Promise<unknown>;
          try {
            sent = entry.frame.send('Runtime.callFunctionOn', {objectId, functionDeclaration: String(runPageTool), arguments: [{value: name}, {value: input ?? {}}, {value: inputFormat}],
              awaitPromise: true, returnByValue: true});
          } catch (error) {
            // Nothing was sent: the frame's route ended when it moved to another document.
            if (await unchanged(entry.frame)) throw error;
            entry = await relisted();
            continue;
          }
          dispatched = true;
          const reply = await sent as {result?: {value?: unknown}; exceptionDetails?: {exception?: {description?: string}; text?: string}};
          if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description?.split('\n')[0] ?? reply.exceptionDetails.text ?? `WebMCP tool "${name}" failed`);
          return reply.result?.value;
        }
      };
      let value: unknown;
      try {
        value = await within(run(), ms, timeoutMessage);
      } catch (error) {
        if (!dispatched) throw error;
        throw new Error(`${error instanceof Error ? error.message : String(error)}. The request was sent once. Check the page for its result before retrying.`, {cause: error});
      } finally {
        finished = true;
        for (const handle of handles) release(handle);
      }
      if (typeof value !== 'string') return value;
      try {
        return JSON.parse(value);
      } catch {
        return value;
      }
    },
  };
}
