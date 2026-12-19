import {createElement, useEffect, useRef, type KeyboardEvent, type MouseEvent, type RefObject, type ToggleEvent} from 'react';
import {anchorMenu} from './menu-position.ts';

const SHORTCUT_KEY = /^[a-z0-9]$/i;
const NON_TEXT_INPUT = /^(button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/i;
const MENU_SCOPE = '[popover],[role="menu"]';

type ShortcutKeyEvent = {
  key: string;
  defaultPrevented: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  nativeEvent?: {isComposing?: boolean};
  target: EventTarget | null;
  preventDefault(): void;
  stopPropagation?(): void;
};

const openMenus = new WeakMap<Document, {stack: HTMLElement[]; listener(event: globalThis.KeyboardEvent): void}>();

/** Normalize a single-character menu shortcut key to lowercase, or undefined when not a single ASCII letter/digit. */
export const normalizeMenuKey = (key: string | undefined): string | undefined => {
  const trimmed = key?.trim();
  return trimmed && SHORTCUT_KEY.test(trimmed) ? trimmed.toLowerCase() : undefined;
};

/** HTML attributes wiring a menu item to single-letter keyboard press and `aria-keyshortcuts`. */
export const menuShortcutAttrs = (key: string | undefined): {'data-menu-key': string; 'aria-keyshortcuts': string} | Record<string, never> => {
  const k = normalizeMenuKey(key);
  return k ? {'data-menu-key': k, 'aria-keyshortcuts': k} : {};
};

/** Right-aligned visual shortcut hint inside a menu item; hidden from assistive tech (the item exposes `aria-keyshortcuts`). */
export function MenuShortcut({shortcutKey}: {shortcutKey?: string | undefined}) {
  const k = normalizeMenuKey(shortcutKey);
  return k ? createElement('kbd', {className: 'kit-menu__shortcut', 'aria-hidden': 'true'}, k.toUpperCase()) : null;
}

const ownScope = (el: Element, root: HTMLElement) => {
  const scope = el.closest(MENU_SCOPE);
  return scope && root.contains(scope) ? scope : root;
};

const isLive = (el: HTMLElement) => el.isConnected && !el.closest('[hidden],[inert]');

function isOpen(el: HTMLElement): boolean {
  if (!isLive(el)) return false;
  if (el.dataset.menuOpen === 'true' || openMenus.get(el.ownerDocument)?.stack.includes(el)) return true;
  try {
    return el.matches(':popover-open');
  } catch {
    return false;
  }
}

const openSubmenus = (menu: HTMLElement) => [...menu.querySelectorAll<HTMLElement>(MENU_SCOPE)].filter(el => el !== menu && isOpen(el));

function topOpenMenu(stack?: readonly HTMLElement[]): HTMLElement | undefined {
  if (!stack) return undefined;
  for (let i = stack.length - 1; i >= 0; i--) {
    let cur = stack[i]!;
    if (!isLive(cur)) continue;
    for (let next = openSubmenus(cur).at(-1); next; next = openSubmenus(cur).at(-1)) cur = next;
    return cur;
  }
  return undefined;
}

function isEditable(node: EventTarget | null): boolean {
  const el = node && typeof node === 'object' ? ('closest' in node ? (node as Element) : (node as Node).parentElement) : null;
  if (!el?.closest) return false;
  const field = el.closest('input,textarea,select,[contenteditable]');
  if (!field) return Boolean((el as HTMLElement).isContentEditable);
  return field.tagName === 'INPUT' ? !NON_TEXT_INPUT.test(field.getAttribute('type') ?? 'text') : field.getAttribute('contenteditable')?.toLowerCase() !== 'false';
}

const isDisabled = (item: HTMLElement): boolean =>
  item.matches('[disabled],[aria-disabled="true"],[data-disabled="true"]') ||
  Boolean(item.closest('[hidden],[inert]')) ||
  (item.tagName === 'LABEL' && Boolean(item.querySelector('input:disabled')));

/** A menu's own enabled focusable items: a submenu's belong to it. A menu drawn in a window of its own has no popover around it. */
const itemsOf = (menu: HTMLElement) =>
  [...menu.querySelectorAll<HTMLElement>('button.kit-menu__item:not(:disabled)')].filter(item => ownScope(item, menu) === menu && !isDisabled(item));

const shortcutItemsOf = (menu: HTMLElement) =>
  [...menu.querySelectorAll<HTMLElement>('.kit-menu__item[data-menu-key]')].filter(item => ownScope(item, menu) === menu);

function collectDuplicates(keys: Iterable<string | undefined>): string[] {
  const seen = new Set<string>(), dupes = new Set<string>();
  for (const raw of keys) {
    const k = normalizeMenuKey(raw);
    if (!k) continue;
    if (seen.has(k)) dupes.add(k);
    else seen.add(k);
  }
  return [...dupes];
}

/** Duplicate normalized single-letter shortcut keys within one menu level (ignoring nested submenus). */
export const duplicateMenuKeys = (menu: HTMLElement): string[] => collectDuplicates(shortcutItemsOf(menu).map(item => item.dataset.menuKey));

/** Duplicate normalized single-letter shortcut keys within a declarative list of menu actions. */
export const duplicateActionKeys = (actions: readonly {shortcutKey?: string | undefined}[]): string[] => collectDuplicates(actions.map(action => action.shortcutKey));

/** Dispatch a single-letter shortcut press to the matching enabled item in `menu`, respecting submenu scoping and input/modifier/IME guards. */
export function triggerMenuShortcut(menu: HTMLElement, event: ShortcutKeyEvent, closing?: HTMLElement): boolean {
  if (event.defaultPrevented || event.repeat || (event.nativeEvent?.isComposing ?? event.isComposing) || event.metaKey || event.ctrlKey || event.altKey) return false;
  const pressed = normalizeMenuKey(event.key);
  if (!pressed || isEditable(event.target) || isEditable(menu.ownerDocument?.activeElement ?? null) || openSubmenus(menu).some(child => child !== closing)) return false;
  const match = shortcutItemsOf(menu).find(item => !isDisabled(item) && normalizeMenuKey(item.dataset.menuKey) === pressed);
  if (!match) return false;
  event.preventDefault();
  event.stopPropagation?.();
  closing?.hidePopover?.();
  (match.tagName === 'LABEL' ? (match.querySelector<HTMLElement>('input,button') ?? match) : match).click();
  return true;
}

/** Register an open menu for capture-phase single-letter shortcut dispatch on its own document (including child menu windows). */
export function registerOpenMenu(menu: HTMLElement): () => void {
  const doc = menu.ownerDocument;
  if (!doc || !isLive(menu)) return () => {};
  let state = openMenus.get(doc);
  if (!state) {
    const listener = (event: globalThis.KeyboardEvent) => {
      const active = topOpenMenu(openMenus.get(doc)?.stack);
      if (!active) return;
      // Pointer-opened menus leave focus on the trigger. An arrow should enter that menu, not scroll the page.
      if (active.id && doc.activeElement?.getAttribute('popovertarget') === active.id &&
          !event.defaultPrevented && !event.isComposing && !event.metaKey && !event.ctrlKey && !event.altKey &&
          ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        const item = itemsOf(active).at(event.key === 'ArrowUp' || event.key === 'End' ? -1 : 0);
        if (item) {
          event.preventDefault();
          event.stopPropagation();
          item.focus();
          return;
        }
      }
      // A provider flyout previews models on hover. Its keyboard scope starts
      // when focus enters it, so the visible picker shortcuts still work.
      if (active.hasAttribute('data-menu-preview') && !active.contains(doc.activeElement)) {
        const parent = active.parentElement?.closest<HTMLElement>(MENU_SCOPE);
        if (parent && triggerMenuShortcut(parent, event, active)) return;
      }
      triggerMenuShortcut(active, event);
    };
    openMenus.set(doc, state = {stack: [], listener});
    doc.addEventListener('keydown', listener, true);
  }
  const drop = (list: HTMLElement[]) => {
    const at = list.indexOf(menu);
    if (at >= 0) list.splice(at, 1);
  };
  drop(state.stack);
  state.stack.push(menu);
  return () => {
    const cur = openMenus.get(doc);
    if (!cur) return;
    drop(cur.stack);
    if (!cur.stack.length) {
      doc.removeEventListener('keydown', cur.listener, true);
      openMenus.delete(doc);
    }
  };
}

/** Register a menu ref while `isOpen` is true so single-letter shortcuts work even when opened by mouse click or hover. */
export const useMenuShortcuts = (menu: RefObject<HTMLElement | null>, isOpen: boolean) => {
  useEffect(() => {
    if (isOpen && menu.current) return registerOpenMenu(menu.current);
  }, [menu, isOpen]);
};

/** Whether any menu is currently open in `doc`, so page-level single-letter shortcuts do not fire underneath it. */
export const hasOpenMenu = (doc: Document | undefined = typeof document === 'undefined' ? undefined : document): boolean =>
  Boolean(doc && (topOpenMenu(openMenus.get(doc)?.stack) || [...doc.querySelectorAll<HTMLElement>('.kit-menu')].some(isOpen)));

/** ↑ and ↓ (wrapping), Home and End move between a menu's items, and single-letter presses trigger matching items; a menu's own list or field that handled the key keeps it. */
export function moveBetweenItems(event: KeyboardEvent<HTMLElement>) {
  if (event.defaultPrevented) return;
  if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
    const items = itemsOf(event.currentTarget);
    const at = items.indexOf(event.target as HTMLElement);
    if (at < 0) return;
    event.preventDefault();
    const to = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[to]!.focus();
    return;
  }
  triggerMenuShortcut(event.currentTarget, event);
}

/** Focus the current choice in a single-select menu, otherwise the first enabled item. A field keeps its own focus. */
export function focusFirstItem(menu: HTMLElement) {
  if (menu.contains(menu.ownerDocument.activeElement)) return;
  const items = itemsOf(menu);
  (items.find(item => item.matches('[role="menuitemradio"][aria-checked="true"]')) ?? items[0])?.focus();
}

/** Where a popover menu's focus and shortcuts go. Opened from the keyboard (`detail` 0), it focuses its first item once
 * shown; while open it registers for single-letter shortcuts; closed with focus inside, it returns focus to the trigger. */
export function useMenuFocus() {
  const byKeyboard = useRef(false);
  const stop = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => stop.current?.(), []);
  return {
    onClick: (event: MouseEvent) => void (byKeyboard.current = event.detail === 0),
    onToggle: (event: ToggleEvent<HTMLElement>) => {
      const menu = event.currentTarget;
      if (event.newState === 'open' && event.nativeEvent.source && !menu.dataset.triggerEdge) anchorMenu(menu, event.nativeEvent.source);
      if (event.newState === 'open' && byKeyboard.current) focusFirstItem(menu);
      else if (event.newState === 'open' && menu.getAttribute('role') === 'menu') menu.scrollTop = 0;
      byKeyboard.current = false;
    },
    onBeforeToggle: (event: ToggleEvent<HTMLElement>) => {
      const menu = event.currentTarget;
      stop.current?.();
      stop.current = event.newState === 'open' ? registerOpenMenu(menu) : undefined;
      const doc = menu.ownerDocument;
      if (event.newState === 'closed' && menu.contains(doc.activeElement)) doc.querySelector<HTMLElement>(`[popovertarget="${menu.id}"]`)?.focus({preventScroll: true});
    },
  };
}
