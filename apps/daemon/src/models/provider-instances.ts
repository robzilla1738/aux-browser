// The additive provider-instance contract for Settings. Existing provider IDs remain valid instance IDs;
// new local connections get their own IDs, so saved chats and keys do not need to be renamed.
export type ProviderRow = {providerId: string; type: string; state?: string; name?: string; driver?: string; [key: string]: unknown};
export type ProviderInstance = ProviderRow & {
  instanceId: string;
  kind: 'agent' | 'local' | 'api';
  capabilities: {modelSelection: boolean; modelRefresh: boolean; localModelDiscovery: boolean; nativeSessionList: 'unknown' | 'unsupported' | 'supported'};
};

export function providerInstance(row: ProviderRow, modelCount: number, refreshable: boolean): ProviderInstance {
  const driver = row.driver ?? row.providerId;
  const kind = row.type === 'cli' ? 'agent' : driver === 'ollama' || driver === 'lm-studio' ? 'local' : 'api';
  return {...row, instanceId: row.providerId, driver, kind, capabilities: {
    modelSelection: modelCount > 0 && row.linked !== false && row.state !== 'disconnected' && row.state !== 'auth-expired',
    modelRefresh: refreshable && kind !== 'local',
    localModelDiscovery: kind === 'local',
    // An agent's ACP capabilities are learned by its explicit native-session query, never guessed from installation.
    nativeSessionList: driver === 'acp' && kind === 'agent' ? 'unknown' : 'unsupported',
  }};
}
