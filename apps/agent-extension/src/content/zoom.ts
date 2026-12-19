import {defineFeature} from './registry.ts';
import {uiDirection} from '../strings/dir.ts';

/** How long the badge stays after the last change. */
export const HIDE_AFTER_MS = 5_000;
/** The badge is drawn at 0.8 of its measurements, divided by the zoom so it is the same on screen at every zoom. */
const SCALE = 0.8;
const CORNER_PX = 16;

const STYLE = `
:host{all:initial;color-scheme:dark}
#indicator{box-sizing:border-box;min-width:74px;padding:12px 16px;border-radius:14px;text-align:center;direction:ltr;unicode-bidi:isolate;transform-origin:top right;
font:650 16px/1 system-ui,-apple-system,sans-serif;font-variant-numeric:tabular-nums;
background:var(--popover,rgb(20 20 20/.9));
border:1px solid var(--border,rgb(255 255 255/.16));
color:var(--popover-foreground,#fff);
box-shadow:0 12px 32px rgb(0 0 0/.28),inset 0 1px 0 rgb(255 255 255/.12);
opacity:0;transition:opacity 140ms ease}
#indicator[data-rtl]{transform-origin:top left}
#indicator[data-shown]{opacity:1}`;

export const percentage = (zoomFactor: number) => `${Math.round(zoomFactor * 100)}%`;

defineFeature('zoom', () => {
  let root: HTMLElement | undefined;
  let indicator: HTMLElement | undefined;
  let hiding: ReturnType<typeof setTimeout> | undefined;

  return {
    show(zoomFactor: number) {
      if (!(zoomFactor > 0)) return;
      if (!root || !indicator) {
        root = document.createElement('div');
        root.id = 'aux-current-zoom-indicator-root';
        root.style.cssText = 'all:initial;position:fixed;z-index:2147483647;pointer-events:none';
        const style = document.createElement('style');
        style.textContent = STYLE;
        indicator = document.createElement('div');
        indicator.id = 'indicator';
        indicator.setAttribute('role', 'status');
        indicator.setAttribute('aria-live', 'polite');
        root.attachShadow({mode: 'open'}).append(style, indicator);
      }
      if (!root.isConnected) document.body.append(root);
      // Distances and scale are divided by the zoom, so the badge is the same on screen at every zoom.
      const rtl = uiDirection() === 'rtl';
      const inset = `${CORNER_PX / zoomFactor}px`;
      root.style.top = inset;
      root.style.left = rtl ? inset : '';
      root.style.right = rtl ? '' : inset;
      indicator.toggleAttribute('data-rtl', rtl);
      indicator.style.transform = `scale(${SCALE / zoomFactor})`;
      indicator.textContent = percentage(zoomFactor);
      indicator.toggleAttribute('data-shown', true);
      clearTimeout(hiding);
      hiding = setTimeout(() => indicator?.toggleAttribute('data-shown', false), HIDE_AFTER_MS);
    },
    dispose() {
      clearTimeout(hiding);
      root?.remove();
      root = indicator = undefined;
    },
  };
});
