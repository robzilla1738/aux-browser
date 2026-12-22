import {t} from '../strings/t.ts';
import {initial, type Adjustment} from './model.ts';

type Key = keyof Adjustment;
type Scale = {key: Key; name: string; min: number; max: number; unit: string};

// Left and right halves cover the full original range at their own scale.
// Line height has a separate "Original" stop between 1.5 and 1.6.
export const scales: Scale[] = [
  {key: 'hue', name: t('Hue'), min: -180, max: 180, unit: '°'},
  {key: 'brightness', name: t('Brightness'), min: 45, max: 155, unit: '%'},
  {key: 'contrast', name: t('Contrast'), min: 40, max: 180, unit: '%'},
  {key: 'saturation', name: t('Saturation'), min: 0, max: 220, unit: '%'},
  {key: 'size', name: t('Text size'), min: 65, max: 200, unit: '%'},
  {key: 'spacing', name: t('Line height'), min: 10, max: 26, unit: '×'},
];

type Edit = {
  preview(value: number): void;
  finish(cancel: boolean): void;
  reset(): void;
};

export function adjustment({key, name, min, max, unit}: Scale, edit: Edit) {
  const spacing = key === 'spacing';
  const center = spacing ? 16 : initial[key];
  const row = document.createElement('div');
  row.className = 'adjustment';
  const label = document.createElement('label');
  label.htmlFor = key;
  label.textContent = name;
  const reset = document.createElement('button');
  reset.className = 'value';
  reset.title = t('Reset {1}', name);
  reset.onclick = () => {
    edit.reset();
    // The button goes quiet at the original value; keep the keyboard here.
    input.focus({preventScroll: true});
  };
  const rail = document.createElement('div');
  rail.className = 'rail';
  // Low to high runs left to right in every language, as the pointer math reads it.
  rail.dir = 'ltr';
  const input = document.createElement('input');
  Object.assign(input, {type: 'range', id: key, min, max, step: 1});
  input.title = t('Hold Option to drag without snapping');
  const thumb = document.createElement('span');
  thumb.className = 'thumb';
  rail.append(input, thumb);
  row.append(label, reset, rail);

  function paint(value: number) {
    let stop = value;
    if (spacing) stop = value ? Math.round(value * 10) + Number(value > 1.5) : center;
    const half = stop < center ? center - min : max - center;
    const text = spacing && !value ? t('Original') : value + unit;
    input.valueAsNumber = stop;
    input.setAttribute('aria-valuetext', text);
    reset.textContent = text;
    reset.setAttribute('aria-label', t('{1}: {2}. Reset to original', name, text));
    reset.disabled = stop === center;
    rail.style.setProperty('--aux-position', (50 + 50 * (stop - center) / half) + '%');
  }
  function preview(stop: number) {
    if (input.valueAsNumber === stop && dragging) return;
    let value = stop;
    if (spacing) value = stop === center ? 0 : (stop - Number(stop > center)) / 10;
    paint(value);
    edit.preview(value);
  }

  // Let the native input handle keyboard and accessibility actions. Pointer
  // drags use a wider exit threshold so small hand movements stay at neutral.
  let dragging = false;
  let locked = false;
  let middle = 0;
  let travel = 0;
  let offset = 0;
  let grabbed = false;
  let grabX = 0;
  function move(event: PointerEvent) {
    if (!dragging || !input.hasPointerCapture(event.pointerId)) return;
    if (grabbed && Math.abs(event.clientX - grabX) < 1) return;
    grabbed = false;
    const x = event.clientX - offset - middle;
    locked = !event.altKey && Math.abs(x) <= (locked ? 9 : 5);
    const ratio = Math.min(1, Math.max(-1, x / travel));
    preview(locked ? center : center + Math.round(ratio * (x < 0 ? center - min : max - center)));
  }
  input.onpointerdown = event => {
    if (event.button !== 0 || !event.isPrimary || dragging) return;
    event.preventDefault();
    input.focus({preventScroll: true});
    const bounds = rail.getBoundingClientRect();
    const handle = thumb.getBoundingClientRect();
    middle = bounds.left + bounds.width / 2;
    // The thumb stays inside the rail, so its center stops half a thumb short of each end.
    travel = (bounds.width - handle.width) / 2;
    const delta = event.clientX - handle.left - handle.width / 2;
    grabbed = Math.abs(delta) <= handle.width / 2;
    grabX = event.clientX;
    offset = grabbed ? delta : 0;
    locked = input.valueAsNumber === center;
    dragging = true;
    input.setPointerCapture(event.pointerId);
    move(event);
  };
  input.onpointermove = move;
  input.ondblclick = () => {
    if (!dragging) edit.reset();
  };
  function finish(cancel: boolean) {
    if (!dragging) return;
    dragging = false;
    edit.finish(cancel);
  }
  input.onpointerup = event => {
    if (input.hasPointerCapture(event.pointerId)) finish(false);
  };
  input.onlostpointercapture = () => finish(true);
  input.onpointercancel = () => finish(true);
  input.onkeydown = event => {
    if (!dragging) return;
    event.preventDefault();
    if (event.key === 'Escape') {
      event.stopPropagation();
      finish(true);
    }
  };
  input.oninput = () => preview(input.valueAsNumber);
  input.onchange = () => edit.finish(false);
  return {row, paint, cancel: () => finish(true)};
}
