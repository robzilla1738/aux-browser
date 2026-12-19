// Settings › Developers and Skills & MCPs › Skills: the custom tools found for a workspace and in the person's own folders,
// and trusting the workspace's own in one switch.
import {ChevronRight, RefreshCw} from 'lucide-react';
import {useEffect, useState} from 'react';
import type {Env} from '../env.ts';
import {Group, PressableRow, Row, Section, Select, Spinner, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {isMissingProcedure} from './cli-mcp-sync.ts';
import {hasProjectTools, isCustomTools, sourceWord, summaryLine, toolsInput, trustNote, trustWord, workspaceOptions, type CustomTools} from './custom-tools.ts';
import type {Project} from './projects.ts';
import {t} from '../../strings/t.ts';

/** A daemon without custom tools leaves the section out. */
export function CustomToolsSection({env, asLink = false}: {env: Env; asLink?: boolean}) {
  const {daemon, toaster} = env;
  const accountId = async () => (await daemon.binding()).accountId;
  const [projects, setProjects] = useState<Project[]>([]);
  const [cwd, setCwd] = useState('');
  const [found, setFound] = useState<CustomTools>();
  const [failure, setFailure] = useState<string>();
  const [isMissing, setMissing] = useState(false);
  const [isReading, setReading] = useState(false);
  const [isTrusting, setTrusting] = useState(false);
  const readProjects = () => accountId().then(id => daemon.query('projects.list', {accountId: id})).then(list => setProjects(Array.isArray(list) ? (list as Project[]) : []), () => {});
  const read = async (folder = cwd) => {
    setReading(true);
    try {
      const reply = await daemon.query('code.customTools', toolsInput(await accountId(), folder));
      if (isCustomTools(reply)) (setFound(reply), setFailure(undefined));
      else setMissing(true);
    } catch (error) {
      if (isMissingProcedure(error)) setMissing(true);
      else setFailure(messageOf(error) || t('Couldn’t look for custom tools.'));
    }
    setReading(false);
  };
  useEffect(() => { if (!asLink) void readProjects(); }, [daemon, asLink]);
  useEffect(() => void read(cwd), [daemon, cwd]);
  if (isMissing || (!found && !failure)) return null;
  const title = t('Custom project tools');
  if (asLink) return (
    <PressableRow title={title} description={[t('Skills & MCPs'), t('Skills')].join(' › ')}
      trailing={<ChevronRight size={16} strokeWidth={1.75} aria-hidden />}
      onPress={() => env.navigate('plugins/skills', {focusField: title})} />
  );

  const trust = async (trusted: boolean) => {
    setTrusting(true);
    try {
      await daemon.mutate('code.setCustomToolsTrust', {...toolsInput(await accountId(), cwd), trusted});
      toaster.show({kind: 'success', title: trusted ? t('Project tools trusted.') : t('Project tools no longer trusted.')});
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || t('Couldn’t change this folder’s trust.')});
    }
    await read();
    setTrusting(false);
  };
  const options = workspaceOptions(projects);

  return (
    <Section
      title={title}
      action={
        <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={isReading} aria-busy={isReading} onClick={() => void Promise.all([readProjects(), read()])}>
          {isReading ? <Spinner /> : <RefreshCw size={14} strokeWidth={1.75} aria-hidden />}
          {t('Refresh')}
        </button>
      }
    >
      <Group>
        <Row title={t('Workspace')} description={found ? summaryLine(found) : failure}>
          <Select label={t('Workspace')} isSmall isDisabled={isReading || options.length < 2} value={cwd} options={options} onChange={setCwd} />
        </Row>
        {found && hasProjectTools(found) ? (
          <Row title={t('Trust project tools')} description={`${trustWord(found.trustStatus)} · ${trustNote(found.trustStatus)}`}>
            <Switch label={t('Trust project tools')} isOn={found.trustStatus !== 'untrusted'} isDisabled={found.trustStatus === 'owner' || isTrusting} onChange={isOn => void trust(isOn)} />
          </Row>
        ) : null}
      </Group>
      {found?.tools.length ? (
        <Group>
          {found.tools.map(tool => (
            <div key={`${tool.source}:${tool.filePath}`} className="settings-row settings-tools__tool">
              <div className="settings-row__label">
                <span className="settings-row__title">
                  {tool.name}
                  <span className="settings-tools__source">{sourceWord(tool)}</span>
                </span>
                {tool.description ? <span className="settings-row__description">{tool.description}</span> : null}
                <span className="settings-tools__path">{tool.filePath}</span>
                {tool.error ? <span className="settings-tools__error" role="alert">{tool.error}</span> : null}
              </div>
            </div>
          ))}
        </Group>
      ) : null}
    </Section>
  );
}
