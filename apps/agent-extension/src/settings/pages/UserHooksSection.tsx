// Settings › Developers › Lifecycle hooks: shell commands and webhooks the agent runs on its own events, and which
// repositories' hooks are trusted.
import {Plus} from 'lucide-react';
import {useEffect, useState, type ReactNode} from 'react';
import type {Env} from '../env.ts';
import {Confirm, Dialog, Group, Row, RowMenu, Section, Select, Skeleton, Spinner, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {isMissingProcedure} from './cli-mcp-sync.ts';
import {draftOf, HOOK_EVENTS, hookLine, hookProblem, hookTag, hookTitle, isToolEvent, ruleOf, withHook, withoutHook, type HookDraft, type HooksReply, type TrustedWorkspace, type UserHookRule} from './user-hooks.ts';
import {t} from '../../strings/t.ts';

/** A daemon without `sessions.getHooks` leaves the section out. */
export function UserHooksSection({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const account = async () => ({accountId: (await daemon.binding()).accountId});
  const [reply, setReply] = useState<HooksReply>();
  const [failure, setFailure] = useState<string>();
  const [isMissing, setMissing] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [editing, setEditing] = useState<UserHookRule | 'new'>();
  const [deleting, setDeleting] = useState<UserHookRule>();
  const read = async () => {
    try {
      const loaded = await daemon.query('sessions.getHooks', await account());
      if (!loaded || typeof loaded !== 'object' || !Array.isArray((loaded as Partial<HooksReply>).globalHooks)) {
        setMissing(true);
      } else {
        setReply(loaded as HooksReply);
        setFailure(undefined);
      }
    } catch (error) {
      if (isMissingProcedure(error)) setMissing(true);
      else setFailure(messageOf(error) || t('Couldn’t load lifecycle hooks.'));
    }
  };
  useEffect(() => void read(), [daemon]);
  if (isMissing) return null;
  const hooks = reply?.globalHooks ?? [];

  /** Saves the global list whole; the reply replaces what is shown. A failure is thrown for the dialog to say. */
  const save = async (next: UserHookRule[]) => setReply((await daemon.mutate('sessions.setHooks', {...(await account()), scope: 'global', hooks: next})) as HooksReply);
  const act = async (key: string, run: () => Promise<void>, failed: string) => {
    setBusy(key);
    try {
      await run();
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || failed});
    }
    setBusy(undefined);
  };
  const trust = (workspace: TrustedWorkspace, trusted: boolean) =>
    void act(`trust:${workspace.path}`, async () => {
      const changed = (await daemon.mutate('sessions.setHookWorkspaceTrust', {...(await account()), workspaceRoot: workspace.path, trusted})) as Pick<HooksReply, 'workspaceRoot' | 'trustStatus' | 'trustedWorkspaces'>;
      setReply(before => (before ? {...before, trustedWorkspaces: changed.trustedWorkspaces} : before));
    }, t('Couldn’t change this repository’s trust.'));

  return (
    <Section
      title={t('Lifecycle hooks')}
      action={
        reply ? (
          <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={busy !== undefined} onClick={() => setEditing('new')}>
            <Plus size={14} strokeWidth={1.75} aria-hidden />
            {t('Add hook')}
          </button>
        ) : undefined
      }
    >
      <Group>
        {!reply ? (
          failure ? (
            <Row title={t('Couldn’t load lifecycle hooks')} description={failure}>
              <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => void read()}>
                {t('Retry')}
              </button>
            </Row>
          ) : (
            <div className="settings-row settings-row--stacked" aria-hidden>
              <Skeleton width={200} height={14} />
              <Skeleton width={280} height={12} />
            </div>
          )
        ) : hooks.length ? (
          hooks.map(hook => (
            <div key={hook.id} className="settings-row">
              <div className="settings-row__label">
                <span className="settings-row__title">
                  {hookTitle(hook)}
                  {hookTag(hook) ? <span className="settings-hooks__tag" dir="ltr"> {hookTag(hook)}</span> : null}
                </span>
                <span className="settings-row__description settings-cli-sync__mono" dir="ltr" title={hookLine(hook)}>
                  {hookLine(hook)}
                </span>
              </div>
              <div className="settings-row__control">
                {busy === `hook:${hook.id}` ? <Spinner /> : null}
                <Switch label={t('Run {1}', hookTitle(hook))} isOn={hook.enabled !== false} isDisabled={busy !== undefined} onChange={enabled => void act(`hook:${hook.id}`, () => save(withHook(hooks, {...hook, enabled})), t('Couldn’t save lifecycle hooks.'))} />
                <RowMenu label={t('Open actions for {1}', hookTitle(hook))} actions={[{label: t('Edit'), isDisabled: busy !== undefined, onPress: () => setEditing(hook)}, {label: t('Delete'), isDestructive: true, isDisabled: busy !== undefined, onPress: () => setDeleting(hook)}]} />
              </div>
            </div>
          ))
        ) : (
          <Row title={t('No hooks yet')} description={t('Run shell commands or webhooks on agent lifecycle events (PreToolUse, PostToolUse, SessionStart, Stop, SubagentStop).')} />
        )}
      </Group>
      {reply?.trustedWorkspaces.length ? (
        <Group>
          <Row title={t('Repository hooks')} description={t('Hooks in a repository’s aux.json or .aux/hooks.json run only where you trust it.')} />
          {reply.trustedWorkspaces.map(workspace => (
            <div key={workspace.path} className="settings-row">
              <div className="settings-row__label">
                <span className="settings-row__title settings-cli-sync__mono" dir="ltr" title={workspace.path}>
                  {workspace.path}
                </span>
              </div>
              <div className="settings-row__control">
                {busy === `trust:${workspace.path}` ? <Spinner /> : null}
                <span>{t('Trusted')}</span>
                <Switch label={t('Trust hooks in {1}', workspace.path)} isOn={workspace.trusted} isDisabled={busy !== undefined} onChange={trusted => trust(workspace, trusted)} />
              </div>
            </div>
          ))}
        </Group>
      ) : null}
      {editing ? (
        <HookDialog
          editing={editing === 'new' ? undefined : editing}
          onClose={() => setEditing(undefined)}
          onSave={async rule => {
            await save(withHook(hooks, rule));
            setEditing(undefined);
            toaster.show({kind: 'success', title: t('Saved {1}.', hookTitle(rule))});
          }}
        />
      ) : null}
      <Confirm
        question={deleting && {title: t('Delete {1}?', hookTitle(deleting)), description: t('The agent stops running this hook.'), action: t('Delete')}}
        onAnswer={isConfirmed => {
          if (isConfirmed && deleting) void act(`hook:${deleting.id}`, () => save(withoutHook(hooks, deleting.id)), t('Couldn’t save lifecycle hooks.'));
          setDeleting(undefined);
        }}
      />
    </Section>
  );
}

function HookDialog({editing, onClose, onSave}: {editing: UserHookRule | undefined; onClose(): void; onSave(rule: UserHookRule): Promise<void>}) {
  const [draft, setDraft] = useState<HookDraft>(() => draftOf(editing));
  const [isSaving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string>();
  const problem = hookProblem(draft);
  const change = (more: Partial<HookDraft>) => setDraft({...draft, ...more});
  const submit = async () => {
    if (problem || isSaving) return;
    setSaving(true);
    setFailure(undefined);
    try {
      await onSave(ruleOf(draft, editing?.id ?? crypto.randomUUID()));
    } catch (error) {
      setFailure(messageOf(error) || t('Couldn’t save lifecycle hooks.'));
      setSaving(false);
    }
  };
  const field = (label: string, control: ReactNode) => (
    <label className="settings-form__field">
      <span>{label}</span>
      {control}
    </label>
  );
  return (
    <Dialog
      title={editing ? t('Edit hook') : t('Add hook')}
      isOpen
      canDismiss={!isSaving}
      onClose={onClose}
      width={520}
      error={failure}
      why={isSaving ? undefined : problem}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" disabled={isSaving} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="submit" form="settings-hook-form" className="kit-button kit-button--default" disabled={isSaving || problem !== undefined}>
            {isSaving ? <Spinner /> : null}
            {t('Save')}
          </button>
        </>
      }
    >
      <form id="settings-hook-form" className="settings-form settings-form--tight" onSubmit={event => (event.preventDefault(), void submit())}>
        <div className="settings-hooks__pair">
          {field(t('Event'), <Select label={t('Event')} value={draft.event} options={HOOK_EVENTS.map(event => ({value: event, label: event}))} onChange={event => change({event})} />)}
          {field(t('Action type'), <Select label={t('Action type')} value={draft.kind} options={[{value: 'command' as const, label: t('Shell command')}, {value: 'url' as const, label: t('Webhook URL')}]} onChange={kind => change({kind})} />)}
        </div>
        {field(t('Name'), <input className="kit-input" placeholder={t('Optional')} value={draft.name} onChange={event => change({name: event.target.value})} />)}
        {field(
          t('Matcher'),
          <input
            className="kit-input settings-cli-sync__mono"
            dir="ltr"
            placeholder={isToolEvent(draft.event) ? t('Tool name or regex, e.g. bash|edit_file') : t('Optional regex')}
            {...(isToolEvent(draft.event) ? {title: t('A regular expression matched against the tool name. Blank matches every call.')} : {})}
            value={draft.matcher}
            onChange={event => change({matcher: event.target.value})}
          />,
        )}
        {draft.kind === 'command' ? (
          field(t('Command'), <input className="kit-input settings-cli-sync__mono" dir="ltr" placeholder="./scripts/check.sh" value={draft.command} onChange={event => change({command: event.target.value})} />)
        ) : (
          <>
            {field(t('URL'), <input className="kit-input settings-cli-sync__mono" dir="ltr" type="url" placeholder="https://example.com/hook" value={draft.url} onChange={event => change({url: event.target.value})} />)}
            {field(t('Headers'), <textarea className="kit-input settings-textarea settings-textarea--mono" dir="ltr" rows={3} placeholder={'Authorization: Bearer …'} value={draft.headers} onChange={event => change({headers: event.target.value})} />)}
          </>
        )}
        <div className="settings-hooks__pair">
          {field(t('Timeout (seconds)'), <input className="kit-input" type="number" min={1} max={300} step="any" inputMode="decimal" value={draft.timeout} onChange={event => change({timeout: event.target.value})} />)}
          <label className="settings-hooks__enabled">
            <span>{t('Enabled')}</span>
            <Switch label={t('Enabled')} isOn={draft.enabled} onChange={enabled => change({enabled})} />
          </label>
        </div>
      </form>
    </Dialog>
  );
}
