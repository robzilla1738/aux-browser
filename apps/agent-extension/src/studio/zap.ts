import {t} from '../strings/t.ts';
import type {HideWorld} from './apply-hides.ts';
import type {TargetWorld} from './context-target.ts';
import {selectors} from './selectors.ts';
import {zapNotice} from './zap-notice.ts';

type Reply = {ok?: boolean; zap?: string; paused?: boolean; temporary?: boolean; duplicate?: boolean};
declare const chrome: {runtime: {sendMessage(message: object): Promise<Reply | undefined>}};

async function zap() {
  const world = globalThis as TargetWorld & HideWorld;
  const node = world.auxMenuTarget?.deref();
  delete world.auxMenuTarget;
  if (!node?.isConnected || node.ownerDocument !== document) {
    return zapNotice(t('The page changed. Right-click the element again.'));
  }
  // Resolve each open shadow boundary independently. A selector cannot
  // cross one, and hiding the outer host could remove an entire app.
  const chain: string[] = [];
  let element = node;
  while (true) {
    const root = element.getRootNode();
    if (root === document && (element === document.body || !document.body?.contains(element))) {
      return zapNotice(t('Right-click an element inside the page.'));
    }
    if (!(root instanceof Document || root instanceof ShadowRoot)) return;
    const {unique, matches} = selectors(undefined, root);
    const part = unique(element);
    const found = matches(part);
    if (found.length !== 1 || found[0] !== element) return zapNotice(t('Couldn’t isolate that element.'));
    chain.unshift(part);
    if (!(root instanceof ShadowRoot)) break;
    element = root.host;
  }
  const selector = chain.pop()!;
  const hosts = chain.length ? chain : undefined;
  const label = selectors().label(node);
  const type = 'studio:zap';
  const path = location.pathname;
  const reply = await chrome.runtime.sendMessage({type, selector, hosts, label, path});
  if (reply?.paused || reply?.temporary) {
    // Leave paused styles and scripts paused, and a private window's page
    // unrecorded. The temporary sheet disappears
    // with this document and can be removed without touching the site's CSS.
    if (!world.auxStudioHides || location.pathname !== path || !node.isConnected) {
      return zapNotice(t('The page changed. Right-click the element again.'));
    }
    const restore = world.auxStudioHides({selector, hosts, label, count: 1, path});
    return zapNotice(reply.paused ? t('Hidden until reload · Studio paused') : t('Hidden until reload'), async () => restore());
  }
  if (reply?.duplicate) return zapNotice(t('Already hidden in Site Studio'));
  if (!reply?.ok || !reply.zap) throw new Error('Zap failed');
  zapNotice(t('Element hidden'), async () => {
    const result = await chrome.runtime.sendMessage({type, undo: reply.zap});
    if (!result?.ok) throw new Error('Undo failed');
  });
}
void zap().catch(() => zapNotice(t('Couldn’t hide that element. Try again.')));
