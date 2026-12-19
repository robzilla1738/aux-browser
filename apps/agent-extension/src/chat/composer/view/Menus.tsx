import {Asterisk, BookOpen, ChevronDown, ClipboardList, Columns2, Plus, ShieldCheck, Zap, type LucideIcon} from 'lucide-react';
import {createContext, Suspense, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode, type RefObject} from 'react';
import type {ProviderSetting} from '../../../../../shared/assistant-stream.ts';
import {fitThinkingLevel} from '../../../../../shared/thinking-level.ts';
import {focusFirstItem, moveBetweenItems, registerOpenMenu, useMenuFocus} from '../../../kit/menu-keys.ts';
import type {Placement} from '../../../kit/menu-position.ts';
import {MenuToggle} from '../../../kit/MenuToggle.tsx';
import {ProviderLogo} from '../../../kit/ProviderLogo.tsx';
import {useMenuBounds} from '../../../kit/use-menu-bounds.ts';
import {t, tSense} from '../../../strings/t.ts';
import type {Access, AccessMode} from '../access.ts';
import {ACCEPTED_FILES} from '../attachments.ts';
import {isNamedCodexConnection, modelOf, THINKING_WORDS, thinkingOf, type AvailableModel, type ModelChoice} from '../models.ts';

let loadedBodies: typeof import('./MenuBodies.tsx') | undefined;
let pendingBodies: Promise<typeof import('./MenuBodies.tsx')> | undefined;
/** Preloads the lazy menu bodies chunk once and caches it so subsequent opens mount synchronously without Suspense. */
export function preloadMenuBodies(): Promise<typeof import('./MenuBodies.tsx')> {
  return (pendingBodies ??= import('./MenuBodies.tsx').then(module => (loadedBodies = module)));
}
const warmMenuBodies = () => void preloadMenuBodies();
type MenuChildren = ReactNode | ((module: typeof import('./MenuBodies.tsx')) => ReactNode);

// Check the preload when the rows mount, after the trigger has rendered.
// A first click without hover may still need the chunk. Mount the rows and
// the keyboard focus helper together as soon as it arrives.
function MenuBody({children, menu, wantsFocus}: {children: MenuChildren; menu: RefObject<HTMLElement | null>; wantsFocus: RefObject<boolean>}) {
  const [bodies, setBodies] = useState(loadedBodies);
  const waiting = typeof children === 'function' && !bodies;
  useEffect(() => {
    if (waiting) void preloadMenuBodies().then(setBodies);
  }, [waiting]);
  if (waiting) return null;
  return (
    <Suspense fallback={null}>
      {typeof children === 'function' ? children(bodies!) : children}
      <FocusAfterSuspense menu={menu} wantsFocus={wantsFocus} />
    </Suspense>
  );
}

/** Where a menu's content is drawn when the page cannot hold it: the mini popup gives each menu a window of its own. */
export type MenuSurface = (menu: {isOpen: boolean; trigger: HTMLElement | null; width: number; maxHeight: number; takesFocus?: boolean; onClose(): void; children: ReactNode}) => ReactNode;
export const MenuSurfaceContext = createContext<MenuSurface | undefined>(undefined);

/** Closes the menu a row is in: a row that acts, rather than chooses, closes its menu itself. */
const MenuCloseContext = createContext<() => void>(() => {});
export const useMenuClose = () => useContext(MenuCloseContext);

/** Restores first-item keyboard focus after a cold-cache lazy menu body resolves inside Suspense. */
function FocusAfterSuspense({menu, wantsFocus}: {menu: RefObject<HTMLElement | null>; wantsFocus: RefObject<boolean>}) {
  useEffect(() => {
    if (!wantsFocus.current || !menu.current) return;
    wantsFocus.current = false;
    focusFirstItem(menu.current);
  }, [menu, wantsFocus]);
  return null;
}

/** `mark`: a drawn mark before the label (the provider's); `menuClassName`: the
 * popup's own class beside `kit-menu` (where it opens and how wide). */
/** `detail`: a word after the label in the muted ink (the model's effort beside its name). */
export function Menu({label, detail, mark, icon: Icon, isDisabled, width, maxHeight = 420, isIconOnly = false, isCompact = false, title, triggerClassName = 'kit-button kit-button--ghost kit-button--xs kit-button--pill composer-trigger', menuClassName, iconSize = 14, opened = 0, onOpenChange, onPreload, placement, children}: {opened?: number; /** Where it opens; by default below its trigger, or above it for the model menus. */ placement?: Placement; onOpenChange?(isOpen: boolean): void; onPreload?(): void; label: string; detail?: string | undefined; mark?: ReactNode; icon?: LucideIcon; isDisabled?: boolean; width?: number; maxHeight?: number; isIconOnly?: boolean; isCompact?: boolean; title?: string; triggerClassName?: string; menuClassName?: string; iconSize?: number; children: MenuChildren}) {
  const id = useId();
  const anchor = `--menu-${id.replaceAll(':', '')}`;
  const surface = useContext(MenuSurfaceContext);
  const [isOpen, setOpen] = useState(false);
  const updateOpen = (next: boolean) => (setOpen(next), onOpenChange?.(next));
  const menuWidth = width ?? (surface ? 288 : 280);
  const {trigger, popup, mounted} = useMenuBounds(isOpen, menuWidth, maxHeight, placement ?? 'around');
  const menuFocus = useMenuFocus();
  const wantsFocus = useRef(false);
  // A menu in a window of its own (the mini popup's) has no popover to say it opened: its items are focused as they
  // are drawn there, when the press on its trigger came from the keyboard (`detail` 0).
  const isByKeyboard = useRef(false);
  const surfaceList = useRef<HTMLDivElement | null>(null);
  const surfaceItems = useCallback((items: HTMLDivElement | null) => {
    surfaceList.current = items;
    if (!items || items.closest('[inert]')) return;
    if (isByKeyboard.current) {
      focusFirstItem(items);
      if (items.contains(items.ownerDocument.activeElement)) isByKeyboard.current = false;
    }
    return registerOpenMenu(items);
  }, []);
  const inside = (
    <>
      {mark}
      {Icon ? <Icon size={iconSize} strokeWidth={1.75} aria-hidden /> : null}
      {isIconOnly || isCompact ? null : <span className="composer-trigger__label">{label}</span>}
      {isIconOnly || isCompact || !detail ? null : <span className="composer-trigger__detail">{detail}</span>}
      {isIconOnly ? null : <ChevronDown className="composer-trigger__chevron" size={14} strokeWidth={1.75} aria-hidden />}
    </>
  );
  const shared = {
    type: 'button' as const,
    className: triggerClassName,
    disabled: isDisabled,
    ...(onPreload ? {onPointerEnter: onPreload, onFocus: onPreload} : {}),
    ...(isOpen ? {} : {title: title ?? (isCompact ? label : undefined)}),
    ...(isIconOnly || isCompact ? {'aria-label': label} : {}),
  };
  const closePopover = () => {
    const menu = document.getElementById(id);
    if (menu?.matches(':popover-open')) menu.hidePopover();
  };
  // `opened` rises when the page itself asks for the menu (a new chat that first picks its Project): it opens as a
  // press on its trigger would, each time the number changes, waiting if the trigger mounts disabled.
  const lastOpened = useRef(0);
  useEffect(() => {
    if (!opened || opened === lastOpened.current || isDisabled) return;
    lastOpened.current = opened;
    onPreload?.();
    if (surface) return updateOpen(true);
    const menu = document.getElementById(id);
    if (menu && !menu.matches(':popover-open')) menu.showPopover();
  }, [opened, isDisabled]);
  if (surface)
    return (
      <>
        <button ref={trigger} {...shared} aria-haspopup="menu" aria-expanded={isOpen} onClick={event => ((isByKeyboard.current = event.detail === 0), updateOpen(!isOpen))}>
          {inside}
        </button>
        {surface({
          isOpen,
          trigger: trigger.current,
          width: menuWidth,
          maxHeight,
          onClose: () => updateOpen(false),
          children: isOpen ? (
            <MenuCloseContext value={() => updateOpen(false)}>
              <div ref={surfaceItems} className="kit-menu__keys" onKeyDown={moveBetweenItems}>
                <MenuBody menu={surfaceList} wantsFocus={isByKeyboard}>{children}</MenuBody>
              </div>
            </MenuCloseContext>
          ) : null,
        })}
      </>
    );
  return (
    <>
      <button ref={trigger} {...shared} aria-haspopup="menu" aria-expanded={isOpen} popoverTarget={id} style={{anchorName: anchor}} onClick={event => (menuFocus.onClick(event), (wantsFocus.current = event.detail === 0))}>
        {inside}
      </button>
      {/* Its contents mount as it opens, so a page with several closed menus stays light (the page-performance pass). */}
      <div ref={popup} id={id} popover="auto" data-menu-open={isOpen ? 'true' : undefined} className={menuClassName ? `kit-menu ${menuClassName}` : 'kit-menu'} style={{positionAnchor: anchor}} onKeyDown={moveBetweenItems} onToggle={event => {
        if (event.target !== event.currentTarget) return;
        menuFocus.onToggle(event);
        if (event.newState === 'open' && event.currentTarget.contains(document.activeElement)) wantsFocus.current = false;
      }} onBeforeToggle={event => {
        // React bubbles this event from a provider submenu. It must not unmount the parent contents.
        if (event.target !== event.currentTarget) return;
        menuFocus.onBeforeToggle(event);
        if (event.newState === 'closed') wantsFocus.current = false;
        updateOpen(event.newState === 'open');
      }}>
        {mounted ? (
          <MenuCloseContext value={closePopover}>
            {!placement && <MenuToggle label={label} icon={inside} chip={isIconOnly ? undefined : triggerClassName} />}
            <div className="kit-menu__body">
              <MenuBody menu={popup} wantsFocus={wantsFocus}>{children}</MenuBody>
            </div>
          </MenuCloseContext>
        ) : null}
      </div>
    </>
  );
}

export const ACCESS_MODES: {mode: AccessMode; label: string; hint: string; icon: LucideIcon; shortcutKey: string}[] = [
  {mode: 'read-only', label: t('Read only'), hint: t('Looks, and changes nothing.'), icon: BookOpen, shortcutKey: 'r'},
  {mode: 'guard', label: t('Auto'), hint: t('Asks before it changes anything.'), icon: ShieldCheck, shortcutKey: 'a'},
  {mode: 'full-access', label: t('Full access'), hint: t('Acts without asking.'), icon: Asterisk, shortcutKey: 'f'},
];

/** `count`: the Project's chats, where the page knows them; shown after its name as the Library's Projects view does. */
export type ProjectChoice = {id: string; name: string; count?: number};

/** What lets the menu pick or make a Project by itself (a new chat opened to choose its Project first). */
export type ProjectPicker = {
  /** Rises each time the page asks for the menu to open. */
  opened: number;
  create(name: string): void;
  /** A Project was chosen or made: the message field takes the keyboard back. */
  onChosen(): void;
};

export type PlanSwitch = {isOn: boolean; buildItem?: ReactNode; onChange(isOn: boolean): void};

export function AccessMenu({access, plan, isCompact = false, opened = 0, onChange}: {access: Access; plan?: PlanSwitch; isCompact?: boolean; /** Rises when a shortcut or `/access` asks for the menu. */ opened?: number; onChange(access: Access): void}) {
  const current = ACCESS_MODES.find(option => option.mode === access.mode) ?? ACCESS_MODES[1]!;
  const trigger = plan?.isOn ? {label: t('Plan mode'), icon: ClipboardList} : current;
  const detail = !plan?.isOn && access.mode === 'full-access' && access.finalConfirm ? t('Ask before acting') : undefined;
  return (
    <Menu label={trigger.label} detail={detail} icon={trigger.icon} isCompact={isCompact} opened={opened} onPreload={warmMenuBodies} title={detail ? `${trigger.label} · ${detail}` : undefined} triggerClassName="kit-button kit-button--ghost kit-button--xs kit-button--pill composer-trigger composer-trigger--access">
      {({AccessRows}) => (
        <AccessRows access={access} plan={plan} onChange={onChange} />
      )}
    </Menu>
  );
}

const MODEL_LIST_WIDTH = 260;

/** What lets a new chat's message go to several models at once: the models chosen (none while Compare is off), and the change. */
export type CompareChoice = {chosen: readonly ModelChoice[] | undefined; onChange(chosen: readonly ModelChoice[] | undefined): void;
  /** What comparing does where the chat will work, said under the row while it is on. */
  note?: string | undefined};

/** A choice above the models that is none of them (Continue in Aux's "Same tool"): its mark, name and line of help. */
export type OtherModelChoice = {label: string; hint?: string; mark?: ReactNode; isChosen: boolean; onChoose(): void};

export type ServiceTier = 'auto' | 'default' | 'priority' | 'flex';
/** A chat's provider options beside its model (the session's `runtimeConfig`, a new chat's choices); null or absent is the
 * model's own default. */
export type RuntimeOptions = {serviceTier?: ServiceTier | null; temperature?: number | null; reasoningSummary?: 'auto' | 'concise' | 'detailed' | 'off' | null; webSearch?: boolean | null};

/** A model's effort as the model menu shows it (7.1): every level it takes, the one chosen (a saved level the model no
 * longer takes fitted as the daemon fits it), and its fast mode. */
export function effortOf(available: readonly AvailableModel[] | undefined, current: ModelChoice | undefined) {
  const {levels: shown, hasFastMode} = thinkingOf(available, current);
  return {shown, selected: fitThinkingLevel(shown, current?.thinkingLevel), hasFastMode, isFast: hasFastMode && current?.fastMode === true, has: current !== undefined && (shown.length > 0 || hasFastMode)};
}

/** `onEffort`: a new effort or fast mode for the chosen model, where that differs from choosing a model (the chat's).
 * `other`: a choice above the models that is none of them; while it is chosen the chip names it. */
export function ModelMenu({available, current, needsImages = false, compare, providerSettings, providerOptions, onProviderOption, onChoose, onEffort, onSettings, other, runtimeOptions, onRuntimeOptions, opened = 0}: {available: readonly AvailableModel[] | undefined; current: ModelChoice | undefined; needsImages?: boolean; runtimeOptions?: RuntimeOptions | undefined; onRuntimeOptions?(patch: RuntimeOptions): void; /** Rises when a shortcut or `/model` asks for the menu. */ opened?: number; compare?: CompareChoice | undefined; providerSettings?: readonly ProviderSetting[] | undefined; providerOptions?: readonly import('../context-meter.ts').ProviderOption[]; onProviderOption?(id: string, value: string): Promise<void>; onChoose(model: ModelChoice): void; onEffort?(model: ModelChoice): void; onSettings?(): void; other?: OtherModelChoice}) {
  const surface = useContext(MenuSurfaceContext);
  const [isNarrow, setNarrow] = useState(() => window.matchMedia('(max-width: 520px)').matches);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 520px)');
    const changed = () => setNarrow(media.matches);
    media.addEventListener('change', changed);
    return () => media.removeEventListener('change', changed);
  }, []);
  const chosenModels = compare?.chosen;
  const chosen = modelOf(available, current);
  const name = chosen && [isNamedCodexConnection(chosen.provider) ? chosen.providerName : undefined, chosen.shortName || chosen.name].filter(Boolean).join(' · ');
  const isComparing = (chosenModels?.length ?? 0) > 1;
  const comparedNames = chosenModels?.map(each => modelOf(available, each)?.name ?? each.modelId).join(', ');
  const label = other?.isChosen ? other.label : isComparing ? tSense('count', '{1} models', chosenModels!.length) : (name ?? (available?.length === 0 ? t('No model') : t('Model')));
  // Compared models each think at their own level: the chip names no effort then.
  const effort = isComparing ? undefined : effortOf(available, current);
  const detail = effort?.shown.length ? (THINKING_WORDS[effort.selected] ?? effort.selected) : undefined;
  const mark = other?.isChosen ? other.mark : isComparing ? (
    <Columns2 size={16} strokeWidth={1.75} aria-hidden />
  ) : chosen ? (
    <>
      <ProviderLogo provider={chosen.provider} size={16} />
      {effort?.isFast || runtimeOptions?.serviceTier === 'priority' ? <Zap size={14} strokeWidth={1.75} className="composer-trigger__mark" role="img" aria-label={t('Fast mode')} /> : null}
    </>
  ) : null;
  const triggerClassName = 'kit-button kit-button--ghost kit-button--xs kit-button--pill composer-trigger composer-trigger--model';
  return (
    <Menu label={label} detail={detail} mark={mark} width={surface ? 280 : MODEL_LIST_WIDTH} maxHeight={surface ? 360 : 480} triggerClassName={triggerClassName} menuClassName="kit-menu--model" opened={opened} onPreload={warmMenuBodies} title={isComparing ? comparedNames : [label, detail].filter(Boolean).join(' · ')}>
      {({ModelMenuBody}) => (
        <ModelMenuBody available={available} current={current} needsImages={needsImages} compare={compare} providerSettings={providerSettings} providerOptions={providerOptions} onProviderOption={onProviderOption} onChoose={onChoose} onEffort={onEffort} onSettings={onSettings} other={other} runtimeOptions={runtimeOptions} onRuntimeOptions={onRuntimeOptions} isNarrow={isNarrow} />
      )}
    </Menu>
  );
}

export type AttachChoices = {
  tabs?: {
    list(): Promise<readonly {id: string; name: string; url: string}[]>;
    choose(id: string): Promise<void>;
  };
  trigger?: string;
  /** The incognito row, where the host lets the mode be chosen. */
  incognito?: {isOn: boolean; canChange: boolean; onChange(isOn: boolean): void};
  /** The folder picker, where the host has one: `Aux.pickDirectory` through the bridge. */
  pickFolder?(): Promise<{status?: string; path?: string}>;
  /** Annotated bug-repro recording of the active browser tab. */
  recordClip?(): void;
  selectScreen?(): void;
  /** The host's own words for the rows, where they differ (the mini popup's, `mini-popup.md` 4.1). */
  words?: {upload: string; incognitoHint: string};
  prompts?: {save?: () => void; show(): void; history?: () => void};
  /** An open chat's MCP servers, where the person's servers reach it (chat-mcp.ts). */
  mcp?: import('../chat-mcp.ts').McpChoices | undefined;
};

export const ROUND_ICON = 'kit-button kit-button--ghost kit-button--icon-sm kit-button--pill';

export type ProjectChooser = {projects: readonly ProjectChoice[]; current: string | null; picker?: ProjectPicker | undefined; onChoose(projectId: string): void};

/** Where a new chat will work when a folder was chosen for it (Work in folder): its Project's name, and the folder within
 * it when that isn't the Project's own (`folder`, as `folderLabel` says it), with its full `path`. */
export type WorkingIn = {name: string; folder: string | undefined; path: string};

/** The + at the start of the composer's row: a plain glyph, as every control in that row is; with a Project chosen, its
 * name beside it, and the folder the chat works in when that isn't the Project's own, so where the chat will go stays in
 * sight. `workIn`: a new chat can be set to work in a folder. */
export function PlusMenu({choices, isStreaming, project, working, workIn, onFiles, onFilePickerChange, onFolder}: {
  choices: AttachChoices; isStreaming: boolean; project?: ProjectChooser | undefined; working?: WorkingIn | undefined; workIn?: ((path: string) => void) | undefined;
  onFiles(files: File[]): void; onFilePickerChange?(open: boolean): void; onFolder(path: string): void;
}) {
  const inWindow = useContext(MenuSurfaceContext) !== undefined;
  // The page asked for the Projects (a new chat that first picks one): the menu opens at them.
  const isAskedForProject = useRef(false);
  useEffect(() => void (project?.picker?.opened ? (isAskedForProject.current = true) : undefined), [project?.picker?.opened]);
  const chosenName = project?.projects.find(each => each.id === project.current)?.name ?? working?.name;
  const chooser = useRef<HTMLInputElement>(null);
  const closeAfterPicking = useRef<(() => void) | undefined>(undefined);
  const finish = useCallback(() => {
    const close = closeAfterPicking.current;
    closeAfterPicking.current = undefined;
    onFilePickerChange?.(false);
    close?.();
  }, [onFilePickerChange]);
  const watchChooser = useCallback((input: HTMLInputElement | null) => {
    if (!input) return;
    chooser.current = input;
    input.addEventListener('cancel', finish);
    return () => {
      input.removeEventListener('cancel', finish);
      chooser.current = null;
      closeAfterPicking.current = undefined;
      onFilePickerChange?.(false);
    };
  }, [finish, onFilePickerChange]);
  const fileInput = <input ref={watchChooser} type="file" multiple hidden accept={ACCEPTED_FILES} aria-label={t('Files to attach')} onChange={event => {
    const files = [...(event.target.files ?? [])];
    event.target.value = '';
    finish();
    onFiles(files);
  }} />;
  const pickFiles = (close: () => void) => {
    if (!chooser.current) return;
    onFilePickerChange?.(true);
    if (inWindow) closeAfterPicking.current = close;
    chooser.current.click();
    if (!inWindow) close();
  };
  return (
    <>
      <Menu
        label={chosenName ?? choices.trigger ?? t('Add attachment')}
        detail={chosenName ? working?.folder : undefined}
        title={chosenName ? (working?.folder ? t('{1}, working in {2}: attach files, choose a Project, and more', chosenName, working.path) : t('{1}: attach files, choose a Project, and more', chosenName)) : t('Attach files, choose a Project, and more')}
        icon={Plus}
        iconSize={16}
        isIconOnly={!chosenName}
        width={inWindow ? 240 : 300}
        menuClassName="kit-menu--plus"
        opened={project?.picker?.opened ?? 0}
        onPreload={warmMenuBodies}
        triggerClassName={chosenName ? 'kit-button kit-button--ghost kit-button--xs kit-button--pill composer-trigger composer-trigger--plus composer-row__lead' : `${ROUND_ICON} composer-row__lead`}
      >
        {({PlusRows}) => (
          <>
            <PlusRows choices={choices} isStreaming={isStreaming} project={project} working={working} workIn={workIn} isAskedForProject={isAskedForProject} onFiles={pickFiles} onFolder={onFolder} />
            {/* The native picker needs a user activation from the input's own document. */}
            {inWindow ? fileInput : null}
          </>
        )}
      </Menu>
      {inWindow ? null : fileInput}
    </>
  );
}
