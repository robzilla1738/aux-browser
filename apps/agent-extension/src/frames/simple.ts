import {archMark, make, type Fields, type Link} from './frame.ts';
import {text} from './strings.ts';

type Placement = 'top-left' | 'bottom-right';
const placementOf = (value: unknown): Placement => (value === 'top-left' ? 'top-left' : 'bottom-right');

export function selectionHandle(root: HTMLElement, link: Link, parameters: Fields) {
  const button = make('button', 'frame-handle', {type: 'button', 'aria-label': text('openSelectionTools'), 'data-placement': placementOf(parameters.handlePlacement)}, make('span', 'frame-handle__dot', {}, archMark(14)));
  const measure = make('div', 'frame-pad frame-pad--4', {}, button);
  root.append(measure);
  // A press, not a click: and it neither clears the page's selection nor moves focus.
  for (const type of ['pointerdown', 'mousedown'] as const)
    button.addEventListener(type, event => {
      event.preventDefault();
      event.stopPropagation();
      if (type === 'pointerdown' && event.button === 0) link.send('SELECTION_HANDLE_CLICK');
    });
  button.addEventListener('click', event => (event.detail === 0 ? link.send('SELECTION_HANDLE_CLICK') : undefined));
  link.onMessage(message => {
    if (message.type !== 'SELECTION_HANDLE_SYNC') return;
    button.dataset.placement = placementOf(message.handlePlacement);
    // Told once the handle faces the right way, so the host moves the frame only then.
    link.send('SELECTION_HANDLE_SYNCED', {requestKey: message.requestKey ?? null, handlePlacement: button.dataset.placement});
  });
  link.reportSize(measure, 'SELECTION_HANDLE_READY');
  link.send('SELECTION_HANDLE_SYNCED', {requestKey: null, handlePlacement: button.dataset.placement});
}
