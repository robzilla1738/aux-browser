import {ChevronDown, FileWarning, Plus} from 'lucide-react';
import {useEffect, useState, type ReactNode} from 'react';
import type {Env} from '../env.ts';
import {Confirm, Dialog, Failed, Group, RowMenu, Section, Select, Skeleton, Spinner, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {PluginsPage} from './Skills.tsx';
import {MODES, modelOptions, reasonText, rowDetail, sourceName, toolList, type Mode, whyNotSaved} from './agent-files.ts';
import {NO_AGENT_FILES, type AgentFile, type AgentFiles, type CommandFile} from '../../chat/composer/agents.ts';
import {t} from '../../strings/t.ts';

const accountOf = async (env: Env) => (await env.daemon.binding()).accountId;
type Kind = 'agent' | 'command';
type Editing = {kind: Kind; file?: AgentFile | CommandFile; isCopy?: boolean};

export function AgentFilesPage({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const [files, setFiles] = useState<AgentFiles | 'failed'>();
  const [asked, setAsked] = useState(0);
  const [editing, setEditing] = useState<Editing>();
  const [deleting, setDeleting] = useState<AgentFile | CommandFile>();
  const [busy, setBusy] = useState<string>();
  useEffect(() => void accountOf(env).then(accountId => daemon.query('projects.listAgentFiles', {accountId, projectId: null})).then(list => setFiles(list as AgentFiles), () => setFiles(current => (current && current !== 'failed' ? current : 'failed'))), [daemon, asked]);
  const reread = () => setAsked(count => count + 1);
  const shown = files && files !== 'failed' ? files : NO_AGENT_FILES;

  const change = async (procedure: string, input: object, failure: string) => {
    try {
      await daemon.mutate(procedure, {accountId: await accountOf(env), ...input});
      reread();
      return true;
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || failure});
      return false;
    }
  };
  const toggle = async (each: AgentFile | CommandFile, enabled: boolean) => {
    setBusy(each.path);
    await change('projects.setAgentFileEnabled', {kind: each.kind, name: each.name, enabled}, t('There was an error updating {1}.', each.name));
    setBusy(undefined);
  };
  const remove = async (each: AgentFile | CommandFile) => {
    if (await change('projects.deleteAgentFile', {kind: each.kind, name: each.name}, t('There was an error deleting {1}.', each.name))) toaster.show({kind: 'success', title: t('Deleted {1}.', each.name)});
  };

  const rows = (list: readonly (AgentFile | CommandFile)[]) => (
    <div className="settings-group">
      {list.map(each => (
        <div key={each.path} className="settings-row settings-skill settings-agent-file">
          <button type="button" className="settings-skill__link" title={each.path} onClick={() => setEditing({kind: each.kind, file: each})}>
            <span className="settings-row__label">
              <span className="settings-row__title">{each.kind === 'command' ? `/${each.name}` : each.name}</span>
              <span className="settings-row__description">{rowDetail(each, shown)}</span>
            </span>
          </button>
          {each.overriddenBy ? null : (
            <span className="settings-agent-file__switch">
              <Switch label={each.enabled ? t('{1} is on', each.name) : t('{1} is off', each.name)} isOn={each.enabled} isDisabled={busy === each.path || each.offInFile === true} onChange={enabled => void toggle(each, enabled)} />
            </span>
          )}
        </div>
      ))}
    </div>
  );
  const empty = (text: string) => (
    <div className="settings-group">
      <p className="settings-agent-file__empty">{text}</p>
    </div>
  );

  return (
    <PluginsPage
      env={env}
      tab="agents"
      actions={
        <div className="settings-split">
          <button type="button" className="kit-button kit-button--default" onClick={() => setEditing({kind: 'agent'})}>
            <Plus size={16} strokeWidth={1.75} aria-hidden />
            {t('New agent')}
          </button>
          <RowMenu label={t('More ways to create')} trigger={{className: 'kit-button kit-button--default kit-button--icon', icon: <ChevronDown size={16} strokeWidth={1.75} aria-hidden />}} actions={[{label: t('New command'), onPress: () => setEditing({kind: 'command'})}]} />
        </div>
      }
    >
      <p className="settings-agent-file__lead">{t('Aux also reads the agents and commands in ~/.claude, ~/.agents and ~/.config/opencode, and in a Project’s .claude, .agents and .opencode folders, for that Project’s chats.')}</p>
      {files === undefined ? (
        <Skeleton width="100%" height={144} radius="var(--aux-radius-xl)" />
      ) : files === 'failed' ? (
        <Group>
          <Failed title={t('Could not load agents.')} onRetry={() => (setFiles(undefined), reread())} />
        </Group>
      ) : (
        <>
          <Section title={t('Agents')} count={shown.agents.length}>
            {!shown.agents.length ? empty(t('No agents yet. An agent is instructions, tools and a model a chat can run as, or hand work to.')) : rows(shown.agents)}
          </Section>
          <Section title={t('Commands')} count={shown.commands.length}>
            {!shown.commands.length ? empty(t('No commands yet. A command is a prompt you run by typing / and its name.')) : rows(shown.commands)}
          </Section>
          {shown.problems.length ? (
            <Section title={t('Couldn’t read')} count={shown.problems.length}>
              <div className="settings-group">
                {shown.problems.map(problem => (
                  <div key={problem.path} className="settings-row settings-agent-file settings-agent-file--problem" title={problem.path}>
                    <FileWarning size={16} strokeWidth={1.75} aria-hidden />
                    <span className="settings-row__label">
                      <span className="settings-row__title">{problem.path.split('/').at(-1)}</span>
                      <span className="settings-row__description">{`${sourceName(problem.source)} · ${reasonText(problem.reason)}`}</span>
                    </span>
                  </div>
                ))}
              </div>
            </Section>
          ) : null}
        </>
      )}
      {editing ? <DefinitionDialog env={env} editing={editing} files={shown} onCopy={file => setEditing({kind: file.kind, file, isCopy: true})} onDelete={file => (setEditing(undefined), setDeleting(file))} onClose={() => setEditing(undefined)} onSaved={() => (setEditing(undefined), reread())} /> : null}
      <Confirm
        question={deleting && {title: t('Delete {1}?', deleting.name), description: t('This removes its file from Aux.'), action: t('Delete')}}
        onAnswer={isConfirmed => {
          if (isConfirmed && deleting) void remove(deleting);
          setDeleting(undefined);
        }}
      />
    </PluginsPage>
  );
}

type Draft = {name: string; description: string; mode: Mode; model: string; tools: string; argumentHint: string; agent: string; subagent: boolean; body: string};
const draftOf = (file: AgentFile | CommandFile | undefined): Draft => ({
  name: file?.name ?? '', description: file?.description ?? '', model: file?.modelText ?? '', body: file ? (file.kind === 'agent' ? file.prompt : file.template) : '',
  mode: file?.kind === 'agent' ? file.mode : 'all', tools: file?.kind === 'agent' ? (file.tools ?? []).join(', ') : '',
  argumentHint: file?.kind === 'command' ? (file.argumentHint ?? '') : '', agent: file?.kind === 'command' ? (file.agent ?? '') : '', subagent: file?.kind === 'command' ? file.subagent : false,
});

/** One dialog for an agent or a command: Aux's own edited or made here (a copy of another included), anyone else's shown as it is. */
function DefinitionDialog({env, editing, files, onCopy, onDelete, onClose, onSaved}: {env: Env; editing: Editing; files: AgentFiles; onCopy(file: AgentFile | CommandFile): void; onDelete(file: AgentFile | CommandFile): void; onClose(): void; onSaved(): void}) {
  const {kind, file, isCopy = false} = editing;
  const isOwn = !file || file.source === 'aux' || isCopy, isAgent = kind === 'agent';
  const [draft, setDraft] = useState<Draft>(() => draftOf(file));
  const [isSaving, setSaving] = useState(false);
  const [failure, setFailure] = useState('');
  const set = (change: Partial<Draft>) => setDraft(before => ({...before, ...change}));
  const missing = whyNotSaved(draft, isAgent);
  const canSave = !isSaving && missing === undefined;
  const submit = async () => {
    setFailure('');
    setSaving(true);
    try {
      const previous = file && file.source === 'aux' && !isCopy ? {previousName: file.name} : {};
      const fields = isAgent
        ? {mode: draft.mode, tools: toolList(draft.tools)}
        : {subagent: draft.subagent, ...(draft.argumentHint.trim() ? {argumentHint: draft.argumentHint.trim()} : {}), ...(draft.agent ? {agent: draft.agent} : {})};
      await env.daemon.mutate('projects.saveAgentFile', {accountId: await accountOf(env), kind, ...previous, name: draft.name.trim(), description: draft.description.trim(), body: draft.body, ...(draft.model ? {model: draft.model} : {}), ...fields});
      env.toaster.show({kind: 'success', title: t('Saved {1}.', draft.name.trim())});
      onSaved();
    } catch (error) {
      setFailure(messageOf(error) || t('There was an error saving it.'));
      setSaving(false);
    }
  };
  const field = (label: string, control: ReactNode, note?: string) => (
    <label className="settings-form__field">
      <span>{label}</span>
      {control}
      {note ? <small className="settings-agent-file__note">{note}</small> : null}
    </label>
  );
  const title = !file ? (isAgent ? t('New agent') : t('New command')) : !isOwn ? file.name : isCopy ? t('Copy to Aux') : isAgent ? t('Edit agent') : t('Edit command');
  const agentNames = files.agents.filter(each => each.enabled && !each.overriddenBy).map(each => each.name);
  return (
    <Dialog
      title={title}
      isOpen
      canDismiss={!isSaving}
      onClose={onClose}
      width={640}
      error={failure}
      why={isOwn && !isSaving ? missing : undefined}
      footer={
        isOwn ? (
          <>
            {file && !isCopy ? (
              <button type="button" className="kit-button kit-button--ghost settings-form__left" disabled={isSaving} onClick={() => onDelete(file)}>
                {t('Delete')}
              </button>
            ) : null}
            <button type="button" className="kit-button kit-button--secondary" disabled={isSaving} onClick={onClose}>
              {t('Cancel')}
            </button>
            <button type="button" className="kit-button kit-button--default" disabled={!canSave} onClick={() => void submit()}>
              {isSaving ? <Spinner /> : null}
              {file && !isCopy ? t('Save') : t('Create')}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="kit-button kit-button--secondary" onClick={() => onCopy(file)}>
              {t('Copy to Aux')}
            </button>
            <button type="button" className="kit-button kit-button--default" onClick={onClose}>
              {t('Done')}
            </button>
          </>
        )
      }
    >
      {file && !isOwn ? (
        <FileFacts file={file} />
      ) : (
        <div className="settings-form settings-form--tight">
          {file?.notes.length ? <p className="settings-agent-file__note">{`${t('Not used by Aux')}: ${file.notes.join(', ')}`}</p> : null}
          {field(t('Name'), <input className="kit-input" placeholder={isAgent ? 'code-reviewer' : 'git:pr'} value={draft.name} onChange={event => set({name: event.target.value})} />)}
          {field(t('Description'), <input className="kit-input" placeholder={isAgent ? t('When to use this agent') : t('What the command does')} value={draft.description} onChange={event => set({description: event.target.value})} />)}
          <div className="settings-agent-file__pair">
            {isAgent
              ? field(t('Use as'), <Select label={t('Use as')} value={draft.mode} options={MODES} onChange={mode => set({mode})} />)
              : field(t('Agent'), <Select label={t('Agent')} value={draft.agent} options={[{value: '', label: t('Chat’s agent')}, ...agentNames.map(name => ({value: name, label: name}))]} onChange={agent => set({agent})} />)}
            {field(t('Model'), <Select label={t('Model')} value={draft.model} options={modelOptions(draft.model || undefined)} onChange={model => set({model})} />)}
          </div>
          {isAgent ? (
            field(t('Tools'), <input className="kit-input" placeholder={t('Every tool the chat has')} value={draft.tools} onChange={event => set({tools: event.target.value})} />, t('Names such as read, grep, bash, webfetch or browser. They only narrow what the chat’s access allows.'))
          ) : (
            <>
              {field(t('Argument hint'), <input className="kit-input" placeholder="[title]" value={draft.argumentHint} onChange={event => set({argumentHint: event.target.value})} />)}
              <label className="settings-row__line settings-agent-file__switch-row">
                <span>{t('Run as a sub-agent')}</span>
                <Switch label={t('Run as a sub-agent')} isOn={draft.subagent} onChange={subagent => set({subagent})} />
              </label>
            </>
          )}
          {field(
            isAgent ? t('Instructions') : t('Prompt'),
            <textarea className="kit-input settings-textarea settings-textarea--tall" placeholder={isAgent ? t('How this agent works, what it checks and what it reports.') : t('Review $ARGUMENTS and list what to fix.')} value={draft.body} onChange={event => set({body: event.target.value})} />,
            isAgent ? undefined : t('$ARGUMENTS is what you type after the command; $1 to $9 are its words. Shell lines (!) and @file includes are sent as text, not run.'),
          )}
        </div>
      )}
    </Dialog>
  );
}

/** A file of another tool's, as Aux reads it: where it is, what Aux takes from it, and its instructions or prompt. */
function FileFacts({file}: {file: AgentFile | CommandFile}) {
  const facts: [string, string][] = file.kind === 'agent'
    ? [[t('Use as'), MODES.find(mode => mode.value === file.mode)!.label], [t('Model'), file.modelText ?? t('Chat’s model')], [t('Tools'), file.tools?.join(', ') ?? t('Every tool the chat has')]]
    : [[t('Agent'), file.agent ?? t('Chat’s agent')], [t('Model'), file.modelText ?? t('Chat’s model')], [t('Run as a sub-agent'), file.subagent ? t('Yes') : t('No')], ...(file.argumentHint ? [[t('Argument hint'), file.argumentHint] as [string, string]] : [])];
  return (
    <div className="settings-agent-file__facts">
      <p className="settings-agent-file__note">{t('{1}, read from {2}. Edit it there, or copy it to Aux.', sourceName(file.source), file.path)}</p>
      {file.description ? <p className="settings-agent-file__description">{file.description}</p> : null}
      <dl>
        {facts.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
        {file.notes.length ? (
          <div>
            <dt>{t('Not used by Aux')}</dt>
            <dd>{file.notes.join(', ')}</dd>
          </div>
        ) : null}
      </dl>
      <pre className="settings-agent-file__body">{file.kind === 'agent' ? file.prompt : file.template}</pre>
    </div>
  );
}
