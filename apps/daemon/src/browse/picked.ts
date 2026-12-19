
export interface Pick {id: string; targetId: string; frameId?: string; loaderId?: string; backendNodeId: number; url?: string; label?: string; selector?: string; role?: string;
  name?: string; text?: string; comment?: string}
export interface PickedPage {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  adopt(backendNodeId: number, options?: {frameId?: string}): Promise<object>;
}

export const noPick = (id: string) => new Error(`No picked element "${id}". Ask the user to pick it again.`);
export const stalePick = (id: string) => new Error(`Ref ${id} is not on the page any more. Take a fresh snapshot.`);

/** The REPL's `picked`: `read(id)` asks the worker for the pick, `attach(targetId)` gives its tab as a page of the task. */
export function createPicked({read, attach}: {read(id: string): Promise<Pick | null | undefined>; attach(targetId: string): Promise<PickedPage>}) {
  return async (id: unknown) => {
    const key = String(id ?? '');
    const pick = key ? await read(key) : undefined;
    if (!pick || typeof pick.backendNodeId !== 'number' || !pick.targetId) throw noPick(key);
    const page = await attach(pick.targetId);
    // The document the pick was made in: a page that has navigated since gives the stale-ref error, as a snapshot ref does.
    if (pick.loaderId) {
      const {frameTree} = await page.send('Page.getFrameTree') as {frameTree: {frame: {id: string; loaderId?: string}}};
      if (frameTree.frame.loaderId && frameTree.frame.loaderId !== pick.loaderId) throw stalePick(key);
    }
    const locator = await page.adopt(pick.backendNodeId, pick.frameId ? {frameId: pick.frameId} : {}).catch((error: Error) => {
      throw /main frame/.test(error.message) ? error : stalePick(key);
    });
    const {url, label, selector, role, name, text, comment} = pick;
    return Object.assign(locator, {pick: Object.fromEntries(Object.entries({id: pick.id, url, label, selector, role, name, text, comment}).filter(([, value]) => value !== undefined)), page});
  };
}
