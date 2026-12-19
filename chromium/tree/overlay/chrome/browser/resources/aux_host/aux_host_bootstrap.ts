// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import {ShellHostClientReceiver, ShellHostFactory, ShellHostRemote, WindowKind} from './shell_host.mojom-webui.js';
import {featureStagesFor} from './aux_feature_stages.js';
interface Port {
  host: 'chromium-fork';
  windowId: string;
  profileId: string;
  platform: string;
  privateMode: boolean;
  windowKind: 'normal'|'private'|'little'|'quick-ask';
  capabilities: {buildId: string; sourceCommit: string; methods: string[];
                 testClockScale?: number; nativePerformance?: boolean};
  featureStages: ReturnType<typeof featureStagesFor>;
  testClockScale?: number;
  performanceCommit?: (queryId: number) => Promise<void>;
  performanceWindowReady?: () => Promise<void>;
  request(method: string, args: unknown[]): Promise<unknown>;
  subscribe(event: string, callback: (...args: unknown[]) => void): () => void;
}

declare global {
  interface Window {
    auxChromiumHost?: Port;
    auxChromiumHostReady?: Promise<void>;
  }
}

const remote = new ShellHostRemote();
const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
const hostEvents = new Set([
  'onEvent', 'onOmniboxResult', 'onTabsPatch', 'onDictation', 'onSidebarEdge', 'onToolbarEdge',
  'onOrganizationChanged', 'onShortcut', 'onSiteZoomChanged',
  'onBookmarksChanged', 'onHistoryChanged', 'onDownloadsRemoved',
  'onRuntimeStatus', 'onLoading', 'onAudio', 'onDownload',
  'onHttpAuthChanged', 'onTabsPlacement', 'onQuickAskState',
  'onPageAction', 'onVaultOffer', 'onLinkStatus', 'onTranslationChanged',
  'onRunAttentionActivated',
  'onPictureInPicture', 'onExtensionActionsChanged', 'onSidePanel',
  'onFocusSpace', 'onRoutedOpen', 'onRoutePrompt',
]);
const client = new ShellHostClientReceiver({
  onEvent(eventName: string, payloadJson: string) {
    if (!hostEvents.has(eventName)) return;
    let payload: unknown;
    try {
      payload = JSON.parse(payloadJson);
    } catch {
      return;
    }
    for (const listener of listeners.get(eventName) ?? []) {
      listener(payload);
    }
  },
});
ShellHostFactory.getRemote().createShellHost(
    remote.$.bindNewPipeAndPassReceiver(), client.$.bindNewPipeAndPassRemote());

window.auxChromiumHostReady = remote.getIdentity().then(async identity => {
  if (!identity.windowId || !identity.profileId) {
    throw new Error('The Aux browser rejected this shell document.');
  }
  const capabilityResponse = await remote.request('capabilities', '[]');
  if (!capabilityResponse.ok) {
    throw new Error(`Aux capabilities are unavailable: ${capabilityResponse.errorCode}`);
  }
  const capabilities = JSON.parse(capabilityResponse.resultJson) as
      {buildId: string; sourceCommit: string; methods: string[];
       testClockScale?: number; nativePerformance?: boolean};
  if (!capabilities.buildId || !/^[a-f0-9]{40}(\+dirty)?$/.test(capabilities.sourceCommit) ||
      !Array.isArray(capabilities.methods) ||
      !capabilities.methods.every(method => typeof method === 'string') ||
      (capabilities.testClockScale !== undefined &&
       (typeof capabilities.testClockScale !== 'number' ||
        !Number.isFinite(capabilities.testClockScale) ||
        capabilities.testClockScale < 1 || capabilities.testClockScale > 100000))) {
    throw new Error('The Aux browser returned invalid capabilities.');
  }
  if (capabilities.nativePerformance !== undefined && typeof capabilities.nativePerformance !== "boolean") {
    throw new Error("The Aux browser returned invalid benchmark metadata.");
  }
  const featureStages = featureStagesFor(capabilities.methods);
  const windowKinds: Record<WindowKind, Port['windowKind']> = {
    [WindowKind.kNormal]: 'normal',
    [WindowKind.kPrivate]: 'private',
    [WindowKind.kLittle]: 'little',
    [WindowKind.kQuickAsk]: 'quick-ask',
  };
  window.auxChromiumHost = {
    host: 'chromium-fork',
    windowId: identity.windowId,
    profileId: identity.profileId,
    platform: 'darwin',
    privateMode: identity.privateMode,
    windowKind: windowKinds[identity.windowKind],
    capabilities,
    featureStages,
    ...(capabilities.nativePerformance === true ? {
      async performanceWindowReady() {
        const response = await remote.request('performance.windowReady', '[]');
        if (!response.ok) throw new Error(`${response.errorCode}: ${response.errorMessage}`);
      },
      async performanceCommit(queryId: number) {
        if (!Number.isSafeInteger(queryId) || queryId <= 0) return;
        const response = await remote.request("performance.commitQuery", JSON.stringify([queryId]));
        if (!response.ok) throw new Error(`${response.errorCode}: ${response.errorMessage}`);
      },
    } : {}),
    ...(capabilities.testClockScale !== undefined ?
        {testClockScale: capabilities.testClockScale} : {}),
    async request(method, args) {
      // Optional versions are omitted on activation. JSON arrays encode an
      // explicit undefined as null, which is not a valid catalog version.
      const commandArgs = args.length === 2 && args[1] === undefined ?
          args.slice(0, 1) : args;
      const requestArgs = method === 'tabCommand' ?
          [crypto.randomUUID(), ...commandArgs] : args;
      const response = await remote.request(method, JSON.stringify(requestArgs));
      if (!response.ok) {
        throw new Error(`${response.errorCode}: ${response.errorMessage}`);
      }
      return JSON.parse(response.resultJson);
    },
    subscribe(event, callback) {
      if (!hostEvents.has(event)) return () => {};
      const callbacks = listeners.get(event) ?? new Set();
      callbacks.add(callback);
      listeners.set(event, callbacks);
      return () => {
        callbacks.delete(callback);
        if (callbacks.size === 0) {
          listeners.delete(event);
        }
      };
    },
  };
});
