// The service worker's entry: the worker over the real browser. Everything testable is in main.ts and the
// modules it joins; this file only supplies what a test replaces (chrome, sockets, timers).
import {daemonTransport} from '../platform/daemon.ts';
import type {Socket} from './bridge.ts';
import type {WorkerChrome} from './chrome.ts';
import {startWorker} from './main.ts';

declare const chrome: WorkerChrome;

startWorker({
  chrome,
  daemon: daemonTransport(chrome),
  openSocket: (url, protocol) => new WebSocket(url, protocol) as unknown as Socket,
  now: Date.now,
  timer(fire, ms) {
    const id = setTimeout(fire, ms);
    return () => clearTimeout(id);
  },
  uuid: () => crypto.randomUUID(),
  isServiceWorker: 'ServiceWorkerGlobalScope' in globalThis,
  warn: (message, detail) => console.warn(`[aux worker] ${message}`, detail ?? ''),
  info: (message, detail) => console.info(`[aux worker] ${message}`, detail ?? ''),
  config: {lassoErrorMarker: '__AUX_LASSO_ERROR__:', notificationIcon: 'icons/icon-128.png', agentGroupTitle: 'Agent Tabs'},
  userAgent: navigator.userAgent,
});
