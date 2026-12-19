// A color as a well that opens the system's color panel and its hex code: Appearance's theme colors and the screenshot
// background share it.
import {type ReactNode, useEffect, useId, useRef, useState} from 'react';
import {normalizeHex} from './theme.ts';
import {t} from '../../strings/t.ts';

/** Previews while the well moves and sets where it is let go. A code that isn't a color stays as typed, marked and said
 *  under the field, until it is mended or Escape puts the color's own code back: the color never changes to it. */
export function HexColorField({label, wellLabel = label, role, color, isDisabled, onMove, onSet, trailing}: {label: string; wellLabel?: string; role?: string; color: string; isDisabled?: boolean; onMove(color: string): void; onSet(color: string): void; trailing?: ReactNode}) {
  const [text, setText] = useState(color);
  const [isWrong, setWrong] = useState(false);
  const problemId = useId();
  useEffect(() => void (setText(color), setWrong(false)), [color]);
  const well = useRef<HTMLInputElement>(null);
  const set = useRef(onSet);
  set.current = onSet;
  useEffect(() => {
    const element = well.current!;
    const released = () => set.current(element.value.toUpperCase());
    element.addEventListener('change', released);
    return () => element.removeEventListener('change', released);
  }, []);
  const typed = () => {
    const hex = normalizeHex(text);
    if (!hex) return setWrong(true);
    setWrong(false);
    if (hex !== color) onSet(hex);
    else setText(color);
  };
  const restore = () => (setText(color), setWrong(false));
  return (
    <div className="settings-theme-color">
      {role ? <span className="settings-theme-color__role">{role}</span> : null}
      <span className="settings-theme-color__fields">
        <input ref={well} type="color" className="settings-theme-color__well" aria-label={wellLabel} value={color.toLowerCase()} disabled={isDisabled} onChange={event => onMove(event.currentTarget.value.toUpperCase())} />
        <input type="text" dir="ltr" className="kit-input settings-theme-color__hex" aria-label={t('{1} hex code', label)} aria-invalid={isWrong} aria-describedby={isWrong ? problemId : undefined} value={text} maxLength={7} spellCheck={false} autoComplete="off" disabled={isDisabled}
          onChange={event => (setText(event.target.value), isWrong && normalizeHex(event.target.value) ? setWrong(false) : undefined)}
          onBlur={typed}
          onKeyDown={event => (event.key === 'Enter' ? (event.preventDefault(), typed()) : event.key === 'Escape' && isWrong ? (event.preventDefault(), restore()) : undefined)} />
        {trailing}
      </span>
      {/* Always there, so a screen reader hears the line when its text arrives. */}
      <span id={problemId} className="settings-theme-color__problem" role="alert">
        {isWrong ? t('Use a hex code such as #3A7BFF.') : null}
      </span>
    </div>
  );
}
