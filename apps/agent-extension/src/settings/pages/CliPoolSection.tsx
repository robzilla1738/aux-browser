// Settings › Developers › CLI process pool: the agent CLIs kept warm for the next turn and the OpenCode servers, each recyclable.
import {RefreshCw, SquareTerminal} from 'lucide-react';
import {useEffect, useState} from 'react';
import type {Env} from '../env.ts';
import {Group, Row, Section, Spinner} from '../kit/Kit.tsx';
import {hasLogo, MarkTile, ProviderLogo} from '../../kit/ProviderLogo.tsx';
import {messageOf} from '../toasts.ts';
import {providerName} from '../../chat/composer/models.ts';
import {isMissingProcedure} from './cli-mcp-sync.ts';
import {isPoolStatus, processLine, recycleToast, summaryLine, type PoolStatus, type RecycleInput, type RecycleReply} from './cli-pool.ts';
import {t} from '../../strings/t.ts';

/** A daemon without the pool leaves the section out. */
export function CliPoolSection({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const account = async () => ({accountId: (await daemon.binding()).accountId});
  const [status, setStatus] = useState<PoolStatus>();
  const [failure, setFailure] = useState<string>();
  const [isMissing, setMissing] = useState(false);
  const [isReading, setReading] = useState(false);
  const [busy, setBusy] = useState<number | 'all'>();
  const read = async () => {
    setReading(true);
    try {
      const reply = await daemon.query('models.providerCliPoolStatus', await account());
      if (isPoolStatus(reply)) (setStatus(reply), setFailure(undefined));
      else setMissing(true);
    } catch (error) {
      if (isMissingProcedure(error)) setMissing(true);
      else setFailure(messageOf(error) || t('Couldn’t read the CLI process pool.'));
    }
    setReading(false);
  };
  useEffect(() => void read(), [daemon]);
  if (isMissing || (!status && !failure)) return null;

  const recycle = async (key: number | 'all', input: RecycleInput) => {
    setBusy(key);
    try {
      toaster.show(recycleToast((await daemon.mutate('models.providerCliRecycleWarm', {...(await account()), ...input})) as RecycleReply));
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || t('Couldn’t recycle CLI processes.')});
    }
    await read();
    setBusy(undefined);
  };
  const button = (key: number | 'all', label: string, isOff: boolean, input: RecycleInput) => (
    <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={busy !== undefined || isOff} aria-busy={busy === key} onClick={() => void recycle(key, input)}>
      {busy === key ? <Spinner /> : null}
      {label}
    </button>
  );

  return (
    <Section
      title={t('CLI process pool')}
      action={
        <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={isReading || busy !== undefined} aria-busy={isReading} onClick={() => void read()}>
          {isReading ? <Spinner /> : <RefreshCw size={14} strokeWidth={1.75} aria-hidden />}
          {t('Refresh')}
        </button>
      }
    >
      <Group>
        {status ? (
          <Row title={t('Warm agent CLIs')} description={summaryLine(status)}>
            {button('all', t('Recycle all'), status.summary.total === 0, {all: true})}
          </Row>
        ) : (
          <Row title={t('Couldn’t read the CLI process pool')} description={failure}>
            <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={isReading} onClick={() => void read()}>
              {t('Retry')}
            </button>
          </Row>
        )}
        {status?.processes.map(process => (
          <div key={process.pid} className="settings-row settings-pool__process">
            {hasLogo(process.provider) ? <ProviderLogo provider={process.provider} size={20} /> : <MarkTile size={20} icon={SquareTerminal} />}
            <div className="settings-row__label">
              <span className="settings-row__title">{providerName(process.provider)}</span>
              <span className="settings-row__description">{processLine(process)}</span>
            </div>
            <div className="settings-row__control">{button(process.pid, t('Recycle'), false, {pid: process.pid})}</div>
          </div>
        ))}
      </Group>
    </Section>
  );
}
