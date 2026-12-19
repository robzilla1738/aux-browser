import {useLayoutEffect, useRef, useState, type ReactNode} from 'react';
import {createPortal} from 'react-dom';

export type MenuWindows = {
  /** window.open on the options page; null when the browser refuses. */
  open(query: Record<string, string>): Window | null;
  /** chrome.auxMiniPopup.setOptionWindowSize, called by the menu window's own page. */
  setSize(menu: Window, width: number, height: number): void;
};

/** The query the host places the window by: the trigger's place inside the popup, the size wanted, and whether it takes focus. */
export const windowQuery = (trigger: {left: number; top: number}, width: number, height: number, takesFocus: boolean): Record<string, string> => ({left: String(Math.round(trigger.left)), top: String(Math.round(trigger.top)), width: String(width), height: String(height), focus: String(takesFocus)});

/** How many menu windows are open, so the popup does not hide when focus goes to one. */
let openCount = 0;
export const hasMenuWindow = (): boolean => openCount > 0;

export function MenuWindow({windows, isOpen, trigger, width, maxHeight, takesFocus = true, onClose, children}: {windows: MenuWindows; isOpen: boolean; trigger: HTMLElement | null; width: number; maxHeight: number; takesFocus?: boolean; onClose(): void; children: ReactNode}) {
  const [target, setTarget] = useState<HTMLElement>();
  const copy = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!isOpen) return;
    const height = Math.max(1, Math.min(maxHeight, Math.ceil(copy.current?.offsetHeight ?? maxHeight)));
    const opened = windows.open(windowQuery(trigger?.getBoundingClientRect() ?? {left: 0, top: 0}, width, height, takesFocus));
    // Refused: the menu does not open, and the log says so.
    if (!opened) return (console.warn('Mini popup: the host refused the menu window.'), onClose());
    openCount++;
    const fill = () => {
      const root = opened.document.getElementById('mini-popup-options-root');
      if (!root) return;
      // Theme, direction, language and look match the popup's.
      opened.document.documentElement.dir = document.documentElement.dir;
      opened.document.documentElement.lang = document.documentElement.lang;
      opened.document.documentElement.className = document.documentElement.className;
      Object.assign(opened.document.documentElement.dataset, document.documentElement.dataset);
      opened.document.body.className = document.body.className;
      const menu = root.appendChild(opened.document.createElement('div'));
      menu.className = 'mini-popup-options__menu';
      setTarget(menu);
      // The window is as high as the menu, to the most it may take; not before anything is drawn.
      const fit = () => {
        if (menu.childElementCount) windows.setSize(opened, width, Math.min(maxHeight, Math.ceil(root.scrollHeight)));
      };
      new (opened as Window & typeof globalThis).ResizeObserver(fit).observe(menu);
      opened.addEventListener('keydown', event => (event.key === 'Escape' ? onClose() : undefined));
      // Closed by the host, or by the person: the menu is closed here too. Listened for only now: the window's first,
      // blank document is replaced by this page with a pagehide of its own, which closed every menu as it opened (c12).
      opened.addEventListener('pagehide', onClose);
    };
    if (opened.document.readyState === 'complete' && opened.document.getElementById('mini-popup-options-root')) fill();
    else opened.addEventListener('load', fill);
    // A press in the popup outside the trigger closes it.
    const outside = (event: PointerEvent) => (trigger?.contains(event.target as Node) ? undefined : onClose());
    window.addEventListener('pointerdown', outside, true);
    return () => {
      openCount--;
      window.removeEventListener('pointerdown', outside, true);
      opened.removeEventListener('pagehide', onClose);
      setTarget(undefined);
      opened.close();
      // Closing returns focus to the popup (a window that never took it leaves it where it is).
      if (takesFocus) window.focus();
    };
  }, [isOpen]);
  if (!isOpen) return null;
  if (target) return createPortal(children, target);
  return createPortal(
    <div ref={copy} className="mini-popup-menu mini-popup-menu--measure" style={{width}} aria-hidden inert>
      {children}
    </div>,
    document.body,
  );
}
