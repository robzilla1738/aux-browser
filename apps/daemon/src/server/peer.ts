// Who is on the other end of a request's socket.
import type {Context} from 'hono';

/** The caller's address as the socket reports it. */
export const peerOf = (c: Context | undefined): string | undefined => (c?.env as {incoming?: {socket?: {remoteAddress?: string}}} | undefined)?.incoming?.socket?.remoteAddress;
/** Loopback (`127.0.0.0/8`, `::1`, IPv4-mapped loopback) or unknown. */
export const isLoopbackAddress = (address: string | undefined) =>
  address === undefined || address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1' || /^(?:::ffff:)?127\.\d+\.\d+\.\d+$/.test(address);
