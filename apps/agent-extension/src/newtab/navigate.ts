import {t} from '../strings/t.ts';
declare const chrome: {tabs?: {getCurrent(): Promise<{id?: number} | undefined>; update(tabId: number, change: {url: string}): Promise<unknown>}} | undefined;

export async function navigate(url: string): Promise<void> {
  try {
    const tabs = typeof chrome === 'undefined' ? undefined : chrome?.tabs;
    const tab = await tabs?.getCurrent();
    if (!tabs || tab?.id === undefined) throw new Error(t('This page has no tab of its own.'));
    await tabs.update(tab.id, {url});
  } catch {
    location.href = url;
  }
}
