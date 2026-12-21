// Runs at document start in the isolated world. Keep only the actual menu
// target, never a coordinate that could point to something else after reflow.
export type TargetWorld = typeof globalThis & {auxMenuTarget?: WeakRef<Element>};
window.addEventListener('contextmenu', event => {
  if (!event.isTrusted) return;
  const world = globalThis as TargetWorld;
  const [node] = event.composedPath();
  world.auxMenuTarget = node instanceof Element ? new WeakRef(node) : undefined;
}, {capture: true, passive: true});
