import type {Sender, Tab} from './chrome.ts';
import type {Slot} from './state.ts';

export const PICKER_KEY = 'aux.picker.v1';
export const KEEP = 16;

type Owner = {accountId: string; sessionId: string};
export type Pick = {id: string; owner?: Owner | null; claimedBy?: string; comment?: string; cropPng?: string} & Record<string, unknown>;
/** The stored value: `{picks}`, the newest sixteen. */
export type Picks = {picks: Pick[]};
type Request = Record<string, unknown> & {owner?: Partial<Owner>};

export type PicksDeps = {
  store: Slot<Picks>;
  picker: {start(tabId: number, options: {owner: Owner | null}): Promise<void>; stop(tabId: number): void};
  tab(tabId: number): Promise<Tab | undefined>;
  tabsIn(windowId: number): Promise<Tab[]>;
};

const originOf = (url: unknown) => (typeof url === 'string' ? URL.parse(url)?.origin : undefined);

export function createPicks({store, picker, tab, tabsIn}: PicksDeps) {
  const read = async () => (await store.read()).picks;
  /** One change at a time (the slot queues them), so the first chat to claim a pick has it. */
  async function change<Result>(apply: (picks: Pick[]) => {result: Result; next?: Pick[]}): Promise<Result> {
    let result!: Result;
    await store.update(stored => {
      const applied = apply(stored.picks);
      result = applied.result;
      return applied.next ? {picks: applied.next.slice(-KEEP)} : stored;
    });
    return result;
  }

  /** The chat a pick goes to: named by the page that asked, or read from the chat tab's address. */
  async function ownerOf(request: Request, sender: Sender): Promise<Owner | null> {
    const {owner} = request;
    if (owner && typeof owner.accountId === 'string' && typeof owner.sessionId === 'string' && owner.sessionId.length <= 128) return {accountId: owner.accountId.slice(0, 64), sessionId: owner.sessionId};
    const chat = Number.isInteger(request.chatTabId) ? await tab(request.chatTabId as number) : sender.tab;
    const found = /#\/u\/([^/]+)\/tasks\/([\w-]{1,128})/.exec(chat?.url ?? '');
    return found ? {accountId: found[1]!, sessionId: found[2]!} : null;
  }

  /** The tab to pick in: the one named, or the page with that origin in the asking page's window. */
  async function tabOf(request: Request, sender: Sender): Promise<number> {
    if (Number.isInteger(request.tabId)) return request.tabId as number;
    const origin = originOf(request.url);
    const windowId = sender.tab?.windowId;
    if (!origin || windowId === undefined) throw new Error('Name the tab to pick in.');
    const found = (await tabsIn(windowId)).find(candidate => originOf(candidate.url ?? candidate.pendingUrl) === origin);
    if (found?.id === undefined) throw new Error('That page isn’t open beside the chat.');
    return found.id;
  }

  return {
    ownerOf,
    /** The picker's `save`: a pick made, newest last. */
    save: (pick: Pick) => change(picks => ({result: undefined, next: [...picks.filter(item => item.id !== pick.id), pick]})),
    /** `{type: "aux-picker", op, …}` from an extension page, and the browser's own request. */
    async request(request: Request, sender: Sender): Promise<unknown> {
      const {op} = request;
      if (op === 'start') return (await picker.start(await tabOf(request, sender), {owner: await ownerOf(request, sender)}), {ok: true});
      if (op === 'stop') return (picker.stop(await tabOf(request, sender)), {ok: true});
      const owner = await ownerOf(request, sender);
      const id = String(request.id ?? '');
      if (op === 'list') return {ok: true, picks: (await read()).filter(pick => (pick.claimedBy ? pick.claimedBy === owner?.sessionId : !pick.owner || pick.owner.sessionId === owner?.sessionId))};
      if (op === 'release') return change(picks => ({result: {ok: true}, next: picks.filter(item => item.id !== id || (!!item.claimedBy && item.claimedBy !== owner?.sessionId))}));
      if (op === 'claim') {
        if (!owner) throw new Error('Only a chat can take a pick.');
        return change<{ok: boolean; pick?: Pick}>(picks => {
          const pick = picks.find(item => item.id === id);
          if (!pick || (pick.claimedBy && pick.claimedBy !== owner.sessionId)) return {result: {ok: false}};
          const claimed = {...pick, claimedBy: owner.sessionId, owner: pick.owner ?? owner};
          return {result: {ok: true, pick: claimed}, next: picks.map(item => (item.id === id ? claimed : item))};
        });
      }
      if (op === 'comment') {
        const comment = String(request.comment ?? '').slice(0, 4000);
        return change(picks => (picks.some(item => item.id === id) ? {result: {ok: true}, next: picks.map(item => (item.id === id ? {...item, comment} : item))} : {result: {ok: false}}));
      }
      throw new Error('Unknown picker request.');
    },
    /** `Aux.readPick`: the pick for the agent's `picked(id)`, without its crop unless asked. */
    async readPick(params: {id?: unknown; withCrop?: unknown}): Promise<{pick: Pick | null}> {
      const pick = (await read()).find(item => item.id === String(params.id ?? ''));
      if (!pick) return {pick: null};
      const {cropPng: _, ...rest} = pick;
      return {pick: params.withCrop === true ? pick : (rest as Pick)};
    },
  };
}
