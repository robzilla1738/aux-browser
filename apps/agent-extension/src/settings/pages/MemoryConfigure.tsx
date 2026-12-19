import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime.js';
import {useState} from 'react';
import {usePolled, useSlice, type Env} from '../env.ts';
import {Group, Page, Row, Section, Select, Skeleton, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {hours, indexPollMs, indexView, MODELS, RETENTIONS, ROWS, shownRows, type IndexAnswer, type IndexStatus, type MemorySettings} from './memory.ts';
import {t} from '../../strings/t.ts';

dayjs.extend(relativeTime);

function IndexRow({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const [isStarting, setStarting] = useState(false);
  const ask = async (): Promise<NonNullable<IndexAnswer>> => {
    try {
      return {status: (await daemon.query('memory.indexStatus', {accountId: (await daemon.binding()).accountId})) as IndexStatus};
    } catch (error) {
      return {error: messageOf(error) || t('The memory index could not be read.')};
    }
  };
  const [answer, askAgain] = usePolled(ask, indexPollMs);
  const view = indexView(answer, updatedAt => dayjs(updatedAt).fromNow());
  const rebuild = async () => {
    setStarting(true);
    try {
      await daemon.mutate('memory.rebuildIndex', {accountId: (await daemon.binding()).accountId});
      toaster.show({kind: 'success', title: t('Memory setup and index rebuild started.')});
      askAgain();
    } catch (error) {
      toaster.show({kind: 'error', title: t('Unable to rebuild the memory index.'), description: messageOf(error)});
    }
    setStarting(false);
  };
  return (
    <div className="settings-row settings-index">
      <div className="settings-index__line">
        <div className="settings-row__label" role="status" aria-live="polite">
          {view.title ? <span className="settings-row__title">{view.title}</span> : <Skeleton width={192} height={16} />}
          {view.description ? <span className="settings-row__description">{view.description}</span> : null}
        </div>
        {view.button ? (
          <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={isStarting} onClick={view.button === 'ask-again' ? askAgain : () => void rebuild()}>
            {isStarting ? t('Starting…') : view.button === 'rebuild' ? t('Rebuild') : t('Retry')}
          </button>
        ) : null}
      </div>
      {view.progress ? <progress className="settings-progress" aria-label={view.progress.label} value={view.progress.value} max={view.progress.max} /> : null}
    </div>
  );
}

export function MemoryConfigure({env}: {env: Env}) {
  const memory = useSlice(env.settings.settings)?.memory as MemorySettings | undefined;
  const isSaving = useSlice(env.settings.pending).has('memory');
  if (!memory) return null;
  const set = (change: Partial<MemorySettings>) => void env.settings.patch('memory', change);
  const shown = shownRows(memory);
  return (
    <Page title={t('Memory settings')}>
      <Section title={t('Memory')}>
        <Group>
          <IndexRow env={env} />
        </Group>
      </Section>
      <Section title={t('Settings')}>
        <Group>
          <Row {...ROWS.enabled}>
            <Switch label={ROWS.enabled.title} isOn={memory.enabled} isDisabled={isSaving} onChange={enabled => set({enabled})} />
          </Row>
          {shown.includes('retention') ? (
            <Row {...ROWS.retention}>
              <Select label={ROWS.retention.title} value={memory.episodicRetentionDays} options={RETENTIONS} isDisabled={isSaving} onChange={episodicRetentionDays => set({episodicRetentionDays})} />
            </Row>
          ) : null}
          {shown.includes('nightly') ? (
            <Row {...ROWS.nightly}>
              <Switch label={ROWS.nightly.title} isOn={memory.nightly} isDisabled={isSaving} onChange={nightly => set({nightly})} />
            </Row>
          ) : null}
          {shown.includes('nightlyHour') ? (
            <Row {...ROWS.nightlyHour}>
              <Select label={ROWS.nightlyHour.title} value={memory.nightlyHour} options={hours()} isDisabled={isSaving} onChange={nightlyHour => set({nightlyHour})} />
            </Row>
          ) : null}
          {shown.includes('model') ? (
            <Row {...ROWS.model}>
              <Select label={ROWS.model.title} value={memory.model} options={MODELS} isDisabled={isSaving} onChange={model => set({model})} />
            </Row>
          ) : null}
        </Group>
      </Section>
    </Page>
  );
}
