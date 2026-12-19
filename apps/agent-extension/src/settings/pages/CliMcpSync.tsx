// Settings › Developers and Skills & MCPs › MCPs: MCP servers across the coding CLIs, imported or exported in one press.
import {ChevronRight, Plug, RefreshCw} from 'lucide-react';
import {useEffect, useState, type ReactNode} from 'react';
import type {Env} from '../env.ts';
import {Group, PressableRow, Row, Section, Select, Skeleton, Spinner} from '../kit/Kit.tsx';
import {hasLogo, MarkTile, ProviderLogo} from '../../kit/ProviderLogo.tsx';
import {messageOf} from '../toasts.ts';
import {MCP_MARKS} from './developers.ts';
import {canExport, canExportTo, canImport, importOne, isMissingProcedure, isOpenAtFirst, serverLine, shownClis, statusWord, summaryLine, syncInput, syncToast, type CliConfig, type CliServer, type ConflictPolicy, type Discovery, type SyncReply} from './cli-mcp-sync.ts';
import {t} from '../../strings/t.ts';

function CliMark({id}: {id: string}) {
  const mark = MCP_MARKS[id] ?? id;
  return hasLogo(mark) ? <ProviderLogo provider={mark} size={20} /> : <MarkTile size={20} icon={Plug} />;
}

/** A daemon without `mcp.discoverCliServers` leaves the section out. */
export function CliMcpSyncSection({env, asLink = false}: {env: Env; asLink?: boolean}) {
  const {daemon, toaster} = env;
  const account = async () => ({accountId: (await daemon.binding()).accountId});
  const [discovery, setDiscovery] = useState<Discovery>();
  const [failure, setFailure] = useState<string>();
  const [isMissing, setMissing] = useState(false);
  const [isScanning, setScanning] = useState(false);
  const [policy, setPolicy] = useState<ConflictPolicy>('skip');
  const [busy, setBusy] = useState<string>();
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const scan = async () => {
    setScanning(true);
    try {
      const reply = await daemon.query('mcp.discoverCliServers', await account());
      const partial = reply && typeof reply === 'object' ? (reply as Partial<Discovery>) : undefined;
      if (!partial || !Array.isArray(partial.clis) || typeof partial.summary?.discoveredCount !== 'number') {
        setMissing(true);
      } else {
        setDiscovery(partial as Discovery);
        setFailure(undefined);
      }
    } catch (error) {
      if (isMissingProcedure(error)) setMissing(true);
      else setFailure(messageOf(error) || t('Couldn’t scan your coding CLIs.'));
    }
    setScanning(false);
  };
  useEffect(() => void scan(), [daemon]);
  if (isMissing) return null;
  const title = t('Coding CLI MCP servers');
  if (asLink) return discovery || failure ? (
    <PressableRow title={title} description={[t('Skills & MCPs'), t('MCPs')].join(' › ')}
      trailing={<ChevronRight size={16} strokeWidth={1.75} aria-hidden />}
      onPress={() => env.navigate('plugins/mcps', {focusField: title})} />
  ) : null;

  const sync = async (key: string, input: ReturnType<typeof syncInput>) => {
    setBusy(key);
    try {
      toaster.show(syncToast((await daemon.mutate('mcp.syncCliServers', {...(await account()), ...input})) as SyncReply));
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || t('Couldn’t sync MCP servers')});
    }
    await Promise.all([scan(), env.settings.load().catch(() => {})]);
    setBusy(undefined);
  };
  const button = (key: string, label: string, isOff: boolean, input: () => ReturnType<typeof syncInput>, variant: 'outline' | 'ghost' = 'outline') => (
    <button type="button" className={`kit-button kit-button--${variant} kit-button--sm`} disabled={busy !== undefined || isScanning || isOff} aria-busy={busy === key} onClick={() => void sync(key, input())}>
      {busy === key ? <Spinner /> : null}
      {label}
    </button>
  );
  const isOpen = (cli: CliConfig) => opened[cli.cliId] ?? isOpenAtFirst(cli);
  const clis = discovery ? shownClis(discovery) : [];

  return (
    <Section
      title={title}
      action={
        <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={busy !== undefined || isScanning} aria-busy={isScanning} onClick={() => void scan()}>
          {isScanning ? <Spinner /> : <RefreshCw size={14} strokeWidth={1.75} aria-hidden />}
          {t('Scan')}
        </button>
      }
    >
      <Group>
        {discovery ? (
          <Row isStacked title={t('Sync MCP servers across coding CLIs')} description={summaryLine(discovery)}>
            <div className="settings-buttons settings-cli-sync__actions">
              <Select label={t('When a server differs')} isSmall isDisabled={busy !== undefined} value={policy} options={[{value: 'skip' as const, label: t('Skip conflicts')}, {value: 'overwrite' as const, label: t('Overwrite conflicts')}]} onChange={setPolicy} />
              {button('import', t('Import all'), !canImport(discovery, policy), () => syncInput('import', policy))}
              {button('export', t('Export Aux servers'), !canExport(discovery), () => syncInput('export', policy))}
              {button('both', t('Sync both'), !canImport(discovery, policy) && !canExport(discovery), () => syncInput('both', policy))}
            </div>
          </Row>
        ) : failure ? (
          <Row title={t('Couldn’t scan your coding CLIs')} description={failure}>
            <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={isScanning} onClick={() => void scan()}>
              {t('Retry')}
            </button>
          </Row>
        ) : (
          <div className="settings-row settings-row--stacked" aria-hidden>
            <Skeleton width={240} height={14} />
            <Skeleton width={160} height={12} />
          </div>
        )}
      </Group>
      {clis.length ? (
        <Group>
          {clis.map(cli => (
            <CliRows
              key={cli.cliId}
              cli={cli}
              isOpen={isOpen(cli)}
              onToggle={() => setOpened({...opened, [cli.cliId]: !isOpen(cli)})}
              exportButton={canExportTo(cli, discovery!) ? button(`export:${cli.cliId}`, t('Export'), false, () => syncInput('export', policy, {cliIds: [cli.cliId]}), 'ghost') : null}
              serverButton={server => (server.status === 'synced' ? null : button(`import:${cli.cliId}:${server.name}`, server.status === 'conflict' ? t('Overwrite') : t('Import'), false, () => importOne(cli, server)))}
            />
          ))}
        </Group>
      ) : null}
    </Section>
  );
}

/** A CLI's row with its disclosure and, open, a row per server its config holds. */
function CliRows({cli, isOpen, onToggle, exportButton, serverButton}: {cli: CliConfig; isOpen: boolean; onToggle(): void; exportButton: ReactNode; serverButton(server: CliServer): ReactNode}) {
  const rowId = (index: number) => `cli-sync-${cli.cliId}-${index}`;
  return (
    <>
      <div className="settings-row settings-cli-sync__cli">
        <button type="button" className="settings-cli-sync__toggle" aria-expanded={isOpen} aria-controls={isOpen ? cli.servers.map((_, index) => rowId(index)).join(' ') : undefined} disabled={!cli.servers.length} onClick={onToggle}>
          <ChevronRight className="settings-cli-sync__chevron" size={16} strokeWidth={1.75} aria-hidden />
          <CliMark id={cli.cliId} />
          <span className="settings-row__label">
            <span className="settings-row__title">
              {cli.label}
              <span className="settings-section__count"> {cli.servers.length}</span>
            </span>
            <span className="settings-row__description settings-cli-sync__mono" dir="ltr" title={cli.configPath}>
              {cli.configPath}
            </span>
            {cli.error ? <span className="settings-row__description settings-row__description--failure" role="alert">{cli.error}</span> : null}
          </span>
        </button>
        {exportButton ? <div className="settings-row__control">{exportButton}</div> : null}
      </div>
      {isOpen
        ? cli.servers.map((server, index) => (
            <div key={server.name} id={rowId(index)} className="settings-row settings-cli-sync__server">
              <span className="settings-row__label">
                <span className="settings-row__title" dir="ltr">{server.name}</span>
                <span className="settings-row__description settings-cli-sync__mono" dir="ltr" title={serverLine(server)}>
                  {serverLine(server)}
                </span>
                {server.conflictReason ? <span className="settings-row__description">{server.conflictReason}</span> : null}
              </span>
              <div className="settings-row__control">
                <span className="settings-cli-sync__status" data-status={server.status}>{statusWord(server)}</span>
                {serverButton(server)}
              </div>
            </div>
          ))
        : null}
    </>
  );
}
