import {ArrowUpRight, Monitor, Moon, Sun} from 'lucide-react';
import {useEffect, useState, type ReactNode} from 'react';
import {call, has, useSetting, type Env} from '../env.ts';
import {Group, Page, PressableRow, Row, Section, Select, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {ADDRESS_POSITIONS, APP_ICONS, applyTheme, asTheme, DARK_PAGES, FRAME_KEYS, LATER_FRAME_KEYS, nearestZoom, ROWS, SECTIONS, STYLES, TAB_STYLES, TRANSPARENCIES, ZOOM_FACTORS, windowStyle, zoomPercent, type AddressPosition, type FrameKey, type FrameStyle, type TabStyle, type Transparency, type Theme, type WindowStyle} from './appearance.ts';
import {t} from '../../strings/t.ts';
import {setChatLineHeight, setChatWidth, useChatLineHeight, useChatWidth} from '../../chat/frame/chat-width.ts';
import {setNewTabHints, useNewTabHints} from '../../newtab/hints.ts';
import {AppPreviews} from './AppPreviews.tsx';
import {ThemeSections} from './ThemeEditor.tsx';
import {WindowMaterialPicture, WindowPicture} from './WindowPicture.tsx';

const THEMES: {value: Theme; label: string; icon: typeof Sun}[] = [
  {value: 'system', label: t('System'), icon: Monitor},
  {value: 'light', label: t('Light'), icon: Sun},
  {value: 'dark', label: t('Dark'), icon: Moon},
];
function ThemeRow({env}: {env: Env}) {
  const prefs = has(env.prefs, 'getBrowserColorScheme', 'setBrowserColorScheme') ? env.prefs : undefined;
  // Until the browser answers, the stored value.
  const [theme, setTheme] = useState<Theme>(() => asTheme(env.localStorage.getItem('theme')));
  const [isSaving, setSaving] = useState(false);
  const read = () => void (prefs ? call(prefs, 'getBrowserColorScheme').then(value => setTheme(asTheme(value)), () => {}) : undefined);
  useEffect(() => {
    read();
    // Native theme previews update inline tokens too; Done can leave the class unchanged.
    return watchNativeAppearance(read);
  }, [prefs]);
  const choose = async (next: Theme) => {
    const before = theme;
    setSaving(true);
    setTheme(next);
    try {
      // Without the browser's call the value is kept only in the two stores.
      if (prefs) await call(prefs, 'setBrowserColorScheme', next);
      applyTheme(env, next);
    } catch (error) {
      // A failed write puts both the select and the document back.
      setTheme(before);
      applyTheme(env, before);
      env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not change the theme.')});
    }
    setSaving(false);
  };
  return (
    <Row {...ROWS.theme}>
      <Select label={ROWS.theme.title} value={theme} options={THEMES} isDisabled={isSaving} onChange={next => void choose(next)} />
    </Row>
  );
}

function PicturePicker<Value>({label, value, options, isDisabled, onChange}: {label: string; value: Value; options: readonly {value: Value; label: string; tooltip?: string; picture: ReactNode}[]; isDisabled: boolean; onChange(value: Value): void}) {
  return (
    <div className="settings-pictures" role="group" aria-label={label}>
      {options.map(option => (
        <button key={option.label} type="button" className="settings-pictures__option" aria-pressed={option.value === value} title={option.tooltip} disabled={isDisabled} onClick={() => (option.value === value ? undefined : onChange(option.value))}>
          {option.picture}
          <span className="settings-pictures__label">{option.label}</span>
        </button>
      ))}
    </div>
  );
}

type FramePresentation = {success?: boolean; error?: string} & Record<FrameKey, unknown>;
type Frame = {values: Partial<Record<FrameKey, boolean>> | undefined; isSaving: boolean; failure: {key?: FrameKey; text: string} | undefined; change(key: FrameKey, isOn: boolean): void};

/** The frame switches (section 5b): one save at a time, and after each the state the browser now holds. They sit in
 * three sections, so they share this one state; a failure shows under the switch's own group. */
function useFrame(env: Env): Frame | undefined {
  const prefs = has(env.prefs, 'getFramePresentation', 'setFramePresentation') ? env.prefs : undefined;
  const [values, setValues] = useState<Partial<Record<FrameKey, boolean>>>();
  const [isSaving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Frame['failure']>();
  const read = async () => {
    const reply = await call<FramePresentation>(prefs!, 'getFramePresentation');
    if (reply.success === false) throw new Error(reply.error || t('Settings are unavailable.'));
    if (FRAME_KEYS.some(key => typeof reply[key] !== 'boolean')) throw new Error(t('Browser presentation settings are unavailable in this build.'));
    setValues(Object.fromEntries([...FRAME_KEYS, ...LATER_FRAME_KEYS].filter(key => typeof reply[key] === 'boolean').map(key => [key, reply[key] as boolean])));
  };
  useEffect(() => void (prefs ? read().catch(error => setFailure({text: messageOf(error) || t('Settings are unavailable.')})) : undefined), [prefs]);
  if (!prefs) return undefined;
  const change = async (key: FrameKey, isOn: boolean) => {
    if (isSaving) return setFailure({key, text: t('A settings update is already in progress.')});
    setSaving(true);
    setFailure(undefined);
    const reply = await call<{success?: boolean; error?: string}>(prefs, 'setFramePresentation', {[key]: isOn}).catch(error => ({success: false, error: messageOf(error)}));
    await read().catch(() => {});
    if (reply?.success === false) setFailure({key, text: reply.error || t('Settings were not saved.')});
    setSaving(false);
  };
  return {values, isSaving, failure, change: (key, isOn) => void change(key, isOn)};
}

function FrameSwitches({frame, keys}: {frame: Frame | undefined; keys: readonly FrameKey[]}) {
  if (!frame) return null;
  // A failure to read belongs to the first group of switches.
  const owns = frame.failure && (frame.failure.key ? keys.includes(frame.failure.key) : keys.includes(FRAME_KEYS[0]));
  // Until the browser answers every switch shows; then only those it has.
  const shown = keys.filter(key => !frame.values || typeof frame.values[key] === 'boolean');
  return (
    <>
      {shown.map(key => (
        <Row key={key} {...ROWS[key]}>
          <Switch label={ROWS[key].title} isOn={frame.values?.[key] ?? false} isDisabled={!frame.values || frame.isSaving} onChange={isOn => frame.change(key, isOn)} />
        </Row>
      ))}
      {owns ? (
        <p className="settings-alert" role="alert">
          {frame.failure!.text}
        </p>
      ) : null}
    </>
  );
}

/** URL bar position: the frame settings' `addressPosition`, read and written with the same pair of calls as the switches. */
function AddressPositionSelect({env}: {env: Env}) {
  const prefs = has(env.prefs, 'getFramePresentation', 'setFramePresentation') ? env.prefs : undefined;
  const [state, change] = useSetting<AddressPosition>(prefs && {
    read: async () => {
      const {addressPosition} = await call<{addressPosition?: unknown}>(prefs, 'getFramePresentation');
      if (addressPosition !== 'top' && addressPosition !== 'tabs') throw new Error(t('Browser presentation settings are unavailable in this build.'));
      return addressPosition;
    },
    write: addressPosition => call(prefs, 'setFramePresentation', {addressPosition}),
    toaster: env.toaster,
    failure: t('Could not update URL bar position.'),
  });
  if (!prefs) return null;
  return (
    <Row {...ROWS.addressPosition}>
      <Select label={ROWS.addressPosition.title} value={state.value ?? 'top'} options={ADDRESS_POSITIONS} isDisabled={!state.isLoaded || state.isSaving} onChange={change} />
    </Row>
  );
}

function BoolSwitch({env, row, get, set, failure}: {env: Env; row: {title: string; description?: string}; get: string; set: string; failure: string}) {
  const prefs = has(env.prefs, get, set) ? env.prefs : undefined;
  const [state, change] = useSetting<boolean>(prefs && {read: () => call(prefs, get), write: next => call(prefs, set, next), toaster: env.toaster, failure});
  if (!prefs) return null;
  return (
    <Row {...row}>
      <Switch label={row.title} isOn={state.value ?? false} isDisabled={!state.isLoaded || state.isSaving} onChange={change} />
    </Row>
  );
}

/** A select row over one pair of calls, with a value to show until the browser's is read. */
function PrefSelect<Value>({env, row, get, set, failure, options, fallback}: {env: Env; row: {title: string; description?: string}; get: string; set: string; failure?: string; options: readonly {value: Value; label: string}[]; fallback: Value}) {
  const prefs = has(env.prefs, get, set) ? env.prefs : undefined;
  const [state, change] = useSetting<Value>(prefs && {read: () => call(prefs, get), write: next => call(prefs, set, next), toaster: env.toaster, ...(failure ? {failure} : {})});
  if (!prefs) return null;
  return (
    <Row {...row}>
      <Select label={row.title} value={state.value ?? fallback} options={options} isDisabled={!state.isLoaded || state.isSaving} onChange={change} />
    </Row>
  );
}

function Blur({env}: {env: Env}) {
  const prefs = env.prefs!;
  const [blur, setBlur] = useSetting<{value: number; max: number}>({read: () => call(prefs, 'getWindowBackgroundBlur'), write: next => call(prefs, 'setWindowBackgroundBlur', next.value), toaster: env.toaster, failure: t('Couldn’t change the blur.'), movesAtOnce: true, whileSaving: 'keep-latest'});
  return (
    <Row {...ROWS.blur}>
      <input type="range" className="settings-range" aria-label={ROWS.blur.title} min={0} max={blur.value?.max ?? 0} step={1} value={blur.value?.value ?? 0} disabled={!blur.isLoaded} onChange={event => setBlur({max: blur.value!.max, value: Number(event.target.value)})} />
    </Row>
  );
}

function SidebarOpacity({env}: {env: Env}) {
  const prefs = env.prefs!;
  const [opacity, setOpacity] = useSetting<number>({
    read: () => call(prefs, 'getFrostedSidebarOpacity'),
    write: value => call(prefs, 'setFrostedSidebarOpacity', value),
    toaster: env.toaster, failure: t('Couldn’t change sidebar opacity.'), movesAtOnce: true, whileSaving: 'keep-latest',
  }, watchNativeAppearance);
  const percentage = opacity.value === undefined ? undefined : `${opacity.value}%`;
  return (
    <Row {...ROWS.sidebarOpacity}>
      <input type="range" className="settings-range settings-range--sidebar-opacity"
        aria-label={ROWS.sidebarOpacity.title} aria-valuetext={percentage}
        min={0} max={100} value={opacity.value ?? 0} disabled={!opacity.isLoaded}
        onChange={event => setOpacity(event.currentTarget.valueAsNumber)} />
      <span className="settings-range__percentage" aria-hidden="true">{percentage}</span>
    </Row>
  );
}

// The native picker previews and cancels global appearance while Settings stays open.
function watchNativeAppearance(refresh: () => void) {
  const observer = new MutationObserver(refresh);
  observer.observe(document.documentElement, {attributes: true, attributeFilter: ['class', 'style', 'data-aux-style', 'data-aux-glass']});
  window.addEventListener('focus', refresh);
  return () => {
    observer.disconnect();
    window.removeEventListener('focus', refresh);
  };
}

export function Appearance({env}: {env: Env}) {
  const {prefs, toaster} = env;
  const one = <Value,>(get: string, set: string, failure?: string) => (has(prefs, get, set) ? {read: () => call<Value>(prefs, get), write: (next: Value) => call(prefs, set, next), toaster, ...(failure ? {failure} : {})} : undefined);
  const [style, setStyle] = useSetting<WindowStyle>(has(prefs, 'getWindowStyle', 'setWindowStyle') ? {
    read: () => call(prefs, 'getWindowStyle'), write: next => call(prefs, 'setWindowStyle', next), toaster, after: 'read-again',
  } : undefined, watchNativeAppearance);
  const [zoom, setZoom] = useSetting<number>(one('getDefaultZoom', 'setDefaultZoom'));
  const [tabStyle, setTabStyle] = useSetting<TabStyle>(one('getTabStyle', 'setTabStyle'));
  const [transparency, setTransparency] = useSetting<Transparency>(has(prefs, 'getWindowBackgroundVibrancyEnabled', 'setWindowBackgroundVibrancyEnabled') ? {
    read: () => call(prefs, 'getWindowBackgroundVibrancyEnabled'), write: next => call(prefs, 'setWindowBackgroundVibrancyEnabled', next),
    toaster, after: 'read-again', failure: t('Could not update window transparency.'),
  } : undefined, watchNativeAppearance);
  const [icon, setIcon] = useSetting<number>(one('getAppIcon', 'setAppIcon'));
  const tabs = tabStyle.value ?? 'vertical';
  const frameStyle: FrameStyle = style.value === 'glass' || style.value === 'glass-capsule' ? 'glass' : 'standard';
  const chatWidth = useChatWidth();
  const chatLineHeight = useChatLineHeight();
  const newTabHints = useNewTabHints();
  const capsule = style.value === 'glass-capsule' || style.value === 'standard-capsule';
  const styleIsDisabled = !style.isLoaded || style.isSaving;
  const hasBlur = transparency.value === 'frosted' && has(prefs, 'getWindowBackgroundBlur', 'setWindowBackgroundBlur');
  const hasSidebarOpacity = tabs === 'vertical' && transparency.value === true &&
    has(prefs, 'getFrostedSidebarOpacity', 'setFrostedSidebarOpacity');
  const frame = useFrame(env);
  return (
    <Page title={t('Appearance')}>
      <ThemeSections env={env} />
      <Section title={SECTIONS.window}>
        <Group>
          <ThemeRow env={env} />
          {has(prefs, 'getWindowStyle', 'setWindowStyle') ? (
            <>
              <Row {...ROWS.style} isTopAligned>
                <PicturePicker label={ROWS.style.title} value={frameStyle} isDisabled={styleIsDisabled}
                  onChange={next => setStyle(windowStyle(next, capsule))}
                  options={STYLES.map(option => ({...option, picture: <WindowPicture tabs={tabs} style={option.value} isCapsule={capsule} />}))} />
              </Row>
              <Row {...ROWS.capsule}>
                <Switch label={ROWS.capsule.title} isOn={capsule} isDisabled={styleIsDisabled} onChange={next => setStyle(windowStyle(frameStyle, next))} />
              </Row>
            </>
          ) : null}
          {has(prefs, 'getWindowBackgroundVibrancyEnabled', 'setWindowBackgroundVibrancyEnabled') ? (
            <Row {...ROWS.transparency} isTopAligned>
              <PicturePicker<Transparency> label={ROWS.transparency.title} value={transparency.value ?? false} isDisabled={!transparency.isLoaded || transparency.isSaving} onChange={setTransparency} options={TRANSPARENCIES.map(option => ({...option, picture: <WindowMaterialPicture value={option.value} />}))} />
            </Row>
          ) : null}
          {hasBlur ? <Blur env={env} /> : null}
          {hasSidebarOpacity ? <SidebarOpacity env={env} /> : null}
        </Group>
        {has(prefs, 'getAppIcon', 'setAppIcon') && env.host.appIconUrl ? (
          <Group>
            <Row {...ROWS.appIcon} isTopAligned>
              <div className="settings-icons" role="group" aria-label={ROWS.appIcon.title}>
                {APP_ICONS.map(tile => (
                  <button key={tile.index} type="button" className="settings-icons__tile" aria-label={tile.label} aria-pressed={(icon.value ?? 0) === tile.index} disabled={icon.isSaving} onClick={() => setIcon(tile.index)}>
                    <img src={env.host.appIconUrl!(tile.index)} alt="" width={40} height={40} />
                  </button>
                ))}
              </div>
            </Row>
          </Group>
        ) : null}
      </Section>
      <Section title={SECTIONS.tabs}>
        <Group>
          {has(prefs, 'getTabStyle', 'setTabStyle') ? (
            <Row {...ROWS.tabStyle} isTopAligned>
              <PicturePicker label={ROWS.tabStyle.title} value={tabs} isDisabled={tabStyle.isSaving} onChange={setTabStyle} options={TAB_STYLES.map(option => ({...option, picture: <WindowPicture tabs={option.value} />}))} />
            </Row>
          ) : null}
        </Group>
        <Group>
          {tabs === 'horizontal' ? (
            <BoolSwitch env={env} row={ROWS.shrinkTabs} get="getHorizontalTabShrinkEnabled" set="setHorizontalTabShrinkEnabled" failure={t('Could not update tab shrink setting.')} />
          ) : (
            <PrefSelect env={env} row={ROWS.newTabPosition} get="getVerticalTabInsertionPosition" set="setVerticalTabInsertionPosition" failure={t('Could not update new tab position.')} options={[{value: 'top', label: t('At top')}, {value: 'bottom', label: t('At bottom')}]} fallback="top" />
          )}
          <PrefSelect env={env} row={ROWS.switcherOrder} get="getTabSwitcherSortByRecentlyUsed" set="setTabSwitcherSortByRecentlyUsed" failure={t('Could not update tab switcher order.')} options={[{value: true, label: t('Recently used')}, {value: false, label: t('Tab order')}]} fallback={true} />
          <Row {...ROWS.newTabHints}>
            <Switch label={ROWS.newTabHints.title} isOn={newTabHints} onChange={setNewTabHints} />
          </Row>
        </Group>
        <AppPreviews env={env} />
      </Section>
      <Section title={SECTIONS.sidebar}>
        <Group>
          <FrameSwitches frame={frame} keys={['sidebarNavigation', 'minimal']} />
          {tabs === 'vertical' ? (
            <>
              <AddressPositionSelect env={env} />
              <BoolSwitch env={env} row={ROWS.sidebarBookmarks} get="getVerticalTabsBookmarksSectionEnabled" set="setVerticalTabsBookmarksSectionEnabled" failure={t('Could not update bookmarks section setting.')} />
              <BoolSwitch env={env} row={ROWS.spacesAtBottom} get="getVerticalTabsSpacesAtBottom" set="setVerticalTabsSpacesAtBottom" failure={t('Could not update Spaces position.')} />
            </>
          ) : null}
          <BoolSwitch env={env} row={ROWS.fullUrl} get="getAlwaysShowFullUrl" set="setAlwaysShowFullUrl" failure={t('Could not update URL display.')} />
        </Group>
      </Section>
      <Section title={SECTIONS.chat}>
        <Group>
          <Row {...ROWS.chatWidth}>
            <Select label={ROWS.chatWidth.title} value={chatWidth} options={[
              {value: 'default', label: t('Default')}, {value: 'narrow', label: t('Narrow')}, {value: 'wider', label: t('Wider')},
            ]} onChange={setChatWidth} />
          </Row>
          <Row {...ROWS.chatLineHeight}>
            <Select label={ROWS.chatLineHeight.title} value={chatLineHeight} options={[
              {value: 'compact', label: t('Compact')}, {value: 'default', label: t('Default')}, {value: 'relaxed', label: t('Relaxed')},
            ]} onChange={setChatLineHeight} />
          </Row>
        </Group>
      </Section>
      {frame ? (
        <Section title={SECTIONS.peek}>
          <Group>
            <FrameSwitches frame={frame} keys={['peekShiftClick', 'peekOtherSites', 'peekLinks']} />
          </Group>
        </Section>
      ) : null}
      <Section title={SECTIONS.browsing}>
        <Group>
          <PrefSelect env={env} row={ROWS.darkPages} get="getDarkPages" set="setDarkPages" failure={t('Couldn’t change dark pages.')} options={DARK_PAGES} fallback={0} />
          {has(prefs, 'getDefaultZoom', 'setDefaultZoom') ? (
            <Row {...ROWS.zoom}>
              <Select label={ROWS.zoom.title} value={zoom.value === undefined ? undefined : nearestZoom(zoom.value)} options={ZOOM_FACTORS.map(factor => ({value: factor, label: `${zoomPercent(factor)}%`}))} isDisabled={!zoom.isLoaded || zoom.isSaving} onChange={factor => (factor === zoom.value ? undefined : setZoom(factor))} />
            </Row>
          ) : null}
          <FrameSwitches frame={frame} keys={['pullToRefresh', 'littleAuxLinks']} />
        </Group>
        <Group>
          <PressableRow title={ROWS.advanced.title} onPress={() => env.open('aux://settings/appearance')} trailing={<ArrowUpRight size={16} strokeWidth={1.75} aria-hidden />} />
        </Group>
      </Section>
    </Page>
  );
}
