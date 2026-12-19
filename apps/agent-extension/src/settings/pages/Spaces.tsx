import {Check} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';
import {call, has, useLoaded, type Env} from '../env.ts';
import {Dialog, Failed, Group, moveBetweenRadios, Page, Row, RowMenu, Section, Skeleton, Spinner, Switch, type MenuAction} from '../kit/Kit.tsx';
import {plainMessage} from '../toasts.ts';
import {describeSpace, importedSummary, reviewNote, reviewOf, ROWS, sharedSignInsLine, signInChoices, spaceLabel, SPACES_FILE_TYPE, type Exported, type Imported, type ListedSpace, type MoveSpaceSignInsRequest, type MoveSpaceSignInsResult, type Review, type SignInGroup, type SpacesList} from './spaces.ts';
import {t} from '../../strings/t.ts';
import './spaces.css';

type Pickers = {showOpenFilePicker?(options: {types: (typeof SPACES_FILE_TYPE)[]; multiple: false}): Promise<{getFile(): Promise<File>}[]>};
const pickers = window as unknown as Pickers;
const isCancel = (error: unknown) => (error as {name?: string})?.name === 'AbortError';
const input = async (env: Env) => ({accountId: (await env.daemon.binding()).accountId});
/** A failure's own words for a toast's second line, where they read as a sentence (toasts.ts). */
const because = (error: unknown) => {
  const description = plainMessage(error, '');
  return description ? {description} : {};
};

export function Spaces({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const list = useLoaded(async () => (await daemon.query('spaces.list', await input(env))) as SpacesList);
  const [changing, setChanging] = useState<string>();
  const [isMoving, setMoving] = useState(false);
  const [picking, setPicking] = useState<{space: ListedSpace; groups: SignInGroup[]; targetGroupKey: string}>();
  const [review, setReview] = useState<Omit<Review, 'chosen'> & {chosen: Set<number>; rawText: string}>();
  const [isBusy, setBusy] = useState(false);
  /** An export under way: one at a time. */
  const [isExporting, setExporting] = useState(false);
  const [failure, setFailure] = useState('');
  const chooser = useRef<HTMLInputElement>(null);
  const highlighted = env.query.get('space') ?? undefined;
  const syncRows = useRef<HTMLDivElement>(null);
  const shown = useRef<string | undefined>(undefined);

  // The Space the page was opened for (the Space menu's Sync and Export…): brought into view once and flashed as search
  // flashes a field, on its name.
  useEffect(() => {
    const value = list.value;
    if (!highlighted || !value || shown.current === highlighted) return;
    const at = value.spaces.findIndex(space => space.spaceId === highlighted);
    const row = at < 0 ? undefined : syncRows.current?.querySelectorAll('.settings-group > .settings-row')[at + (value.syncing ? 0 : 1)];
    const name = row?.querySelector<HTMLElement>('.settings-row__title');
    if (!name) return;
    shown.current = highlighted;
    name.scrollIntoView({block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'});
    name.classList.add('settings-flash');
  }, [highlighted, list.value]);

  const setSync = async (spaceId: string, sync: boolean) => {
    setChanging(spaceId);
    try {
      await daemon.mutate('spaces.setSync', {...await input(env), spaceId, sync});
      list.reread();
    } catch (error) {
      toaster.show({kind: 'error', title: t('Couldn’t change whether this Space syncs.'), ...because(error)});
    }
    setChanging(undefined);
  };

  const canMoveSignIns = has(env.prefs, 'moveSpaceSignIns');
  const moveSignIns = async (spaceId: string, targetGroupKey?: string) => {
    if (isMoving || !has(env.prefs, 'moveSpaceSignIns')) return;
    setMoving(true);
    try {
      const request: MoveSpaceSignInsRequest = targetGroupKey ? {spaceId, targetGroupKey} : {spaceId};
      const outcome = await call<MoveSpaceSignInsResult>(env.prefs, 'moveSpaceSignIns', request);
      if (outcome?.moved) list.reread();
    } catch (error) {
      toaster.show({kind: 'error', title: t('Couldn’t change sign-ins for this Space.'), ...because(error)});
    } finally {
      setMoving(false);
    }
  };

  const spaceActions = (space: ListedSpace, allSpaces: readonly ListedSpace[]): MenuAction[] => {
    const signIn: MenuAction[] = [];
    if (canMoveSignIns) {
      const {canSeparate, otherGroups} = signInChoices(space, allSpaces);
      if (canSeparate) {
        signIn.push({key: 'separate', label: t('Use separate sign-ins…'), isDisabled: isMoving, onPress: () => void moveSignIns(space.spaceId)});
      }
      if (otherGroups.length === 1 || otherGroups.length === 2) {
        for (const group of otherGroups) {
          signIn.push({key: `share:${group.groupKey}`, label: t('Share sign-ins with {1}…', group.name), isDisabled: isMoving, onPress: () => void moveSignIns(space.spaceId, group.groupKey)});
        }
      } else if (otherGroups.length >= 3) {
        signIn.push({key: 'change', label: t('Change sign-ins…'), isDisabled: isMoving, onPress: () => setPicking({space, groups: otherGroups, targetGroupKey: otherGroups[0]!.groupKey})});
      }
    }
    return [
      ...signIn,
      {key: 'export-space', label: t('Export this Space…'), isDisabled: isExporting, hasDividerBefore: signIn.length > 0, onPress: () => void save([space.spaceId], 'spaces')},
      {key: 'export-bookmarks', label: t('Export as bookmarks…'), isDisabled: isExporting, onPress: () => void save([space.spaceId], 'bookmarks')},
    ];
  };

  /** Saves an export as a download, as Aux's other exports are. The save panel (`showSaveFilePicker`) gave the page write
   * access to the file it made, which Chromium asks the person about ("this site can see edits you make"): nothing here
   * edits the file after it is saved. */
  const save = async (spaceIds: string[], format: 'spaces' | 'bookmarks') => {
    if (isExporting) return;
    setExporting(true);
    try {
      const file = (await daemon.mutate('spaces.export', {...await input(env), spaceIds, format})) as Exported;
      env.saveFile(file.fileName, file.text);
      toaster.show({kind: 'success', title: t('Exported.')});
    } catch (error) {
      toaster.show({kind: 'error', title: t('Couldn’t export Spaces.'), ...because(error)});
    }
    setExporting(false);
  };

  const read = async (file: File) => {
    setFailure('');
    try {
      const rawText = await file.text();
      const found = reviewOf(rawText, list.value?.spaces.map(space => space.spaceId) ?? []);
      setReview({...found, rawText, chosen: new Set(found.chosen)});
    } catch (error) {
      setFailure(plainMessage(error, t('This file can’t be read.')));
    }
  };

  const choose = async () => {
    if (!pickers.showOpenFilePicker) return chooser.current?.click();
    try {
      const [handle] = await pickers.showOpenFilePicker({types: [SPACES_FILE_TYPE], multiple: false});
      if (handle) await read(await handle.getFile());
    } catch (error) {
      if (!isCancel(error)) setFailure(plainMessage(error, t('This file can’t be read.')));
    }
  };

  const runImport = async () => {
    if (!review || isBusy) return;
    setBusy(true);
    try {
      const result = (await daemon.mutate('spaces.import', {...await input(env), text: review.rawText, indexes: [...review.chosen]})) as Imported;
      setReview(undefined);
      toaster.show({kind: 'success', title: importedSummary(result)});
      list.reread();
    } catch (error) {
      toaster.show({kind: 'error', title: t('Couldn’t import Spaces.'), ...because(error)});
    }
    setBusy(false);
  };

  if (list.failure) return <Page title={t('Spaces')}><Failed title={t('Spaces couldn’t be read.')} description={list.failure} onRetry={list.retry} /></Page>;
  const spaces = list.value?.spaces;
  const all = spaces?.map(space => space.spaceId) ?? [];
  return (
    <Page title={t('Spaces')}>
      <div ref={syncRows} className="settings-spaces__sync">
        <Section title={t('Sync')}>
          <Group>
            {list.value && !list.value.syncing ? (
              <Row title={t('Sync is off')} description={t('These choices apply once Sync and Spaces and pins are on in Account.')}>
                <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => env.navigate('account')}>
                  {t('Account')}
                </button>
              </Row>
            ) : null}
            {spaces
              ? spaces.map(space => (
                  <Row key={space.spaceId} title={spaceLabel(space)} description={describeSpace(space, spaces)}>
                    <span className="settings-buttons">
                      <Switch label={t('Sync this Space')} isOn={space.sync} isDisabled={changing === space.spaceId} onChange={sync => void setSync(space.spaceId, sync)} />
                      <RowMenu label={t('More for this Space')} actions={spaceActions(space, spaces)} />
                    </span>
                  </Row>
                ))
              : [0, 1].map(key => (
                  // A Space's row as it will draw: its name and line, the switch and the menu button's room.
                  <div key={key} className="settings-row" aria-hidden>
                    <span className="settings-row__label settings-spaces__placeholder">
                      <Skeleton width={112} height={14} />
                      <Skeleton width={192} height={12} />
                    </span>
                    <span className="settings-row__control settings-buttons">
                      <Skeleton width={40} height={20} radius="999px" />
                      <span className="kit-button kit-button--ghost kit-button--icon-sm" />
                    </span>
                  </div>
                ))}
          </Group>
        </Section>
      </div>
      <Section title={t('Export and import')}>
        <Group>
          <Row title={ROWS.exportAll.title} description={ROWS.exportAll.description}>
            <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={!all.length || isExporting} aria-busy={isExporting} onClick={() => void save(all, 'spaces')}>
              {t('Export…')}
            </button>
          </Row>
          <Row title={ROWS.bookmarks.title} description={ROWS.bookmarks.description}>
            <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={!all.length || isExporting} aria-busy={isExporting} onClick={() => void save(all, 'bookmarks')}>
              {t('Export…')}
            </button>
          </Row>
          <Row title={ROWS.import.title} description={ROWS.import.description}>
            <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={!spaces} onClick={() => void choose()}>
              {t('Import…')}
            </button>
            <input
              ref={chooser}
              type="file"
              accept=".auxspaces,.json,application/json"
              hidden
              aria-label={t('Spaces file')}
              onChange={event => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void read(file);
              }}
            />
          </Row>
          {failure ? (
            <p className="settings-row settings-alert" role="alert">
              {failure}
            </p>
          ) : null}
        </Group>
      </Section>
      <Dialog
        title={t('Change sign-ins')}
        description={picking ? t('Choose which sign-ins, cookies, history, and extensions “{1}” uses.', spaceLabel(picking.space)) : undefined}
        isOpen={!!picking}
        width={440}
        onClose={() => setPicking(undefined)}
        footer={
          <>
            <button type="button" className="kit-button kit-button--secondary" onClick={() => setPicking(undefined)}>
              {t('Cancel')}
            </button>
            <button
              type="button"
              className="kit-button kit-button--default"
              disabled={isMoving || !picking?.targetGroupKey}
              onClick={() => {
                if (!picking) return;
                const {space, targetGroupKey} = picking;
                setPicking(undefined);
                void moveSignIns(space.spaceId, targetGroupKey);
              }}
            >
              {t('Continue')}
            </button>
          </>
        }
      >
        {picking ? (
          <div
            className="settings-options settings-spaces__sign-in-options"
            role="radiogroup"
            aria-label={t('Sign-ins')}
            onKeyDown={event => moveBetweenRadios(event, picking.groups.map(group => group.groupKey), picking.targetGroupKey, targetGroupKey => setPicking(current => (current ? {...current, targetGroupKey} : undefined)))}
          >
            {picking.groups.map(group => {
              const isChosen = picking.targetGroupKey === group.groupKey;
              const detail = sharedSignInsLine(group.members.slice(1));
              return (
                <button key={group.groupKey} type="button" role="radio" aria-checked={isChosen} tabIndex={isChosen ? 0 : -1} className="settings-option settings-option--choice" onClick={() => setPicking(current => (current ? {...current, targetGroupKey: group.groupKey} : undefined))}>
                  <span>
                    <strong>{group.name}</strong>
                    {detail ? <small>{detail}</small> : null}
                  </span>
                  {isChosen ? <Check size={16} strokeWidth={1.75} aria-hidden /> : null}
                </button>
              );
            })}
          </div>
        ) : null}
      </Dialog>
      <Dialog
        title={t('Import Spaces')}
        description={review ? reviewNote(review, review.chosen.size) : undefined}
        isOpen={!!review}
        canDismiss={!isBusy}
        onClose={() => setReview(undefined)}
        why={review && !isBusy && !review.chosen.size ? t('Choose at least one Space to import.') : undefined}
        footer={
          <>
            <button type="button" className="kit-button kit-button--secondary" disabled={isBusy} onClick={() => setReview(undefined)}>
              {t('Cancel')}
            </button>
            <button type="button" className="kit-button kit-button--default" disabled={isBusy || !review?.chosen.size} aria-busy={isBusy} onClick={() => void runImport()}>
              {isBusy ? <Spinner /> : null}
              {t('Import')}
            </button>
          </>
        }
      >
        <div className="settings-spaces__choices">
          {review?.rows.map(row => (
            <label key={row.index} className="settings-spaces__choice">
              <input
                type="checkbox"
                className="kit-checkbox"
                checked={review.chosen.has(row.index)}
                onChange={event => {
                  const chosen = new Set(review.chosen);
                  if (event.target.checked) chosen.add(row.index);
                  else chosen.delete(row.index);
                  setReview({...review, chosen});
                }}
              />
              <span>
                <span className="settings-spaces__name">{row.name}</span>
                <span className="settings-spaces__detail">{row.detail}</span>
              </span>
            </label>
          ))}
        </div>
      </Dialog>
    </Page>
  );
}
