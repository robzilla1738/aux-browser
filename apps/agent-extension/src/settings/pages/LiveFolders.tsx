// Settings › Live folders: sidebar folders the daemon fills from a feed or a GitHub search (apps/shared/live-folder.ts). The
// folders (check now, mark all read, edit, stop updating, put one that isn't in this Mac's sidebar into a Space), how GitHub
// is reached, and the New and Edit dialog the address opens (`?new=1&space=…&url=…` from the sidebar's + menu, `?edit=<id>`).
import {GitPullRequest, Rss} from 'lucide-react';
import {useEffect, useId, useRef, useState, type ReactNode} from 'react';
import {call, has, useLoaded, type Env} from '../env.ts';
import {BackLink, Dialog, Failed, Group, Page, Row, RowMenu, Section, Select, Skeleton, Spinner} from '../kit/Kit.tsx';
import {plainMessage} from '../toasts.ts';
import {isReference, keyPlaceholder} from './connect.ts';
import {checked, describeRow, dialogOf, draftOf, feedChoices, githubFilterName, githubStatus, isTyped, localizedDefaultTitle, localizedSourceLabel, previewItems, startingSpace, stateLine, type DialogAsked, type Draft, type FeedChoice} from './live-folders.ts';
import {GITHUB_FILTERS, type GitHubConnection, type LiveFolderList, type LiveFolderRow, type LivePreview, type LiveSourceKind} from '../../../../shared/live-folder.ts';
import {t} from '../../strings/t.ts';
import './live-folders.css';

const input = async (env: Env) => ({accountId: (await env.daemon.binding()).accountId});
const because = (error: unknown) => {
  const description = plainMessage(error, '');
  return description ? {description} : {};
};
const PREVIEW_DELAY_MS = 400;

/** The Space the window showing Settings is in, read once: where a folder goes unless the person chooses another. */
function useWindowSpace({prefs}: Env) {
  const [spaceId, setSpaceId] = useState<string>();
  useEffect(() => {
    if (!has(prefs, 'getOrganizationSnapshot')) return;
    let isCurrent = true;
    void call<{spaceId?: unknown} | undefined>(prefs, 'getOrganizationSnapshot').then(
      reply => void (isCurrent && typeof reply?.spaceId === 'string' && setSpaceId(reply.spaceId)), () => {});
    return () => void (isCurrent = false);
  }, [prefs]);
  return spaceId;
}

function Mark({kind}: {kind: LiveSourceKind}) {
  const Icon = kind === 'feed' ? Rss : GitPullRequest;
  return <span className="settings-tile-mark" aria-hidden><Icon size={16} strokeWidth={1.75} /></span>;
}

/** A dialog field: its label over its control. */
const Field = ({label, children}: {label: string; children: ReactNode}) => (
  <label className="settings-field">
    <span>{label}</span>
    {children}
  </label>
);

/** A row while the list loads: the mark, a name and its two lines, so nothing moves as it arrives. */
const Placeholder = () => (
  <div className="settings-row settings-mark-row settings-live-folders__row" aria-hidden>
    <Skeleton width={32} height={32} radius="calc(var(--aux-radius-lg) * var(--aux-corner-extent))" />
    <span className="settings-row__label settings-placeholder-lines">
      <Skeleton width={128} height={14} />
      <Skeleton width={208} height={12} />
      <Skeleton width={160} height={12} />
    </span>
  </div>
);

/** A plain row while GitHub's connection loads: a title and its line, the shape of the rows that replace it. */
const RowPlaceholder = () => (
  <div className="settings-row" aria-hidden>
    <span className="settings-row__label settings-placeholder-lines">
      <Skeleton width={96} height={14} />
      <Skeleton width={208} height={12} />
    </span>
  </div>
);

export function LiveFolders({env}: {env: Env}) {
  const {daemon, toaster} = env;
  // Opening the page asks afresh how GitHub is reached (which may read a 1Password reference or ask gh); a list read again
  // because something changed reports what the daemon holds.
  const checkGithub = useRef(true);
  const list = useLoaded(async () => {
    const check = checkGithub.current;
    checkGithub.current = false;
    try {
      return (await daemon.query('liveFolders.list', {...await input(env), ...check ? {checkGithub: true} : {}})) as LiveFolderList;
    } catch (error) {
      checkGithub.current ||= check;
      throw error;
    }
  });
  // A folder filled, checked or changed in the sidebar or on another Mac shows at once: the daemon says `live-folders:changed`,
  // and the list is read again once the subscription is confirmed, as a change before then sent no event.
  const reread = useRef(list.reread);
  reread.current = list.reread;
  useEffect(() => {
    return env.subscribe?.(['live-folders:changed'], () => reread.current(), undefined, () => reread.current());
  }, [env.subscribe]);
  const [refreshing, setRefreshing] = useState<string>();
  const [placing, setPlacing] = useState<LiveFolderRow>();
  const windowSpace = useWindowSpace(env);
  const asked = dialogOf(env.query);
  const now = Date.now();

  const act = async (row: LiveFolderRow, path: string, failure: string, success?: string) => {
    try {
      await daemon.mutate(path, {...await input(env), id: row.id});
      if (success) toaster.show({kind: 'success', title: success});
    } catch (error) {
      toaster.show({kind: 'error', title: failure, ...because(error)});
    }
    list.reread();
  };
  const refresh = async (row: LiveFolderRow) => {
    setRefreshing(row.id);
    await act(row, 'liveFolders.refresh', t('Couldn’t check “{1}”.', row.title));
    setRefreshing(undefined);
  };
  const create = () => env.navigate('live-folders', {new: '1'});

  const back = env.query.get('from') === 'experiments' && <BackLink label={t('Back to Experiments')} onPress={() => env.navigate('experiments')} />;
  if (list.failure) return <Page title={t('Live folders')} lead={back}><Failed title={t('Live folders couldn’t be read.')} description={list.failure} onRetry={list.retry} /></Page>;
  const value = list.value;
  return (
    <Page
      title={t('Live folders')}
      lead={
        <span className="settings-lead-stack">
          {back}
          <span>{t('Folders in your sidebar that fill themselves from a feed or from GitHub, and stay up to date.')}</span>
        </span>
      }
    >
      <Section
        title={t('Folders')}
        action={value?.folders.length ? (
          <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={create}>
            {t('New Live Folder')}
          </button>
        ) : undefined}
      >
        <Group>
          {!value ? [0, 1].map(key => <Placeholder key={key} />) : null}
          {value && !value.folders.length ? (
            <Row title={t('No live folders yet')} description={t('Follow a feed or a GitHub search from your sidebar.')}>
              <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={create}>
                {t('New Live Folder')}
              </button>
            </Row>
          ) : null}
          {value?.folders.map(row => (
            <div key={row.id} className="settings-row settings-mark-row settings-live-folders__row">
              <Mark kind={row.source.kind} />
              <div className="settings-row__label">
                <span className="settings-row__title" title={row.title}>{row.title}</span>
                <span className="settings-row__description" title={describeRow(row)}>{describeRow(row)}</span>
                <span className="settings-row__description" data-state={row.state}>{stateLine(row, now)}</span>
              </div>
              <span className="settings-row__control settings-buttons">
                {/* An archived folder comes back from the archive, with its items; one that isn't in this Mac's sidebar at all
                    (it never landed, or its Space isn't here) is put into a Space. Neither can be checked meanwhile. */}
                {row.present ? (
                  <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={refreshing === row.id} aria-busy={refreshing === row.id} onClick={() => void refresh(row)}>
                    {t('Refresh')}
                  </button>
                ) : row.archived ? null : (
                  <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => setPlacing(row)}>
                    {t('Add to Sidebar…')}
                  </button>
                )}
                <RowMenu
                  label={t('More for “{1}”', row.title)}
                  actions={[
                    {label: t('Mark All as Read'), isDisabled: !row.unread, onPress: () => void act(row, 'liveFolders.markRead', t('Couldn’t mark “{1}” read.', row.title))},
                    {label: t('Edit'), onPress: () => env.navigate('live-folders', {edit: row.id})},
                    {label: t('Stop Updating'), hasDividerBefore: true, onPress: () => void act(row, 'liveFolders.remove', t('Couldn’t stop updating “{1}”.', row.title), t('“{1}” is now an ordinary folder.', row.title))},
                  ]}
                />
              </span>
            </div>
          ))}
        </Group>
      </Section>
      <Section title={t('GitHub')}>
        <Group>
          {value ? <GitHub env={env} github={value.github} onChanged={list.reread} /> : [0, 1].map(key => <RowPlaceholder key={key} />)}
        </Group>
      </Section>
      {value ? <FolderDialog env={env} asked={asked} list={value} windowSpace={windowSpace} onSaved={list.reread} /> : null}
      {value ? <PlaceDialog env={env} row={placing} spaces={value.spaces} windowSpace={windowSpace} onClose={() => setPlacing(undefined)} onPlaced={list.reread} /> : null}
    </Page>
  );
}

/** How the daemon reaches GitHub, and a token to use instead: saved, never shown back, forgotten. */
function GitHub({env, github, onChanged}: {env: Env; github: GitHubConnection; onChanged(): void}) {
  const [typed, setTyped] = useState('');
  const [isSaving, setSaving] = useState(false);
  const save = async (token: string | null) => {
    setSaving(true);
    try {
      await env.daemon.mutate('liveFolders.setGithubToken', {...await input(env), token});
      env.toaster.show({kind: 'success', title: token === null ? t('Token forgotten.') : t('Token saved.')});
      setTyped('');
    } catch (error) {
      env.toaster.show({kind: 'error', title: token === null ? t('Couldn’t forget the token.') : t('Couldn’t save the token.'), ...because(error)});
    }
    setSaving(false);
    onChanged();
  };
  const status = [githubStatus(github), github.message].filter(Boolean).join(' · ');
  return (
    <>
      <Row title={t('Connection')} description={status} />
      <Row title={t('Token')} description={github.tokenSaved ? t('Token saved.') : t('A GitHub token, or an op:// reference to one in 1Password.')}>
        {github.tokenSaved ? (
          <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={isSaving} onClick={() => void save(null)}>
            {t('Forget')}
          </button>
        ) : (
          <form className="settings-buttons settings-live-folders__token" onSubmit={event => (event.preventDefault(), typed.trim() ? void save(typed.trim()) : undefined)}>
            <input
              className="kit-input"
              type={isReference(typed) ? 'text' : 'password'}
              aria-label={t('GitHub token')}
              placeholder={keyPlaceholder(t('GitHub token'))}
              autoComplete="off"
              spellCheck={false}
              disabled={isSaving}
              value={typed}
              onChange={event => setTyped(event.target.value)}
            />
            <button type="submit" className="kit-button kit-button--outline" disabled={isSaving || !typed.trim()}>
              {t('Save')}
            </button>
          </form>
        )}
      </Row>
    </>
  );
}

/** What a folder put in a Space says: it is there, or (the browser's other Spaces not loaded yet) it will be. */
const added = (title: string, spaceName: string | undefined, waiting: boolean) => {
  const space = spaceName || t('Untitled Space');
  return waiting ? t('“{1}” goes into {2} once Aux has loaded your Spaces.', title, space) : t('Added “{1}” to {2}.', title, space);
};

/** Add to Sidebar: a live folder that isn't in this Mac's sidebar, put at the end of a chosen Space's pinned items. */
function PlaceDialog({env, row, spaces, windowSpace, onClose, onPlaced}: {env: Env; row: LiveFolderRow | undefined; spaces: LiveFolderList['spaces']; windowSpace: string | undefined; onClose(): void; onPlaced(): void}) {
  // The Space chosen, else the one the window is in.
  const [chosen, setSpaceId] = useState<string>();
  const spaceId = chosen ?? startingSpace(spaces, windowSpace);
  const [isSaving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string>();
  const formId = useId();
  useEffect(() => {
    setSpaceId(undefined);
    setFailure(undefined);
  }, [row?.id]);
  const place = async () => {
    if (!row || !spaceId || isSaving) return;
    setSaving(true);
    setFailure(undefined);
    try {
      const {waiting} = (await env.daemon.mutate('liveFolders.place', {...await input(env), id: row.id, spaceId})) as {waiting: boolean};
      env.toaster.show({kind: 'success', title: added(row.title, spaces.find(space => space.spaceId === spaceId)?.name, waiting)});
      onPlaced();
      onClose();
    } catch (error) {
      setFailure(plainMessage(error, t('Couldn’t add “{1}” to the sidebar.', row.title)));
    }
    setSaving(false);
  };
  return (
    <Dialog
      title={t('Add to Sidebar')}
      description={row ? t('“{1}” isn’t in the sidebar on this Mac. Choose a Space to put it in.', row.title) : undefined}
      isOpen={!!row}
      canDismiss={!isSaving}
      onClose={onClose}
      width={420}
      error={failure}
      why={!isSaving && !spaceId ? t('No Spaces are available on this Mac yet.') : undefined}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" disabled={isSaving} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="submit" form={formId} className="kit-button kit-button--default" disabled={isSaving || !spaceId} aria-busy={isSaving}>
            {isSaving ? <Spinner /> : null}
            {t('Add')}
          </button>
        </>
      }
    >
      <form id={formId} className="settings-form" onSubmit={event => (event.preventDefault(), void place())}>
        <Field label={t('Space')}>
          <Select label={t('Space')} value={spaceId} placeholder={t('Choose a Space')} options={spaces.map(space => ({value: space.spaceId, label: space.name || t('Untitled Space')}))} isDisabled={isSaving || !spaces.length} onChange={setSpaceId} />
        </Field>
      </form>
    </Dialog>
  );
}

type Shown = {key: string} & ({value: LivePreview} | {failure: string});

/** New or Edit: the source (a feed's address, or what GitHub lists), what it would list now, and for a new one its Space and name. */
function FolderDialog({env, asked, list, windowSpace, onSaved}: {env: Env; asked: DialogAsked | undefined; list: LiveFolderList; windowSpace: string | undefined; onSaved(): void}) {
  const {daemon, toaster} = env;
  const editing = asked?.mode === 'edit' ? list.folders.find(row => row.id === asked.id) : undefined;
  const [draft, setDraft] = useState<Draft>(() => draftOf(undefined));
  // The Space chosen, else the one the address names (the sidebar's + menu), else the one the window is in.
  const [chosen, setSpaceId] = useState<string>();
  const spaceId = chosen ?? startingSpace(list.spaces, asked?.mode === 'new' ? asked.spaceId : undefined, windowSpace);
  const [name, setName] = useState('');
  const [hasTried, setTried] = useState(false);
  const [hasTyped, setHasTyped] = useState(false);
  const [shown, setShown] = useState<Shown>();
  // The feeds the typed page names, kept while one of them is chosen (a feed names no others).
  const [choices, setChoices] = useState<FeedChoice[]>([]);
  const [isSaving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string>();
  const formId = useId();
  const isOpen = asked?.mode === 'new' || !!editing;
  const openedFor = asked ? JSON.stringify(asked) : '';

  // Each opening starts from what the address asks: a new folder's page and Space, or the folder being edited.
  useEffect(() => {
    setDraft(draftOf(editing?.source, asked?.mode === 'new' ? asked.url : ''));
    setSpaceId(undefined);
    setName('');
    setTried(false);
    setHasTyped(false);
    setShown(undefined);
    setChoices([]);
    setFailure(undefined);
  }, [openedFor, !!editing]);

  const check = checked(draft);
  const key = 'source' in check ? JSON.stringify(check.source) : '';
  // What the source would list, asked once typing pauses (at once for an address the dialog opened with); only the answer
  // for what is typed now is shown.
  useEffect(() => {
    if (!isOpen || !key) return;
    let isCurrent = true;
    const timer = setTimeout(async () => {
      try {
        const value = (await daemon.mutate('liveFolders.preview', {...await input(env), source: JSON.parse(key)})) as LivePreview;
        if (!isCurrent) return;
        setShown({key, value});
        if (feedChoices(value).length > 1) setChoices(feedChoices(value));
      } catch (error) {
        if (isCurrent) setShown({key, failure: plainMessage(error, t('Couldn’t read this source.'))});
      }
    }, hasTyped ? PREVIEW_DELAY_MS : 0);
    return () => {
      isCurrent = false;
      clearTimeout(timer);
    };
  }, [isOpen, key]);

  const close = () => env.navigate('live-folders', {}, 'replace');
  const change = (next: Partial<Draft>) => (setDraft({...draft, ...next}), setHasTyped(true));
  const preview = shown?.key === key && 'value' in shown ? shown.value : undefined;
  const previewFailure = shown?.key === key && 'failure' in shown ? shown.failure : undefined;
  const shownCheck = 'problem' in check && (hasTried || isTyped(draft)) ? check : undefined;
  const problem = shownCheck?.problem;
  // Only the field the problem is about turns red.
  const isRepoInvalid = shownCheck?.code === 'invalid-github-repo';
  const isSearchInvalid = shownCheck?.code === 'missing-github-search' || shownCheck?.code === 'search-too-long';
  const placeholder = preview?.title || ('source' in check ? localizedDefaultTitle(check.source) : t('Name'));

  const save = async () => {
    setTried(true);
    if (!('source' in check) || isSaving || (!editing && !spaceId)) return;
    setSaving(true);
    setFailure(undefined);
    // The source as the preview resolved it (a page's feed), when the preview is of what is typed.
    const source = preview?.source ?? check.source;
    try {
      if (editing) await daemon.mutate('liveFolders.update', {...await input(env), id: editing.id, source});
      else {
        const title = name.trim();
        const {waiting} = (await daemon.mutate('liveFolders.create', {...await input(env), spaceId, source, ...title ? {title} : {}})) as {waiting: boolean};
        toaster.show({kind: 'success', title: added(title || placeholder, list.spaces.find(each => each.spaceId === spaceId)?.name, waiting)});
      }
      onSaved();
      close();
    } catch (error) {
      setFailure(plainMessage(error, t('Couldn’t save this live folder. Please try again.')));
    }
    setSaving(false);
  };

  const chosenFeed = choices.find(feed => feed.url === draft.url || (preview?.source.kind === 'feed' && feed.url === preview.source.url))?.url;
  return (
    <Dialog
      title={editing ? t('Edit Live Folder') : t('New Live Folder')}
      isOpen={isOpen}
      canDismiss={!isSaving}
      onClose={close}
      width={480}
      error={failure}
      why={!isSaving && !editing && !spaceId ? t('No Spaces are available on this Mac yet.') : undefined}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" disabled={isSaving} onClick={close}>
            {t('Cancel')}
          </button>
          <button type="submit" form={formId} className="kit-button kit-button--default" disabled={isSaving || (hasTried && !!problem) || (!editing && !spaceId)} aria-busy={isSaving}>
            {isSaving ? <Spinner /> : null}
            {editing ? t('Save') : t('Create')}
          </button>
        </>
      }
    >
      <form id={formId} className="settings-form settings-live-folders__form" noValidate onSubmit={event => (event.preventDefault(), void save())}>
        <Field label={t('Source')}>
          <Select
            label={t('Source')}
            value={draft.kind}
            options={[{value: 'feed' as const, label: t('Feed')}, {value: 'github' as const, label: t('GitHub')}]}
            isDisabled={isSaving}
            onChange={kind => change({kind})}
          />
        </Field>
        {draft.kind === 'feed' ? (
          <Field label={t('Address')}>
            <input className="kit-input" type="url" placeholder="https://example.com/feed" autoComplete="off" spellCheck={false} data-autofocus aria-invalid={!!problem} disabled={isSaving} value={draft.url} onChange={event => (change({url: event.target.value}), setChoices([]))} />
          </Field>
        ) : (
          <>
            <Field label={t('Lists')}>
              <Select label={t('Lists')} value={draft.filter} options={GITHUB_FILTERS.map(filter => ({value: filter, label: githubFilterName(filter)}))} isDisabled={isSaving} onChange={filter => change({filter})} />
            </Field>
            {draft.filter === 'search' ? (
              <Field label={t('Search')}>
                <input className="kit-input" placeholder="is:pr is:open label:bug" autoComplete="off" spellCheck={false} aria-invalid={isSearchInvalid} disabled={isSaving} value={draft.search} onChange={event => change({search: event.target.value})} />
              </Field>
            ) : null}
            <Field label={t('Repository (optional)')}>
              <input className="kit-input" placeholder="owner/name" autoComplete="off" spellCheck={false} aria-invalid={isRepoInvalid} disabled={isSaving} value={draft.repo} onChange={event => change({repo: event.target.value})} />
            </Field>
          </>
        )}
        {draft.kind === 'feed' && choices.length > 1 ? (
          <Field label={t('Feed')}>
            <Select label={t('Feed')} value={chosenFeed} placeholder={t('Choose a feed')} options={choices.map(feed => ({value: feed.url, label: feed.title}))} isDisabled={isSaving} onChange={url => change({url})} />
          </Field>
        ) : null}
        {problem ? <p className="settings-form__error" role="alert">{problem}</p> : null}
        {key ? (
          <div className="settings-live-folders__preview" aria-busy={!preview && !previewFailure} aria-live="polite">
            {preview ? (
              <>
                <div className="settings-live-folders__heading">
                  <Mark kind={preview.source.kind} />
                  <span>
                    <span className="settings-live-folders__title" title={preview.title}>{preview.title || localizedDefaultTitle(preview.source)}</span>
                    <span className="settings-live-folders__detail" title={localizedSourceLabel(preview.source)}>{localizedSourceLabel(preview.source)}</span>
                  </span>
                </div>
                {preview.items.length ? (
                  <ul className="settings-live-folders__items" aria-label={t('What it lists now')}>
                    {previewItems(preview.items).map(item => (
                      <li key={item.key} title={item.url}>{item.title}</li>
                    ))}
                  </ul>
                ) : <p className="settings-live-folders__detail">{t('Nothing to list right now.')}</p>}
              </>
            ) : previewFailure ? (
              <p className="settings-live-folders__detail" role="alert">{previewFailure}</p>
            ) : (
              <div className="settings-live-folders__heading">
                <Skeleton width={32} height={32} radius="calc(var(--aux-radius-lg) * var(--aux-corner-extent))" />
                <span className="settings-placeholder-lines">
                  <Skeleton width={160} height={14} />
                  <Skeleton width={96} height={12} />
                </span>
              </div>
            )}
          </div>
        ) : null}
        {editing ? null : (
          <>
            <Field label={t('Space')}>
              <Select label={t('Space')} value={spaceId} placeholder={t('Choose a Space')} options={list.spaces.map(space => ({value: space.spaceId, label: space.name || t('Untitled Space')}))} isDisabled={isSaving || !list.spaces.length} onChange={setSpaceId} />
            </Field>
            <Field label={t('Name (optional)')}>
              <input className="kit-input" placeholder={placeholder} autoComplete="off" disabled={isSaving} value={name} onChange={event => setName(event.target.value)} />
            </Field>
          </>
        )}
      </form>
    </Dialog>
  );
}
