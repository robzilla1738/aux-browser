import {ChevronDown, ChevronRight, File} from 'lucide-react';
import {lazy, Suspense, useEffect, useId, useLayoutEffect, useState} from 'react';
import {useLoaded, useSlice, type Env} from '../env.ts';
import {Confirm, RowMenu, Select, Skeleton, Switch} from '../kit/Kit.tsx';
import {PageFailed} from '../shell/Shell.tsx';
import {messageOf, plainMessage} from '../toasts.ts';
import {definition, displayName, fileOrder, isMarkdown, showsAgents, skillDocument, skillId, skillPath, type Skill} from './skills.ts';
import {SkillIcon} from './SkillIcon.tsx';
import {settingsTitle} from '../tab-title.ts';
import {SkillDialog} from './Skills.tsx';
import {t} from '../../strings/t.ts';

// The Markdown renderer is the chat's; it arrives after the page has drawn.
const Markdown = lazy(() => import('./SkillMarkdown.tsx'));
const account = async (env: Env) => ({accountId: (await env.daemon.binding()).accountId, projectId: null});

export function SkillPage({env, page}: {env: Env; page: string}) {
  const {daemon, toaster} = env;
  const path = skillPath(page.slice('plugins/skills/'.length));
  const picker = useId();
  const anchor = `--${picker.replace(/[^a-z0-9]/gi, '')}`;
  // Null is a skill that is not there (it was deleted, or the address is wrong): the page goes back to Skills.
  const read = useLoaded(async () => ((await daemon.query('projects.listSkillsForSettings', await account(env))) as Skill[]).find(each => each.path === path) ?? null, [path], error => toaster.show({kind: 'error', title: messageOf(error) || t('Could not load skills.')}));
  const skill = read.value ?? undefined;
  const [content, setContent] = useState<string>();
  const [isSaving, setSaving] = useState(false);
  const [isEditing, setEditing] = useState(false);
  const [isDeleting, setDeleting] = useState(false);
  const hasAuxCode = (useSlice(env.settings.settings)?.experimental as {auxCode?: boolean} | undefined)?.auxCode === true;
  const file = env.query.get('file') ?? 'SKILL.md';
  useEffect(() => void (read.value === null ? env.navigate('plugins/skills', undefined, 'replace') : undefined), [read.value]);
  useLayoutEffect(() => void (skill ? (window.document.title = settingsTitle(page, undefined, skill.name)) : undefined), [skill]);
  useEffect(() => {
    setContent(undefined);
    if (!isMarkdown(file)) return;
    void account(env).then(input => daemon.query('projects.readSkillFile', {...input, skillPath: `${path}/${file}`})).then(reply => setContent((reply as {content: string}).content), error => toaster.show({kind: 'error', title: messageOf(error) || t('Could not read this file.')}));
  }, [path, file]);
  const back = () => env.navigate('plugins/skills');
  if (!skill) return read.failure === undefined ? <div className="settings-skill-page__loading"><Skeleton width={208} height={16} /></div> : <PageFailed failure={read.failure} onRetry={read.retry} />;

  const change = async (procedure: string, more: object) => {
    setSaving(true);
    try {
      await daemon.mutate(procedure, {...(await account(env)), skillPath: skill.path, ...more});
      read.reread();
    } catch {
      toaster.show({kind: 'error', title: t('There was an error updating the skill.')});
    }
    setSaving(false);
  };
  const copy = async () => {
    try {
      const copied = (await daemon.mutate('projects.copySkillForCustomization', {...(await account(env)), skillPath: skill.path})) as Skill;
      toaster.show({kind: 'success', title: t('Copied {1} to My skills.', skill.name)});
      env.navigate(`plugins/skills/${skillId(copied.path)}`);
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || t('There was an error copying the skill.')});
    }
  };
  const remove = async () => {
    try {
      await daemon.mutate('projects.deleteSkill', {...(await account(env)), skillPath: skill.path});
      toaster.show({kind: 'success', title: t('Deleted {1}.', skill.name)});
      back();
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || t('There was an error deleting the skill.')});
    }
  };
  const isMine = skill.group === 'user';
  const parsed = content === undefined ? undefined : file === 'SKILL.md' ? definition(content) : undefined;
  const document = parsed ? skillDocument(parsed.frontMatter, parsed.body) : undefined;
  return (
    <div className="settings-skill-page">
      <header>
        <button type="button" className="settings-skill-page__crumb" onClick={back}>
          {t('Skills & MCPs')}
        </button>
        <ChevronRight size={16} strokeWidth={1.75} aria-hidden />
        <span className="settings-skill-page__name">
          <SkillIcon skill={skill} isSmall />
          {displayName(skill)}
        </span>
        <ChevronRight size={16} strokeWidth={1.75} aria-hidden />
        <button type="button" aria-haspopup="menu" className="settings-skill-page__file" popoverTarget={picker} style={{anchorName: anchor}}>
          {file}
          <ChevronDown size={16} strokeWidth={1.75} aria-hidden />
        </button>
        <div id={picker} popover="auto" className="kit-menu" role="menu" style={{positionAnchor: anchor, width: 320, maxWidth: 320}}>
          {fileOrder(skill.files ?? ['SKILL.md']).map(each => (
            <button key={each} type="button" role="menuitem" className="kit-menu__item" aria-current={each === file ? 'true' : undefined} onClick={event => {
              const popover = event.currentTarget.closest<HTMLElement>('[popover]');
              if (popover?.matches(':popover-open')) popover.hidePopover();
              env.navigate(page, {file: each});
            }}>
              {each}
            </button>
          ))}
        </div>
        <span className="settings-skill-page__controls">
          {showsAgents(skill, hasAuxCode) ? (
            <Select label={t('Agents that use this skill')} isSmall isDisabled={isSaving} value={(skill.agents ?? ['aux']).join(',')} options={[{value: 'aux', label: t('Aux')}, {value: 'aux-code', label: t('Aux Code')}, {value: 'aux,aux-code', label: t('Aux and Aux Code')}]} onChange={agents => void change('projects.setSkillAgents', {agents: agents.split(',')})} />
          ) : null}
          <Switch label={skill.enabled ? t('{1} is on', skill.name) : t('{1} is off', skill.name)} isOn={skill.enabled !== false} isDisabled={isSaving} onChange={enabled => void change('projects.setSkillEnabled', {enabled})} />
          <RowMenu label={t('Open skill actions')} actions={isMine ? [{label: t('Edit'), onPress: () => setEditing(true)}, {label: t('Delete'), isDestructive: true, onPress: () => setDeleting(true)}] : [{label: t('Copy to customize'), onPress: () => void copy()}]} />
        </span>
      </header>
      <div className="settings-skill-page__body">
        {!isMarkdown(file) ? (
          <div className="settings-empty settings-empty--plain">
            <File size={48} strokeWidth={1.25} aria-hidden />
            <p className="settings-empty__title">{t('This file opens in another app')}</p>
            <p className="settings-empty__description">{t('Only markdown files can be previewed here.')}</p>
            <button type="button" className="kit-button kit-button--outline" onClick={() => {
              const open = (confirmed: boolean) => account(env).then(({accountId}) => daemon.mutate('meta.open', {accountId, path: `${skill.path}/${file}`, mode: 'open', ...(confirmed ? {confirmed: true} : {})}));
              const fail = (error: unknown) => toaster.show({kind: 'error', title: plainMessage(error, t('There was an error opening the file.'))});
              // A file that runs code opens with its default app on the person's own yes (Open Anyway).
              void open(false).catch(error =>
                (error as {appCode?: string}).appCode === 'RUNS_CODE'
                  ? toaster.show({kind: 'warning', title: t('This file runs code when opened.'), action: {label: t('Open Anyway'), run: () => void open(true).catch(fail)}})
                  : fail(error),
              );
            }}>
              {t('Open')}
            </button>
          </div>
        ) : content === undefined ? (
          <Skeleton width="60%" height={16} />
        ) : (
          <article>
            {document?.title ? <h1 className="settings-skill-page__title">{document.title}</h1> : null}
            {document ? (
              <table className="settings-table settings-skill-page__details">
                <tbody>
                  {document.rows.map(([label, value]) => (
                    <tr key={label}>
                      <th scope="row">{label}</th>
                      <td>{value}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : null}
            <Suspense fallback={<pre className="settings-skill-page__plain">{document?.rest ?? content}</pre>}>
              <Markdown text={document?.rest ?? content} />
            </Suspense>
          </article>
        )}
      </div>
      {isEditing ? <SkillDialog env={env} editing={skill} onClose={() => setEditing(false)} onSaved={() => (setEditing(false), read.reread())} /> : null}
      <Confirm
        question={isDeleting ? {title: t('Delete {1}?', skill.name), description: t('This removes the user-owned skill and its files.'), action: t('Delete')} : undefined}
        onAnswer={isConfirmed => {
          setDeleting(false);
          if (isConfirmed) void remove();
        }}
      />
    </div>
  );
}
