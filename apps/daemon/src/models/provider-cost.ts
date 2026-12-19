import {createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEventStream} from '@earendil-works/pi-ai';
import {createParser} from 'eventsource-parser';

const zeroUsage = (): AssistantMessage['usage'] => ({input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}});

/** OpenRouter streams the actual charge in usage.cost. Keep the bytes and the SDK's token normalization intact. */
export function withReportedCost(model: {api: AssistantMessage['api']; provider: AssistantMessage['provider']; id: string}, stream: (fetcher: typeof fetch) => AssistantMessageEventStream, fetcher = fetch): AssistantMessageEventStream {
  let amount: number | undefined;
  const source = stream(async (input, init) => {
    const response = await fetcher(input, init);
    amount = undefined;
    if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) return response;

    let canObserve = true;
    const parser = createParser({
      maxBufferSize: 512 * 1024,
      onError(error) {
        if (error.type === 'max-buffer-size-exceeded') canObserve = false;
      },
      onEvent({data}) {
        if (!data.includes('"cost"') || !data.includes('"usage"')) return;
        try {
          const cost = (JSON.parse(data) as {usage?: {cost?: unknown}} | null)?.usage?.cost;
          if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) amount = cost;
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          // The SDK owns the error for an invalid stream frame.
        }
      },
    });
    const decoder = new TextDecoder(), observe = (text: string) => {
      if (!canObserve) return;
      try {
        parser.feed(text);
      } catch {
        canObserve = false;
      }
    };
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        observe(decoder.decode(chunk, {stream: true}));
        controller.enqueue(chunk);
      },
      flush() {
        observe(decoder.decode());
        observe('\n\n');
      },
    }));
    return new Response(body, {status: response.status, statusText: response.statusText, headers: response.headers});
  });
  const output = createAssistantMessageEventStream();
  let partial: AssistantMessage | undefined;
  let terminal: AssistantMessage | undefined;
  void (async () => {
    try {
      for await (const event of source) {
        if ('partial' in event) partial = event.partial;
        if (event.type === 'done' || event.type === 'error') {
          const message = event.type === 'done' ? event.message : event.error;
          if (amount !== undefined) {
            message.usage.cost.total = amount;
            Object.assign(message, {auxCostKind: 'api-reported'});
          }
          terminal = message;
        }
        output.push(event);
      }
      if (terminal) {
        void source.result().catch(() => {});
        output.end(terminal);
      } else {
        output.end(await source.result());
      }
    } catch (error) {
      const aborted = error instanceof Error && (error.name === 'AbortError' || error.message.toLowerCase().includes('abort'));
      const {id, ...identity} = model, base = partial ? structuredClone(partial) : {role: 'assistant' as const, content: [], ...identity, model: id, usage: zeroUsage(), timestamp: Date.now()};
      const final: AssistantMessage = {...base, usage: base.usage ?? zeroUsage(), stopReason: aborted ? 'aborted' : 'error', errorMessage: error instanceof Error ? error.message : String(error)};
      output.push({type: 'error', reason: aborted ? 'aborted' : 'error', error: final});
      output.end(final);
    }
  })();
  return output;
}
