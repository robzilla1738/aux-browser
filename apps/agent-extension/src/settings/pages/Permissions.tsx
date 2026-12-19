// Settings → Permissions: access defaults, sandbox, file roots, tool rules, and saved approval grants.
import {FolderPlus, Info, Plus, Trash2} from 'lucide-react';
import {useEffect, useId, useRef, useState} from 'react';
import {useSlice, useStored, type Env} from '../env.ts';
import {Badge, Confirm, Failed, Group, Page, Row, Section, Select, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {changedFields} from '../daemon-settings.ts';
import * as rules from './permissions.ts';
import type {Grant, Permission, RootList, RuleList} from './permissions.ts';
import {t, tSense} from '../../strings/t.ts';

const accountOf = async (env: Env) => ({accountId: (await env.daemon.binding()).accountId});

function RuleBlock({name, meaning, texts, isDisabled, onAdd, onRemove}: {name: string; meaning: string; texts: string[]; isDisabled: boolean; onAdd(typed: string): void; onRemove(at: number): void}) {
  const popover = useId();
  const anchor = `--${popover.replace(/[^a-z0-9]/gi, '')}`;
  const [typed, setTyped] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const add = () => {
    if (!typed.trim()) return;
    onAdd(typed);
    setTyped('');
    if (box.current?.matches(':popover-open')) box.current.hidePopover();
  };
  return (
    <div className="settings-rules">
      <div className="settings-rules__head">
        <strong data-settings-field={name}>{name}</strong>
        <span>{meaning}</span>
        <button type="button" aria-haspopup="dialog" className="kit-button kit-button--ghost kit-button--sm" popoverTarget={popover} style={{anchorName: anchor}} disabled={isDisabled}>
          <Plus size={16} strokeWidth={1.75} aria-hidden />
          {t('Add Rule')}
        </button>
      </div>
      <div ref={box} id={popover} popover="auto" className="kit-menu kit-menu--end settings-rules__add" style={{positionAnchor: anchor, width: 320}}>
        <strong>{t('Add {1} rule', name.toLowerCase())}</strong>
        <small>{meaning}</small>
        <span className="settings-buttons">
          <input className="kit-input" aria-label={t('New {1} rule', name.toLowerCase())} placeholder={t('Tool name or glob, e.g. bash or mcp__*')} value={typed} onChange={event => setTyped(event.target.value)} onKeyDown={event => (event.key === 'Enter' && !event.nativeEvent.isComposing ? add() : undefined)} />
          <button type="button" className="kit-button kit-button--default kit-button--sm" disabled={!typed.trim()} onClick={add}>
            {t('Add')}
          </button>
        </span>
      </div>
      {texts.length ? (
        texts.map((text, at) => (
          <div key={`${at}:${text}`} className="settings-rules__rule">
            <code>{text}</code>
            <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm settings-danger" aria-label={t('Remove {1}', text)} disabled={isDisabled} onClick={() => onRemove(at)}>
              <Trash2 size={16} strokeWidth={1.75} aria-hidden />
            </button>
          </div>
        ))
      ) : (
        <p className="settings-rules__none">{t('No {1} rules', name.toLowerCase())}</p>
      )}
    </div>
  );
}

function Grants({env}: {env: Env}) {
  const {daemon} = env;
  const [grants, setGrants] = useState<Grant[] | 'failed'>();
  const [isBusy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = () => accountOf(env).then(input => daemon.query('models.providerCliGrants', input)).then(list => setGrants(list as Grant[]), () => setGrants('failed'));
  useEffect(() => void load(), []);
  const revoke = async (input: {sessionId: string; id?: string}) => {
    setBusy(true);
    setError('');
    await accountOf(env).then(account => daemon.mutate('models.providerCliRevokeGrant', {...account, ...input})).then(load, problem => setError(messageOf(problem) || t('Could not remove this action.')));
    setBusy(false);
  };
  if (grants === 'failed')
    return (
      <Section title={t('Allowed in a chat')}>
        <Group>
          <Failed title={t('Could not load allowed actions.')} onRetry={() => (setGrants(undefined), void load())} />
        </Group>
      </Section>
    );
  const chats = rules.grantsByChat(grants ?? []);
  return (
    <Section title={t('Allowed in a chat')}>
      <Group>
        <Row title={t('Actions a chat repeats without asking')} description={chats.length ? t('When you pick Always for this chat, that action runs again in the chat without asking until Aux quits. Remove one and the agent asks again.') : t('None right now. When you pick Always for this chat on an approval, it shows here until Aux quits.')} />
        {chats.map(chat => [
          <Row key={chat.sessionId} title={chat.title} description={chat.grants.length === 1 ? t('1 action') : tSense('count', '{1} actions', chat.grants.length)}>
            {chat.grants.length > 1 ? (
              <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={isBusy} onClick={() => void revoke({sessionId: chat.sessionId})}>
                {t('Remove all')}
              </button>
            ) : null}
          </Row>,
          ...chat.grants.map(grant => (
            <div key={`${grant.sessionId}:${grant.id}`} className="settings-row settings-row--indented">
              <div className="settings-row__label">
                <code className="settings-row__title">{grant.what || grant.kind}</code>
                <span className="settings-row__description">{rules.grantLine(grant)}</span>
              </div>
              <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={isBusy} onClick={() => void revoke({sessionId: grant.sessionId, id: grant.id})}>
                {t('Remove')}
              </button>
            </div>
          )),
        ])}
        {error ? <p className="settings-errors" role="alert">{error}</p> : null}
      </Group>
    </Section>
  );
}

/** "Do not ask again for <command> in <Project>": each Project's exact commands, each removable. */
function ProjectCommandsSection({env, permission, isSaving, onRemove}: {env: Env; permission: Permission; isSaving: boolean; onRemove(at: number): void}) {
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  useEffect(() => void accountOf(env).then(input => env.daemon.query('projects.list', input))
    .then(list => setNames(new Map((list as {id: string; name: string}[]).map(project => [project.id, project.name]))), () => {}), []);
  const projects = rules.projectCommands(permission, names);
  return (
    <Section title={t('Commands in Projects')}>
      <p className="settings-section__description">{t('Exact commands you chose not to be asked about again. In Auto they run without asking in every chat of their Project.')}</p>
      <Group>
        {projects.length ? projects.map(project => (
          <div key={project.projectId} className="settings-row settings-row--column">
            <div className="settings-row__line">
              <div className="settings-row__label">
                <span className="settings-row__title">{project.name}</span>
              </div>
            </div>
            <div className="settings-roots settings-roots--commands">
              {project.commands.map(({at, command, outside}) => (
                <div key={at}>
                  <code title={command}>{command}</code>
                  {outside ? <small>{t('Outside the sandbox')}</small> : null}
                  <button type="button" className="kit-button kit-button--outline kit-button--xs" aria-label={t('Remove {1}', command)} disabled={isSaving} onClick={() => onRemove(at)}>
                    {t('Remove')}
                  </button>
                </div>
              ))}
            </div>
          </div>
        )) : (
          <div className="settings-row settings-row--column">
            <p className="settings-rules__none settings-rules__none--flush">{t('None yet')}</p>
          </div>
        )}
      </Group>
    </Section>
  );
}

export function Permissions({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const settings = useSlice(env.settings.settings) ?? {};
  const pending = useSlice(env.settings.pending);
  const permission = (settings.permission as Permission | undefined) ?? {};
  const grants = rules.siteGrants(permission);
  const [isSaving, setSaving] = useState(false);
  const [asking, setAsking] = useState<{title: string; description: string; action: string; next: Permission}>();
  const [root, setRoot] = useState<string>();
  const [storedActions, setActions] = useStored(env, rules.FINAL_CONFIRM_KEY, {shared: true});
  const actions = rules.asksBeforeActing(storedActions);
  const [storedRemembers, setRemembers] = useStored(env, rules.REMEMBER_MODE_KEY);
  const remembers = storedRemembers === 'true';
  useEffect(() => void accountOf(env).then(input => daemon.query('projects.getSkillsDirectory', {...input, projectId: null})).then(path => setRoot(typeof path === 'string' ? path : (path as {path?: string}).path), () => {}), []);

  /** The parts that changed are written, then the settings are read again. */
  const save = async (next: Permission) => {
    if (next === permission) return;
    setSaving(true);
    try {
      await daemon.mutate('settings.patch', {...(await accountOf(env)), key: 'permission', patch: changedFields(permission, next)});
      await env.settings.load();
    } catch {
      toaster.show({kind: 'error', title: t('Could not update permissions.')});
    }
    setSaving(false);
  };
  const addFolder = async (list: RootList) => {
    if (!env.bridge) return toaster.show({kind: 'error', title: t('Folder picker is not available on this device.')});
    try {
      const picked = rules.pickedFolder((await env.bridge('Aux.pickDirectory', {prompt: rules.FOLDER_TITLES[list]})) as {status?: string; path?: string});
      if (!picked) return;
      if ('toast' in picked) return toaster.show({kind: 'error', title: picked.toast});
      await save(rules.withRoot(permission, list, picked.path));
    } catch {
      toaster.show({kind: 'error', title: t('There was an error opening the folder picker.')});
    }
  };
  const folders = (list: RootList, title: string, description: string) => (
    <div className="settings-row settings-row--column">
      <div className="settings-row__line">
        <div className="settings-row__label">
          <span className="settings-row__title" data-settings-field={title}>{title}</span>
          <span className="settings-row__description">{description}</span>
        </div>
        <button type="button" className="kit-button kit-button--outline kit-button--sm" aria-label={t('Add a folder to {1}', title)} disabled={isSaving} onClick={() => void addFolder(list)}>
          <FolderPlus size={16} strokeWidth={1.75} aria-hidden />
          {t('Add')}
        </button>
      </div>
      <div className="settings-roots">
        <div>
          <strong>{t('Project root')}</strong>
          <code>{root ?? ''}</code>
          <Badge>{t('Default')}</Badge>
        </div>
        {(permission.files?.[list] ?? []).map(path => (
          <div key={path}>
            <code>{path}</code>
            <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm settings-danger" aria-label={t('Remove {1}', path)} disabled={isSaving} onClick={() => setAsking({title: t('Remove file root?'), description: path, action: t('Remove'), next: rules.withoutRoot(permission, list, path)})}>
              <Trash2 size={16} strokeWidth={1.75} aria-hidden />
            </button>
          </div>
        ))}
      </div>
    </div>
  );

  return (
    <Page title={t('Permissions')}>
      <Section title={t('Access')}>
        <Group>
          <Row title={t('Access')} description={t('What agents may read and change in a new chat.')}>
            <Select label={t('Default access')} value={(settings.defaultPermissionMode as string | undefined) ?? 'guard'} isDisabled={pending.has('defaultPermissionMode')} options={rules.ACCESS_MODES} onChange={value => void env.settings.set('defaultPermissionMode', value)} />
          </Row>
          <Row title={t('Actions')} description={t('Whether agents ask before they send, pay, delete or submit anything.')}>
            <Select label={t('Default actions')} value={actions} options={rules.ACTION_CHOICES} onChange={setActions} />
          </Row>
          <Row title={t('Remember last choice')} description={t('New chats start with the access you last picked in a chat.')}>
            <Switch label={t('Remember last choice')} isOn={remembers} onChange={isOn => setRemembers(String(isOn))} />
          </Row>
        </Group>
      </Section>
      <Section title={t('Sandbox')}>
        <Group>
          <Row title={t('Enable sandbox')} description={t('The sandbox restricts Aux commands to the files and folders you permit.')}>
            <Switch
              label={t('Enable sandbox')}
              isOn={permission.sandbox?.enabled !== false}
              isDisabled={isSaving}
              onChange={isOn => (isOn ? void save(rules.withSandbox(permission, true)) : setAsking({title: t('Disable sandbox?'), description: t('Turning off the sandbox lets commands reach beyond your allowed files and folders. Disable it only if you accept that risk.'), action: t('Disable'), next: rules.withSandbox(permission, false)}))}
            />
          </Row>
        </Group>
      </Section>
      <Section title={t('File permissions')}>
        <Group>
          {folders('readableRoots', t('Can view'), t('The Project can read these folders. To allow edits, add the folder under Can edit too.'))}
          {folders('writableRoots', t('Can edit'), t('The Project can add, change, and delete files here. Include only folders it needs.'))}
        </Group>
      </Section>
      <Section title={t('Tool permissions')}>
        <p className="settings-section__note">
          <Info size={14} strokeWidth={1.75} aria-label={t('Rule precedence')} /> {t('Deny wins before Ask, then Allow.')}
        </p>
        <Group>
          {rules.RULE_LISTS.map(({list, name, meaning}) => (
            <RuleBlock key={list} name={name} meaning={meaning} texts={(permission.rules?.[list as RuleList] ?? []).map(rules.ruleText)} isDisabled={isSaving} onAdd={typed => void save(rules.withRule(permission, list, typed))} onRemove={at => void save(rules.withoutRule(permission, list, at))} />
          ))}
        </Group>
      </Section>
      <Section title={t('Don’t ask again')}>
        <Group>
          <div className="settings-row settings-row--column">
            <div className="settings-row__label">
              <span className="settings-row__description">{t('Sites and apps where you chose “Do not ask again” on an approval card. Aux acts there without asking in every chat.')}</span>
            </div>
            {grants.length ? (
              <div className="settings-grants">
                {grants.map(grant => (
                  <div key={grant.at}>
                    <strong>{grant.site}</strong>
                    <small>{grant.what}</small>
                    <button type="button" className="kit-button kit-button--outline kit-button--xs" aria-label={t('Remove {1}', `${grant.what}, ${grant.site}`)} disabled={isSaving} onClick={() => void save(rules.withoutApproved(permission, grant.at))}>
                      {t('Remove')}
                    </button>
                  </div>
                ))}
              </div>
            ) : <p className="settings-rules__none settings-rules__none--flush">{t('None yet')}</p>}
          </div>
        </Group>
      </Section>
      <ProjectCommandsSection env={env} permission={permission} isSaving={isSaving} onRemove={at => void save(rules.withoutApproved(permission, at))} />
      <Grants env={env} />
      <Confirm
        question={asking}
        onAnswer={isConfirmed => {
          if (isConfirmed && asking) void save(asking.next);
          setAsking(undefined);
        }}
      />
    </Page>
  );
}
