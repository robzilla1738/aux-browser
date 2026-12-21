// A debugger owned by DevTools or another agent must keep its emulation and overlay.
// This function runs on demand in an isolated world, without taking the debugger.
export function pickInDocument(): Promise<Record<string, unknown> | undefined> {
  return new Promise(resolve => {
    const world = globalThis as typeof globalThis & {auxEndPick?: () => void};
    if (world.auxEndPick) {
      world.auxEndPick();
      return resolve(undefined);
    }
    const overlay = document.createElement('div');
    overlay.popover = 'manual';
    overlay.style.cssText = 'all:initial;position:fixed;inset:auto;margin:0;pointer-events:none;box-sizing:border-box;outline:2px solid Highlight;background:color-mix(in srgb,Highlight 12%,transparent);border-radius:3px';
    document.documentElement.append(overlay);
    overlay.showPopover();
    const controller = new AbortController();
    const options = {capture: true, signal: controller.signal};
    function finish(result?: Record<string, unknown>) {
      delete world.auxEndPick;
      controller.abort();
      overlay.remove();
      // The native view read must see pixels from after the highlight was removed.
      if (result && !document.hidden) requestAnimationFrame(() => requestAnimationFrame(() => resolve(result)));
      else resolve(result);
    }
    world.auxEndPick = finish;
    function point(event: MouseEvent) {
      return event.composedPath().find((item): item is Element => item instanceof Element);
    }
    window.addEventListener('pointermove', event => {
      if (!event.isTrusted) return;
      const rect = point(event)?.getBoundingClientRect();
      if (rect) Object.assign(overlay.style, {left: rect.x+'px', top: rect.y+'px', width: rect.width+'px', height: rect.height+'px'});
    }, options);
    window.addEventListener('keydown', event => {
      if (event.isTrusted && event.key === 'Escape') {
        event.stopImmediatePropagation();
        event.preventDefault();
        finish();
      }
    }, options);
    window.addEventListener('pagehide', () => finish(), options);
    const consume = (event: MouseEvent) => {
      if (!event.isTrusted || event.button !== 0) return;
      event.stopImmediatePropagation();
      event.preventDefault();
    };
    window.addEventListener('pointerdown', consume, options);
    window.addEventListener('pointerup', consume, options);
    window.addEventListener('click', event => {
      if (!event.isTrusted || event.button !== 0) return;
      consume(event);
      const element = point(event);
      if (!element) return finish();
      const rect = element.getBoundingClientRect().toJSON();
      const selector = [];
      for (let node: Element | null = element; node; node = node.parentElement) {
        if (node.id) {selector.unshift('#' + CSS.escape(node.id)); break;}
        selector.unshift(CSS.escape(node.localName) + ':nth-child(' + (Array.from(node.parentNode!.children).indexOf(node) + 1) + ')');
      }
      const css = getComputedStyle(element);
      const styles = Object.fromEntries(Array.from(css, key => [key, css.getPropertyValue(key)]));
      finish({label: element.localName, selector: selector.join(' > '), text: element.textContent, role: element.getAttribute('role'),
        name: element.getAttribute('aria-label'), styles, rect, viewport: {width: innerWidth, height: innerHeight}, url: location.href});
    }, options);
  });
}

Object.assign(globalThis, {auxDeveloperPick: pickInDocument});
 