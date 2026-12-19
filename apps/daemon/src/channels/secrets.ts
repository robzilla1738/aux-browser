import type {Daemon} from '../daemon.ts';
import {daemonSecureStore, type SecureStore} from '../secure-store.ts';

export type SecretKind = 'bot' | 'app';
export interface ChannelSecrets {
  read(accountId: number, connectionId: string, platform: string, kind: SecretKind): string | undefined;
  save(accountId: number, connectionId: string, platform: string, kind: SecretKind, value: string): void;
  /** Every secret of the connection (removing it). */
  clear(accountId: number, connectionId: string, platform: string): void;
}

export const channelSecretKey = (accountId: number, connectionId: string, platform: string, kind: SecretKind) => `aux.channel.v1.u${accountId}.${connectionId}.${platform}.${kind}`;

export function channelSecrets(store: SecureStore): ChannelSecrets {
  return {
    read: (accountId, connectionId, platform, kind) => store.read(channelSecretKey(accountId, connectionId, platform, kind)),
    save: (accountId, connectionId, platform, kind, value) => store.save(channelSecretKey(accountId, connectionId, platform, kind), value),
    clear(accountId, connectionId, platform) {
      for (const kind of platform === 'slack' ? ['bot', 'app'] as const : ['bot'] as const) store.clear(channelSecretKey(accountId, connectionId, platform, kind));
    },
  };
}

/** The installed host or its isolated development stand-in. */
export const daemonChannelSecrets = (daemon: Daemon): ChannelSecrets => channelSecrets(daemonSecureStore(daemon));
