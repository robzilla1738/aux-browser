// Background worker coordinator for Smart Paste (`⌘⇧V` & context menu).
// Receives Chromium's `onSmartPasteRequested` event (with optional NSPasteboard snapshot),
// invokes daemon `smartPaste.plan` (which reads the web form via native `AuxActor.observeTarget`
// with ZERO DevTools attach), and applies fills with Space-accent tint + 1-beat Undo pill.
import type {SmartPasteFillPayload, SmartPasteStrings} from '../content/smart-paste.ts';

export interface SmartPasteClipboardPayload {
  text?: string;
  html?: string;
  imageDataUrl?: string;
  pdfFilePaths?: string[];
  pdfBase64?: string;
}

export interface SmartPasteNativeRequest {
  tabId: number;
  frameId?: number;
  source: 'shortcut' | 'context-menu' | 'edit-menu';
  accent?: string;
  clipboard?: SmartPasteClipboardPayload;
}

export interface SmartPasteWorkerDeps {
  accountId(): Promise<number>;
  targetOf(tabId: number): Promise<string | undefined>;
  spaceIdForTab(tabId: number): Promise<string | undefined>;
  isGhostTab(tabId: number): Promise<boolean>;
  mutate(path: string, input: object): Promise<unknown>;
  sendToTab(tabId: number, message: object): Promise<unknown>;
  tabUrl(tabId: number): Promise<string | undefined>;
  strings(): SmartPasteStrings;
  warn(message: string, detail?: unknown): void;
}

const isHttpPage = (url: string | undefined): boolean =>
  typeof url === 'string' && /^https?:\/\//i.test(url);

export function createSmartPasteWorker(deps: SmartPasteWorkerDeps) {
  return {
    async trigger(request: SmartPasteNativeRequest): Promise<{ok: boolean; applied: number; usedNativeObserve?: boolean}> {
      const {tabId} = request;
      if (typeof tabId !== 'number') return {ok: false, applied: 0};
      const url = await deps.tabUrl(tabId).catch(() => undefined);
      // Never intercept chrome-extension:// (composer), chrome://, or internal browser pages.
      if (!isHttpPage(url)) return {ok: false, applied: 0};

      const [accountId, targetId, spaceId, ghost] = await Promise.all([
        deps.accountId(),
        deps.targetOf(tabId).catch(() => undefined),
        deps.spaceIdForTab(tabId).catch(() => undefined),
        deps.isGhostTab(tabId).catch(() => false),
      ]);

      const planInput: Record<string, unknown> = {
        accountId,
        ...(targetId ? {targetId} : {}),
        ...(spaceId && !ghost ? {spaceId} : {}),
        // Never leak Space Memory into an isolated Ghost pane.
        useSpaceMemory: !ghost,
        ...(request.clipboard ? {clipboard: request.clipboard} : {}),
      };

      let reply = await deps.mutate('smartPaste.plan', planInput) as {
        fills?: SmartPasteFillPayload[];
        usedNativeObserve?: boolean;
      } | undefined;

      // Fallback only when the connected browser did not return a native AuxActor observation.
      if (!reply?.usedNativeObserve && (!reply?.fills || reply.fills.length === 0)) {
        const inspected = await deps.sendToTab(tabId, {type: 'smart-paste:inspect-fallback'}).catch(() => undefined) as {
          fields?: unknown[];
          url?: string;
          title?: string;
        } | undefined;
        if (inspected?.fields?.length) {
          reply = await deps.mutate('smartPaste.plan', {
            ...planInput,
            fallbackFields: inspected.fields,
            ...(inspected.url ? {pageUrl: inspected.url} : {}),
            ...(inspected.title ? {pageTitle: inspected.title} : {}),
          }) as {fills?: SmartPasteFillPayload[]; usedNativeObserve?: boolean} | undefined;
        }
      }

      const fills = reply?.fills ?? [];
      if (!fills.length) return {ok: true, applied: 0, usedNativeObserve: reply?.usedNativeObserve};

      const outcome = await deps.sendToTab(tabId, {
        type: 'smart-paste:apply',
        fills,
        ...(request.accent ? {accent: request.accent} : {}),
        strings: deps.strings(),
      }) as {ok?: boolean; applied?: number} | undefined;

      return {
        ok: outcome?.ok === true,
        applied: outcome?.applied ?? 0,
        usedNativeObserve: reply?.usedNativeObserve,
      };
    },
  };
}
