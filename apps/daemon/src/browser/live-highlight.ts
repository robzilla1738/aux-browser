/// <reference lib="dom" />
import {AsyncLocalStorage} from 'node:async_hooks';
import {z} from 'zod';
import type {FindSelector, PageScript} from './page-script.ts';

export const highlightOptions = z.object({mark: z.enum(['highlight', 'circle', 'underline'])}).strict();
export type HighlightOptions = z.infer<typeof highlightOptions>;

// Only a live turn in the selected tab can draw. Provider turns get the same drawing primitive,
// without opting into direct input or changing normal settle and approval behavior.
const current = new AsyncLocalStorage<{tabId: string; check(): void}>();
export async function withLiveHighlights<T>(tabId: string, check: () => void, run: () => Promise<T>) {
  let active = true;
  try {
    return await current.run({tabId, check() {
      if (!active) throw new Error('The Slipstream turn ended.');
      check();
    }}, run);
  } finally {
    active = false;
  }
}

export function checkLiveHighlight(tabId: string) {
  const turn = current.getStore();
  if (turn?.tabId !== tabId) throw new Error('Highlight a control in the current Slipstream tab.');
  turn.check();
}

// Serialized into the frame’s isolated world. No user script, styling, text or coordinates are accepted.
// Keep just one mark per document, tied to the original node even when the layout moves.
export function drawHighlight(script: PageScript & {clearHighlight?: () => void}, {steps, mark}: HighlightOptions & {steps: readonly FindSelector[]}) {
  script.clearHighlight?.();
  const visible = (node: Element) => script.visible(node) && node.checkVisibility({opacityProperty: true, visibilityProperty: true});
  const matches = script.find(steps);
  const element = matches[0];
  if (matches.length !== 1 || !element || document.hidden || !visible(element)) throw Error('Choose one visible control.');
  const ref = script.adopt(element);
  const initial = element.getBoundingClientRect();
  if (initial.bottom <= 0 || initial.top >= innerHeight || initial.right <= 0 || initial.left >= innerWidth)
    element.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'});

  const host = document.createElement('div');
  host.inert = true;
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = 'all:initial!important;position:fixed!important;pointer-events:none!important;z-index:2147483647!important;';
  const ns = 'http://www.w3.org/2000/svg';
  const ink = document.createElementNS(ns, 'svg');
  ink.style.cssText = 'display:block;pointer-events:none;overflow:visible;width:100%;height:100%;';
  const line = document.createElementNS(ns, 'path');
  line.setAttribute('fill', 'none');
  line.setAttribute('stroke', '#1976ff');
  line.setAttribute('stroke-width', '3.5');
  line.setAttribute('stroke-linecap', 'round');
  line.setAttribute('pathLength', '1');
  line.style.filter = 'drop-shadow(0 1px 2px white)';
  ink.append(line);
  host.attachShadow({mode: 'closed'}).append(ink);

  let box: DOMRect | undefined;
  const draw = () => {
    const rect = element.getBoundingClientRect();
    if (box && box.left === rect.left && box.top === rect.top && box.width === rect.width && box.height === rect.height) return;
    box = rect;
    const w = rect.width + 20, h = rect.height + 16;
    host.style.setProperty('left', rect.left - 10 + 'px', 'important');
    host.style.setProperty('top', rect.top - 8 + 'px', 'important');
    host.style.setProperty('width', w + 'px', 'important');
    host.style.setProperty('height', h + 'px', 'important');
    const path = mark === 'underline' ? `M0 ${h} q${w/2} -5 ${w} -2`
      : mark === 'circle' ? `M0 ${h/2} a${w/2} ${h/2} 0 1 1 ${w} 0 a${w/2} ${h/2} 0 1 1 ${-w} 0`
      : `M10 0 H${w-10} q10 0 10 10 V${h-10} q0 10 -10 10 H10 q-10 0 -10 -10 V10 q0 -10 10 -10`;
    line.setAttribute('d', path);
  };
  draw();
  document.documentElement.append(host);
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches)
    line.animate([{strokeDasharray: '1', strokeDashoffset: '1'}, {strokeDasharray: '1', strokeDashoffset: '0'}], 300);

  const start = performance.now();
  const clear = () => {
    host.remove();
    document.removeEventListener('visibilitychange', clear);
    delete script.clearHighlight;
  };
  script.clearHighlight = clear;
  document.addEventListener('visibilitychange', clear, {once: true});
  const follow = () => {
    if (script.clearHighlight !== clear) return;
    if (!element.isConnected || !host.isConnected || script.resolve(ref) !== element || !visible(element) || performance.now() - start >= 4200) return clear();
    draw();
    requestAnimationFrame(follow);
  };
  requestAnimationFrame(follow);
}
