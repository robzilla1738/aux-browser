import {MoreHorizontal, Plus, X} from 'lucide-react';
import {type ReactNode, useEffect, useReducer, useRef, useState, useSyncExternalStore} from 'react';
import {call, has, type Api, type Env} from '../env.ts';
import {Group, Row, RowMenu, Section, Select, Switch} from '../kit/Kit.tsx';
import {HexColorField} from './HexColorField.tsx';
import {messageOf} from '../toasts.ts';
import {applyTheme as showScheme, asTheme, ROWS, SECTIONS} from './appearance.ts';
import {addedColor, auraOf, chooseTile, type ThemeScope, colorRoles, editableColors, effectOf, exportedFile, galleryOf, importedTokens, isTile, lightStyle, MAX_COLORS, MAX_SAVED_THEMES, schemeOf, themeEditor, withAura, withColors, withEffect, withGrain, withTintStrength, type Applied, type Mode, type Origin, type Preset, type ProfileTheme, type Shades, type ThemeState, type Tokens} from './theme.ts';
import {t} from '../../strings/t.ts';

const EFFECTS = [{value: 'flat', label: t('Flat')}, {value: 'aura', label: t('Aura')}] as const;
const ORIGINS: readonly {value: Origin; label: string}[] = [{value: 'leading', label: t('Left')}, {value: 'center', label: t('Center')}, {value: 'trailing', label: t('Right')}];
const percent = (value: number) => `${Math.round(value * 100)}%`;

/** The mode Aux shows this page in: the page's own choice, else the window's class, else the system's. */
function shownMode(): Mode {
  const root = document.documentElement;
  const asked = root.dataset.auxScheme;
  if (asked === 'light' || asked === 'dark') return asked;
  if (root.classList.contains('dark') || root.classList.contains('light')) return root.classList.contains('dark') ? 'dark' : 'light';
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
function watchMode(changed: () => void) {
  const observer = new MutationObserver(changed);
  observer.observe(document.documentElement, {attributes: true, attributeFilter: ['class', 'data-aux-scheme']});
  const system = matchMedia('(prefers-color-scheme: dark)');
  system.addEventListener('change', changed);
  return () => (observer.disconnect(), system.removeEventListener('change', changed));
}

/** A theme's light, as the window paints it: the ground, the halo and core rising from a lower corner, a rim along the top. */
function Light({tile, look, className}: {tile: {tokens: Tokens; shades?: Shades | undefined}; look: Tokens; className: string}) {
  return <span className={`settings-theme-light ${className}`} style={lightStyle(tile, look)} data-effect={effectOf(look)} data-rim={auraOf(look).rim ? '' : undefined} aria-hidden />;
}

/** A slider that previews while it moves and applies where it is let go (the input's `change`). */
function Slider({row, value, min = 0, max = 1, onMove, onSet}: {row: {title: string; description?: string}; value: number; min?: number; max?: number; onMove(value: number): void; onSet(value: number): void}) {
  const input = useRef<HTMLInputElement>(null);
  const set = useRef(onSet);
  set.current = onSet;
  useEffect(() => {
    const element = input.current!;
    const released = () => set.current(element.valueAsNumber);
    element.addEventListener('change', released);
    return () => element.removeEventListener('change', released);
  }, []);
  return (
    <Row {...row}>
      <input ref={input} type="range" className="settings-range settings-range--theme" aria-label={row.title} aria-valuetext={percent(value)} min={min} max={max} step={0.01} value={value} onChange={event => onMove(event.currentTarget.valueAsNumber)} />
      <span className="settings-range__percentage" aria-hidden="true">{percent(value)}</span>
    </Row>
  );
}

/** The Theme and Customize theme sections, where the browser has the theme editor's calls. */
export function ThemeSections({env}: {env: Env}) {
  return has(env.prefs, 'getProfileTheme', 'getThemeState', 'previewTheme', 'applyTheme', 'cancelTheme') ? <Editor env={env} prefs={env.prefs} /> : null;
}

function Editor({env, prefs}: {env: Env; prefs: Api}) {
  const fail = (error: unknown) => env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not update the theme.')});
  const reloadAfterFailure = useRef(() => {});
  // A reply that brings the browser's shades of a theme repaints the tiles and stage that show it.
  const [, learned] = useReducer((count: number) => count + 1, 0);
  // The page edits the theme the window shows: its Space's own, where it has one, else the default.
  const scope = useRef<ThemeScope>('default');
  const [editor] = useState(() => themeEditor(prefs, error => (fail(error), reloadAfterFailure.current()), learned, () => scope.current));
  const [state, setState] = useState<ThemeState>();
  const [profile, setProfile] = useState<ProfileTheme>();
  const isSpace = profile?.spaceHasTheme === true;
  // What the page shows: the theme in use, or the one being dragged. `latest` holds it at once for the next edit.
  const [tokens, setTokens] = useState<Tokens>({version: 1});
  const latest = useRef(tokens);
  const show = (next: Tokens) => setTokens((latest.current = next));
  const [busy, setBusy] = useState<'save' | 'export' | 'import' | 'reset'>();
  const [name, setName] = useState('');
  const [editingId, setEditingId] = useState<string>();
  const [renamingId, setRenamingId] = useState<string>();
  const [renameText, setRenameText] = useState('');
  const [deleted, setDeleted] = useState<{preset: Preset; index: number; wasSelected: boolean}>();
  const chooser = useRef<HTMLInputElement>(null);
  const customizeRef = useRef<HTMLDivElement>(null);
  const renameHandled = useRef(false);
  const mode = useSyncExternalStore(watchMode, shownMode);

  const reload = async () => {
    try {
      const theme = await call<ProfileTheme>(prefs, 'getProfileTheme');
      scope.current = theme?.success && theme.spaceHasTheme ? 'space' : 'default';
      const next = await editor.load();
      setState(next);
      setProfile(theme?.success ? theme : undefined);
      if (!editor.isPreviewing) show({version: 1, ...next.tokens});
    } catch (error) {
      fail(error);
    }
  };
  reloadAfterFailure.current = () => void reload();
  useEffect(() => {
    void reload();
    // Another window, the native picker or the Mode row can change the theme: read it again unless a drag is under way.
    const refresh = () => (editor.isPreviewing ? undefined : void reload());
    const stopWatching = watchMode(refresh);
    window.addEventListener('focus', refresh);
    const leave = () => editor.leave();
    window.addEventListener('pagehide', leave);
    return () => {
      stopWatching();
      window.removeEventListener('focus', refresh);
      window.removeEventListener('pagehide', leave);
      editor.leave();
    };
  }, []);

  /** The browser's answer to an apply or reset is the theme now; this page follows its mode where that changed. */
  const applied = (reply: Applied) => {
    show({version: 1, ...reply.tokens});
    setState(before => before && {...before, tokens: reply.tokens});
    const scheme = schemeOf(reply.nativeScheme);
    if (reply.nativeScheme !== undefined && scheme !== asTheme(env.localStorage.getItem('theme'))) showScheme(env, scheme);
  };
  const failed = (error: unknown) => (fail(error), void reload());
  const move = (next: Tokens) => (show(next), editor.preview(next));
  const set = (next: Tokens) => (show(next), void editor.apply(next).then(applied, failed));
  const act = async (which: NonNullable<typeof busy>, work: () => Promise<unknown>) => {
    setBusy(which);
    await work().catch(failed);
    setBusy(undefined);
  };

  const savedThemes = state?.presets ?? [];
  const matchingSaved = savedThemes.find(each => isTile(tokens, each.tokens, true));
  const atLimit = savedThemes.length >= MAX_SAVED_THEMES;
  const canSaveNew = !atLimit || matchingSaved !== undefined;
  const nextAutoThemeName = () => {
    for (let n = 1; ; n += 1) {
      const candidate = t('Theme {1}', String(n));
      if (!savedThemes.some(each => each.name === candidate)) return candidate;
    }
  };
  const editing = editingId ? savedThemes.find(each => each.id === editingId) : undefined;
  const tiles = profile ? galleryOf(profile, savedThemes, tokens, editor.shadesOf(tokens)) : [];
  // Match saved themes on full look first so a saved theme sharing colors with a built-in highlights the saved tile.
  const current = tiles.find(tile => tile.saved && isTile(tokens, tile.tokens, true)) ?? tiles.find(tile => !tile.saved && isTile(tokens, tile.tokens));
  const colors = editableColors(tokens, mode, current?.shades, profile?.defaultColor);
  const roles = colorRoles(colors.length);
  const hasLight = colors.length > 1;
  const aura = auraOf(tokens);
  const isAura = hasLight && effectOf(tokens) === 'aura';
  const recolor = (next: readonly string[]) => withColors(latest.current, next);
  const replaced = (index: number, color: string) => colors.map((each, at) => (at === index ? color : each));
  const auraSlider = (row: {title: string; description?: string}, key: 'height' | 'spread' | 'glow', min: number): ReactNode => (
    <Slider row={row} value={aura[key]} min={min} onMove={value => move(withAura(latest.current, {[key]: value}))} onSet={value => set(withAura(latest.current, {[key]: value}))} />
  );

  const commitRename = (preset: Preset) => {
    if (renameHandled.current) return;
    renameHandled.current = true;
    const trimmed = renameText.trim();
    setRenamingId(undefined);
    if (!trimmed || trimmed === preset.name) return;
    void act('save', async () => {
      const next = await editor.save(trimmed, preset.tokens, preset.id);
      setState(before => ({...before, ...next}));
    });
  };

  // Saving a look identical to an existing saved theme selects that theme instead of creating a duplicate (even at 32 cap).
  const saveAsNew = (presetName: string) => {
    const existing = savedThemes.find(each => isTile(latest.current, each.tokens, true));
    if (existing) {
      setEditingId(undefined);
      setName('');
      setDeleted(undefined);
      if (current?.saved?.id !== existing.id) set(chooseTile(latest.current, existing.tokens, true));
      return;
    }
    if (atLimit) return;
    void act('save', async () => {
      const next = await editor.save(presetName, latest.current);
      setState(before => ({...before, ...next}));
      setName('');
      setEditingId(undefined);
      setDeleted(undefined);
    });
  };

  const deleteSaved = (preset: Preset) => {
    const index = Math.max(0, savedThemes.findIndex(each => each.id === preset.id));
    const wasSelected = current?.saved?.id === preset.id;
    if (editingId === preset.id) setEditingId(undefined);
    void act('save', async () => {
      const next = await editor.remove(preset.id);
      setState(before => ({...before, ...next}));
      setDeleted({preset, index, wasSelected});
    });
  };

  return (
    <>
      <Section title={SECTIONS.theme}>
        <Group>
          {isSpace ? (
            <Row {...ROWS.spaceTheme}>
              {/* The Space gives up its own theme and follows the default again; the page then edits the default. */}
              <button type="button" className="kit-button kit-button--outline" disabled={busy !== undefined || !state} onClick={() => void act('reset', async () => (setEditingId(undefined), applied(await editor.reset()), await reload()))}>
                {t('Use default theme')}
              </button>
            </Row>
          ) : null}
          <Row {...(isSpace ? ROWS.spaceThemeColors : ROWS.defaultTheme)} isStacked>
            <div className="settings-theme-gallery" role="group" aria-label={isSpace ? ROWS.spaceThemeColors.title : ROWS.defaultTheme.title}>
              {tiles.map(tile => {
                const preset = tile.saved;
                const tileLook = preset ? preset.tokens : tokens;
                const isRenaming = preset !== undefined && renamingId === preset.id;
                return (
                  <div key={tile.key} className="settings-theme-tile-wrap">
                    <button
                      type="button"
                      className="settings-theme-tile"
                      aria-pressed={tile === current}
                      onClick={() => {
                        if (isRenaming) return;
                        setEditingId(undefined);
                        if (tile !== current) set(chooseTile(latest.current, tile.tokens, Boolean(preset)));
                      }}>
                      <Light tile={tile} look={tileLook} className="settings-theme-tile__light" />
                      {isRenaming ? null : <span className="settings-theme-tile__name">{tile.name}</span>}
                    </button>
                    {isRenaming ? (
                      <input
                        type="text"
                        className="kit-input settings-theme-tile__rename"
                        aria-label={t('Theme name')}
                        maxLength={64}
                        value={renameText}
                        autoFocus
                        onFocus={event => event.currentTarget.select()}
                        onChange={event => setRenameText(event.currentTarget.value)}
                        onBlur={() => commitRename(preset)}
                        onKeyDown={event => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            commitRename(preset);
                          } else if (event.key === 'Escape') {
                            event.preventDefault();
                            renameHandled.current = true;
                            setRenamingId(undefined);
                          }
                        }}
                      />
                    ) : null}
                    {preset && !isRenaming ? (
                      <span className="settings-theme-tile__menu">
                        <RowMenu
                          label={t('Options for {1}', preset.name)}
                          trigger={{inside: true, className: 'settings-theme-tile__more', icon: <MoreHorizontal size={14} strokeWidth={2} aria-hidden />}}
                          actions={[
                            {
                              label: t('Edit'),
                              onPress: () => {
                                setEditingId(preset.id);
                                set(chooseTile(latest.current, preset.tokens, true));
                                customizeRef.current?.scrollIntoView({behavior: 'smooth', block: 'start'});
                              },
                            },
                            {
                              label: t('Rename'),
                              onPress: () => {
                                renameHandled.current = false;
                                setRenameText(preset.name);
                                setRenamingId(preset.id);
                              },
                            },
                            {
                              label: t('Delete'),
                              isDestructive: true,
                              hasDividerBefore: true,
                              onPress: () => deleteSaved(preset),
                            },
                          ]}
                        />
                      </span>
                    ) : null}
                  </div>
                );
              })}
            </div>
            {deleted ? (
              <div className="settings-theme-undo" role="status">
                <span>{t('Deleted “{1}”', deleted.preset.name)}</span>
                <button
                  type="button"
                  className="kit-button kit-button--ghost kit-button--sm"
                  disabled={busy !== undefined}
                  onClick={() => {
                    const restore = deleted;
                    void act('save', async () => {
                      const next = await editor.save(restore.preset.name, restore.preset.tokens, restore.preset.id, restore.index);
                      setState(before => ({...before, ...next}));
                      setDeleted(undefined);
                      if (restore.wasSelected) set(chooseTile(latest.current, restore.preset.tokens, true));
                    });
                  }}>
                  {t('Undo')}
                </button>
              </div>
            ) : null}
            {state?.highContrast ? <p className="settings-theme-note">{t('Your system contrast settings take priority over custom colors.')}</p> : null}
            {state?.reducedTransparency ? <p className="settings-theme-note">{t('Reduce Transparency is enabled. Glass remains opaque.')}</p> : null}
          </Row>
        </Group>
      </Section>
      <div ref={customizeRef}>
        <Section title={SECTIONS.customize}>
          <Group>
            <div className="settings-theme-stage">
              <Light tile={{tokens, shades: current?.shades ?? editor.shadesOf(tokens)}} look={tokens} className="settings-theme-stage__light" />
            </div>
            <Row {...ROWS.themeColors} isStacked>
              <div className="settings-theme-colors">
                {colors.map((color, index) => (
                  <HexColorField key={`${colors.length}:${index}`} label={roles[index]!} role={roles[index]!} wellLabel={t('{1} color', roles[index]!)} color={color}
                    onMove={next => move(recolor(replaced(index, next)))} onSet={next => set(recolor(replaced(index, next)))}
                    trailing={colors.length > 1 ? (
                      <button type="button" className="kit-button kit-button--ghost kit-button--icon" aria-label={t('Remove {1}', roles[index]!)} onClick={() => set(recolor(colors.filter((_, at) => at !== index)))}>
                        <X size={16} strokeWidth={1.75} aria-hidden />
                      </button>
                    ) : null} />
                ))}
                {colors.length < MAX_COLORS ? (
                  <button type="button" className="kit-button kit-button--outline settings-theme-colors__add" onClick={() => set(recolor(addedColor(colors).colors))}>
                    <Plus size={16} strokeWidth={1.75} aria-hidden />
                    {t('Add color')}
                  </button>
                ) : null}
              </div>
            </Row>
            {/* One color has no light to show, so it reads as Flat; choosing Aura then adds a core to light it. */}
            <Row {...ROWS.themeEffect}>
              <Select label={ROWS.themeEffect.title} value={hasLight ? effectOf(tokens) : 'flat'} options={EFFECTS} onChange={effect => set(withEffect(effect === 'aura' && !hasLight ? recolor(addedColor(colors).colors) : latest.current, effect))} />
            </Row>
            {isAura ? (
              <>
                {auraSlider(ROWS.auraHeight, 'height', 0.15)}
                {auraSlider(ROWS.auraSpread, 'spread', 0.2)}
                {auraSlider(ROWS.auraGlow, 'glow', 0)}
                <Row {...ROWS.auraOrigin}>
                  <Select label={ROWS.auraOrigin.title} value={aura.origin} options={ORIGINS} onChange={origin => set(withAura(latest.current, {origin}))} />
                </Row>
                <Row {...ROWS.auraRim}>
                  <Switch label={ROWS.auraRim.title} isOn={aura.rim} onChange={rim => set(withAura(latest.current, {rim}))} />
                </Row>
              </>
            ) : null}
            {tokens.tint ? (
              <Slider row={ROWS.tintStrength} value={tokens.tintStrength ?? 0} onMove={value => move(withTintStrength(latest.current, value))} onSet={value => set(withTintStrength(latest.current, value))} />
            ) : null}
            <Slider row={ROWS.grain} value={tokens.grain ?? 0} onMove={value => move(withGrain(latest.current, value))} onSet={value => set(withGrain(latest.current, value))} />
          </Group>
          <Group>
            <Row {...ROWS.savePreset}>
              {editing ? (
                <span className="settings-buttons">
                  <button
                    type="button"
                    className="kit-button kit-button--secondary"
                    disabled={busy !== undefined || isTile(latest.current, editing.tokens, true)}
                    onClick={() => void act('save', async () => {
                      const next = await editor.save(editing.name, latest.current, editing.id);
                      setState(before => ({...before, ...next}));
                      setEditingId(undefined);
                    })}>
                    {t('Update “{1}”', editing.name)}
                  </button>
                  <button
                    type="button"
                    className="kit-button kit-button--outline"
                    disabled={busy !== undefined || !canSaveNew}
                    title={!canSaveNew ? t('Remove a saved theme before adding another') : undefined}
                    onClick={() => saveAsNew(name.trim() || nextAutoThemeName())}>
                    {t('Save as new')}
                  </button>
                </span>
              ) : (
                <form className="settings-buttons" onSubmit={event => {
                  event.preventDefault();
                  saveAsNew(name.trim());
                }}>
                  <input type="text" className="kit-input settings-theme-name" aria-label={t('Theme name')} placeholder={t('Name')} maxLength={64} value={name} onChange={event => setName(event.target.value)} />
                  <button
                    type="submit"
                    className="kit-button kit-button--secondary"
                    disabled={!name.trim() || busy !== undefined || !canSaveNew}
                    title={!canSaveNew ? t('Remove a saved theme before adding another') : undefined}>
                    {t('Add to My Themes')}
                  </button>
                </form>
              )}
            </Row>
            <Row {...ROWS.themeFile}>
              <span className="settings-buttons">
                <button type="button" className="kit-button kit-button--outline" disabled={busy !== undefined} onClick={() => void act('export', async () => env.saveFile('aux-theme.json', exportedFile((await editor.exportPreset(latest.current)).preset.tokens)))}>
                  {t('Export')}
                </button>
                <button type="button" className="kit-button kit-button--outline" disabled={busy !== undefined} onClick={() => chooser.current?.click()}>
                  {t('Import…')}
                </button>
                <input ref={chooser} type="file" accept="application/json,.json" hidden aria-label={t('Theme file')} onChange={event => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (file) void act('import', async () => applied(await editor.apply(importedTokens(await file.text(), file.size))));
                }} />
              </span>
            </Row>
            {/* For a Space, going back is "Use default theme" above; this resets the default theme itself. */}
            {isSpace ? null : (
              <Row {...ROWS.resetTheme}>
                <button type="button" className="kit-button kit-button--outline" disabled={busy !== undefined || !state} onClick={() => void act('reset', async () => (setEditingId(undefined), applied(await editor.reset())))}>
                  {t('Reset')}
                </button>
              </Row>
            )}
          </Group>
        </Section>
      </div>
    </>
  );
}
