import {useEffectEvent, useId, useLayoutEffect, useState, type KeyboardEvent, type MouseEvent, type ToggleEvent} from 'react';
import {isElementRtl} from '../strings/dir.ts';
import {moveBetweenItems, useMenuShortcuts} from './menu-keys.ts';
import {headingToFlyout} from './menu-position.ts';
import {useMenuBounds} from './use-menu-bounds.ts';

/** A short dwell filters rows crossed in passing. While travelling into a
 * flyout, keep its row active and postpone choosing a sibling. */
function watchHover(button: HTMLButtonElement, menu: HTMLDivElement, open: () => void) {
  const parent = button.closest<HTMLElement>('.kit-menu');
  if (!parent) return;
  let timer: number | undefined;
  const cancel = () => {
    window.clearTimeout(timer);
    timer = undefined;
  };
  const leave = (event: PointerEvent) => {
    if (event.pointerType === 'touch' || event.buttons) return;
    cancel();
    if (!menu.matches(':popover-open')) return;
    timer = window.setTimeout(() => {
      timer = undefined;
      if (menu.matches(':popover-open') && !menu.querySelector('select:open')) menu.hidePopover();
    }, 160);
  };
  const controller = new AbortController();
  const {signal} = controller;
  button.addEventListener('pointermove', event => {
    if (event.pointerType === 'touch' || event.buttons || menu.matches(':popover-open')) return;
    const sibling = parent.querySelector<HTMLElement>('.kit-menu--side:popover-open');
    if (sibling && headingToFlyout(event, sibling.getBoundingClientRect())) cancel();
    timer ??= window.setTimeout(() => {
      timer = undefined;
      if (parent.matches(':popover-open') && button.matches(':hover')) open();
    }, sibling ? 120 : 80);
  }, {signal});
  parent.addEventListener('pointermove', event => {
    if (timer !== undefined && menu.matches(':popover-open') && headingToFlyout(event, menu.getBoundingClientRect())) leave(event);
  }, {signal});
  for (const element of [button, menu] as HTMLElement[]) {
    element.addEventListener('pointerenter', cancel, {signal});
    element.addEventListener('pointerleave', leave, {signal});
  }
  parent.addEventListener('beforetoggle', event => {
    if (event.target === parent || event.target === menu) cancel();
  }, {signal, capture: true});
  for (const type of ['keydown', 'pointerdown']) parent.addEventListener(type, cancel, {signal, capture: true});
  return () => {
    cancel();
    controller.abort();
  };
}

/** A nested menu has the same geometry, keyboard and pointer rules whether
 * it lists models, effort levels, parameters, or apps that can open a file. */
export function useMenuFlyout(width: number, maxHeight: number, options: {
  onActive?(): void;
  onOpenPane?(): void;
  focus?: string;
} = {}) {
  const id = useId();
  const anchor = '--side-' + id.replaceAll(':', '');
  const [isOpen, setOpen] = useState(false);
  const {trigger, popup, mounted} = useMenuBounds(isOpen, width, maxHeight, 'side');
  const {onOpenPane, onActive, focus} = options;
  const inline = !!onOpenPane;
  useMenuShortcuts(popup, !inline && isOpen);
  const show = (byKeyboard = false) => {
    const parent = trigger.current?.parentElement;
    onActive?.();
    if (onOpenPane) onOpenPane();
    else if (popup.current && !popup.current.matches(':popover-open')) popup.current.showPopover();
    if (byKeyboard) window.requestAnimationFrame(() => {
      const body = inline ? parent : popup.current;
      if (!body || (!inline && !body.matches(':popover-open'))) return;
      const target = (focus && body.querySelector<HTMLElement>(focus)) || body.querySelector<HTMLElement>('.kit-menu__item:enabled, .kit-menu__item input:enabled');
      target?.focus();
    });
  };
  const preview = useEffectEvent(() => show());
  useLayoutEffect(() => {
    if (!inline && trigger.current && popup.current) return watchHover(trigger.current, popup.current, preview);
  }, [inline, trigger, popup]);

  return {
    mounted,
    triggerProps: {
      ref: trigger,
      'aria-haspopup': 'menu' as const,
      'aria-expanded': inline ? undefined : isOpen,
      ...(!inline && {popoverTarget: id, popoverTargetAction: 'show' as const, style: {anchorName: anchor}}),
      onClick: (event: MouseEvent) => show(event.detail === 0),
      onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
        if (event.key !== (isElementRtl(event.currentTarget) ? 'ArrowLeft' : 'ArrowRight')) return;
        event.preventDefault();
        show(true);
      },
    },
    popupProps: {
      ref: popup, id, popover: 'auto' as const, style: {positionAnchor: anchor},
      'data-menu-open': isOpen ? 'true' : undefined,
      onBeforeToggle(event: ToggleEvent<HTMLDivElement>) {
        if (event.target !== event.currentTarget) return;
        setOpen(event.newState === 'open');
        if (event.newState === 'closed' && event.currentTarget.contains(document.activeElement)) trigger.current?.focus({preventScroll: true});
      },
      onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
        if (event.defaultPrevented || (event.target as Element).matches('input:not([type=checkbox]), select, textarea')) return;
        if (event.key !== (isElementRtl(event.currentTarget) ? 'ArrowRight' : 'ArrowLeft')) return moveBetweenItems(event);
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.hidePopover();
      },
    },
  };
}
