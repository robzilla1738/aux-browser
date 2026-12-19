export const RETURN_SETTLE_MAX_MS = 60;

export function reconcileSelection(nextIds: readonly string[], selectedByUser: string | undefined, currentIndex: number): {selectedIndex: number; selectedByUser: string | undefined} {
  if (selectedByUser !== undefined) {
    const at = nextIds.indexOf(selectedByUser);
    if (at !== -1) return {selectedIndex: at, selectedByUser};
    return {selectedIndex: 0, selectedByUser: undefined};
  }
  return {selectedIndex: Math.min(currentIndex, Math.max(0, nextIds.length - 1)), selectedByUser};
}

export const canStage1DisplaceTop = (stage0Top: {lexicalTier: number; isAnswer?: boolean; opensAddress?: boolean} | undefined): boolean =>
  !!stage0Top && stage0Top.lexicalTier < 5 && !stage0Top.isAnswer && !stage0Top.opensAddress;

export function applyStage1Order<T extends {id: string}>(stage0: readonly T[], stage1: readonly T[], options: {selectedByUser?: string; stage0TopShielded: boolean}): T[] {
  const ordered = [...stage1];
  const top = stage0[0];
  if (!options.stage0TopShielded || !top) return ordered;
  const at = ordered.findIndex(item => item.id === top.id);
  if (at <= 0) return ordered;
  ordered.splice(at, 1);
  ordered.unshift(top);
  return ordered;
}

export function waitForStage1Settle<T>(inFlight: Promise<T> | undefined, maxMs = RETURN_SETTLE_MAX_MS): Promise<{settled: true; value: T} | {settled: false}> {
  if (!inFlight) return Promise.resolve({settled: false});
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve({settled: false}), maxMs);
    if (typeof timer.unref === 'function') timer.unref();
    inFlight.then(value => {
      clearTimeout(timer);
      resolve({settled: true, value});
    }, () => {
      clearTimeout(timer);
      resolve({settled: false});
    });
  });
}
