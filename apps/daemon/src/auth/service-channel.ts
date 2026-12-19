// The daemon's side of the post-quantum service channel (auth/service-fetch.ts loads it with the first service call):
// the transport over the build's roots, and the epoch floor kept in a file of the control home.
import {createServiceTransport, memoryFloor, type EpochFloor, type ServiceTransport} from '../../../../packages/service-channel/client.ts';
import {SERVICE_TRUST} from '../../../../packages/service-channel/roots.ts';
import type {TrustRecord} from '../../../../packages/service-channel/trust.ts';
import {FileJsonStoreBackend} from '../data/json-file.ts';

type Floors = {version: 1; floors: Record<string, number>};
type Write = <R>(work: () => R) => R;
export type ChannelSettings = {floorFile?: string; write?: Write; floor?: EpochFloor; records?: readonly TrustRecord[]};

/** The floor in `file`, read once and raised in place (a write through `write`, the daemon's write boundary). */
export function fileFloor(file: string, write?: Write): EpochFloor {
  const store = new FileJsonStoreBackend<Floors>(file, {version: 1, floors: {}}, {mode: 0o600, ...write ? {write} : {}});
  let floors: Record<string, number> | undefined;
  const held = () => floors ??= {...store.read().floors};
  return {
    read: audience => held()[audience] ?? 0,
    raise(audience, epoch) {
      if ((held()[audience] ?? 0) >= epoch) return;
      floors = store.withLock(state => {
        const next = {...state.floors, [audience]: Math.max(epoch, state.floors[audience] ?? 0)};
        return {result: next, next: {version: 1, floors: next}};
      });
    },
  };
}

export const channelTransport = ({floorFile, write, floor, records = SERVICE_TRUST}: ChannelSettings, fetch: typeof globalThis.fetch): ServiceTransport =>
  createServiceTransport({records, floor: floor ?? (floorFile ? fileFloor(floorFile, write) : memoryFloor()), fetch});
