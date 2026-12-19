import {ChevronDown, Info, Plus} from 'lucide-react';
import {useEffect, useState, type ReactNode} from 'react';
import {useLoaded, type Env} from '../env.ts';
import {Confirm, Dialog, RowMenu, Section, Skeleton, Spinner} from '../kit/Kit.tsx';
import {SectionMark} from '../shell/marks.tsx';
import {PageFailed} from '../shell/Shell.tsx';
import {messageOf} from '../toasts.ts';
import {activation, activationSummary, canSubmit, whyNotSubmitted, createdToast, definition, displayName, entries, groups, isPatternRefused, PATTERN_REFUSAL, skillId, type Skill} from './skills.ts';
import {SkillIcon} from './SkillIcon.tsx';
import {CliMcpSyncSection} from './CliMcpSync.tsx';
import {CustomToolsSection} from './CustomToolsSection.tsx';
import {t} from '../../strings/t.ts';

/** The title, the two tabs and the current tab's actions. */
export function PluginsPage({env, tab, actions, children}: {env: Env; tab: 'skills' | 'agents' | 'mcps'; actions?: ReactNode; children: ReactNode}) {
  return (
    <div className="settings-plugins">
      <header className="settings-title">
        <SectionMark id="plugins" size="page" />
        <h1>{t('Skills & MCPs')}</h1>
      </header>
      <div className="settings-tabs">
        <nav aria-label={t('Skills & MCPs')}>
          {(['skills', 'agents', 'mcps'] as const).map(each => (
            <button key={each} type="button" aria-current={tab === each ? 'page' : undefined} onClick={() => env.navigate(`plugins/${each}`)}>
              {each === 'skills' ? t('Skills') : each === 'agents' ? t('Agents') : t('MCPs')}
            </button>
          ))}
        </nav>
        {actions}
      </div>
      <div className="settings-body">
        {children}
        {tab === 'skills' ? <CustomToolsSection env={env} /> : null}
        {tab === 'mcps' ? <CliMcpSyncSection env={env} /> : null}
      </div>
    </div>
  );
}

const account = async (env: Env) => ({accountId: (await env.daemon.binding()).accountId, projectId: null});

export type SkillDraft = {name: string; description: string; keywords: string; websites: string; body: string};

/** Creates a skill, or edits a user skill: one dialog for both. */
export function SkillDialog({env, editing, onClose, onSaved}: {env: Env; editing: Skill | undefined; onClose(): void; onSaved(skill: Skill): void}) {
  const [draft, setDraft] = useState<SkillDraft>({name: editing?.name ?? '', description: editing?.description ?? '', keywords: '', websites: '', body: ''});
  const [isLoading, setLoading] = useState(editing !== undefined);
  const [isSaving, setSaving] = useState(false);
  const [failure, setFailure] = useState('');
  const [isActivationOpen, setActivationOpen] = useState(false);
  // An edit is filled from the skill's file: its instructions, and the keywords and website patterns of its front matter,
  // which a save writes whole. A file that cannot be read cannot be edited: saving would erase what it holds.
  useEffect(() => {
    if (!editing) return;
    void account(env)
      .then(input => env.daemon.query('projects.readSkillFile', {...input, skillPath: editing.definitionPath ?? `${editing.path}/SKILL.md`}))
      .then(
        file => {
          const {frontMatter, body} = definition((file as {content: string}).content);
          const {keywords, websites} = activation(frontMatter);
          setDraft(before => ({...before, body, keywords: keywords.join(', '), websites: websites.join('\n')}));
          setLoading(false);
        },
        error => (env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not read this file.')}), onClose()),
      );
  }, [editing]);
  const [keywords, urlPatterns] = [entries(draft.keywords), entries(draft.websites)];
  const submit = async () => {
    if (urlPatterns.some(isPatternRefused)) return setFailure(PATTERN_REFUSAL);
    setFailure('');
    setSaving(true);
    try {
      const fields = {...(await account(env)), name: draft.name.trim(), description: draft.description.trim(), body: draft.body, enabled: editing ? editing.enabled !== false : true, keywords, urlPatterns};
      const saved = (await (editing ? env.daemon.mutate('projects.updateSkill', {...fields, skillPath: editing.path}) : env.daemon.mutate('projects.createSkill', fields))) as Skill;
      env.toaster.show({kind: 'success', title: editing ? t('Saved {1}.', saved.name) : createdToast(saved.name, saved.overridesBuiltin)});
      onSaved(saved);
    } catch (error) {
      setFailure(messageOf(error) || (editing ? t('There was an error saving the skill.') : t('There was an error creating the skill.')));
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
      title={editing ? t('Edit skill') : t('Create new skill')}
      isOpen
      canDismiss={!isSaving}
      onClose={onClose}
      width={768}
      error={failure}
      why={isLoading || isSaving ? undefined : whyNotSubmitted(draft)}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" disabled={isSaving} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="kit-button kit-button--default" disabled={isLoading || !canSubmit(draft, isSaving)} onClick={() => void submit()}>
            {isSaving ? <Spinner /> : null}
            {editing ? t('Save') : t('Create')}
          </button>
        </>
      }
    >
      <div className="settings-form settings-form--tight">
        {field(t('Name'), <input className="kit-input" placeholder="e.g. Weekly metrics review" value={draft.name} onChange={event => setDraft({...draft, name: event.target.value})} />)}
        {field(t('Description'), <input className="kit-input" placeholder={t('When the project should use this skill')} value={draft.description} onChange={event => setDraft({...draft, description: event.target.value})} />)}
        <div className="settings-activation">
          <div className="settings-activation__head">
            <div>
              <span>
                {t('Activation')}{' '}
                <span className="settings-info" tabIndex={0} aria-label={t('About activation')}>
                  <Info size={14} strokeWidth={1.75} aria-hidden />
                  <span className="settings-info__note" role="tooltip">
                    {t('Set keywords or site patterns to suggest this skill automatically. A blank list keeps it manual.')}
                  </span>
                </span>
              </span>
              <small>{activationSummary(keywords, urlPatterns)}</small>
            </div>
            <button type="button" className="kit-button kit-button--ghost kit-button--sm" aria-expanded={isActivationOpen} onClick={() => setActivationOpen(!isActivationOpen)}>
              {isActivationOpen ? t('Hide') : t('Edit')}
            </button>
          </div>
          {isActivationOpen ? (
            <div className="settings-activation__body">
              {field(t('Keywords'), <textarea className="kit-input settings-textarea" placeholder="weekly metrics, status report" value={draft.keywords} onChange={event => setDraft({...draft, keywords: event.target.value})} />)}
              {field(t('Websites'), <textarea className="kit-input settings-textarea settings-textarea--mono" placeholder={'github.com/**\n*.atlassian.net/**'} value={draft.websites} onChange={event => setDraft({...draft, websites: event.target.value})} />)}
            </div>
          ) : null}
        </div>
        {field(t('Instructions'), <textarea className="kit-input settings-textarea settings-textarea--tall" placeholder={t('Describe the workflow, constraints, and expected outputs.')} disabled={isLoading} value={draft.body} onChange={event => setDraft({...draft, body: event.target.value})} />)}
      </div>
    </Dialog>
  );
}

export function Skills({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const [isImporting, setImporting] = useState(false);
  const [isCreating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<Skill>();
  const [busy, setBusy] = useState<string>();
  const read = useLoaded(async () => (await daemon.query('projects.listSkillsForSettings', await account(env))) as Skill[], [daemon], error => toaster.show({kind: 'error', title: messageOf(error) || t('Could not load skills.')}));
  const {value: skills, reread} = read;
  const open = (skill: Skill) => env.navigate(`plugins/skills/${skillId(skill.path)}`);

  const importFolder = async () => {
    setImporting(true);
    try {
      const picked = env.bridge ? ((await env.bridge('Aux.pickDirectory', {prompt: t('Choose a skill folder to import')})) as {status?: string; path?: string}) : undefined;
      if (picked?.status === 'cancelled') return;
      if (!picked?.path) throw new Error(t('Folder picker is not available on this device.'));
      const imported = (await daemon.mutate('projects.importSkillFolder', {...(await account(env)), sourcePath: picked.path})) as Skill;
      reread();
      toaster.show({kind: 'success', title: t('Imported {1}.', imported.name)});
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || t('There was an error importing the skill folder.')});
    } finally {
      setImporting(false);
    }
  };
  const remove = async (skill: Skill) => {
    setBusy(skill.path);
    try {
      await daemon.mutate('projects.deleteSkill', {...(await account(env)), skillPath: skill.path});
      reread();
      toaster.show({kind: 'success', title: t('Deleted {1}.', skill.name)});
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || t('There was an error deleting the skill.')});
    }
    setBusy(undefined);
  };

  return (
    <PluginsPage
      env={env}
      tab="skills"
      actions={
        <div className="settings-split">
          <button type="button" className="kit-button kit-button--default" disabled={isImporting} onClick={() => void importFolder()}>
            <Plus size={16} strokeWidth={1.75} aria-hidden />
            {t('Import')}
          </button>
          <RowMenu
            label={t('More import actions')}
            trigger={{className: 'kit-button kit-button--default kit-button--icon', icon: <ChevronDown size={16} strokeWidth={1.75} aria-hidden />}}
            actions={[{label: t('Create new skill'), onPress: () => setCreating(true)}]}
          />
        </div>
      }
    >
      {!skills ? (
        read.failure === undefined ? <Skeleton width="100%" height={128} radius="var(--aux-radius-xl)" /> : <PageFailed failure={read.failure} onRetry={read.retry} />
      ) : null}
      {groups(skills ?? []).map(group => (
        <Section key={group.title} title={group.title} count={group.skills.length}>
          <div className="settings-group">
            {group.skills.map(skill => (
              <div key={skill.path} className="settings-row settings-skill">
                <button type="button" className="settings-skill__link" onClick={() => open(skill)}>
                  <SkillIcon skill={skill} />
                  <span className="settings-row__label">
                    <span className="settings-row__title">
                      {displayName(skill)}
                      {skill.overridesBuiltin ? <span className="kit-badge kit-badge--secondary settings-skill__badge">{t('Overridden')}</span> : null}
                    </span>
                    {skill.description ? <span className="settings-row__description">{skill.description}</span> : null}
                  </span>
                </button>
                {skill.group === 'user' ? <RowMenu label={t('Open actions for {1}', skill.name)} actions={[{label: t('Delete'), isDestructive: true, isDisabled: busy === skill.path, onPress: () => setDeleting(skill)}]} /> : null}
              </div>
            ))}
          </div>
        </Section>
      ))}
      {isCreating ? <SkillDialog env={env} editing={undefined} onClose={() => setCreating(false)} onSaved={skill => (setCreating(false), reread(), open(skill))} /> : null}
      <Confirm
        question={deleting && {title: t('Delete {1}?', deleting.name), description: t('This removes the skill and its files.'), action: t('Delete')}}
        onAnswer={isConfirmed => {
          if (isConfirmed && deleting) void remove(deleting);
          setDeleting(undefined);
        }}
      />
    </PluginsPage>
  );
}
