import {isOwnNetworkHost} from '../net/own-network.ts';

/** Whether a URL's host is on the person's own Mac, LAN or tailnet, by its literal name or address. */
export const isPrivateHost = (hostname: string): boolean => isOwnNetworkHost(hostname);

/** Whether a URL may be used for MCP: HTTPS anywhere, or HTTP on the person's own network. */
export const isAllowedMcpUrl = (url: URL): boolean => url.protocol === 'https:' || (url.protocol === 'http:' && isPrivateHost(url.hostname));
