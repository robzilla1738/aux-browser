import {savedAccessFields} from '../chat/composer/access.ts';
import {hasNoModel, noModelPointer} from '../chat/composer/no-model.ts';
import {browserBindingOf} from '../platform/binding.ts';
import {auxAddress} from '../platform/pages.ts';
import type {CommitTools} from './commit.ts';
import type {CommandContext} from './context.ts';

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Aux's New Tab, by the address a tab reports for it. */
function isNewTab(url: string | undefined, extensionId: string): boolean {
  const page = URL.parse(url ?? '');
  return (page?.protocol === 'chrome:' && ['newtab', 'new-tab-page'].includes(page.host)) || (page?.protocol === 'chrome-extension:' && page.host === extensionId && page.pathname === '/newtab.html');
}

/** `requireSameOpening` throws once the bar was dismissed or opened again: no chat is made for a question taken back. */
export async function askAux(question: string, context: CommandContext, tools: CommitTools, requireSameOpening: () => Promise<void>): Promise<void> {
  const {chrome, text} = tools;
  const daemon = await tools.loadDaemon();
  const binding = await daemon.binding();
  const {accountId} = binding;
  // With no provider connected nothing can answer, so nothing is asked, as in every composer.
  if (hasNoModel((await daemon.query('models.listAvailable', {accountId}).catch(() => undefined)) as unknown[] | undefined)) throw new Error(noModelPointer());
  const [beside] = await chrome.tabs.query({active: true, windowId: context.windowId});
  const browserBinding = browserBindingOf(binding, context.incognito, beside, (await chrome.debugger?.getTargets().catch(() => [])) ?? []);
  const access = await savedAccessFields(chrome.storage.local);
  await requireSameOpening();
  const session = (await daemon.mutate('sessions.createAndPrompt', {
    accountId,
    trigger: {type: 'user', source: 'command-bar'},
    ...access,
    ...(context.incognito ? {incognito: true} : {}),
    ...(browserBinding ? {browserBinding} : {}),
    message: [{role: 'user', content: question.trim(), timestamp: tools.now()}],
  })) as {id?: unknown} | null;
  const sessionId = session?.id;
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) throw new Error(text('errorSessionUnavailable'));

  // The chat is made and its question sent, so it opens even if the bar was dismissed meanwhile: in place of a New Tab
  // the bar was opened over, else in a new tab beside the current one. Aux's pages never load in a private window, so
  // from one the chat opens in a regular window and the private tab stays as it was.
  const url = chrome.runtime.getURL(auxAddress(`/u/${accountId}/tasks/${sessionId}/`));
  if (context.incognito) await chrome.tabs.create({url});
  else if (beside?.id !== undefined && isNewTab(beside.url ?? beside.pendingUrl, chrome.runtime.id)) await chrome.tabs.update(beside.id, {url});
  else await chrome.tabs.create({url, windowId: context.windowId, ...(beside?.id === undefined ? {} : {openerTabId: beside.id}), ...(beside?.index === undefined ? {} : {index: beside.index + 1})});
}
