import {AppWindow, Folder, Globe, Shapes} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';
import {useLoaded, type Env} from '../env.ts';
import {Confirm, Dialog, Failed, Group, Page, Row, RowMenu, Section, Select, Skeleton, Spinner, Switch} from '../kit/Kit.tsx';
import {plainMessage} from '../toasts.ts';
import {SIGN_IN} from './account.ts';
import type {SpacesList} from './spaces.ts';
import {addedSummary, describeFollowing, describeShared, kindOf, links, markOf, previewFailure, previewRows, recentViews, refusal, stopQuestion, unfollowQuestion,
  type Added, type FollowingRow, type Preview, type SharedList, type SharedRow} from './shared.ts';
import type {CollectionKind} from '../../../../shared/collection.ts';
import {t} from '../../strings/t.ts';
import './shared.css';

const input = async (env: Env) => ({accountId: (await env.daemon.binding()).accountId});
const because = (error: unknown) => {
  const description = plainMessage(error, '');
  return description ? {description} : {};
};
const KIND_ICONS = {space: Shapes, folder: Folder, tabs: AppWindow} as const;

/** A collection's mark: the Space's own emoji where it has one, else its kind. */
function Mark({kind, icon}: {kind: CollectionKind; icon: string}) {
  const emoji = markOf(icon);
  const Icon = KIND_ICONS[kind];
  return <span className="settings-tile-mark" aria-hidden>{emoji || <Icon size={16} strokeWidth={1.75} />}</span>;
}

function SiteIcon({env, url}: {env: Env; url: string}) {
  const [isMissing, setMissing] = useState(false);
  return isMissing ? <Globe className="settings-shared__favicon" size={16} strokeWidth={1.75} aria-hidden /> : <img className="settings-shared__favicon" src={env.favicon(url, 32)} alt="" width={16} height={16} onError={() => setMissing(true)} />;
}

/** A row while the list loads: the mark, a name and its line, and the controls' room, so nothing moves as it arrives. */
const Placeholder = () => (
  <div className="settings-row settings-mark-row settings-shared__row" aria-hidden>
    <Skeleton width={32} height={32} radius="calc(var(--aux-radius-lg) * var(--aux-corner-extent))" />
    <span className="settings-row__label settings-placeholder-lines">
      <Skeleton width={128} height={14} />
      <Skeleton width={208} height={12} />
    </span>
  </div>
);

export function Shared({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const list = useLoaded(async () => (await daemon.query('collections.list', await input(env))) as SharedList);
  // A link shared or stopped from the sidebar or another Mac, or a following added or checked, shows at once: the daemon says
  // `collections:changed` when what the list shows changed, and once the subscription is confirmed the list is read again, as
  // a change between the first read and the confirmation sent no event.
  const reread = useRef(list.reread);
  reread.current = list.reread;
  useEffect(() => {
    return env.subscribe?.(['collections:changed'], () => reread.current(), undefined, () => reread.current());
  }, [env.subscribe]);
  const [stopping, setStopping] = useState<SharedRow>();
  const [unfollowing, setUnfollowing] = useState<FollowingRow>();
  const [updating, setUpdating] = useState<string>();
  const now = Date.now();

  const copy = async (row: SharedRow) => {
    try {
      await env.copy(row.url);
      toaster.show({kind: 'success', title: t('Link copied.')});
    } catch (error) {
      toaster.show({kind: 'error', title: t('Couldn’t copy the link.'), ...because(error)});
    }
  };

  const stop = async (row: SharedRow) => {
    try {
      const result = (await daemon.mutate('collections.stop', {...await input(env), id: row.id})) as {ok: true} | {ok: false; reason: string; message: string};
      if (result.ok) toaster.show({kind: 'success', title: t('Stopped sharing “{1}”.', row.title)});
      else toaster.show({kind: 'error', title: t('Couldn’t stop sharing.'), description: refusal(result.reason, result.message)});
    } catch (error) {
      toaster.show({kind: 'error', title: t('Couldn’t stop sharing.'), ...because(error)});
    }
    list.reread();
  };

  const update = async (row: FollowingRow) => {
    setUpdating(row.id);
    try {
      const {updated} = (await daemon.mutate('collections.refresh', {...await input(env), id: row.id})) as {updated: number};
      toaster.show({kind: 'success', title: updated ? t('Updated “{1}”.', row.title) : t('“{1}” is up to date.', row.title)});
    } catch (error) {
      toaster.show({kind: 'error', title: t('Couldn’t update “{1}”.', row.title), ...because(error)});
    }
    setUpdating(undefined);
    list.reread();
  };

  const unfollow = async (row: FollowingRow) => {
    try {
      await daemon.mutate('collections.unfollow', {...await input(env), id: row.id});
    } catch (error) {
      toaster.show({kind: 'error', title: t('Couldn’t stop following.'), ...because(error)});
    }
    list.reread();
  };

  if (list.failure) return <Page title={t('Shared')}><Failed title={t('Shared links couldn’t be read.')} description={list.failure} onRetry={list.retry} /></Page>;
  const value = list.value;
  return (
    <Page title={t('Shared')}>
      <Section title={t('Shared by you')}>
        <Group>
          {!value ? [0, 1].map(key => <Placeholder key={key} />) : null}
          {value && !value.signedIn ? (
            <Row title={t('Sign in to share')} description={t('Share a Space, a folder or tabs as a link anyone can open.')}>
              <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => env.open(SIGN_IN)}>
                {t('Sign In')}
              </button>
            </Row>
          ) : null}
          {value?.signedIn && !value.shared.length ? <Row title={t('Nothing shared yet')} description={t('Choose Share in a Space’s menu, on a folder, or on selected tabs.')} /> : null}
          {value?.shared.map(row => (
            <div key={row.id} className="settings-row settings-mark-row settings-shared__row">
              <Mark kind={row.kind} icon={row.icon} />
              <div className="settings-row__label">
                <span className="settings-row__title" title={row.title}>{row.title}</span>
                <span className="settings-row__description">{describeShared(row, now)}</span>
                {row.held ? <span className="settings-row__description settings-shared__held">{t('Latest changes not shared. {1}', row.held)}</span> : null}
              </div>
              <span className="settings-row__control settings-buttons">
                <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => void copy(row)}>
                  {t('Copy Link')}
                </button>
                <RowMenu
                  label={t('More for “{1}”', row.title)}
                  heading={row.recentOpens === null ? undefined : recentViews(row.recentOpens)}
                  actions={[
                    {label: t('Open Link'), onPress: () => env.open(row.url)},
                    {label: t('Stop Sharing'), isDestructive: true, hasDividerBefore: true, onPress: () => setStopping(row)},
                  ]}
                />
              </span>
            </div>
          ))}
        </Group>
      </Section>
      <Section title={t('Following')}>
        <Group>
          {!value ? <Placeholder /> : null}
          {value && !value.following.length ? <Row title={t('Not following anything')} description={t('Open a shared link and choose Add to Aux to keep its links in your sidebar.')} /> : null}
          {value?.following.map(row => (
            <div key={row.id} className="settings-row settings-mark-row settings-shared__row">
              <Mark kind={row.kind} icon={row.icon} />
              <div className="settings-row__label">
                <span className="settings-row__title" title={row.title}>{row.title}</span>
                <span className="settings-row__description">{describeFollowing(row, now)}</span>
              </div>
              <span className="settings-row__control settings-buttons">
                {row.state === 'following' ? (
                  <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={updating === row.id} aria-busy={updating === row.id} onClick={() => void update(row)}>
                    {t('Update Now')}
                  </button>
                ) : null}
                <RowMenu
                  label={t('More for “{1}”', row.title)}
                  actions={[
                    {label: t('Open Link'), onPress: () => env.open(row.url)},
                    {label: t('Stop Following'), isDestructive: true, hasDividerBefore: true, onPress: () => setUnfollowing(row)},
                  ]}
                />
              </span>
            </div>
          ))}
        </Group>
      </Section>
      <Confirm
        question={stopping ? stopQuestion(stopping.title) : undefined}
        onAnswer={isConfirmed => {
          if (isConfirmed && stopping) void stop(stopping);
          setStopping(undefined);
        }}
      />
      <Confirm
        question={unfollowing ? unfollowQuestion(unfollowing.title) : undefined}
        onAnswer={isConfirmed => {
          if (isConfirmed && unfollowing) void unfollow(unfollowing);
          setUnfollowing(undefined);
        }}
      />
      <AddDialog env={env} id={env.query.get('add') ?? undefined} onAdded={list.reread} />
    </Page>
  );
}

type Destination = {kind: 'space'} | {kind: 'folder'; spaceId: string | undefined};

/** "Add to Aux" from a share page: what the collection holds, where it goes, and whether the owner's changes follow it. */
function AddDialog({env, id, onAdded}: {env: Env; id: string | undefined; onAdded(): void}) {
  const {daemon, toaster} = env;
  const [preview, setPreview] = useState<{value: Preview} | {failure: string}>();
  const [spaces, setSpaces] = useState<SpacesList['spaces']>();
  const [destination, setDestination] = useState<Destination>({kind: 'space'});
  const [follow, setFollow] = useState(true);
  const [isAdding, setAdding] = useState(false);
  const [failure, setFailure] = useState<string>();

  useEffect(() => {
    setPreview(undefined);
    setFailure(undefined);
    setDestination({kind: 'space'});
    setFollow(true);
    if (!id) return;
    let isCurrent = true;
    void (async () => {
      const asked = await input(env);
      const [found, listed] = await Promise.allSettled([daemon.query('collections.preview', {...asked, id}), daemon.query('spaces.list', asked)]);
      if (!isCurrent) return;
      setPreview(found.status === 'fulfilled' ? {value: found.value as Preview} : {failure: previewFailure(found.reason)});
      if (listed.status === 'fulfilled') setSpaces((listed.value as SpacesList).spaces);
    })();
    return () => {
      isCurrent = false;
    };
  }, [id]);

  const close = () => env.navigate('shared', {}, 'replace');
  const found = preview && 'value' in preview ? preview.value : undefined;
  const spaceOptions = (spaces ?? []).map(space => ({value: space.spaceId, label: space.name || t('Untitled Space'), isDisabled: !space.complete}));
  const chosenSpace = destination.kind === 'folder' ? destination.spaceId ?? spaceOptions.find(option => !option.isDisabled)?.value : undefined;
  const isReady = !!found && (destination.kind === 'space' || !!chosenSpace);

  const add = async () => {
    if (!found || !isReady || isAdding) return;
    setAdding(true);
    setFailure(undefined);
    try {
      await daemon.mutate('collections.add', {...await input(env), id: found.id, destination: destination.kind === 'space' ? {kind: 'space'} : {kind: 'folder', spaceId: chosenSpace}, follow}) as Added;
      const spaceName = spaceOptions.find(option => option.value === chosenSpace)?.label ?? '';
      toaster.show({kind: 'success', title: addedSummary(found.document.title, destination.kind === 'space' ? {kind: 'space'} : {kind: 'folder', spaceName}, follow)});
      onAdded();
      close();
    } catch (error) {
      setFailure(plainMessage(error, t('Couldn’t add this. Please try again.')));
    }
    setAdding(false);
  };

  const shown = found ? previewRows(found.document) : undefined;
  return (
    <Dialog
      title={t('Add to Aux')}
      isOpen={!!id}
      canDismiss={!isAdding}
      onClose={close}
      error={failure}
      footer={
        found || !preview ? (
          <>
            <button type="button" className="kit-button kit-button--secondary" disabled={isAdding} onClick={close}>
              {t('Cancel')}
            </button>
            <button type="button" className="kit-button kit-button--default" disabled={!isReady || isAdding} aria-busy={isAdding} onClick={() => void add()}>
              {isAdding ? <Spinner /> : null}
              {t('Add')}
            </button>
          </>
        ) : (
          <button type="button" className="kit-button kit-button--secondary" onClick={close}>
            {t('Close')}
          </button>
        )
      }
    >
      {!preview ? (
        <div className="settings-shared__add" aria-busy>
          <div className="settings-shared__heading">
            <Skeleton width={32} height={32} radius="calc(var(--aux-radius-lg) * var(--aux-corner-extent))" />
            <span className="settings-placeholder-lines">
              <Skeleton width={160} height={14} />
              <Skeleton width={96} height={12} />
            </span>
          </div>
        </div>
      ) : 'failure' in preview ? (
        <p className="settings-shared__problem" role="alert">{preview.failure}</p>
      ) : found && shown ? (
        <div className="settings-shared__add">
          <div className="settings-shared__heading">
            <Mark kind={found.document.kind} icon={found.document.icon} />
            <span>
              <span className="settings-shared__title">{found.document.title}</span>
              <span className="settings-shared__detail">{`${kindOf(found.document.kind)} · ${links(found.itemCount)}`}</span>
            </span>
          </div>
          <ul className="settings-shared__items" aria-label={t('What it holds')}>
            {shown.rows.map(row => (
              <li key={row.key} style={{paddingInlineStart: `${row.depth * 20}px`}}>
                {row.type === 'link' ? <SiteIcon env={env} url={row.url!} /> : <Folder className="settings-shared__favicon" size={16} strokeWidth={1.75} aria-hidden />}
                <span className="settings-shared__item" title={row.type === 'link' ? row.url : row.title}>{row.title}</span>
                <span className="settings-shared__host">{row.type === 'link' ? row.host : links(row.count ?? 0)}</span>
              </li>
            ))}
            {shown.more ? <li className="settings-shared__more">{t('And {1} more', shown.more)}</li> : null}
          </ul>
          {found.following ? <p className="settings-shared__note">{t('You already follow this. Adding it again makes another copy.')}</p> : null}
          <div className="settings-shared__choice">
            <span className="settings-shared__label">{t('Add as')}</span>
            <Select
              label={t('Add as')}
              value={destination.kind}
              options={[{value: 'space' as const, label: t('New Space')}, {value: 'folder' as const, label: t('Folder in a Space')}]}
              isDisabled={isAdding}
              onChange={kind => setDestination(kind === 'space' ? {kind} : {kind, spaceId: chosenSpace})}
            />
          </div>
          {destination.kind === 'folder' ? (
            <div className="settings-shared__choice">
              <span className="settings-shared__label">{t('Space')}</span>
              <Select label={t('Space')} value={chosenSpace} placeholder={t('Choose a Space')} options={spaceOptions} isDisabled={isAdding || !spaceOptions.length} onChange={spaceId => setDestination({kind: 'folder', spaceId})} />
            </div>
          ) : null}
          <label className="settings-shared__follow">
            <span>
              <span className="settings-shared__label">{t('Keep following updates')}</span>
              <span className="settings-shared__detail">{t('Changes the owner makes appear here. Turn off to keep a copy.')}</span>
            </span>
            <Switch label={t('Keep following updates')} isOn={follow} isDisabled={isAdding} onChange={setFollow} />
          </label>
        </div>
      ) : null}
    </Dialog>
  );
}
