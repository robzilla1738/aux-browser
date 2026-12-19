// A shortcut drawn as keycaps, one per key ([⌃][⇧][Space]), so no glyph runs into the next. A screen reader hears the
// keys by name ("Control Shift Space") and the tooltip spells them out ("Control + Shift + Space"): shortcut.ts.
import {spelledKeys, spokenKeys, type Key} from './shortcut.ts';
import {useTooltip} from './Tooltip.tsx';

/** `isLarge` is the shortcut rows' keycap (Settings › Shortcuts and Mini popup, conformance V9); every other keycap is
 * the kit's own size (E13). `hasTip` is off where the control around the keycaps has its own tooltip. With no keys,
 * `placeholder` ("Not set") shows in one keycap, else nothing does. */
export function Keycaps({keys, isLarge = false, hasTip = true, placeholder}: {keys: readonly Key[]; isLarge?: boolean; hasTip?: boolean; placeholder?: string}) {
  const tooltip = useTooltip(hasTip && keys.length ? spelledKeys(keys) : undefined);
  const className = isLarge ? 'kit-keys kit-keys--large' : 'kit-keys';
  if (!keys.length)
    return placeholder ? (
      <span className={className}>
        <span className="kit-keycap">{placeholder}</span>
      </span>
    ) : null;
  return (
    <>
      <span className={className} dir="ltr" {...tooltip.trigger}>
        <span className="kit-visually-hidden">{spokenKeys(keys)}</span>
        {keys.map((key, index) => (
          <kbd key={index} className="kit-keycap" aria-hidden>
            {key.glyph}
          </kbd>
        ))}
      </span>
      {tooltip.tip}
    </>
  );
}
