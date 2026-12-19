import {Archive, Bell, CheckCircle2, ClipboardCheck, Clock, Copy, FileDown, FolderInput, Link, FolderMinus, GitPullRequest, Laptop, Layers, ListChecks, Mail, MailOpen, Pencil, Pin, PinOff, Plus, RotateCcw, Share, Trash2, Ungroup, Zap, type LucideIcon} from 'lucide-react';
import {lazy, Suspense, useEffect, useState} from 'react';
import {Confirm, Dialog, Select, type MenuAction} from '../settings/kit/Kit.tsx';
import {messageOf} from '../settings/toasts.ts';
import {isSettledChat, isSnoozedChat, titleOf, type ChatItem} from './chat-row.ts';
import type {ChatRowEnv} from './env.ts';
import {CompilePlaybookDialog} from './CompilePlaybookDialog.tsx';
import {PullRequestLinks} from './PullRequestLinks.tsx';
import {ShareDialog} from './ShareDialog.tsx';
import type {HandoffTargetOption} from './ThreadHandoffDialog.tsx';
import {VerifyOnStopDialog} from './VerifyOnStopDialog.tsx';
import {ProjectDialog} from '../settings/pages/ProjectDialog.tsx';
import type {ChatCompilePreview} from '../platform/playbooks.ts';
import {t} from '../strings/t.ts';
import {readChatFolder, type ChatFolder} from './ChatFolder.tsx';
import {deletedLater, laterWords} from './bulk-chats.ts';
import {runChatAction} from '../chat/chat-actions.ts';
import {auxLink} from '../platform/aux-links.ts';
import {saveFile, type SavedFile} from '../platform/save-file.ts';
import {handBackActions} from '../continue/hand-back.tsx';

const ThreadHandoffDialog = lazy(() => import('./ThreadHandoffDialog.tsx').then(module => ({default: module.ThreadHandoffDialog})));

type WakeTrigger = 'timer' | 'error' | 'approval' | 'pr';
type SnoozePreset = '1h' | '3h' | 'tomorrow' | 'week';
type Asking =
  | {kind: 'rename'; title: string}
  | {kind: 'delete'; folder?: ChatFolder | null; later?: boolean}
  | {kind: 'archive'}
  | {kind: 'share'}
  | {kind: 'handoff'}
  | {kind: 'pull-requests'}
  | {kind: 'verify-on-stop'}
  | {kind: 'move'; projectId: string | undefined}
  | {kind: 'create-project'}
  | {kind: 'compile-playbook'}
  | {kind: 'snooze'; preset: SnoozePreset; wakeOn: WakeTrigger[]}
  | {kind: 'group'; groupId: string; name: string};

function snoozeUntilIso(preset: SnoozePreset): string {
  const now = new Date();
  if (preset === '1h') return new Date(now.getTime() + 3_600_000).toISOString();
  if (preset === '3h') return new Date(now.getTime() + 3 * 3_600_000).toISOString();
  if (preset === 'tomorrow') {
    const next = new Date(now);
    next.setDate(next.getDate() + 1);
    next.setHours(9, 0, 0, 0);
    return next.toISOString();
  }
  const next = new Date(now);
  next.setDate(next.getDate() + 7);
  next.setHours(9, 0, 0, 0);
  return next.toISOString();
}

/** The chat menu's width: its longest row, "Copy {tool} session ID" with the longest tool name, on one line. */
export const CHAT_MENU_WIDTH = 256;

/** Short-lived cache per daemon + account so rendering many chat rows never spams `chats.handoffTargets`. */
const handoffTargetCache = new WeakMap<object, Map<string, {at: number; promise: Promise<HandoffTargetOption[]>}>>();
function readHandoffTargets(daemon: ChatRowEnv['daemon'], accountId: number): Promise<HandoffTargetOption[]> {
  let byAccount = handoffTargetCache.get(daemon);
  if (!byAccount) handoffTargetCache.set(daemon, byAccount = new Map());
  const key = String(accountId);
  const hit = byAccount.get(key);
  if (hit && Date.now() - hit.at < 10_000) return hit.promise;
  const promise = daemon.query('chats.handoffTargets', {accountId})
    .then(reply => {
      const list = (reply as {targets?: HandoffTargetOption[]} | undefined)?.targets;
      return Array.isArray(list) ? list.filter(target => target.available) : [];
    }, () => []);
  byAccount.set(key, {at: Date.now(), promise});
  return promise;
}

/** The menu's actions and the dialogs they open. `onGone` follows an archive or delete from the chat's own page;
 * `onSelect` starts the list's selection mode with this chat chosen. */
export function useChatMenu(
  env: ChatRowEnv,
  chat: ChatItem,
  onChanged: () => void,
  options: {onGone?: () => void; withReadState?: boolean; onSelect?: (() => void) | undefined; compilePreview?: ChatCompilePreview | undefined; hasTerminal?: boolean} = {},
) {
  const [asking, setAsking] = useState<Asking>();
  const [projects, setProjects] = useState<{id: string; name: string}[]>();
  const [threadGroups, setThreadGroups] = useState<{id: string; name: string}[]>();
  const [handoffTargets, setHandoffTargets] = useState<HandoffTargetOption[]>([]);
  useEffect(() => {
    let active = true;
    void readHandoffTargets(env.daemon, Number(env.accountId)).then(list => { if (active) setHandoffTargets(list); });
    return () => { active = false; };
  }, [env.daemon, env.accountId]);
  useEffect(() => {
    if (asking?.kind !== 'move' || projects) return;
    void env.daemon.query('projects.list', {accountId: Number(env.accountId)}).then(list => setProjects(((list ?? []) as {id: string; name: string; archivedAt?: string | null}[]).filter(project => !project.archivedAt)), () => setProjects([]));
  }, [asking]);
  useEffect(() => {
    if (asking?.kind !== 'group') return;
    void env.daemon.query('sessions.lifecycle', {accountId: Number(env.accountId)}).then(
      snap => setThreadGroups(((snap as {groups?: {id: string; name: string}[]} | undefined)?.groups) ?? []),
      () => setThreadGroups([]),
    );
  }, [asking?.kind]);
  const settled = isSettledChat(chat);
  const snoozed = isSnoozedChat(chat);
  const destinations = (projects ?? []).filter(project => project.id !== chat.projectId);
  // The chat's own page exports it with its pill saying so; from a list, the daemon's file is saved directly.
  const exportAs = (format: 'markdown' | 'json') => {
    if (runChatAction({action: 'export', chatId: chat.id, format})) return;
    void env.daemon.query('chats.export', {accountId: Number(env.accountId), sessionId: chat.id, format}).then(
      file => saveFile(file as SavedFile),
      error => void env.toaster.show({kind: 'error', title: t('Couldn’t export this chat. {1}', messageOf(error))}));
  };
  const act = (procedure: string, more: object, failure: string, then = onChanged) =>
    void env.daemon.mutate(procedure, {accountId: Number(env.accountId), sessionId: chat.id, ...more}).then(then, error => void env.toaster.show({kind: 'error', title: messageOf(error) || failure}));
  const icon = (Icon: LucideIcon) => <Icon size={16} strokeWidth={1.75} aria-hidden />;
  const copied = (text: string, done: string) => () =>
    void env.copy(text).then(() => env.toaster.show({kind: 'success', title: done}), () => env.toaster.show({kind: 'error', title: t('Could not copy')}));
  // Grouped by purpose, in the order the app's other menus use: the chat itself, sending it somewhere, going on elsewhere,
  // its work, where it is filed, then Archive and Delete.
  const actions: MenuAction[] = [
    {label: t('Rename'), icon: icon(Pencil), shortcutKey: 'r', onPress: () => setAsking({kind: 'rename', title: chat.title ?? ''})},
    ...(options.withReadState === false ? [] : [{label: chat.unread ? t('Mark as read') : t('Mark as unread'), icon: icon(chat.unread ? MailOpen : Mail), shortcutKey: 'u', onPress: () => act(chat.unread ? 'sessions.markRead' : 'sessions.markUnread', {}, t('Could not update the chat.'))}]),
    {label: chat.pinned ? t('Unpin') : t('Pin'), icon: icon(chat.pinned ? PinOff : Pin), shortcutKey: 'p', onPress: () => act('sessions.update', {pinned: !chat.pinned}, t('Could not update the chat.'))},
    {label: settled ? t('Reopen') : t('Settle'), icon: icon(settled ? RotateCcw : CheckCircle2), onPress: () => act('sessions.settle', {settled: !settled}, t('Could not update the chat.'))},
    snoozed
      ? {label: t('Wake now'), icon: icon(Bell), shortcutKey: 'z', onPress: () => act('sessions.snooze', {until: null}, t('Could not wake the chat.'))}
      : {label: t('Snooze…'), icon: icon(Clock), shortcutKey: 'z', onPress: () => setAsking({kind: 'snooze', preset: '1h', wakeOn: ['timer', 'error', 'approval']})},
    {label: t('Share'), icon: icon(Share), shortcutKey: 's', hasDividerBefore: true, onPress: () => setAsking({kind: 'share'})},
    // An aux:// link opens this chat in Aux from anywhere: a note, a terminal, another app.
    {label: t('Copy link'), icon: icon(Link), shortcutKey: 'l', onPress: copied(auxLink('chat', chat.id), t('Link copied'))},
    {label: t('Copy chat ID'), icon: icon(Copy), shortcutKey: 'i', onPress: copied(chat.id, t('Chat ID copied'))},
    {label: t('Export as Markdown'), icon: icon(FileDown), shortcutKey: 'e', onPress: () => exportAs('markdown')},
    {label: t('Export as JSON'), icon: icon(FileDown), shortcutKey: 'j', onPress: () => exportAs('json')},
    // Going on elsewhere: another machine (shown ONLY when a paired remote host or saved SSH environment is available), then
    // the ways back to the chat's own tool.
    ...(handoffTargets.length > 0 ? [{label: t('Continue on another machine…'), icon: icon(Laptop), shortcutKey: 'c', hasDividerBefore: true, onPress: () => setAsking({kind: 'handoff'})}] : []),
    ...handBackActions(env, chat, options.hasTerminal === true).map((action, index) => (index === 0 && handoffTargets.length > 0 ? {...action, hasDividerBefore: false} : action)),
    ...(options.compilePreview?.eligible && options.compilePreview.draft
      ? [{label: t('Compile to Fast Action'), icon: icon(Zap), shortcutKey: 'f', hasDividerBefore: true, onPress: () => setAsking({kind: 'compile-playbook'})}]
      : []),
    {label: t('Linked pull requests'), icon: icon(GitPullRequest), hasDividerBefore: !(options.compilePreview?.eligible && options.compilePreview.draft), onPress: () => setAsking({kind: 'pull-requests'})},
    {label: t('Verify on stop'), icon: icon(ClipboardCheck), shortcutKey: 'v', onPress: () => setAsking({kind: 'verify-on-stop'})},
    {label: chat.groupId ? t('Change group…') : t('Add to group…'), icon: icon(Layers), shortcutKey: 'g', hasDividerBefore: true, onPress: () => setAsking({kind: 'group', groupId: chat.groupId ?? 'new', name: chat.groupName ?? ''})},
    ...(chat.groupId ? [{label: t('Remove from group'), icon: icon(Ungroup), onPress: () => act('sessions.setGroup', {groupId: null}, t('Could not update group.'))}] : []),
    {label: chat.projectId ? t('Move to project') : t('Add to project'), icon: icon(FolderInput), shortcutKey: 'm', onPress: () => setAsking({kind: 'move', projectId: undefined})},
    {label: t('Start a new project'), icon: icon(Plus), shortcutKey: 'n', onPress: () => setAsking({kind: 'create-project'})},
    ...(chat.projectId ? [{label: t('Remove from project'), icon: icon(FolderMinus), onPress: () => act('sessions.moveToProject', {projectId: null}, t('Could not move the chat.'))}] : []),
    ...(options.onSelect ? [{label: t('Select'), icon: icon(ListChecks), shortcutKey: 'x', onPress: options.onSelect}] : []),
    {label: t('Archive'), icon: icon(Archive), shortcutKey: 'a', hasDividerBefore: true, onPress: () => (options.onGone ? setAsking({kind: 'archive'}) : act('sessions.archive', {}, t('Could not archive chat.')))},
    // Asked once its folder is known, so the question doesn't change while it is read.
    {label: t('Delete'), icon: icon(Trash2), shortcutKey: 'd', isDestructive: true, onPress: () => void Promise.all([readChatFolder(env.daemon, Number(env.accountId), chat.id).catch(() => null), deletedLater(env)])
      .then(([folder, later]) => setAsking({kind: 'delete', folder, later}))},
  ];
  // The folder Aux made for the chat, which a delete keeps unless asked; one another chat works in is never offered, and the
  // question says it stays.
  const folder = asking?.kind === 'delete' && asking.folder?.exists ? asking.folder : undefined;
  const ownFolder = folder && !folder.shared ? folder : undefined;
  const sharedFolder = folder?.shared ? folder : undefined;
  const later = asking?.kind === 'delete' && asking.later ? ` ${laterWords(1)}` : '';
  // A chat archived or deleted from its own page is left, not read again.
  const gone = options.onGone ?? onChanged;
  const close = () => setAsking(undefined);
  // The dialogs mount only while one is asked for, so a long list of rows stays light (the page-performance pass).
  const dialogs = asking && (
    <>
      {asking.kind === 'pull-requests' ? <PullRequestLinks env={env} sessionId={chat.id} close={close} /> : null}
      {asking.kind === 'verify-on-stop' ? <VerifyOnStopDialog env={env} sessionId={chat.id} projectId={chat.projectId ?? undefined} scopeLabel={titleOf(chat)} onClose={close} /> : null}
      <Dialog
        title={t('Rename chat')}
        isOpen={asking?.kind === 'rename'}
        width={420}
        onClose={close}
        footer={
          <>
            <button type="button" className="kit-button kit-button--secondary" onClick={close}>
              {t('Cancel')}
            </button>
            <button type="button" className="kit-button kit-button--default" disabled={asking?.kind !== 'rename' || !asking.title.trim()} onClick={() => asking?.kind === 'rename' && (act('sessions.update', {title: asking.title.trim()}, t('Could not rename the chat.')), close())}>
              {t('Save')}
            </button>
          </>
        }
      >
        <input className="kit-input" aria-label={t('Chat title')} autoFocus value={asking?.kind === 'rename' ? asking.title : ''} onChange={event => setAsking({kind: 'rename', title: event.target.value})} onKeyDown={event => (event.key === 'Enter' && !event.nativeEvent.isComposing && asking?.kind === 'rename' && asking.title.trim() ? (act('sessions.update', {title: asking.title.trim()}, t('Could not rename the chat.')), close()) : undefined)} />
      </Dialog>
      <Dialog
        title={chat.projectId ? t('Move to project') : t('Add to project')}
        isOpen={asking?.kind === 'move'}
        width={420}
        onClose={close}
        footer={
          <>
            <button type="button" className="kit-button kit-button--secondary" onClick={close}>
              {t('Cancel')}
            </button>
            <button type="button" className="kit-button kit-button--default" disabled={asking?.kind !== 'move' || !asking.projectId} onClick={() => asking?.kind === 'move' && (act('sessions.moveToProject', {projectId: asking.projectId}, t('Could not move the chat.')), close())}>
              {t('Move')}
            </button>
          </>
        }
      >
        {projects && !destinations.length ? (
          <p className="settings-row__description">{projects.length ? t('There are no other projects.') : t('There are no Projects yet.')}</p>
        ) : (
          <Select label={t('Project')} value={asking?.kind === 'move' ? asking.projectId : undefined} placeholder={projects ? t('Choose a Project') : t('Loading…')} isDisabled={!projects} options={destinations.map(project => ({value: project.id, label: project.name}))} onChange={projectId => setAsking({kind: 'move', projectId})} />
        )}
      </Dialog>
      {asking.kind === 'create-project' ? <ProjectDialog env={env} onClose={close} onCreated={project => { setProjects(undefined); act('sessions.moveToProject', {projectId: project.id}, t('Could not move the chat.')); }} /> : null}
      {asking.kind === 'share' ? <ShareDialog env={env} chatId={chat.id} onClose={close} /> : null}
      {asking.kind === 'compile-playbook' && options.compilePreview?.draft ? (
        <CompilePlaybookDialog env={env} sessionId={chat.id} preview={options.compilePreview} onClose={close} />
      ) : null}
      {asking.kind === 'handoff' ? (
        <Suspense fallback={null}>
          <ThreadHandoffDialog env={env} sessionId={chat.id} targets={handoffTargets} onClose={close} onChanged={onChanged} />
        </Suspense>
      ) : null}
      <Dialog
        title={t('Snooze thread')}
        isOpen={asking?.kind === 'snooze'}
        width={380}
        onClose={close}
        footer={
          <>
            <button type="button" className="kit-button kit-button--secondary" onClick={close}>{t('Cancel')}</button>
            <button
              type="button"
              className="kit-button kit-button--default"
              onClick={() => asking?.kind === 'snooze' && (act('sessions.snooze', {until: snoozeUntilIso(asking.preset), wakeOn: asking.wakeOn}, t('Could not snooze thread.')), close())}
            >
              {t('Snooze')}
            </button>
          </>
        }
      >
        {asking?.kind === 'snooze' ? (
          <div className="app-lifecycle-form">
            <div className="app-snooze-presets" role="group" aria-label={t('Snooze until')}>
              {([
                ['1h', t('1 hour')],
                ['3h', t('3 hours')],
                ['tomorrow', t('Tomorrow 9 AM')],
                ['week', t('Next week')],
              ] as const).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={asking.preset === value}
                  className={`kit-button kit-button--sm ${asking.preset === value ? 'kit-button--default' : 'kit-button--outline'}`}
                  onClick={() => setAsking({...asking, preset: value})}
                >
                  {label}
                </button>
              ))}
            </div>
            <fieldset className="app-snooze-wake">
              <legend>{t('Wake early on')}</legend>
              {([
                ['error', t('Error')],
                ['approval', t('Approval request')],
                ['pr', t('PR update')],
              ] as const).map(([trigger, label]) => {
                const checked = asking.wakeOn.includes(trigger);
                return (
                  <label key={trigger} className="app-snooze-wake__opt">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => setAsking({
                        ...asking,
                        wakeOn: checked
                          ? asking.wakeOn.filter(item => item !== trigger)
                          : [...asking.wakeOn, trigger],
                      })}
                    />
                    <span>{label}</span>
                  </label>
                );
              })}
            </fieldset>
          </div>
        ) : null}
      </Dialog>
      <Dialog
        title={chat.groupId ? t('Thread group') : t('Add to group')}
        isOpen={asking?.kind === 'group'}
        width={380}
        onClose={close}
        footer={
          <>
            <button type="button" className="kit-button kit-button--secondary" onClick={close}>{t('Cancel')}</button>
            <button
              type="button"
              className="kit-button kit-button--default"
              disabled={asking?.kind !== 'group' || (asking.groupId === 'new' && !asking.name.trim())}
              onClick={() => asking?.kind === 'group' && (act('sessions.setGroup', {
                groupId: asking.groupId,
                ...(asking.name.trim() ? {groupName: asking.name.trim()} : {}),
              }, t('Could not update group.')), close())}
            >
              {t('Save')}
            </button>
          </>
        }
      >
        {asking?.kind === 'group' ? (
          <div className="app-lifecycle-form">
            {(threadGroups ?? []).length > 0 ? (
              <Select
                label={t('Group')}
                value={asking.groupId}
                options={[
                  {value: 'new', label: t('New group')},
                  ...(threadGroups ?? []).map(g => ({value: g.id, label: g.name})),
                ]}
                onChange={nextId => {
                  const found = (threadGroups ?? []).find(g => g.id === nextId);
                  setAsking({...asking, groupId: nextId, name: found?.name ?? ''});
                }}
              />
            ) : null}
            <input
              className="kit-input"
              aria-label={t('Group name')}
              placeholder={t('Group name')}
              autoFocus
              value={asking.name}
              onChange={event => setAsking({...asking, name: event.target.value})}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing && (asking.groupId !== 'new' || asking.name.trim())) {
                  act('sessions.setGroup', {
                    groupId: asking.groupId,
                    ...(asking.name.trim() ? {groupName: asking.name.trim()} : {}),
                  }, t('Could not update group.'));
                  close();
                }
              }}
            />
          </div>
        ) : null}
      </Dialog>
      <Dialog
        title={t('Delete chat?')}
        description={ownFolder ? t('This will permanently delete this chat and its messages. Its folder {1} is kept unless you delete it too, which moves it to the Trash.', ownFolder.shown) + later : undefined}
        isOpen={!!ownFolder}
        width={440}
        onClose={close}
        footer={
          <>
            <button type="button" className="kit-button kit-button--outline settings-form__left" onClick={() => (close(), act('sessions.delete', {deleteFolder: true}, t('Could not delete chat.'), gone))}>
              {t('Delete folder too')}
            </button>
            <button type="button" className="kit-button kit-button--secondary" data-autofocus onClick={close}>
              {t('Cancel')}
            </button>
            <button type="button" className="kit-button kit-button--destructive" data-confirm onClick={() => (close(), act('sessions.delete', {}, t('Could not delete chat.'), gone))}>
              {t('Delete chat')}
            </button>
          </>
        }
      />
      <Confirm
        question={asking?.kind === 'delete' && !ownFolder ? {title: t('Delete chat?'), description: (sharedFolder ? t('This will permanently delete this chat and its messages. Its folder {1} stays, because another chat or a Project works in it too.', sharedFolder.shown) : t('This will permanently delete this chat and its messages.')) + later, action: t('Delete')} : asking?.kind === 'archive' ? {title: t('Archive chat?'), description: t('This will archive this chat.'), action: t('Archive')} : undefined}
        onAnswer={isConfirmed => {
          const kind = asking?.kind;
          close();
          if (!isConfirmed) return;
          if (kind === 'delete') act('sessions.delete', {}, t('Could not delete chat.'), gone);
          if (kind === 'archive') act('sessions.archive', {}, t('Could not archive chat.'), gone);
        }}
      />
    </>
  );
  return {actions, dialogs, label: t('Actions for {1}', titleOf(chat))};
}
