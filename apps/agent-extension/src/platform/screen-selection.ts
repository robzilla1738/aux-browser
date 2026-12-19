import type {Attachment} from '../chat/messages.ts';
import {textAsBase64} from '../chat/composer/attachments.ts';

import {screenEvidenceId, screenPairs} from '../../../shared/screen-selection.ts';
export {screenEvidenceId};

export function screenEvidence(files: readonly Attachment[]) {
  return [...screenPairs(files).values()];
}

type Bounds = {x: number; y: number; width: number; height: number};
type PageArea = Bounds & {tabId: number; url: string; documentId?: string; viewportWidth: number; viewportHeight: number};
export type ScreenSelection = {
  id: string;
  appName?: string;
  regions: (Bounds & {png?: string; text?: string; appName?: string; page?: PageArea;
    accessibility?: (Bounds & {role: string; text: string})[]})[];
};
export type ScreenApi = {
  onScreenSelectionChanged: {addListener(handler: () => void): void; removeListener(handler: () => void): void};
  captureScreen(options?: {compact: boolean}): Promise<ScreenSelection | undefined>;
  takeScreenSelection(): Promise<ScreenSelection | undefined>;
  finishScreenSelection(): Promise<void>;
};

export const screenApi = () => (globalThis as {chrome?: {auxMiniPopup?: Partial<ScreenApi>}}).chrome?.auxMiniPopup;

// Serialized by Chrome. Only read text under the selected, visible pixels. A container's
// textContent or an accessible name on an ancestor can include an adjacent conversation.
export function pageSelection(area: PageArea) {
  if (location.href !== area.url || !area.viewportWidth || !area.viewportHeight) return;
  const scaleX = innerWidth / area.viewportWidth, scaleY = innerHeight / area.viewportHeight;
  const left = area.x * scaleX, top = area.y * scaleY;
  const right = left + area.width * scaleX, bottom = top + area.height * scaleY;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  const items = [];
  const visible = new WeakMap<Element, boolean>();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const element = node.parentElement;
    if (!element || !node.nodeValue?.trim()) continue;
    range.selectNodeContents(node);
    const rects = Array.from(range.getClientRects());
    if (!rects.length || !rects.every(r => r.left >= left && r.right <= right && r.top >= top && r.bottom <= bottom)) continue;
    let isVisible = visible.get(element);
    if (isVisible === undefined) {
      isVisible = element.checkVisibility({opacityProperty: true, visibilityProperty: true});
      visible.set(element, isVisible);
    }
    if (!isVisible) continue;
    if (!rects.every(r => element.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)))) continue;
    const link = element.closest('a[href]');
    const bounds = range.getBoundingClientRect().toJSON();
    items.push({text: node.nodeValue, tag: element.localName, role: element.getAttribute('role'),
      href: link instanceof HTMLAnchorElement ? link.href : undefined, bounds});
  }
  return {items, viewport: {width: innerWidth, height: innerHeight}};
}

type PageBrowser = {scripting?: {executeScript(injection: object): Promise<{result?: ReturnType<typeof pageSelection>; documentId: string}[]>}};
async function readPage(page: PageArea, browser?: PageBrowser) {
  if (!browser?.scripting) return;
  const target = page.documentId ? {tabId: page.tabId, documentIds: [page.documentId]} : {tabId: page.tabId, frameIds: [0]};
  const [frame] = await browser.scripting.executeScript({target, world: 'ISOLATED', func: pageSelection, args: [page]});
  return frame?.result && {documentId: frame.documentId, ...frame.result};
}

// Keep native pixels intact. OCR and page text are evidence in a file, never part of the user's prompt.
export async function screenAttachments(selection: ScreenSelection, browser = (globalThis as {chrome?: PageBrowser}).chrome): Promise<Attachment[]> {
  const images: Attachment[] = [];
  const regions = await Promise.all(selection.regions.map(async ({png, ...details}, index) => {
    const image = png ? 'screen-' + (index + 1) + '.png' : undefined;
    if (png && image) images.push({id: crypto.randomUUID(), type: 'file', name: image, data: png, mimeType: 'image/png'});
    const document = details.page && await readPage(details.page, browser).catch(() => undefined);
    return {...details, image, document};
  }));
  const data = textAsBase64(JSON.stringify({application: selection.appName, regions}, null, 2));
  const id = images.length === 1 && regions.length === 1 ? screenEvidenceId(images[0]!.id) : crypto.randomUUID();
  return [...images, {id, type: 'file', name: 'screen-selection.json', mimeType: 'application/json', data}];
}
