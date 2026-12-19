
export interface FrameRecord {
  id: string;
  parentId: string | undefined;
  url: string;
  name: string;
  loaderId?: string | undefined;
  urlFragment?: string | undefined;
  /** The session its commands go to; undefined while it moves to another process (a `swap`), until its target attaches. */
  session: string | undefined;
  /** Its isolated world's execution context, in its session. */
  world: number | undefined;
  detached: boolean;
}
type FrameInfo = {id: string; parentId?: string; url?: string; name?: string; loaderId?: string; urlFragment?: string};
type TreeNode = {frame: FrameInfo; childFrames?: TreeNode[]};

const PASSWORD_MANAGERS: Readonly<Record<string, string>> = {
  aeblfdkhhhdcdjpifhhbdiojplfjncoa: '1Password', nngceckbapebfimnlniiiahkandclblb: 'Bitwarden', fdjamakpfbbddfjaooikfcpapjohcfmg: 'Dashlane',
  hdokiejnpimakedhajhdlcegeplioahd: 'LastPass', eiaeiblijfjekdanodkjadfinkhbfgcd: 'NordPass', ghmbeldphafepmbegfdlkpapadhbakde: 'Proton Pass',
  nbpghnminpifekjbgjefioajhiilbfla: 'Protected password-manager page',
};
/** Whether a frame address belongs to a browser extension (`chrome-extension://`). */
export function isExtensionUrl(address: string | null | undefined): boolean {
  return typeof address === 'string' && /^chrome-extension:\/\//i.test(address);
}
/** The password manager a frame's address (or its iframe's `src`) belongs to, if any. */
export function passwordManagerLabel(...addresses: (string | null | undefined)[]): string | undefined {
  for (const address of addresses) {
    const id = /^chrome-extension:\/\/([a-p]{32})\//.exec(address ?? '')?.[1];
    if (id && PASSWORD_MANAGERS[id]) return PASSWORD_MANAGERS[id];
  }
  return undefined;
}
/** Label for an injected extension child frame: the known password manager name, or `"browser extension"` for any other
 * `chrome-extension://` frame. */
export function extensionFrameLabel(...addresses: (string | null | undefined)[]): string | undefined {
  return passwordManagerLabel(...addresses) ?? (addresses.some(isExtensionUrl) ? 'browser extension' : undefined);
}

export class FrameTree {
  readonly #frames = new Map<string, FrameRecord>();
  readonly #sessions = new Set<string>();
  #children: Map<string, FrameRecord[]> | undefined;
  /** Child sessions still being set up (Page.enable, their own frame tree): a command to their frames waits for it. */
  readonly #ready = new Map<string, Promise<unknown>>();
  readonly #locating = new Map<string, Set<Promise<unknown>>>();
  mainId = '';
  root = '';

  /** A newly attached page: only its own session, and no frames until its tree is loaded. */
  reset(root: string) {
    this.#frames.clear();
    this.#sessions.clear();
    this.#ready.clear();
    this.#locating.clear();
    this.#children = undefined;
    this.root = root;
    this.#sessions.add(root);
  }
  hasSession(session: string | undefined) {
    return !!session && this.#sessions.has(session);
  }
  get(id: string) {
    return this.#frames.get(id);
  }
  #childrenByParent() {
    if (this.#children) return this.#children;
    const children = new Map<string, FrameRecord[]>();
    for (const frame of this.#frames.values()) {
      if (frame.detached || frame.parentId === undefined) continue;
      const siblings = children.get(frame.parentId) ?? [];
      siblings.push(frame);
      children.set(frame.parentId, siblings);
    }
    return this.#children = children;
  }
  async childrenOf(id: string): Promise<readonly FrameRecord[]> {
    const session = this.#frames.get(id)?.session;
    const locating = session && this.#locating.get(session);
    if (locating) await Promise.all(locating);
    return this.#childrenByParent().get(id) ?? [];
  }
  all(): FrameRecord[] {
    const children = this.#childrenByParent();
    const main = this.#frames.get(this.mainId), out: FrameRecord[] = main && !main.detached ? [main] : [];
    const seen = new Set<string>(out.map(frame => frame.id));
    for (let at = 0; at < out.length; at++) {
      for (const child of children.get(out[at]!.id) ?? []) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        out.push(child);
      }
    }
    return out;
  }
  #put(id: string, fields: Partial<FrameRecord>) {
    const known = this.#frames.get(id);
    const frame: FrameRecord = known ?? {id, parentId: undefined, url: '', name: '', session: undefined, world: undefined, detached: false};
    const previousParent = frame.parentId;
    Object.assign(frame, fields, {detached: false});
    this.#frames.set(id, frame);
    if (frame.parentId !== previousParent) this.#children = undefined;
    return frame;
  }
  /** A `Page.getFrameTree` answer on `session`: every frame in it is that session's. */
  load(session: string, tree: TreeNode) {
    const stack: {node: TreeNode; parentId: string | undefined}[] = [{node: tree, parentId: undefined}];
    while (stack.length) {
      const {node, parentId} = stack.pop()!;
      const known = this.#frames.get(node.frame.id);
      this.#put(node.frame.id, {parentId: node.frame.parentId ?? parentId ?? known?.parentId, url: node.frame.url ?? known?.url ?? '', name: node.frame.name ?? known?.name ?? '',
        loaderId: node.frame.loaderId, urlFragment: node.frame.urlFragment, session, ...known?.session !== session ? {world: undefined} : {}});
      const kids = node.childFrames ?? [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push({node: kids[i]!, parentId: node.frame.id});
    }
    if (session === this.root) this.mainId = tree.frame.id;
  }
  /** One of the browser's frame events on `session`; answers whether it was one. */
  event(session: string, method: string, params: Record<string, unknown>): boolean {
    if (method === 'Page.frameAttached') {
      const id = String(params.frameId), known = this.#frames.get(id);
      // A frame whose own target attached first keeps that session.
      this.#put(id, {parentId: String(params.parentFrameId), ...known?.session && known.session !== session ? {} : {session, world: undefined}});
    } else if (method === 'Page.frameNavigated') {
      const frame = params.frame as FrameInfo;
      // The page's own document changed: its old frames went with it (new ones attach as the document loads).
      if (!frame.parentId && session === this.root) for (const other of [...this.#frames.keys()]) if (other !== frame.id) this.#remove(other);
      const known = this.#frames.get(frame.id);
      this.#put(frame.id, {parentId: frame.parentId ?? known?.parentId, url: frame.url ?? '', name: frame.name ?? '', loaderId: frame.loaderId, urlFragment: frame.urlFragment, session, world: undefined});
    } else if (method === 'Page.navigatedWithinDocument') {
      const frame = this.get(String(params.frameId));
      if (frame?.session === session && typeof params.url === 'string') {
        const hash = params.url.indexOf('#');
        frame.url = hash === -1 ? params.url : params.url.slice(0, hash);
        frame.urlFragment = hash === -1 ? undefined : params.url.slice(hash);
      }
      return false; // The page also tracks same-document navigation for its own URL and settling.
    } else if (method === 'Page.frameDetached') {
      const frame = this.#frames.get(String(params.frameId));
      if (!frame) return true;
      // A swap moves the frame to another process: its target attaches next, with a session of its own.
      if (params.reason === 'swap') Object.assign(frame, {session: undefined, world: undefined});
      else this.#remove(frame.id);
    } else if (method === 'Runtime.executionContextsCleared') {
      for (const frame of this.#frames.values()) if (frame.session === session) frame.world = undefined;
    } else return false;
    return true;
  }
  #remove(rootId: string) {
    const queue = [rootId];
    while (queue.length) {
      const id = queue.pop()!;
      const frame = this.#frames.get(id);
      if (!frame) continue;
      frame.detached = true;
      this.#frames.delete(id);
      this.#children = undefined;
      for (const child of this.#frames.values()) if (child.parentId === id) queue.push(child.id);
    }
  }
  /** The browser attached a frame's target (`Target.attachedToTarget`, an `iframe`): its frames are on `session` once `setUp` ends. */
  attachChild(parentSession: string, session: string, frameId: string, url: string, setUp: () => Promise<unknown>) {
    this.#sessions.add(session);
    const frame = this.#put(frameId, {session, world: undefined, ...url ? {url} : {}});
    const ready = setUp().catch(() => undefined);
    this.#ready.set(session, ready);
    // The target can attach before Page reports its parent frame. The child session's tree supplies that link.
    if (frame.parentId === undefined) {
      const locating = this.#locating.get(parentSession) ?? new Set<Promise<unknown>>();
      locating.add(ready);
      this.#locating.set(parentSession, locating);
      void ready.then(() => {
        locating.delete(ready);
        if (!locating.size && this.#locating.get(parentSession) === locating) this.#locating.delete(parentSession);
      });
    }
    return ready;
  }
  /** The child session went away: its frames are gone unless another session took them over. */
  detachChild(session: string) {
    this.#sessions.delete(session);
    this.#ready.delete(session);
    this.#locating.delete(session);
    for (const frame of [...this.#frames.values()]) if (frame.session === session) this.#remove(frame.id);
  }
  /** The child sessions (frames in other processes), for reading their frame trees again. */
  childSessions() {
    return [...this.#sessions].filter(session => session !== this.root);
  }
  /** Until the frame's session is known and set up, at most `ms`. */
  async settled(frame: FrameRecord, ms = 2000) {
    const until = Date.now() + ms;
    while (frame.session === undefined && !frame.detached && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 50));
    if (frame.session) await this.#ready.get(frame.session);
  }
}
