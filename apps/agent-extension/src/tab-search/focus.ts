import type {FieldSelection} from './bar.ts';

export function focusField(selection: FieldSelection) {
  const field = document.querySelector<HTMLInputElement>('#bar-field');
  if (!field) return;
  // The native handoff runs before React commits the controlled value. Applying a
  // range to the old value would clamp it, then leave the caret at the end.
  if (selection !== 'all' && field.value !== selection.text) field.value = selection.text;
  field.focus({preventScroll: true});
  if (selection === 'all') field.select();
  else field.setSelectionRange(selection.start, selection.end, selection.direction);
}
