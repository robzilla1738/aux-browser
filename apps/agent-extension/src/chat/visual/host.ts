import type {AuxChrome} from '../../platform/chrome.ts';
import type {RawReader} from '../../platform/daemon.ts';
import type {VisualHost} from './context.ts';

export const browserVisualHost = (chrome: Pick<AuxChrome, 'tabs'>, daemon: RawReader): VisualHost => ({
  readFile: (chatId, path, limits, signal) => daemon.getRaw(`/sessions/${encodeURIComponent(chatId)}/files/content`, {path, ...limits}, signal),
  async openLink(url) {
    const [active] = await chrome.tabs.query({active: true, lastFocusedWindow: true});
    await chrome.tabs.create({url, active: true, ...(active?.id === undefined ? {} : {openerTabId: active.id, windowId: active.windowId, ...(active.index === undefined ? {} : {index: active.index + 1})})});
  },
});
