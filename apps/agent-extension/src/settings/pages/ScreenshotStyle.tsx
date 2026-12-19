import {useEffect, useRef, useState} from 'react';
import {call, has, useSetting, type Env} from '../env.ts';
import {Group, Row, Switch} from '../kit/Kit.tsx';
import {ROWS} from './general.ts';
import {CHOICES, choiceOf, MOST_PADDING, MOST_RADIUS, styleOf, swatchFill, withChoice, type ScreenshotStyle} from './screenshot-style.ts';
import {HexColorField} from './HexColorField.tsx';
import {t} from '../../strings/t.ts';

/** A slider of whole points that shows where it is while it moves and saves where it is let go. */
function Points({row, value, most, isDisabled, onMove, onSet}: {row: {title: string; description?: string}; value: number; most: number; isDisabled: boolean; onMove(value: number): void; onSet(value: number): void}) {
  const input = useRef<HTMLInputElement>(null);
  const set = useRef(onSet);
  set.current = onSet;
  useEffect(() => {
    const element = input.current!;
    const released = () => set.current(element.valueAsNumber);
    element.addEventListener('change', released);
    return () => element.removeEventListener('change', released);
  }, []);
  const text = t('{1} pt', String(value));
  return (
    <Row {...row}>
      <input ref={input} type="range" className="settings-range" aria-label={row.title} aria-valuetext={text} min={0} max={most} step={1} value={value} disabled={isDisabled} onChange={event => onMove(event.currentTarget.valueAsNumber)} />
      <span className="settings-range__percentage settings-screenshot__points" aria-hidden="true">{text}</span>
    </Row>
  );
}

/** The style rows; left out where the browser cannot keep a style. */
export function ScreenshotStyleRows({env}: {env: Env}) {
  const prefs = has(env.prefs, 'getScreenshotStyle', 'setScreenshotStyle') ? env.prefs : undefined;
  const [state, change] = useSetting<ScreenshotStyle>(
    prefs && {
      read: async () => styleOf(await call(prefs, 'getScreenshotStyle')),
      write: next => call(prefs, 'setScreenshotStyle', next),
      toaster: env.toaster,
      failure: t('Could not update the screenshot style.'),
      movesAtOnce: true,
      whileSaving: 'keep-latest',
    },
  );
  // Where a slider or the color well is while it moves; saved when it is let go.
  const [moving, setMoving] = useState<ScreenshotStyle>();
  if (!prefs) return null;
  const saved = state.value;
  const style = moving ?? saved;
  const isDisabled = !state.isLoaded || !style;
  const move = (next: Partial<ScreenshotStyle>) => saved && setMoving({...(moving ?? saved), ...next});
  const set = (next: Partial<ScreenshotStyle>) => {
    if (!saved) return;
    setMoving(undefined);
    change({...(moving ?? saved), ...next});
  };
  const chosen = style && choiceOf(style);
  return (
    <Group>
      <Row {...ROWS.screenshotStyle} isStacked>
        <div className="settings-screenshot__choices" role="group" aria-label={ROWS.screenshotStyle.title}>
          {CHOICES.map(choice => {
            const fill = style && swatchFill(choice, style);
            return (
              <button
                key={choice.key}
                type="button"
                aria-pressed={choice === chosen}
                className="settings-screenshot__choice"
                disabled={isDisabled}
                onClick={() => (style && choice !== chosen ? set(withChoice(style, choice)) : undefined)}>
                <span className={fill ? 'settings-screenshot__swatch' : `settings-screenshot__swatch settings-screenshot__swatch--${choice.key}`} style={fill ? {background: fill} : undefined} aria-hidden="true" />
                <span className="settings-screenshot__name">{choice.label}</span>
              </button>
            );
          })}
        </div>
      </Row>
      {style?.background === 'color' ? (
        <Row {...ROWS.screenshotColor}>
          <HexColorField label={ROWS.screenshotColor.title} color={style.color} isDisabled={isDisabled} onMove={color => move({color})} onSet={color => set({color})} />
        </Row>
      ) : null}
      <Points row={ROWS.screenshotPadding} value={style?.padding ?? 0} most={MOST_PADDING} isDisabled={isDisabled} onMove={padding => move({padding})} onSet={padding => set({padding})} />
      <Points row={ROWS.screenshotRadius} value={style?.radius ?? 0} most={MOST_RADIUS} isDisabled={isDisabled} onMove={radius => move({radius})} onSet={radius => set({radius})} />
      <Row {...ROWS.screenshotShadow}>
        <Switch label={ROWS.screenshotShadow.title} isOn={style?.shadow ?? true} isDisabled={isDisabled} onChange={shadow => set({shadow})} />
      </Row>
    </Group>
  );
}
