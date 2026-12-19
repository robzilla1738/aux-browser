import type {FrameStyle, TabStyle, Transparency} from './appearance.ts';

export function WindowPicture({tabs, style = 'standard', isCapsule = false}: {tabs: TabStyle; style?: FrameStyle; isCapsule?: boolean}) {
  const vertical = tabs === 'vertical';
  const glass = style === 'glass';
  const inset = glass ? 6 : 3;
  const corner = isCapsule ? 6 : 3;
  return (
    <svg className="settings-picture settings-picture--frame" data-glass={glass || undefined} viewBox="0 0 70 48" aria-hidden="true">
      <rect
        className="settings-picture__page"
        x={vertical ? 24 : inset}
        y={vertical ? inset : 18}
        width={vertical ? 46 - inset : 70 - 2 * inset}
        height={vertical ? 48 - 2 * inset : 30 - inset}
        rx={corner}
      />
      {vertical ? (
        <>
          <rect className="settings-picture__tab" x="5" y="15" width="14" height="4" rx="2" />
          <path className="settings-picture__rails" d="M7 8h9M7 24h9m-9 6h7m-7 6h9" />
        </>
      ) : (
        <>
          <rect className="settings-picture__tab" x="19" y="5" width="14" height="4" rx="2" />
          <path className="settings-picture__rails" d="M6 7h6m26 0h9m5 0h9M6 13h55" />
        </>
      )}
    </svg>
  );
}

export function WindowMaterialPicture({value}: {value: Transparency}) {
  let material = 'solid';
  if (value === true) material = 'transparent';
  if (value === 'frosted') material = 'frosted';
  return <span className="settings-picture settings-picture--material" data-material={material} aria-hidden="true" />;
}
