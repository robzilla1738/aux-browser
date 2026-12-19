import {lazy} from '../lazy.ts';
import type {ChannelSettings} from './service-channel.ts';
import type {ServiceTransport} from '../../../../packages/service-channel/client.ts';

const channel = lazy('service-channel', () => import('./service-channel.ts'));
// The plain transport is read at each call, so a test's stand-in for the service is the one asked.
const plain: typeof fetch = (input, init) => globalThis.fetch(input, init);
let settings: ChannelSettings = {};
let transport: Promise<ServiceTransport> | undefined;
const current = () => transport ??= channel().then(({channelTransport}) => channelTransport(settings, plain));

/** Keeps the epoch floor in `floorFile` (start-up, writing through `write`), or in `floor`, with `records` in place of the build's (tests). */
export function configureServiceChannel(next: ChannelSettings) {
  settings = next;
  transport = undefined;
}

/** `fetch` for a first-party address. */
export const serviceFetch: typeof fetch = async (input, init) => (await current()).fetch(input as string | URL | Request, init);
/** `fetch` for a request only the post-quantum channel may carry: to an address this build pins no root for, it throws
 * ServiceNotPinnedError and sends nothing. */
export const serviceSealedFetch: typeof fetch = async (input, init) => (await current()).sealedFetch(input as string | URL | Request, init);
/** A WebSocket's address and upgrade headers for a first-party address (sealed once it is pinned), and the check of its first message. */
export const serviceSocket = async (address: string, headers: Record<string, string>) => (await current()).socket(address, headers);
