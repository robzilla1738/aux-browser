// The keys of tab lists and menus (tabs.ts, menu-keys.ts), over plain elements.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import type {KeyboardEvent} from 'react';
import {duplicateActionKeys, duplicateMenuKeys, focusFirstItem, hasOpenMenu, menuShortcutAttrs, moveBetweenItems, normalizeMenuKey, registerOpenMenu, triggerMenuShortcut} from './menu-keys.ts';
import {moveBetweenTabs} from './tabs.ts';

const browser = new Window();
const html = (markup: string) => {
  browser.document.body.innerHTML = markup;
  return browser.document.body.firstElementChild as unknown as HTMLElement;
};
type PressInit = {metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean; repeat?: boolean; isComposing?: boolean};
const press = (currentTarget: HTMLElement, target: Element, key: string, init: PressInit = {}) => {
  const event = {
    key,
    target,
    currentTarget,
    defaultPrevented: false,
    propagationStopped: false,
    metaKey: Boolean(init.metaKey),
    ctrlKey: Boolean(init.ctrlKey),
    altKey: Boolean(init.altKey),
    shiftKey: Boolean(init.shiftKey),
    repeat: Boolean(init.repeat),
    isComposing: Boolean(init.isComposing),
    nativeEvent: {isComposing: Boolean(init.isComposing)},
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.propagationStopped = true; },
  };
  return event as unknown as KeyboardEvent<HTMLElement> & {defaultPrevented: boolean; propagationStopped: boolean};
};

test('arrows move between tabs and wrap, Home and End jump, and the tab reached is shown and focused', () => {
  const list = html('<div><button role="tab">A</button><button role="tab">B</button><button role="tab">C</button><button>Close</button></div>');
  const tabs = [...list.querySelectorAll('[role="tab"]')] as unknown as HTMLElement[];
  const shown: string[] = [];
  const keys = ['A', 'B', 'C'];
  const run = (from: number, key: string) => {
    const event = press(list, tabs[from]!, key);
    moveBetweenTabs(event, keys, keys[from], tab => void shown.push(tab));
    return event.defaultPrevented;
  };
  assert.deepEqual([run(0, 'ArrowRight'), run(0, 'ArrowLeft'), run(2, 'ArrowRight'), run(1, 'Home'), run(1, 'End'), run(1, 'x')], [true, true, true, true, true, false]);
  assert.deepEqual(shown, ['B', 'C', 'A', 'A', 'C']);
  assert.equal(browser.document.activeElement?.textContent, 'C');
  const close = press(list, list.querySelector('button:not([role])')!, 'ArrowRight');
  moveBetweenTabs(close, keys, 'A', tab => void shown.push(tab));
  assert.deepEqual([close.defaultPrevented, shown.length], [false, 5]);
});

test('in RTL, ArrowLeft advances to the next tab and ArrowRight moves to the previous tab', () => {
  const list = html('<div dir="rtl"><button role="tab">A</button><button role="tab">B</button><button role="tab">C</button></div>');
  const tabs = [...list.querySelectorAll('[role="tab"]')] as unknown as HTMLElement[];
  const shown: string[] = [];
  const keys = ['A', 'B', 'C'];
  const run = (from: number, key: string) => {
    const event = press(list, tabs[from]!, key);
    moveBetweenTabs(event, keys, keys[from], tab => void shown.push(tab));
    return event.defaultPrevented;
  };
  assert.deepEqual([run(0, 'ArrowLeft'), run(0, 'ArrowRight'), run(2, 'ArrowLeft'), run(1, 'Home'), run(1, 'End')], [true, true, true, true, true]);
  assert.deepEqual(shown, ['B', 'C', 'A', 'A', 'C']);
  assert.equal(browser.document.activeElement?.textContent, 'C');
});

test('arrows, Home and End move between a menu’s enabled items, wrapping; a key a field handled is left alone', () => {
  const menu = html('<div popover><button class="kit-menu__item">One</button><button class="kit-menu__item" disabled>Two</button><button class="kit-menu__item">Three</button><input></div>');
  const [one, , three] = [...menu.querySelectorAll('button')] as unknown as HTMLElement[];
  const focused = () => browser.document.activeElement?.textContent;
  moveBetweenItems(press(menu, one!, 'ArrowDown'));
  assert.equal(focused(), 'Three');
  moveBetweenItems(press(menu, three!, 'ArrowDown'));
  assert.equal(focused(), 'One');
  moveBetweenItems(press(menu, one!, 'ArrowUp'));
  assert.equal(focused(), 'Three');
  moveBetweenItems(press(menu, three!, 'Home'));
  assert.equal(focused(), 'One');
  moveBetweenItems(press(menu, one!, 'End'));
  assert.equal(focused(), 'Three');
  const field = press(menu, menu.querySelector('input')!, 'ArrowDown');
  moveBetweenItems(field);
  assert.equal(field.defaultPrevented, false);
  const handled = press(menu, one!, 'ArrowDown');
  handled.defaultPrevented = true;
  moveBetweenItems(handled);
  assert.equal(focused(), 'Three');
});

test('single-letter shortcuts fire case-insensitively, stop propagation, and expose normalized attributes', () => {
  assert.deepEqual(menuShortcutAttrs('P'), {'data-menu-key': 'p', 'aria-keyshortcuts': 'p'});
  assert.deepEqual(menuShortcutAttrs(' '), {});
  assert.equal(normalizeMenuKey('Enter'), undefined);

  const menu = html(`
    <div popover role="menu">
      <button class="kit-menu__item" data-menu-key="p" aria-keyshortcuts="p">Pin</button>
      <button class="kit-menu__item" data-menu-key="r" aria-keyshortcuts="r">Rename</button>
      <label class="kit-menu__item" data-menu-key="f">Fast<input type="checkbox" role="switch"></label>
    </div>
  `);
  const fired: string[] = [];
  const [pin, rename] = [...menu.querySelectorAll('button')] as unknown as HTMLElement[];
  const toggle = menu.querySelector('input[role="switch"]') as unknown as HTMLInputElement;
  pin!.addEventListener('click', () => fired.push('pin'));
  rename!.addEventListener('click', () => fired.push('rename'));
  toggle.addEventListener('change', () => fired.push(`fast:${toggle.checked}`));

  const lower = press(menu, pin!, 'p');
  moveBetweenItems(lower);
  assert.deepEqual([lower.defaultPrevented, lower.propagationStopped, fired], [true, true, ['pin']]);

  const upper = press(menu, pin!, 'R', {shiftKey: true});
  moveBetweenItems(upper);
  assert.deepEqual([upper.defaultPrevented, upper.propagationStopped, fired], [true, true, ['pin', 'rename']]);

  // Switch labels toggle their checkbox even when focus is on another checkbox switch.
  toggle.focus();
  const sw = press(menu, toggle, 'f');
  moveBetweenItems(sw);
  assert.deepEqual([sw.defaultPrevented, fired], [true, ['pin', 'rename', 'fast:true']]);
});

test('single-letter shortcuts ignore modifiers, IME composition, repeat, editable inputs, and disabled items', () => {
  const menu = html(`
    <div popover role="menu">
      <button class="kit-menu__item" data-menu-key="p">Pin</button>
      <button class="kit-menu__item" data-menu-key="d" disabled>Disabled</button>
      <button class="kit-menu__item" data-menu-key="a" aria-disabled="true">AriaDisabled</button>
      <label class="kit-menu__item" data-menu-key="s" data-disabled="true">Switch<input type="checkbox" disabled></label>
      <input type="search" class="kit-menu__search">
      <textarea></textarea>
      <div contenteditable="true">Edit me</div>
    </div>
  `);
  const fired: string[] = [];
  for (const el of menu.querySelectorAll('button, input[type="checkbox"]')) {
    el.addEventListener('click', () => fired.push(el.textContent || 'checkbox'));
  }
  const pin = menu.querySelector('button[data-menu-key="p"]') as unknown as HTMLElement;
  pin.focus();

  for (const init of [{metaKey: true}, {ctrlKey: true}, {altKey: true}, {isComposing: true}, {repeat: true}]) {
    const ev = press(menu, pin, 'p', init);
    assert.equal(triggerMenuShortcut(menu, ev), false);
    assert.equal(ev.defaultPrevented, false);
  }
  for (const key of ['d', 'a', 's']) {
    const ev = press(menu, pin, key);
    assert.equal(triggerMenuShortcut(menu, ev), false);
    assert.equal(ev.defaultPrevented, false);
  }
  for (const field of [menu.querySelector('input[type="search"]')!, menu.querySelector('textarea')!, menu.querySelector('[contenteditable]')!]) {
    (field as unknown as HTMLElement).focus();
    const ev = press(menu, field, 'p');
    assert.equal(triggerMenuShortcut(menu, ev), false);
    assert.equal(ev.defaultPrevented, false);
  }
  assert.deepEqual(fired, []);
});

test('submenu scoping: open submenu owns all single-letter keys and never falls through to parent; closing resumes parent', () => {
  const parent = html(`
    <div popover role="menu" data-menu-open="true">
      <button class="kit-menu__item" data-menu-key="p">Pin</button>
      <button class="kit-menu__item" data-menu-key="r">Rename</button>
      <div popover role="menu" class="kit-menu kit-menu--side" id="sub-1" data-menu-open="true">
        <button class="kit-menu__item" data-menu-key="p">SubPin</button>
        <button class="kit-menu__item" data-menu-key="l">Low</button>
        <div popover role="menu" class="kit-menu kit-menu--side" id="sub-2" data-menu-open="true">
          <button class="kit-menu__item" data-menu-key="x">DeepAction</button>
        </div>
      </div>
    </div>
  `);
  const sub1 = parent.querySelector('#sub-1') as unknown as HTMLElement;
  const sub2 = parent.querySelector('#sub-2') as unknown as HTMLElement;
  const fired: string[] = [];
  for (const button of parent.querySelectorAll('button')) {
    button.addEventListener('click', () => fired.push(button.textContent!));
  }

  // Register menus on the document as open (mouse-click / hover flow: focus stays on body).
  (browser.document.body as unknown as HTMLElement).focus();
  const stopParent = registerOpenMenu(parent);
  const stopSub1 = registerOpenMenu(sub1);
  const stopSub2 = registerOpenMenu(sub2);
  let leakedToPage = 0;
  const pageListener = () => void leakedToPage++;
  browser.document.addEventListener('keydown', pageListener);

  try {
    assert.equal(hasOpenMenu(browser.document as unknown as Document), true);
    const send = (key: string) =>
      browser.document.body.dispatchEvent(new browser.KeyboardEvent('keydown', {key, bubbles: true, cancelable: true}));

    // Level 3 (sub2) is open: 'r' (parent) and 'l' (sub1) MUST NOT fire; 'x' fires sub2 and does not leak to page.
    send('r');
    send('l');
    send('p');
    assert.deepEqual(fired, []);
    send('x');
    assert.deepEqual(fired, ['DeepAction']);
    assert.equal(leakedToPage, 3, 'matched shortcut stops propagation before bubble listeners');

    // Direct call on parent while sub2 is open must also refuse to fire parent items.
    const directParent = press(parent, parent.querySelector('button[data-menu-key="r"]')!, 'r');
    moveBetweenItems(directParent);
    assert.deepEqual(fired, ['DeepAction']);

    // Close sub2 -> sub1 resumes; 'p' fires SubPin (not parent Pin), 'r' still does NOT fire parent Rename!
    sub2.removeAttribute('data-menu-open');
    stopSub2();
    send('r');
    assert.deepEqual(fired, ['DeepAction']);
    send('p');
    send('l');
    assert.deepEqual(fired, ['DeepAction', 'SubPin', 'Low']);

    // Close sub1 -> parent resumes; 'r' and 'p' now fire parent Rename and Pin!
    sub1.removeAttribute('data-menu-open');
    stopSub1();
    send('r');
    send('p');
    assert.deepEqual(fired, ['DeepAction', 'SubPin', 'Low', 'Rename', 'Pin']);
  } finally {
    stopSub2();
    stopSub1();
    stopParent();
    browser.document.removeEventListener('keydown', pageListener);
  }
  assert.equal(hasOpenMenu(browser.document as unknown as Document), false);
});

test('duplicateMenuKeys and duplicateActionKeys flag collisions within one menu level while allowing reuse in nested submenus', () => {
  const clean = html(`
    <div popover role="menu">
      <button class="kit-menu__item" data-menu-key="p">Pin</button>
      <button class="kit-menu__item" data-menu-key="r">Rename</button>
      <div popover role="menu" id="sub">
        <button class="kit-menu__item" data-menu-key="p">SubPin</button>
        <button class="kit-menu__item" data-menu-key="r">SubRename</button>
      </div>
    </div>
  `);
  assert.deepEqual(duplicateMenuKeys(clean), []);
  assert.deepEqual(duplicateMenuKeys(clean.querySelector('#sub') as unknown as HTMLElement), []);

  const colliding = html(`
    <div popover role="menu">
      <button class="kit-menu__item" data-menu-key="p">Pin</button>
      <button class="kit-menu__item" data-menu-key="P">Publish</button>
      <button class="kit-menu__item" data-menu-key="r">Rename</button>
    </div>
  `);
  assert.deepEqual(duplicateMenuKeys(colliding), ['p']);
  assert.deepEqual(duplicateActionKeys([{shortcutKey: 'a'}, {shortcutKey: 'b'}, {shortcutKey: 'A'}]), ['a']);
});

test('a hovered provider keeps picker shortcuts until keyboard focus enters its flyout', () => {
  const picker = html(`<div popover role="menu" data-menu-open="true">
    <button class="kit-menu__item" data-menu-key="r">Reasoning</button>
    <div popover data-menu-preview data-menu-open="true"><button>Model</button></div>
  </div>`);
  const flyout = picker.querySelector<HTMLElement>('[data-menu-preview]')!;
  let fired = 0;
  picker.querySelector('button')!.addEventListener('click', () => fired++);
  let hidden = false;
  flyout.hidePopover = () => {hidden = true;};
  const stop = registerOpenMenu(picker);
  const stopPreview = registerOpenMenu(flyout);
  const send = () => browser.document.body.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'r', bubbles: true, cancelable: true}));
  try {
    flyout.querySelector('button')!.focus();
    send();
    assert.deepEqual([hidden, fired], [false, 0]);
    picker.querySelector('button')!.focus();
    send();
    assert.deepEqual([hidden, fired], [true, 1]);
  } finally {
    stopPreview();
    stop();
  }
});

test('keyboard opening starts on the selected choice and arrows enter from a pointer-opened trigger', () => {
  const trigger = html(`
    <button popovertarget="choice">Open</button>
    <div popover role="menu" id="choice">
      <button class="kit-menu__item" disabled>Disabled</button>
      <button class="kit-menu__item" role="menuitemradio" aria-checked="false">A</button>
      <button class="kit-menu__item" role="menuitemradio" aria-checked="true">B</button>
      <button class="kit-menu__item">Settings</button>
    </div>
  `);
  const menu = trigger.nextElementSibling as HTMLElement;
  const stop = registerOpenMenu(menu);
  try {
    trigger.focus();
    focusFirstItem(menu);
    assert.equal(menu.ownerDocument.activeElement?.textContent, 'B');
    for (const [key, expected] of [['ArrowDown', 'A'], ['ArrowUp', 'Settings']] as const) {
      trigger.focus();
      trigger.dispatchEvent(new browser.KeyboardEvent('keydown', {key, bubbles: true, cancelable: true}) as unknown as Event);
      assert.equal(menu.ownerDocument.activeElement?.textContent, expected);
    }
  } finally {
    stop();
  }
});
