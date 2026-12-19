import type {Command} from '@tiptap/pm/state';
import type {EditorView} from '@tiptap/pm/view';
import {trackMenu} from '../kit/track-menu.ts';
import {icon, type Icon} from './icons.ts';

export function noteButton(label: string, kind: Icon) {
  const button = document.createElement('button');
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.append(icon(kind));
  return button;
}

type Choice = {name: string; icon: Icon; action: Command; aliases?: string};

export function blockMenu(view: EditorView, group: HTMLElement, choices: Choice[]) {
  const button = noteButton('Insert block (/)', 'add');
  const menu = document.createElement('div');
  menu.className = 'kit-menu desk-blocks';
  menu.id = 'note-blocks';
  menu.role = 'listbox';
  menu.setAttribute('aria-label', 'Insert block');
  menu.popover = 'auto';
  button.popoverTargetElement = menu;
  button.setAttribute('aria-haspopup', 'listbox');
  group.append(button);
  view.dom.after(menu);
  let untrack: (() => void) | undefined;
  let slash = false;
  let options: HTMLButtonElement[] = [];
  let selected = 0;

  function select(index: number) {
    const active = options[index]!;
    options[selected]!.ariaSelected = 'false';
    selected = index;
    active.ariaSelected = 'true';
    if (slash) view.dom.setAttribute('aria-activedescendant', active.id);
    else active.focus({preventScroll: true});
    active.scrollIntoView({block: 'nearest'});
  }

  function show(anchor: HTMLElement, query?: string) {
    slash = query !== undefined;
    const available = choices.filter(choice => (!query || (choice.name + ' ' + (choice.aliases ?? '')).toLowerCase().includes(query)) && choice.action(view.state));
    if (!available.length) {
      menu.hidePopover();
      return;
    }
    options = available.map(({name, icon: kind, action}, index) => {
      const option = noteButton(name, kind);
      option.tabIndex = -1;
      option.role = 'option';
      option.id = 'block-' + index;
      option.append(name);
      option.onmousedown = event => event.preventDefault();
      option.onpointermove = () => { if (selected !== index) select(index); };
      option.onclick = () => {
        const removeQuery = slash;
        menu.hidePopover();
        if (removeQuery) {
          const {$from} = view.state.selection;
          view.dispatch(view.state.tr.delete($from.start(), $from.pos));
        }
        view.focus();
        action(view.state, view.dispatch);
      };
      return option;
    });
    if (!slash) menu.removeAttribute('style');
    menu.toggleAttribute('data-toolbar', !slash);
    menu.replaceChildren(...options);
    if (!menu.matches(':popover-open')) menu.showPopover({source: anchor});
    untrack?.();
    untrack = slash ? trackMenu(menu, anchor, 202, 350, 'below') : undefined;
    if (slash) view.dom.setAttribute('aria-controls', menu.id);
    selected = 0;
    select(0);
  }

  function navigate(event: KeyboardEvent) {
    if (event.isComposing || !menu.matches(':popover-open')) return false;
    if (event.key === 'Escape' || event.key === 'Tab') {
      menu.hidePopover();
      return event.key === 'Escape';
    }
    if (event.key === 'Enter') options[selected]!.click();
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      select((selected + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length);
    } else return false;
    return true;
  }
  menu.onbeforetoggle = event => {
    if (event.newState !== 'closed') return;
    untrack?.();
    untrack = undefined;
    view.dom.removeAttribute('aria-controls');
    view.dom.removeAttribute('aria-activedescendant');
    slash = false;
  };
  menu.onkeydown = event => { if (navigate(event)) event.preventDefault(); };
  button.onclick = event => {
    event.preventDefault();
    if (menu.matches(':popover-open')) menu.hidePopover();
    else show(button);
  };
  return {
    navigate,
    update(typing: boolean) {
      const {empty, $from} = view.state.selection;
      const {parent} = $from;
      if (typing && view.hasFocus() && empty && parent.type.name === 'paragraph' &&
          $from.parentOffset === parent.content.size && parent.textContent.startsWith('/')) {
        const anchor = view.nodeDOM($from.before());
        if (anchor instanceof HTMLElement) return show(anchor, parent.textContent.slice(1).toLowerCase());
      }
      if (slash) menu.hidePopover();
    },
  };
}
