export function channelTimers() {
  const pending = new Map<NodeJS.Timeout, {due: number; run(): void}>();
  const clear = (timer: NodeJS.Timeout | undefined) => {
    clearTimeout(timer);
    if (timer) pending.delete(timer);
  };
  return {
    set(run: () => void, ms: number) {
      const timer = setTimeout(() => {
        pending.delete(timer);
        run();
      }, ms);
      pending.set(timer, {due: performance.now() + ms, run});
      return timer;
    },
    clear,
    elapse(ms: number) {
      const by = performance.now() + ms;
      for (const [timer, {due, run}] of [...pending].sort(([, a], [, b]) => a.due - b.due)) {
        if (due > by) break;
        clear(timer);
        run();
      }
    },
  };
}
export type ChannelTimers = ReturnType<typeof channelTimers>;
