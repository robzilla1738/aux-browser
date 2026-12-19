import type {SlipstreamRequests} from '../platform/slipstream.ts';

export type SlipstreamStartOptions = {background?: boolean};

export type SlipstreamLaunch<Mod, Binding, Context, Targets, Anchor> = {
  loadRuntime(): Promise<Mod>;
  binding(): Promise<Binding>;
  commandContext(): Promise<Context>;
  targets(): Promise<Targets>;
  resolveAnchor(binding: Binding, context: Context, targets: Targets): Anchor | Promise<Anchor>;
  createSession(mod: Mod, binding: Binding, anchor: Anchor): Promise<{id: string}>;
  startLive(sessionId: string): Promise<unknown>;
  attachSession(mod: Mod, sessionId: string): void;
  defer?(task: () => void): void;
};

/** The icon, Mini command and global shortcut can arrive together while the helper starts. */
export function onceWhileStarting<Args extends unknown[]>(start: (...args: Args) => Promise<void>) {
  let pending: Promise<void> | undefined;
  return (...args: Args) => pending ??= start(...args).finally(() => {pending = undefined;});
}

/** Starts Slipstream with parallel preflight IPCs. Background launches (hidden Mini) resolve once
 * the native panel starts and attach the session to Mini asynchronously afterward. */
export async function startSlipstreamSession<Mod, Binding, Context, Targets, Anchor>(
  host: SlipstreamLaunch<Mod, Binding, Context, Targets, Anchor>,
  options?: SlipstreamStartOptions,
): Promise<void> {
  const [mod, binding, context, targets] = await Promise.all([
    host.loadRuntime(),
    host.binding(),
    host.commandContext(),
    host.targets(),
  ]);
  const anchor = await host.resolveAnchor(binding, context, targets);
  const session = await host.createSession(mod, binding, anchor);
  await host.startLive(session.id);
  if (options?.background) {
    const defer = host.defer ?? (task => { setTimeout(task, 0); });
    defer(() => host.attachSession(mod, session.id));
    return;
  }
  host.attachSession(mod, session.id);
}

/** Subscribe before draining the cold launch. Only the native popup can claim a pending hotkey press.
 * A wake-up by itself never starts a session. Keep a hidden popup hidden and the user's app in front. */
export function listenForSlipstreamRequests(api: SlipstreamRequests, host: {
  start(options?: SlipstreamStartOptions): Promise<void>;
  visible(): boolean;
  dismiss(): Promise<void>;
  failed(error: unknown): void;
}) {
  let active = true;
  let starting = false;
  async function take() {
    try {
      if (!await api.takeSlipstreamRequest() || !active || starting) return;
      const wasVisible = host.visible();
      starting = true;
      try {
        await host.start({background: !wasVisible});
        if (active && wasVisible && host.visible()) await host.dismiss();
      } finally {
        starting = false;
      }
    } catch (error) {
      if (active) host.failed(error);
    }
  }
  api.onSlipstreamRequested.addListener(take);
  void take();
  return () => {
    active = false;
    api.onSlipstreamRequested.removeListener(take);
  };
}
