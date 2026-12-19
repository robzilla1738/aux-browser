import {auxAddress} from '../platform/pages.ts';
import type {AuxChrome} from '../platform/chrome.ts';
import {readChatSpace, type ChatTarget} from '../platform/chat-space.ts';
import {documentChatSpace} from '../platform/document-space.ts';
import {deskScope, deskForSession, putDraft, readDraft, type DeskDraft} from './context.ts';
import {uuid} from './document.ts';
import {setContext} from './storage.ts';

declare const chrome: AuxChrome;
type Pane = {id: number; key: string; url: string; title: string};
type Target = {tabId?: number; type: string; id: string};

async function deskDaemon(target?: ChatTarget) {
  const {createDaemon} = await import('../platform/daemon.ts');
  const daemon = createDaemon(chrome);
  return target && daemon.forTarget ? daemon.forTarget(target) : daemon;
}

async function deskAccount(target?: ChatTarget): Promise<number> {
  const profile = await chrome.auxAccount.getProfileContext();
  if (typeof profile?.boundAccountId === 'number') return profile.boundAccountId;
  const daemon = await deskDaemon(target);
  return (await daemon.binding()).accountId;
}

export type DeskBinding = {target?: ChatTarget; accountId: number; scope: string; spaceId: string};

export async function deskBinding(target?: ChatTarget): Promise<DeskBinding> {
  const owner = target ? readChatSpace(chrome, target) : documentChatSpace(chrome);
  const [accountId, space] = await Promise.all([deskAccount(target), owner]);
  if (!space) throw new Error('Aux could not identify this Space.');
  return {target, accountId, spaceId: space.spaceId, scope: deskScope(accountId, space.spaceId, space.homeSpaceId)};
}

export function paneContext(panes: Pane[], targets: Target[], noteURL: string) {
  const notes: string[] = [];
  const tabs: DeskDraft['tabs'] = [];
  for (const pane of panes) {
    if (pane.url.startsWith(noteURL)) {
      const id = pane.url.slice(noteURL.length);
      if (uuid(id)) notes.push(id);
      continue;
    }
    const address = URL.parse(pane.url);
    if (!address || !['https:', 'http:'].includes(address.protocol)) continue;
    // Never copy HTTP userinfo into a title, attachment or prompt.
    const credentials = address.username || address.password;
    address.username = address.password = '';
    const url = credentials ? address.href : pane.url;
    const target = targets.find(target => target.tabId === pane.id && target.type === 'page');
    // Use the composer's regular readyTabs path to mint a fresh document
    // capability at send, exactly like a tab picked with @.
    const targetId = target?.id;
    // Chromium assigns a new tab id and debugger target after a restart.
    // Only the native page key identifies the same attachment in a saved draft.
    tabs.push({id: `desk-tab:${pane.key}`, type: 'tab', name: credentials ? url : pane.title || url, url,
      ...(targetId ? {targetId} : {unreachable: true})});
  }
  return {tabs, notes};
}

async function capture(panes: Pane[]) {
  const targets = await chrome.debugger?.getTargets().catch(() => []) ?? [];
  return paneContext(panes, targets, chrome.runtime.getURL('aux-desk.html#note:'));
}

export async function openMeetingBrain(windowId: number, openerTabId: number, expectedSpace: string) {
  const {accountId: account, spaceId} = await deskBinding({windowId});
  if (spaceId !== expectedSpace) throw new Error('The active Space changed. Reopen the menu.');
  const url = chrome.runtime.getURL(auxAddress(`/u/${account}/audio-brain`));
  await chrome.tabs.create({windowId, openerTabId, url, active: true});
}

export async function chatURL(panes: Pane[], mode: 'chat' | 'agent' | 'routine', windowId: number, expectedSpace: string): Promise<string> {
  const {accountId: account, scope, spaceId} = await deskBinding({windowId});
  if (spaceId !== expectedSpace) throw new Error('The active Space changed. Reopen the menu.');
  if (mode === 'routine') return chrome.runtime.getURL(auxAddress(`/u/${account}/routines`));
  const id = crypto.randomUUID();
  const {notes, tabs} = await capture(panes);
  await setContext(scope, id, notes);
  putDraft(scope, {id, mode, tabs});
  return chrome.runtime.getURL(auxAddress(`/u/${account}/tasks/new?desk=${id}`));
}

// Each workspace can refresh independently. Reserve the drafts before the
// first await, so a slow profile or target read cannot undo a newer change.
const pending = new Map<string, symbol>();
async function openTurn({accountId, target, spaceId}: DeskBinding, sessionId: string) {
  try {
    const daemon = await deskDaemon(target);
    if ((await daemon.binding()).chatSpace?.spaceId !== spaceId) return;
    const runs = await daemon.query('sessions.listRuns', {accountId, sessionId}) as {turnId?: string; finishedAt?: string}[];
    const latest = runs.at(-1);
    return latest?.finishedAt ? undefined : latest?.turnId;
  } catch { return undefined; }
}

export async function syncPanes(panes: Pane[], binding: DeskBinding, {closed = false} = {}): Promise<void> {
  const {accountId, scope} = binding;
  const token = Symbol();
  const base = chrome.runtime.getURL('aux-app.html#/u/');
  const drafts = new Map<string, DeskDraft>();
  for (const pane of panes) {
    if (!pane.url.startsWith(base)) continue;
    const [, account, session, query] = /^(\d+)\/tasks\/([^/?]+)\/?(?:\?(.*))?$/.exec(pane.url.slice(base.length)) ?? [];
    if (!session || account !== String(accountId)) continue;
    const draft = session === 'new' ? readDraft(scope, new URLSearchParams(query).get('desk')) : deskForSession(scope, session);
    if (!draft || (session === 'new' && draft.session)) continue;
    drafts.set(scope + '.' + draft.id, draft);
    pending.set(scope + '.' + draft.id, token);
  }
  if (!drafts.size) return;
  try {
    const {notes, tabs} = closed ? {notes: [], tabs: []} : await capture(panes);
    await Promise.all([...drafts].map(async ([key, draft]) => {
      if (pending.get(key) !== token) return;
      const turn = closed && draft.session ? await openTurn(binding, draft.session) : undefined;
      if (pending.get(key) !== token) return;
      await setContext(scope, draft.id, notes, draft.session, turn);
      if (pending.get(key) !== token) return;
      const current = readDraft(scope, draft.id);
      if (current) putDraft(scope, {...current, tabs});
    }));
  } finally {
    for (const id of drafts.keys()) if (pending.get(id) === token) pending.delete(id);
  }
}
