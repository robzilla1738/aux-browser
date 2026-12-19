import type {KeyboardEvent} from 'react';
import {isElementRtl} from '../strings/dir.ts';

/** The keys of a tab list: Arrow Left and Right (wrapping, mirrored in RTL), Home and End. The tab it lands on is shown
 * by `select` and takes focus; give each tab `tabIndex={isShown ? 0 : -1}` so Tab passes through the list once. */
export function moveBetweenTabs<Key>(event: KeyboardEvent<HTMLElement>, keys: readonly Key[], shown: Key | undefined, select: (key: Key) => void) {
  const at = keys.indexOf(shown as Key);
  const step = isElementRtl(event.currentTarget) ? -1 : 1;
  const to = ({ArrowLeft: at - step, ArrowRight: at + step, Home: 0, End: keys.length - 1} as Record<string, number>)[event.key];
  if (to === undefined || !keys.length || (event.target as Element).getAttribute('role') !== 'tab') return;
  event.preventDefault();
  const index = (to + keys.length) % keys.length;
  select(keys[index]!);
  event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[index]?.focus();
}
