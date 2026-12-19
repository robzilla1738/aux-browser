/** Cursor's local SDK sees an empty filesystem and only the callbacks Aux offers and checks for this chat. */
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Agent, emptyFs, JsonlLocalAgentStore} from '@cursor/sdk';

const problem = (error, resumed) => {
  switch (error?.name) {
    case 'AgentNotFoundError':
      if (resumed) return {type: 'error', code: 'resume', message: 'The saved Cursor SDK session was not found.'};
      break;
    case 'AuthenticationError':
      return {type: 'error', code: 'auth', message: 'Cursor SDK could not use this API key. Check it in Settings › Models.'};
    case 'RateLimitError':
      return {type: 'error', code: 'rate-limit', message: 'Cursor SDK is rate limited. Try again later.'};
    case 'NetworkError':
      return {type: 'error', code: 'network', message: 'Cursor SDK could not reach Cursor. Try again.'};
  }
  return {type: 'error', code: 'cursor-sdk', message: 'Cursor SDK could not complete this turn. Check your connection and try again.'};
};

export function cursorSdkModelSelection(request) {
  const effort = request?.effort ?? request?.requestedEffort;
  return {
    id: request?.model ?? 'auto',
    ...(effort && effort !== 'off' ? {params: [{id: 'reasoning_effort', value: effort}]} : {}),
  };
}

export function cursorSdkUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined;
  const out = {
    ...(Number.isFinite(usage.inputTokens) ? {input_tokens: usage.inputTokens} : {}),
    ...(Number.isFinite(usage.outputTokens) ? {output_tokens: usage.outputTokens} : {}),
    ...(Number.isFinite(usage.cacheReadTokens) ? {cache_read_input_tokens: usage.cacheReadTokens} : {}),
    ...(Number.isFinite(usage.cacheWriteTokens) ? {cache_creation_input_tokens: usage.cacheWriteTokens} : {}),
    ...(Number.isFinite(usage.reasoningTokens) ? {reasoningTokens: usage.reasoningTokens} : {}),
    ...(Number.isFinite(usage.totalTokens) ? {totalTokens: usage.totalTokens} : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

export async function runCursorSdk(request, ctx) {
  const feed = events => ctx.feed(ctx.attempt, events, !!request.resume);
  const ended = ctx.whenEnded.then(() => undefined);
  const cwd = request.runDir ?? request.cwd;
  const customTools = Object.fromEntries(Object.entries(request.sdkTools?.() ?? {}).map(([name, tool]) => [name, {
    description: tool.description, inputSchema: tool.inputSchema,
    async execute(input) {
      if (!ctx.live()) return {isError: true, content: [{type: 'text', text: 'The turn ended.'}]};
      const id = randomUUID();
      feed([{type: 'tool', phase: 'start', id, name, input}]);
      let result;
      try { result = await tool.execute(input); }
      catch { result = {isError: true, content: [{type: 'text', text: 'Aux could not complete this tool call.'}]}; }
      feed([{type: 'tool', phase: 'end', id, name, output: result, isError: result.isError === true}]);
      return result;
    },
  }]));
  const options = {apiKey: request.sdkApiKey, model: cursorSdkModelSelection(request),
    ...(request.plan ? {mode: 'plan'} : {}),
    tools: Object.keys(customTools).length ? ['mcp_tool_call', 'get_mcp_tools_tool_call'] : [],
    mcpServers: {}, local: {cwd, fs: emptyFs(), reportedWorkspacePath: '/workspace', settingSources: [], customTools,
      store: new JsonlLocalAgentStore(path.join(cwd, 'cursor-sdk')), enableAgentRetries: false}};
  let agent, run, finished = false;
  ctx.dispatch({type: 'spawned', attempt: ctx.attempt});
  try {
    const opening = request.resume ? Agent.resume(request.resume, options) : Agent.create(options);
    agent = await Promise.race([opening, ended]);
    if (!agent) {
      void opening.then(late => late.close(), () => {});
      return;
    }
    ctx.dispatch({type: 'ready', attempt: ctx.attempt});
    feed([{type: 'session', id: agent.agentId}]);
    if (!ctx.live()) return;
    const current = request.resume ? request.planDirective : request.systemPrompt;
    const instructions = current ? `<aux-instructions>\n${current}\n</aux-instructions>\n\n` : '';
    const images = request.images ?? [];
    const openingRun = agent.send({text: instructions + request.prompt, ...(images.length ? {images} : {})});
    run = await Promise.race([openingRun, ended]);
    if (!run) {
      void openingRun.then(late => late.cancel(), () => {}).catch(() => {});
      return;
    }
    ctx.current.interrupt = () => run.cancel();
    let streamedUsage;
    const stream = (async () => {
      for await (const event of run.stream()) {
        if (!ctx.live()) break;
        if (event.type === 'assistant') feed(event.message.content.flatMap(block => block.type === 'text' && block.text ? [{type: 'text', delta: block.text}] : []));
        else if (event.type === 'thinking' && event.text) feed([{type: 'reasoning', delta: event.text}]);
        else if (event.type === 'usage' && event.usage) streamedUsage = event.usage;
      }
      return run.wait();
    })();
    const result = await Promise.race([stream, ended]);
    if (!result || !ctx.live()) return;
    finished = true;
    const usage = cursorSdkUsage(result.usage ?? streamedUsage);
    feed([result.status === 'finished' ? {type: 'done', reason: 'end', ...(usage ? {usage} : {})} : problem(result.error, !!request.resume)]);
  } catch (error) {
    feed([problem(error, !!request.resume)]);
  } finally {
    if (run && !finished) void run.cancel().catch(() => {});
    if (agent) await agent[Symbol.asyncDispose]();
  }
}
