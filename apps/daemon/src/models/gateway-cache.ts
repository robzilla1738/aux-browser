import {createHash} from 'node:crypto';
import type {Api, Model, SimpleStreamOptions} from '@earendil-works/pi-ai';

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Request-level prefix caching for the gateways that publish compatible options. */
export function gatewayCacheOptions(model: Model<Api>, options: SimpleStreamOptions, accountId: number): SimpleStreamOptions {
  if (model.api !== 'openai-completions' || options.cacheRetention === 'none' || !options.sessionId) return options;
  const vercel = model.provider === 'vercel-ai-gateway' && model.baseUrl === 'https://ai-gateway.vercel.sh/v1';
  const cloudflare = model.provider === 'cloudflare-ai-gateway' && model.baseUrl.startsWith('https://gateway.ai.cloudflare.com/v1/');
  if (!vercel && !cloudflare) return options;

  const sessionId = createHash('sha256').update(JSON.stringify(['aux-gateway-chat', accountId, options.sessionId])).digest('hex');
  if (cloudflare) return {...options, headers: {...options.headers, 'cf-aig-session-id': sessionId,
    ...model.id.startsWith('@cf/') ? {'x-session-affinity': sessionId} : {}}};

  return {...options, async onPayload(payload, requestModel) {
    const base = object(await options.onPayload?.(payload, requestModel) ?? payload);
    const providerOptions = object(base.providerOptions);
    return {...base, providerOptions: {...providerOptions, gateway: {caching: 'auto', sessionId, ...object(providerOptions.gateway)}}};
  }};
}
