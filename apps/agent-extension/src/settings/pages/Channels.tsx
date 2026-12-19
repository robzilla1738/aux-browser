import dayjs from 'dayjs';
import {Check, ChevronLeft, CircleX, Cog, ExternalLink, Plus, X} from 'lucide-react';
import {useEffect, useState, type ReactNode} from 'react';
import {newChatAccessFields, NOT_CHOSEN} from '../../chat/composer/access.ts';
import {useLoaded, usePolled, type Env} from '../env.ts';
import {Confirm, Dialog, DialogError, EmptyState, Failed, Group, Page, Row, RowMenu, Section, Select, Skeleton, Spinner, Switch, TilePicture} from '../kit/Kit.tsx';
import {PageFailed} from '../shell/Shell.tsx';
import {messageOf} from '../toasts.ts';
import * as rules from './channels.ts';
import {untilRemoteConnected, type RemoteStatus} from './developers.ts';
import {isReference, keyPlaceholder} from './connect.ts';
import type {Connection, PairingRequest, Platform, Policy, Principal, Typed} from './channels.ts';
import {siDiscord, siTelegram} from 'simple-icons';
import duetIcon from '../../kit/logos/anthropic-duet.jpg?url';
import grokBotIcon from '../../kit/logos/grok-bot.svg?url';
import dotsIcon from '../../kit/logos/dots-felipe.jpg?url';
import museIcon from '../../kit/logos/muse-jolly.jpg?url';
import {SLACK_AUBERGINE, SLACK_PATHS, SLACK_VIEWBOX} from '../../kit/logos/slack.ts';
import {t} from '../../strings/t.ts';
import {auxAddress} from '../../platform/pages.ts';

const accountOf = async (env: Env) => ({accountId: (await env.daemon.binding()).accountId});
type Project = {id: string; name: string; archivedAt?: string | null};
const failure = (env: Env, fallback: string) => (error: unknown) => void env.toaster.show({kind: 'error', title: messageOf(error) || fallback});
/** The same words for a dialog, which says its own action's failure itself (the kit's DialogError). */
const told = (say: (message: string) => void, fallback: string) => (error: unknown) => say(messageOf(error) || fallback);
const MARKS: Readonly<Record<string, {path: string; hex: string}>> = {Discord: siDiscord, Telegram: siTelegram};
const PICTURES: Readonly<Record<string, string>> = {'Grok Bot': grokBotIcon, dots: dotsIcon, Muse: museIcon, Duet: duetIcon};
/** A channel's 32 tile (V12): its maker's mark (Slack's on its aubergine, Discord's, Telegram's), else the assistant's
 * picture (Grok Bot, dots, Muse, Duet), else its letter. */
function Tile({name}: {name: string}) {
  const mark = MARKS[name];
  if (mark)
    return (
      <span className="settings-channel-tile" style={{background: `#${mark.hex}`}} aria-hidden>
        <svg width={18} height={18} viewBox="0 0 24 24">
          <path d={mark.path} fill="white" />
        </svg>
      </span>
    );
  if (name === 'Slack')
    return (
      <span className="settings-channel-tile" style={{background: SLACK_AUBERGINE}} aria-hidden>
        <svg width={20} height={20} viewBox={SLACK_VIEWBOX}>
          {SLACK_PATHS.map(path => (
            <path key={path.d} d={path.d} fill={path.fill} />
          ))}
        </svg>
      </span>
    );
  const picture = PICTURES[name];
  if (picture) return <img className="settings-channel-tile" src={picture} alt="" width={32} height={32} />;
  return (
    <span className="settings-channel-tile settings-channel-tile--letter" aria-hidden>
      {name[0]}
    </span>
  );
}

/** A chat that has Aux do the set-up: created and sent in one call, then opened. */
async function askAux(env: Env, name: string, guide: string) {
  const {accountId} = await accountOf(env);
  const chat = (await env.daemon.mutate('sessions.createAndPrompt', {accountId, trigger: {type: 'user', source: 'channels'}, ...newChatAccessFields(NOT_CHOSEN, undefined, env.localStorage), message: [{role: 'user', content: rules.setupMessage(name, rules.guideAddress(guide)), timestamp: Date.now()}]})) as {id: string};
  env.open(auxAddress(`/u/${accountId}/tasks/${chat.id}`));
}

/** The two-option first view shared by a messenger and an assistant. */
function SetupChoice({text, automatic, manual, isBusy, failure: problem, onContinue}: {text: string; automatic: {description: string; isOffered: boolean}; manual: {title: string; description: string}; isBusy: boolean; failure: string; onContinue(way: 'automatic' | 'manual'): void}) {
  const [way, setWay] = useState<'automatic' | 'manual'>(automatic.isOffered ? 'automatic' : 'manual');
  const option = (value: 'automatic' | 'manual', title: string, description: string, isDisabled = false) => (
    <button type="button" role="radio" aria-checked={way === value} className="settings-option" disabled={isDisabled} onClick={() => setWay(value)}>
      <strong>{title}</strong>
      <small>{description}</small>
    </button>
  );
  return (
    <>
      <p className="settings-dialog__text">{text}</p>
      <div role="radiogroup" aria-label={t('How to set it up')} className="settings-options">
        {option('automatic', t('Ask Aux to set it up'), automatic.description, !automatic.isOffered)}
        {option('manual', manual.title, manual.description)}
      </div>
      <DialogError message={problem} />
      <button type="button" className="kit-button kit-button--default settings-approve" disabled={isBusy} onClick={() => onContinue(way)}>
        {isBusy ? <Spinner /> : null}
        {t('Continue')}
      </button>
    </>
  );
}

function CredentialForm({platform, projects, start, isEdit, isSaving, failure: saveFailure, action, onSubmit}: {platform: Platform; projects: Project[]; start: string | null; isEdit: boolean; isSaving: boolean; failure: string; action: string; onSubmit(input: object): void}) {
  const [typed, setTyped] = useState<Typed>({});
  const [projectId, setProjectId] = useState<string | null>(start);
  const [hasTried, setTried] = useState(false);
  const errors = rules.formErrors(platform, typed, isEdit);
  return (
    <form
      className="settings-form"
      onSubmit={event => {
        event.preventDefault();
        setTried(true);
        if (!errors.length) onSubmit(rules.formInput(typed, projectId));
      }}
    >
      {rules.MESSENGERS[platform].fields.map(field => (
        <label key={field.key} className="settings-field">
          <span>
            {field.label}
            {isEdit ? null : <b className="settings-danger"> *</b>}
          </span>
          <input dir="ltr" className="kit-input" type={field.isSecret && !isReference(typed[field.key] ?? '') ? 'password' : 'text'} autoComplete="off" spellCheck={false} placeholder={field.isSecret ? keyPlaceholder(field.placeholder ?? field.label) : field.placeholder} value={typed[field.key] ?? ''} onChange={event => setTyped({...typed, [field.key]: event.target.value})} />
          {field.help ? <small>{field.help}</small> : null}
        </label>
      ))}
      <label className="settings-field">
        <span>{t('Project')}</span>
        <Select label={t('Project')} value={projectId ?? ''} options={[{value: '', label: t('No project')}, ...projects.filter(project => !project.archivedAt).map(project => ({value: project.id, label: project.name}))]} onChange={value => setProjectId(value || null)} />
      </label>
      {hasTried && errors.length ? (
        <ul className="settings-errors" role="alert">
          {errors.map(error => (
            <li key={error}>{error}</li>
          ))}
        </ul>
      ) : null}
      <DialogError message={saveFailure} />
      <button type="submit" className="kit-button kit-button--default" disabled={isSaving || (hasTried && errors.length > 0)}>
        {isSaving ? <Spinner /> : null}
        {action}
      </button>
    </form>
  );
}

function ConnectDialog({env, platform, projects, onClose, onCreated}: {env: Env; platform: Platform; projects: Project[]; onClose(): void; onCreated(connection: Connection): void}) {
  const {name} = rules.MESSENGERS[platform];
  const [view, setView] = useState<'choice' | 'manual'>('choice');
  const [isBusy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const run = async (work: () => Promise<void>, fallback: string) => {
    setProblem('');
    setBusy(true);
    await work().catch(told(setProblem, fallback));
    setBusy(false);
  };
  return (
    <Dialog title={view === 'choice' ? t('Connect Aux to {1}', name) : t('Manual setup')} isOpen width={448} closesOnEscape={false} canDismiss={!isBusy} onClose={onClose} footer={null}>
      <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs settings-dialog__close" aria-label={t('Close')} disabled={isBusy} onClick={onClose}>
        <CircleX size={14} strokeWidth={1.75} aria-hidden />
      </button>
      {view === 'choice' ? (
        <SetupChoice
          text={t('Use Aux in {1} by creating a bot and mentioning it.', name)}
          automatic={{description: t('Aux opens {1} and sets it up for you.', name), isOffered: true}}
          manual={{title: t('I’ll do it myself'), description: t('Set permissions yourself and paste the tokens.')}}
          isBusy={isBusy}
          onContinue={way => (way === 'manual' ? (setProblem(''), setView('manual')) : void run(() => askAux(env, name, platform).then(onClose), t('Failed to start channel setup.')))}
          failure={problem}
        />
      ) : (
        <>
          <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs settings-dialog__back" aria-label={t('Go back')} disabled={isBusy} onClick={() => setView('choice')}>
            <ChevronLeft size={14} strokeWidth={1.75} aria-hidden />
          </button>
          <p className="settings-dialog__text">{t('Create and paste the bot tokens by following this guide.')}</p>
          <a className="settings-link" href={rules.guideAddress(platform)} target="_blank" rel="noreferrer">
            <ExternalLink size={16} strokeWidth={1.75} aria-hidden />
            {t('How to setup {1} bot', name)}
          </a>
          <CredentialForm
            platform={platform}
            projects={projects}
            start={null}
            isEdit={false}
            isSaving={isBusy}
            failure={problem}
            action={t('Submit')}
            onSubmit={input =>
              void run(async () => {
                const created = (await env.daemon.mutate('channels.connections.create', {...(await accountOf(env)), platform, ...input})) as Connection;
                env.toaster.show({kind: 'success', title: t('{1} connected.', created.displayName), description: t('Send the bot a message to request access. Approve the request in Pairing.')});
                onCreated(created);
              }, t('Failed to create connection.'))
            }
          />
        </>
      )}
    </Dialog>
  );
}

function Pairing({env, connection, onFailure}: {env: Env; connection: Connection; onFailure(message: string): void}) {
  const {daemon, toaster} = env;
  const input = async () => ({...(await accountOf(env)), connectionId: connection.id});
  const [requests, askRequests] = usePolled<PairingRequest[]>(async () => ((await daemon.query('channels.pairing.list', await input()).catch(() => [])) as PairingRequest[]) ?? [], () => rules.LIST_POLL_MS);
  const [principals, setPrincipals] = useState<Principal[]>();
  const [isBusy, setBusy] = useState(false);
  const [revoking, setRevoking] = useState<Principal>();
  const readPrincipals = () => input().then(found => daemon.query('channels.principals.list', found)).then(list => setPrincipals(list as Principal[]), () => setPrincipals([]));
  useEffect(() => void readPrincipals(), [connection.id]);
  // Pairing is a tab of the connection's dialog, which says what failed.
  const run = async (work: () => Promise<void>, fallback: string) => {
    onFailure('');
    setBusy(true);
    await work().catch(told(onFailure, fallback));
    askRequests();
    await readPrincipals();
    setBusy(false);
  };
  const when = (at: string | number | null | undefined) => (at ? dayjs(at).format('MMM D, YYYY h:mm A') : undefined);
  return (
    <div className="settings-dialog__tab">
      {requests?.length ? (
        <Section title={t('Request')}>
          <Group>
            {requests.map(request => {
              const lines = rules.senderLines(request.senderName, request.senderId, when(request.createdAt));
              return (
                <Row key={request.id} title={lines.title} description={lines.detail}>
                  <RowMenu
                    label={t('Action for {1}', lines.title)}
                    actions={[
                      {
                        label: t('Approve'),
                        icon: <Check size={16} strokeWidth={1.75} aria-hidden />,
                        isDisabled: isBusy,
                        onPress: () =>
                          void run(async () => {
                            const reply = (await daemon.mutate('channels.pairing.approve', {...(await accountOf(env)), requestId: request.id})) as {approved?: boolean};
                            if (reply.approved === false) throw new Error(t('This pairing request has expired.'));
                            toaster.show({kind: 'success', title: t('Sender approved.')});
                          }, t('Failed to approve sender.')),
                      },
                      {label: t('Ignore'), icon: <X size={16} strokeWidth={1.75} aria-hidden />, isDestructive: true, isDisabled: isBusy, onPress: () => void run(async () => void (await daemon.mutate('channels.pairing.reject', {...(await accountOf(env)), requestId: request.id})), t('Failed to ignore request.'))},
                    ]}
                  />
                </Row>
              );
            })}
          </Group>
        </Section>
      ) : null}
      <Section title={t('Paired')}>
        <Group>
          {!principals ? (
            <div className="settings-row">
              <Skeleton width={32} height={32} />
              <span className="settings-row__label">
                <Skeleton width={112} height={16} />
                <Skeleton width={160} height={12} />
              </span>
            </div>
          ) : !principals.length ? (
            <EmptyState title={t('No paired people')} description={t('Approved people will appear here.')} />
          ) : (
            principals.map(principal => {
              const lines = rules.senderLines(principal.displayName, principal.senderId, when(principal.pairedAt));
              const role = (canApprovePairing: boolean) => ({label: `${canApprovePairing ? t('Admin') : t('Member')}${principal.canApprovePairing === canApprovePairing ? ' ✓' : ''}`, isDisabled: isBusy || principal.canApprovePairing === canApprovePairing, onPress: () => void run(async () => void (await daemon.mutate('channels.principals.update', {...(await input()), senderId: principal.senderId, canApprovePairing})), t('Failed to update pairing permission.'))});
              return (
                <Row key={principal.senderId} title={lines.title} description={lines.detail}>
                  <RowMenu label={t('Actions for {1}', lines.title)} actions={[role(true), role(false), {label: t('Revoke'), isDestructive: true, isDisabled: isBusy, onPress: () => setRevoking(principal)}]} />
                </Row>
              );
            })
          )}
        </Group>
      </Section>
      <Confirm
        question={revoking && {title: t('Revoke {1}?', revoking.displayName || revoking.senderId), description: t('They will need to pair again before they can message this bot.'), action: t('Revoke')}}
        onAnswer={isConfirmed => {
          const principal = revoking;
          setRevoking(undefined);
          if (isConfirmed && principal) void run(async () => void (await daemon.mutate('channels.principals.remove', {...(await input()), senderId: principal.senderId})), t('Failed to revoke access.'));
        }}
      />
    </div>
  );
}

function ConnectionSettings({env, connection, projects, startTab, onClose, onChanged}: {env: Env; connection: Connection; projects: Project[]; startTab: 'Options' | 'Pairing'; onClose(): void; onChanged(): void}) {
  const {daemon, toaster} = env;
  const input = async () => ({...(await accountOf(env)), connectionId: connection.id});
  const [savedPolicy, setPolicy] = useState<Policy>();
  const [tab, setTab] = useState<'Options' | 'Pairing' | 'Credentials'>(startTab);
  const [isSaving, setSaving] = useState(false);
  const [isDeleting, setDeleting] = useState(false);
  const [problem, setProblem] = useState('');
  const readPolicy = useLoaded(async () => await daemon.query('channels.policies.get', await input()) as Policy, [daemon, connection.id]);
  const policy = savedPolicy ?? readPolicy.value;
  const tabs = rules.tabsOf(policy);
  const shown = tabs.includes(tab) ? tab : 'Options';
  const run = async (work: () => Promise<void>, fallback: string) => {
    setProblem('');
    setSaving(true);
    await work().catch(told(setProblem, fallback));
    setSaving(false);
  };
  /** Each change writes the whole policy. */
  const write = (next: Policy) => run(async () => setPolicy(((await daemon.mutate('channels.policies.update', {...(await input()), policy: next})) as Policy | null) ?? next), t('Failed to update channel settings.'));
  return (
    <Dialog title={connection.displayName} isOpen width={560} canDismiss={!isSaving} closesOnEscape={!isSaving} onClose={onClose} footer={null}>
      <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs settings-dialog__close" aria-label={t('Close')} disabled={isSaving} onClick={onClose}>
        <CircleX size={14} strokeWidth={1.75} aria-hidden />
      </button>
      <div className="settings-tabs">
        <nav aria-label={t('{1} settings', connection.displayName)}>
          {tabs.map(each => (
            <button key={each} type="button" aria-current={each === shown ? 'page' : undefined} onClick={() => (setProblem(''), setTab(each))}>
              {rules.TAB_WORDS[each]}
            </button>
          ))}
        </nav>
      </div>
      {shown === 'Pairing' ? (
        <Pairing env={env} connection={connection} onFailure={setProblem} />
      ) : shown === 'Credentials' ? (
        <div className="settings-dialog__tab">
          <CredentialForm
            platform={connection.platform}
            projects={projects}
            start={connection.projectId ?? null}
            isEdit
            isSaving={isSaving}
            failure={problem}
            action={t('Save')}
            onSubmit={change =>
              void run(async () => {
                await daemon.mutate('channels.connections.update', {...(await input()), ...change});
                toaster.show({kind: 'success', title: t('{1} updated.', connection.displayName)});
                onChanged();
              }, t('Failed to update connection.'))
            }
          />
        </div>
      ) : !policy ? (
        <div className="settings-dialog__tab">
          {readPolicy.failure ? <Failed title={t('Could not load channel settings.')} description={readPolicy.failure} onRetry={readPolicy.retry} /> : <Spinner />}
        </div>
      ) : (
        <div className="settings-dialog__tab">
          <Section title={t('Access')}>
            <Group>
              <Row title={t('Access permission')} description={t('Set who can use this bot to run browser tasks.')}>
                <Select label={t('Access permission')} isDisabled={isSaving} value={(rules.isOpenToAll(policy) ? 'everyone' : 'pairing') as 'everyone' | 'pairing'} options={[{value: 'pairing' as const, label: t('Paired people only')}, {value: 'everyone' as const, label: t('Everyone')}]} onChange={access => void write(rules.withAccess(policy, access))} />
              </Row>
            </Group>
          </Section>
          <Section title={t('Chat behavior')}>
            <Group>
              <Row title={t('Require mentions in threads')} description={t('The bot replies in threads and topics only when someone @mentions it.')}>
                <Switch label={t('Require mentions in threads')} isOn={policy.group.requireMention} isDisabled={isSaving} onChange={requireMention => void write({...policy, group: {...policy.group, requireMention}})} />
              </Row>
              <Row title={t('Follow-up behavior')} description={t('Queue follow-ups while Aux runs or steer the current run.')}>
                <Select label={t('Follow-up behavior')} isDisabled={isSaving} value={policy.delivery.whileRunning} options={[{value: 'follow_up', label: t('Queue')}, {value: 'steer', label: t('Steer')}] as const} onChange={whileRunning => void write({...policy, delivery: {...policy.delivery, whileRunning}})} />
              </Row>
            </Group>
          </Section>
          <Section title={t('Danger zone')}>
            <Group>
              <Row title={t('Reconnect')} description={t('Use this when messages stop arriving.')}>
                <button type="button" className="kit-button kit-button--secondary kit-button--sm" disabled={isSaving} onClick={() => void run(async () => (await daemon.mutate('channels.connections.restart', await input()), void toaster.show({kind: 'success', title: t('{1} restarted.', connection.displayName)})), t('Failed to restart connection.'))}>
                  {t('Reconnect')}
                </button>
              </Row>
              <Row title={t('Disconnect')} description={t('You can reconnect later by adding this again.')}>
                <button type="button" className="kit-button kit-button--destructive kit-button--sm" disabled={isSaving} onClick={() => setDeleting(true)}>
                  {t('Disconnect')}
                </button>
              </Row>
            </Group>
          </Section>
        </div>
      )}
      {shown === 'Credentials' ? null : <DialogError message={problem} />}
      <Confirm
        question={isDeleting ? {title: t('Disconnect {1}?', connection.displayName), description: t('This signs the bot out and removes its saved credentials. You can connect it again later.'), action: t('Disconnect')} : undefined}
        onAnswer={isConfirmed => {
          setDeleting(false);
          if (isConfirmed) void run(async () => (await daemon.mutate('channels.connections.remove', await input()), toaster.show({kind: 'success', title: t('{1} disconnected.', connection.displayName)}), onChanged(), onClose()), t('Failed to disconnect.'));
        }}
      />
    </Dialog>
  );
}

function AssistantDialog({env, assistant, email, onClose}: {env: Env; assistant: (typeof rules.ASSISTANTS)[number]; email: string; onClose(): void}) {
  const [isBusy, setBusy] = useState(false);
  const [prompt, setPrompt] = useState<{text?: string; error?: string}>();
  /** Remote Control is turned on first, and this Mac connected through it: `enable` answers before the link opens. */
  const enable = async () => {
    const account = await accountOf(env);
    await env.daemon.mutate('remoteControl.enable', account).catch(error => Promise.reject(new Error(messageOf(error) || t('Failed to enable Remote Control.'))));
    return untilRemoteConnected(async () => (await env.daemon.query('remoteControl.status', account)) as RemoteStatus);
  };
  const loadPrompt = async () => {
    setPrompt({});
    try {
      const {deviceName} = await enable();
      const guide = await env.fetchHelp(rules.guideName(assistant.id)).catch(() => Promise.reject(new Error(t('Failed to load connection instructions.'))));
      const text = rules.connectionPrompt(guide, email, deviceName ?? 'this Mac');
      setPrompt(text ? {text} : {error: t('Connection instructions are missing from the guide.')});
    } catch (error) {
      setPrompt({error: messageOf(error) || t('Failed to load connection instructions.')});
    }
  };
  const [problem, setProblem] = useState('');
  const automatic = async () => {
    setProblem('');
    setBusy(true);
    await enable()
      .then(() => askAux(env, assistant.name, assistant.id))
      .then(onClose, told(setProblem, t('Failed to start channel setup.')));
    setBusy(false);
  };
  let body: ReactNode;
  if (!prompt) body = <SetupChoice text={t('Let {1} use Aux for browser tasks on your device.', assistant.name)} automatic={{description: t('Aux opens {1} and sets it up for you.', assistant.name), isOffered: true}} manual={{title: t('Connect {1} yourself', assistant.name), description: t('Copy a connection prompt and send it to {1} yourself.', assistant.name)}} isBusy={isBusy} failure={problem} onContinue={way => void (way === 'manual' ? loadPrompt() : automatic())} />;
  else if (prompt.error)
    body = (
      <>
        <p className="settings-alert" role="alert">
          {prompt.error}
        </p>
        <button type="button" className="kit-button kit-button--outline" onClick={() => void loadPrompt()}>
          {t('Try again')}
        </button>
      </>
    );
  else if (!prompt.text) body = <Spinner />;
  else
    body = (
      <>
        <pre className="settings-prompt">{prompt.text}</pre>
        <a className="settings-link" href={assistant.site} target="_blank" rel="noreferrer">
          <ExternalLink size={16} strokeWidth={1.75} aria-hidden />
          {t('Open {1}', assistant.name)}
        </a>
        <span className="settings-buttons">
          <button type="button" className="kit-button kit-button--outline" onClick={() => setPrompt(undefined)}>
            {t('Back')}
          </button>
          <button type="button" className="kit-button kit-button--default" onClick={() => void env.copy(prompt.text!).then(() => env.toaster.show({kind: 'success', title: t('Copied instructions. Paste into {1}.', assistant.name)}))}>
            {t('Copy')}
          </button>
        </span>
      </>
    );
  return (
    <Dialog title={prompt ? t('Connect {1} yourself', assistant.name) : t('Connect {1}', assistant.name)} isOpen width={448} canDismiss={!isBusy} closesOnEscape={false} onClose={onClose} footer={null}>
      <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs settings-dialog__close" aria-label={t('Close')} disabled={isBusy} onClick={onClose}>
        <CircleX size={14} strokeWidth={1.75} aria-hidden />
      </button>
      {body}
    </Dialog>
  );
}

export function Channels({env}: {env: Env}) {
  const {daemon} = env;
  // The first read decides what the page shows; the list is polled once it has answered.
  const readConnections = async () => (await daemon.query('channels.connections.list', await accountOf(env))) as Connection[];
  const first = useLoaded(readConnections);
  const [polled, askConnections] = usePolled<Connection[]>(readConnections, () => rules.LIST_POLL_MS, first.value === undefined);
  const connections = polled ?? first.value;
  const [projects, setProjects] = useState<Project[]>([]);
  const [email, setEmail] = useState<string>();
  const [connecting, setConnecting] = useState<Platform>();
  const [open, setOpen] = useState<{id: string; tab: 'Options' | 'Pairing'}>();
  const [disabling, setDisabling] = useState<Connection>();
  const [assistant, setAssistant] = useState<(typeof rules.ASSISTANTS)[number]>();
  useEffect(() => {
    void accountOf(env).then(input => daemon.query('projects.list', input)).then(list => setProjects(list as Project[]), () => {});
    void accountOf(env).then(input => daemon.query('accounts.get', input)).then(account => setEmail((account as {email?: string}).email ?? ''), () => setEmail(''));
  }, []);
  const setEnabled = (connection: Connection, enabled: boolean) => void accountOf(env).then(input => daemon.mutate('channels.connections.update', {...input, connectionId: connection.id, enabled})).then(askConnections, failure(env, t('Failed to update connection.')));
  const opened = connections?.find(connection => connection.id === open?.id);
  // Without the list the rows would offer to connect messengers that may be connected already.
  if (first.failure !== undefined)
    return (
      <Page title={t('Channels')}>
        <PageFailed failure={first.failure} onRetry={first.retry} />
      </Page>
    );
  return (
    <Page title={t('Channels')}>
      <Group>
        <div className="settings-tile">
          <div className="settings-tile__text">
            <p className="settings-tile__title">{t('Aux, Anywhere')}</p>
            <p className="settings-tile__description">{t('Use Slack, Discord, or Telegram to run Aux remotely or set up a bot for your team.')}</p>
          </div>
          <TilePicture url={env.host.channelsPictureUrl} />
        </div>
      </Group>
      <Section title={t('Messengers')}>
        <Group>
          {(connections ?? []).map(connection => (
            <div key={connection.id} className="settings-row settings-device settings-channel">
              <Tile name={rules.MESSENGERS[connection.platform].name} />
              <span className="settings-row__label">
                <span className="settings-row__title">{connection.displayName}</span>
                <span className="settings-row__description">{rules.usedLine(connection, at => dayjs(at).format('MMM D, YYYY'))}</span>
              </span>
              <span className="settings-buttons">
                <Switch label={connection.enabled ? t('Disable {1}', connection.displayName) : t('Enable {1}', connection.displayName)} isOn={connection.enabled} onChange={isOn => (isOn ? setEnabled(connection, true) : setDisabling(connection))} />
                <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Settings for {1}', connection.displayName)} onClick={() => setOpen({id: connection.id, tab: 'Options'})}>
                  <Cog size={16} strokeWidth={1.75} aria-hidden />
                </button>
              </span>
            </div>
          ))}
          {rules.unconnected(connections ?? []).map(platform => (
            <div key={platform} className="settings-row settings-device settings-channel">
              <Tile name={rules.MESSENGERS[platform].name} />
              <span className="settings-row__label">
                <span className="settings-row__title">{rules.MESSENGERS[platform].name}</span>
              </span>
              <button type="button" className="kit-button kit-button--secondary kit-button--icon" aria-label={t('Connect {1}', rules.MESSENGERS[platform].name)} title={t('Connect {1}', rules.MESSENGERS[platform].name)} onClick={() => setConnecting(platform)}>
                <Plus size={16} strokeWidth={1.75} aria-hidden />
              </button>
            </div>
          ))}
        </Group>
      </Section>
      <Section title={t('Personal Assistants')}>
        <Group>
          {rules.ASSISTANTS.map(each => (
            <div key={each.id} className="settings-row settings-device settings-channel">
              <Tile name={each.name} />
              <span className="settings-row__label">
                <span className="settings-row__title">{each.name}</span>
                <span className="settings-row__description">{each.provider}</span>
              </span>
              <button type="button" className="kit-button kit-button--secondary kit-button--icon" aria-label={t('Connect {1}', each.name)} title={email === '' ? t('Sign in to Aux on this Mac to connect personal assistants.') : t('Connect {1}', each.name)} onClick={() => (email === '' ? env.open('aux-setup.html#/auth/sign-in') : setAssistant(each))}>
                <Plus size={16} strokeWidth={1.75} aria-hidden />
              </button>
            </div>
          ))}
        </Group>
      </Section>
      {connecting ? <ConnectDialog env={env} platform={connecting} projects={projects} onClose={() => setConnecting(undefined)} onCreated={created => (setConnecting(undefined), askConnections(), setOpen({id: created.id, tab: 'Pairing'}))} /> : null}
      {opened && open ? <ConnectionSettings key={opened.id} env={env} connection={opened} projects={projects} startTab={open.tab} onClose={() => setOpen(undefined)} onChanged={askConnections} /> : null}
      {assistant ? <AssistantDialog env={env} assistant={assistant} email={email ?? ''} onClose={() => setAssistant(undefined)} /> : null}
      <Confirm
        question={disabling && {title: t('Disable {1}?', disabling.displayName), description: t('{1} will stop receiving messages and sending replies in {2} until you enable it again.', disabling.displayName, rules.MESSENGERS[disabling.platform].name), action: t('Disable')}}
        onAnswer={isConfirmed => {
          if (isConfirmed && disabling) setEnabled(disabling, false);
          setDisabling(undefined);
        }}
      />
    </Page>
  );
}
