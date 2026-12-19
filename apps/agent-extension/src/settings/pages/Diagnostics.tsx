// Settings › Developers › Diagnostics: live daemon & renderer memory, running child processes
// with safe stop/signal controls, recent trace/latency summary, and 1-click synchronized heap snapshot export.
import './diagnostics.css';
import {ChevronLeft, Download, OctagonX, RefreshCw, Square} from 'lucide-react';
import {useCallback, useEffect, useMemo, useState} from 'react';
import {t} from '../../strings/t.ts';
import type {Env} from '../env.ts';
import {Confirm, Failed, Group, Page, Section, Spinner} from '../kit/Kit.tsx';
import {formatBytes, formatUptime} from './diagnostics-definition.ts';
import {messageOf} from '../toasts.ts';

export type MemorySample = {
  at: number;
  rss: number;
  heapUsed: number;
  heapTotal: number;
  external: number;
  arrayBuffers: number;
};

export type ChildProcessInfo = {
  pid: number;
  ppid: number;
  command: string;
  cpuPercent: number;
  rssBytes: number;
  elapsed: string;
  state: string;
  canSignal: boolean;
};

export type TraceSummaryRow = {
  name: string;
  count: number;
  errors: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  avgMs: number;
};

export type TraceSpan = {
  name: string;
  durationMs: number;
  ok: boolean;
  at: number;
  detail?: string;
  error?: string;
};

export type DiagnosticsSnapshot = {
  pid: number;
  ppid: number;
  uptimeSeconds: number;
  startedAt: string;
  nodeVersion: string;
  platform: string;
  arch: string;
  port: number;
  ready: boolean;
  runs: {active: number; capacity: number; available: number};
  memory: MemorySample;
  heapStats: {
    usedHeapSize: number;
    totalHeapSize: number;
    heapSizeLimit: number;
    mallocedMemory: number;
    peakMallocedMemory: number;
    numberOfNativeContexts: number;
  };
  memoryHistory: MemorySample[];
  cpu: {userMs: number; systemMs: number; loadAvg: number[]};
  osMemory: {freeBytes: number; totalBytes: number};
  children: ChildProcessInfo[];
  traces: {summary: TraceSummaryRow[]; recent: TraceSpan[]};
  capturedAt: number;
};

export type RendererMemoryStats = {
  jsHeapUsedBytes?: number;
  jsHeapTotalBytes?: number;
  jsHeapLimitBytes?: number;
  domNodes: number;
  capturedAt: number;
};

export {DIAGNOSTICS_PAGE, formatBytes, formatUptime} from './diagnostics-definition.ts';

export function readRendererMemory(): RendererMemoryStats {
  const perf = performance as Performance & {
    memory?: {usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number};
  };
  return {
    ...(perf.memory ? {
      jsHeapUsedBytes: perf.memory.usedJSHeapSize,
      jsHeapTotalBytes: perf.memory.totalJSHeapSize,
      jsHeapLimitBytes: perf.memory.jsHeapSizeLimit,
    } : {}),
    domNodes: typeof document !== 'undefined' ? document.getElementsByTagName('*').length : 0,
    capturedAt: Date.now(),
  };
}

function MemorySparkline({samples}: {samples: readonly MemorySample[]}) {
  const width = 560;
  const height = 72;
  const pad = 4;
  const points = samples.length >= 2 ? samples : samples.length === 1 ? [samples[0]!, samples[0]!] : [];
  if (!points.length) return null;

  const maxBytes = Math.max(1, ...points.map(s => Math.max(s.rss, s.heapUsed)));
  const buildPath = (pick: (sample: MemorySample) => number) =>
    points.map((sample, idx) => {
      const x = pad + (idx / Math.max(1, points.length - 1)) * (width - pad * 2);
      const y = height - pad - (pick(sample) / maxBytes) * (height - pad * 2);
      return `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');

  return (
    <div className="diag-chart-wrap">
      <div className="diag-chart__head">
        <span>{t('Daemon memory trend ({1} samples · peak {2})', samples.length, formatBytes(maxBytes))}</span>
        <span className="diag-chart__legend">
          <span className="diag-chart__legend-item">
            <span className="diag-chart__swatch diag-chart__swatch--rss" aria-hidden />
            {t('RSS')}
          </span>
          <span className="diag-chart__legend-item">
            <span className="diag-chart__swatch diag-chart__swatch--heap" aria-hidden />
            {t('Heap used')}
          </span>
        </span>
      </div>
      <svg
        className="diag-chart"
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={t('Daemon RSS and heap memory history')}
      >
        <path d={buildPath(s => s.heapUsed)} fill="none" stroke="var(--aux-muted-text)" strokeWidth={1.5} strokeLinejoin="round" />
        <path d={buildPath(s => s.rss)} fill="none" stroke="var(--aux-brand)" strokeWidth={1.75} strokeLinejoin="round" />
      </svg>
    </div>
  );
}

const POLL_MS = 2_500;

export function Diagnostics({
  env,
  initialSnapshot,
  initialRendererMemory,
}: {
  env: Env;
  /** Preview/testing override so Diagnostics renders deterministically without live polling. */
  initialSnapshot?: DiagnosticsSnapshot;
  initialRendererMemory?: RendererMemoryStats;
}) {
  const [snapshot, setSnapshot] = useState<DiagnosticsSnapshot | undefined>(initialSnapshot);
  const [rendererMem, setRendererMem] = useState<RendererMemoryStats>(() => initialRendererMemory ?? readRendererMemory());
  const [failure, setFailure] = useState<string>();
  const [isRefreshing, setRefreshing] = useState(false);
  const [isExporting, setExporting] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(!initialSnapshot);
  const [signalingPid, setSignalingPid] = useState<number>();
  const [confirmKill, setConfirmKill] = useState<ChildProcessInfo>();
  const [lastDump, setLastDump] = useState<{daemonPath: string; filename: string; sizeBytes: number; rendererNodes: number}>();

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const next = (await env.daemon.query('diagnostics.snapshot')) as DiagnosticsSnapshot;
      setSnapshot(next);
      setRendererMem(readRendererMemory());
      setFailure(undefined);
    } catch (error) {
      setFailure(messageOf(error) || t('Could not load daemon diagnostics.'));
    } finally {
      setRefreshing(false);
    }
  }, [env.daemon]);

  useEffect(() => {
    if (initialSnapshot) return;
    void refresh();
  }, [initialSnapshot, refresh]);

  useEffect(() => {
    if (!autoRefresh || initialSnapshot) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [autoRefresh, initialSnapshot, refresh]);

  const signalProcess = async (proc: ChildProcessInfo, signal: 'SIGTERM' | 'SIGKILL') => {
    setSignalingPid(proc.pid);
    try {
      await env.daemon.mutate('diagnostics.signalChild', {pid: proc.pid, signal});
      env.toaster.show({
        kind: 'success',
        title: signal === 'SIGKILL' ? t('Killed PID {1}.', proc.pid) : t('Sent stop signal to PID {1}.', proc.pid),
      });
      await refresh();
    } catch (error) {
      env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not signal process.')});
    } finally {
      setSignalingPid(undefined);
    }
  };

  /** Captures a synchronized daemon V8 heap snapshot + renderer memory/DOM snapshot in one click. */
  const exportSynchronizedSnapshot = async () => {
    setExporting(true);
    try {
      const startedAt = new Date().toISOString();
      const rendererStats = readRendererMemory();
      let detailedRenderer: unknown;
      const perf = performance as Performance & {measureUserAgentSpecificMemory?(): Promise<unknown>};
      if (typeof perf.measureUserAgentSpecificMemory === 'function') {
        detailedRenderer = await perf.measureUserAgentSpecificMemory().catch(() => undefined);
      }
      const daemonDump = (await env.daemon.mutate('diagnostics.heapSnapshot', {})) as {
        path: string;
        filename: string;
        sizeBytes: number;
        createdAt: string;
        memory: MemorySample;
        heapStats: unknown;
      };
      const manifest = {
        format: 'aux.diagnostics.heap-pair.v1',
        capturedAt: startedAt,
        daemon: {
          pid: snapshot?.pid,
          nodeVersion: snapshot?.nodeVersion,
          heapSnapshotPath: daemonDump.path,
          heapSnapshotFilename: daemonDump.filename,
          heapSnapshotBytes: daemonDump.sizeBytes,
          memory: daemonDump.memory,
          heapStats: daemonDump.heapStats,
        },
        renderer: {
          userAgent: navigator.userAgent,
          url: location.href,
          ...rendererStats,
          ...(detailedRenderer ? {uaSpecificMemory: detailedRenderer} : {}),
        },
        traces: snapshot?.traces ?? {summary: [], recent: []},
      };
      const manifestName = `aux-heap-pair-${startedAt.replaceAll(':', '-').replace(/\.\d+Z$/, 'Z')}.json`;
      env.saveFile(manifestName, JSON.stringify(manifest, null, 2));
      setLastDump({
        daemonPath: daemonDump.path,
        filename: manifestName,
        sizeBytes: daemonDump.sizeBytes,
        rendererNodes: rendererStats.domNodes,
      });
      env.toaster.show({kind: 'success', title: t('Exported daemon & renderer heap snapshot.')});
    } catch (error) {
      env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not export heap snapshot.')});
    } finally {
      setExporting(false);
    }
  };

  const loadLine = useMemo(() => {
    const avg = snapshot?.cpu.loadAvg ?? [];
    return avg.length ? avg.slice(0, 3).map(v => v.toFixed(2)).join(' · ') : '—';
  }, [snapshot?.cpu.loadAvg]);

  return (
    <Page
      title={t('Diagnostics')}
      beside={
        <div className="diag-toolbar">
          <button
            type="button"
            className="kit-button kit-button--ghost kit-button--sm"
            aria-pressed={autoRefresh}
            onClick={() => setAutoRefresh(current => !current)}
          >
            {autoRefresh ? t('Live: On') : t('Live: Paused')}
          </button>
          <button
            type="button"
            className="kit-button kit-button--outline kit-button--sm"
            disabled={isRefreshing}
            onClick={() => void refresh()}
          >
            <RefreshCw size={14} strokeWidth={1.75} className={isRefreshing ? 'diag-spin' : undefined} aria-hidden />
            {t('Refresh')}
          </button>
          <button
            type="button"
            className="kit-button kit-button--default kit-button--sm"
            disabled={isExporting || !snapshot}
            onClick={() => void exportSynchronizedSnapshot()}
          >
            {isExporting ? <Spinner /> : <Download size={14} strokeWidth={1.75} aria-hidden />}
            {t('Export heap snapshot')}
          </button>
        </div>
      }
      lead={
        <button type="button" className="diag-back" onClick={() => env.navigate('developers')}>
          <ChevronLeft size={14} strokeWidth={1.75} aria-hidden />
          {t('Back to Developers')}
        </button>
      }
    >
      {failure && !snapshot ? (
        <Failed title={failure} onRetry={() => void refresh()} />
      ) : null}

      {snapshot ? (
        <>
          <Section title={t('Memory & runtime')}>
            <Group>
              <div className="diag-metrics">
                <div className="diag-metric">
                  <span className="diag-metric__label" data-settings-field={t('Daemon memory')}>{t('Daemon memory')}</span>
                  <span className="diag-metric__value">{formatBytes(snapshot.memory.rss)}</span>
                  <span className="diag-metric__sub">{t('PID {1} · {2}', snapshot.pid, formatUptime(snapshot.uptimeSeconds))}</span>
                </div>
                <div className="diag-metric">
                  <span className="diag-metric__label">{t('Daemon V8 heap')}</span>
                  <span className="diag-metric__value">{formatBytes(snapshot.memory.heapUsed)}</span>
                  <span className="diag-metric__sub">{t('of {1} (limit {2})', formatBytes(snapshot.memory.heapTotal), formatBytes(snapshot.heapStats.heapSizeLimit))}</span>
                </div>
                <div className="diag-metric">
                  <span className="diag-metric__label" data-settings-field={t('Renderer JS heap')}>{t('Renderer JS heap')}</span>
                  <span className="diag-metric__value">
                    {rendererMem.jsHeapUsedBytes !== undefined ? formatBytes(rendererMem.jsHeapUsedBytes) : t('{1} nodes', rendererMem.domNodes)}
                  </span>
                  <span className="diag-metric__sub">
                    {rendererMem.jsHeapTotalBytes !== undefined
                      ? t('of {1} · {2} DOM nodes', formatBytes(rendererMem.jsHeapTotalBytes), rendererMem.domNodes)
                      : t('DOM nodes in page')}
                  </span>
                </div>
                <div className="diag-metric">
                  <span className="diag-metric__label">{t('Active runs & load')}</span>
                  <span className="diag-metric__value">{snapshot.runs.active} / {snapshot.runs.capacity}</span>
                  <span className="diag-metric__sub" dir="ltr">{loadLine} · {snapshot.nodeVersion}</span>
                </div>
              </div>
              <MemorySparkline samples={snapshot.memoryHistory} />
              {lastDump ? (
                <div className="diag-snapshot-note" role="status">
                  <span>{t('Saved {1} + daemon V8 heap ({2})', lastDump.filename, formatBytes(lastDump.sizeBytes))}</span>
                  <code dir="ltr" title={lastDump.daemonPath}>{lastDump.daemonPath}</code>
                </div>
              ) : null}
            </Group>
          </Section>

          <Section title={t('Child processes')} count={snapshot.children.length}>
            <Group>
              {snapshot.children.length === 0 ? (
                <p className="diag-empty" data-settings-field={t('Running child processes')}>
                  {t('No child processes are currently running under the Aux daemon.')}
                </p>
              ) : (
                <div className="diag-table-wrap" data-settings-field={t('Running child processes')}>
                  <table className="diag-table">
                    <thead>
                      <tr>
                        <th>{t('PID')}</th>
                        <th>{t('Command')}</th>
                        <th className="diag-num">{t('CPU')}</th>
                        <th className="diag-num">{t('Memory')}</th>
                        <th className="diag-num">{t('Elapsed')}</th>
                        <th className="diag-num">{t('Controls')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {snapshot.children.map(proc => {
                        const busy = signalingPid === proc.pid;
                        return (
                          <tr key={proc.pid}>
                            <td>{proc.pid}</td>
                            <td>
                              <span className="diag-cmd" dir="ltr" title={proc.command}>{proc.command}</span>
                            </td>
                            <td className="diag-num">{proc.cpuPercent.toFixed(1)}%</td>
                            <td className="diag-num">{formatBytes(proc.rssBytes)}</td>
                            <td className="diag-num">{proc.elapsed}</td>
                            <td className="diag-num">
                              <span className="diag-proc-actions">
                                <button
                                  type="button"
                                  className="kit-button kit-button--outline kit-button--xs"
                                  disabled={!proc.canSignal || busy}
                                  title={t('Send SIGTERM to PID {1}', proc.pid)}
                                  onClick={() => void signalProcess(proc, 'SIGTERM')}
                                >
                                  <Square size={12} strokeWidth={1.75} aria-hidden />
                                  {t('Stop')}
                                </button>
                                <button
                                  type="button"
                                  className="kit-button kit-button--ghost kit-button--icon-xs"
                                  disabled={!proc.canSignal || busy}
                                  aria-label={t('Force kill PID {1}', proc.pid)}
                                  title={t('Force kill (SIGKILL)')}
                                  onClick={() => setConfirmKill(proc)}
                                >
                                  <OctagonX size={13} strokeWidth={1.75} aria-hidden />
                                </button>
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </Group>
          </Section>

          <Section title={t('Trace & latency summary')} count={snapshot.traces.summary.length}>
            <Group>
              {snapshot.traces.summary.length === 0 ? (
                <p className="diag-empty" data-settings-field={t('Recent latency')}>
                  {t('No trace spans recorded yet in this session.')}
                </p>
              ) : (
                <div className="diag-table-wrap" data-settings-field={t('Recent latency')}>
                  <table className="diag-table">
                    <thead>
                      <tr>
                        <th>{t('Operation')}</th>
                        <th className="diag-num">{t('Calls')}</th>
                        <th className="diag-num">{t('Errors')}</th>
                        <th className="diag-num">{t('p50')}</th>
                        <th className="diag-num">{t('p95')}</th>
                        <th className="diag-num">{t('Max')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {snapshot.traces.summary.slice(0, 15).map(row => (
                        <tr key={row.name}>
                          <td><span className="diag-cmd" dir="ltr" title={row.name}>{row.name}</span></td>
                          <td className="diag-num">{row.count}</td>
                          <td className={row.errors > 0 ? 'diag-num diag-err-count' : 'diag-num'}>{row.errors}</td>
                          <td className="diag-num">{row.p50Ms.toFixed(1)} ms</td>
                          <td className="diag-num">{row.p95Ms.toFixed(1)} ms</td>
                          <td className="diag-num">{row.maxMs.toFixed(1)} ms</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Group>
          </Section>
        </>
      ) : null}

      <Confirm
        isDestructive
        question={confirmKill ? {
          title: t('Force kill process {1}?', confirmKill.pid),
          description: confirmKill.command,
          action: t('Force kill'),
        } : undefined}
        onAnswer={confirmed => {
          const target = confirmKill;
          setConfirmKill(undefined);
          if (confirmed && target) void signalProcess(target, 'SIGKILL');
        }}
      />
    </Page>
  );
}
