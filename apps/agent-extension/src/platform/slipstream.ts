/** The Mac owns this preference across Spaces. Older Mini pages and the preview use page storage. */
export const LEGACY_SLIPSTREAM_KEY = 'aux.slipstream.enabled.v1';
export const DEFAULT_SLIPSTREAM_SHORTCUT = 'Ctrl+Shift+S';

type Signal = {
  addListener(listener: () => void): void;
  removeListener(listener: () => void): void;
};
export type SlipstreamPreferences = {
  getSlipstreamEnabled(): Promise<boolean>;
  setSlipstreamEnabled(enabled: boolean): Promise<void>;
  getSlipstreamShortcut(): Promise<string>;
  setSlipstreamShortcut(chord: string): Promise<void>;
  onSlipstreamChanged?: Signal;
};
export type SlipstreamRequests = {
  takeSlipstreamRequest(): Promise<boolean>;
  onSlipstreamRequested: Signal;
};

export function listenForSlipstreamChanges(api: SlipstreamPreferences, refresh: () => void) {
  api.onSlipstreamChanged?.addListener(refresh);
  // A hidden Mini may have last been active in a different Space.
  window.addEventListener('focus', refresh);
  return () => {
    api.onSlipstreamChanged?.removeListener(refresh);
    window.removeEventListener('focus', refresh);
  };
}
