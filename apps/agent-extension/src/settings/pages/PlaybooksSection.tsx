// Settings → Memory → Playbooks: manage compiled Fast Actions, start/stop live Teach recording,
// run macros deterministically for $0 tokens, inspect captured output & step logs, and revert self-healed steps in 1 click.
import '../playbooks.css';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime.js';
import {AlertCircle, Check, CheckCircle2, ChevronDown, ChevronUp, CircleDot, Copy, ExternalLink, Play, RotateCcw, Square, Wrench} from 'lucide-react';
import {useEffect, useState} from 'react';
import {useLoaded, type Env} from '../env.ts';
import {Dialog, Group, Row, Section, Skeleton, Spinner} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {
  formatDurationMs,
  type CompiledPlaybook,
  type ParamValue,
  type PlaybookLastRun,
  type PlaybookRunResult,
  type TeachStatus,
} from '../../platform/playbooks.ts';
import {t} from '../../strings/t.ts';

dayjs.extend(relativeTime);

function sendRuntimeTeach(message: object): Promise<unknown> | undefined {
  const send = (globalThis as {chrome?: {runtime?: {sendMessage?(msg: object): Promise<unknown>}}}).chrome?.runtime?.sendMessage;
  return typeof send === 'function' ? send(message) : undefined;
}

function lastRunFromResult(result: PlaybookRunResult): PlaybookLastRun {
  return {
    runId: result.runId,
    at: Date.now(),
    status: result.status,
    durationMs: result.durationMs,
    llmCalls: result.llmCalls,
    repaired: result.repaired,
    ...(result.error ? {error: result.error} : {}),
    ...(result.output ? {output: result.output} : {}),
    steps: result.steps,
  };
}

function PlaybookOutcomePanel({
  run,
  onOpenUrl,
  onCopy,
  onClose,
}: {
  run: PlaybookLastRun;
  onOpenUrl(url: string): void;
  onCopy(text: string): void;
  onClose(): void;
}) {
  const [copied, setCopied] = useState(false);
  const [showSteps, setShowSteps] = useState(run.status === 'failed' || !run.output?.text);
  const elapsed = formatDurationMs(run.durationMs);
  const copyPayload = run.output?.text || run.output?.summary || run.error || '';
  const statusLabel = run.status === 'failed'
    ? t('Failed')
    : run.repaired
      ? t('Self-healed')
      : t('Completed');

  const handleCopy = () => {
    if (!copyPayload) return;
    onCopy(copyPayload);
    setCopied(true);
    setTimeout(() => setCopied(false), 1_600);
  };

  return (
    <div className="playbooks-outcome" data-status={run.status} role="region" aria-label={t('Last run output')}>
      <div className="playbooks-outcome__header">
        <span className="playbooks-outcome__status" data-status={run.status}>
          {run.status === 'failed' ? (
            <AlertCircle size={13} strokeWidth={1.75} aria-hidden />
          ) : run.repaired ? (
            <Wrench size={13} strokeWidth={1.75} aria-hidden />
          ) : (
            <CheckCircle2 size={13} strokeWidth={1.75} aria-hidden />
          )}
          <span>{statusLabel}</span>
        </span>
        <span className="playbooks-outcome__meta">
          {[
            dayjs(run.at).fromNow(),
            elapsed,
            run.llmCalls === 0 ? '$0' : run.llmCalls === 1 ? t('1 repair call') : t('{1} repair calls', run.llmCalls),
          ].filter(Boolean).join(' · ')}
        </span>
        <div className="playbooks-outcome__actions">
          {run.output?.url ? (
            <button type="button" className="kit-button kit-button--ghost kit-button--xs" onClick={() => onOpenUrl(run.output!.url!)}>
              <ExternalLink size={12} strokeWidth={1.75} aria-hidden />
              {t('Open page')}
            </button>
          ) : null}
          {copyPayload ? (
            <button type="button" className="kit-button kit-button--ghost kit-button--xs" onClick={handleCopy}>
              {copied ? <Check size={12} strokeWidth={1.75} aria-hidden /> : <Copy size={12} strokeWidth={1.75} aria-hidden />}
              {copied ? t('Copied') : t('Copy')}
            </button>
          ) : null}
          <button type="button" className="kit-button kit-button--ghost kit-button--xs" onClick={onClose}>
            {t('Hide')}
          </button>
        </div>
      </div>

      {run.error ? (
        <div className="playbooks-outcome__error" role="alert">{run.error}</div>
      ) : null}

      {run.output?.url || run.output?.title ? (
        <div className="playbooks-outcome__source">
          <span className="playbooks-outcome__source-title">{run.output.title || run.output.url}</span>
          {run.output.url ? (
            <button type="button" className="playbooks-outcome__url" onClick={() => onOpenUrl(run.output!.url!)}>
              {run.output.url}
            </button>
          ) : null}
        </div>
      ) : null}

      {run.output?.text ? (
        <pre className="playbooks-outcome__text">{run.output.text}</pre>
      ) : run.output?.summary && !run.error ? (
        <p className="playbooks-outcome__summary">{run.output.summary}</p>
      ) : null}

      {run.steps.length > 0 ? (
        <div className="playbooks-outcome__steps-wrap">
          <button
            type="button"
            className="playbooks-outcome__steps-toggle"
            aria-expanded={showSteps}
            onClick={() => setShowSteps(prev => !prev)}
          >
            <span>{run.steps.length === 1 ? t('1 step executed') : t('{1} steps executed', run.steps.length)}</span>
            {showSteps ? <ChevronUp size={13} strokeWidth={1.75} aria-hidden /> : <ChevronDown size={13} strokeWidth={1.75} aria-hidden />}
          </button>
          {showSteps ? (
            <ol className="playbooks-outcome__steps">
              {run.steps.map(step => (
                <li key={`${step.index}-${step.intent}`} className="playbooks-outcome__step" data-status={step.status}>
                  <span className="playbooks-step__num">{step.index + 1}.</span>
                  <span className="playbooks-outcome__step-body">
                    <span className="playbooks-outcome__step-intent">{step.intent}</span>
                    {step.error ? (
                      <span className="playbooks-outcome__step-error">{step.error}</span>
                    ) : step.detail ? (
                      <span className="playbooks-outcome__step-detail">{step.detail}</span>
                    ) : null}
                  </span>
                  <span className="playbooks-outcome__step-ms">{formatDurationMs(step.durationMs)}</span>
                </li>
              ))}
            </ol>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function RunPlaybookDialog({
  env,
  playbook,
  onClose,
  onFinished,
}: {
  env: Env;
  playbook: CompiledPlaybook;
  onClose(): void;
  onFinished(result: PlaybookRunResult): void;
}) {
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(playbook.params.map(param => [param.name, param.defaultValue !== undefined ? String(param.defaultValue) : ''])),
  );
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');

  const missingRequired = playbook.params.some(param => param.required && !(values[param.name] ?? '').trim());

  const submit = async () => {
    setRunning(true);
    setError('');
    try {
      const {accountId} = await env.daemon.binding();
      const params: Record<string, ParamValue> = {};
      for (const param of playbook.params) {
        const raw = values[param.name] ?? '';
        if (!raw.trim() && param.defaultValue !== undefined) continue;
        if (param.type === 'number') params[param.name] = Number(raw);
        else if (param.type === 'boolean') params[param.name] = raw === 'true' || raw === '1';
        else params[param.name] = raw;
      }
      const result = (await env.daemon.mutate('playbooks.run', {accountId, id: playbook.id, params})) as PlaybookRunResult;
      onFinished(result);
      onClose();
    } catch (failure) {
      setError(messageOf(failure) || t('Unable to run the playbook.'));
    } finally {
      setRunning(false);
    }
  };

  return (
    <Dialog
      title={t('Run {1}', playbook.name)}
      description={
        playbook.steps.length === 1
          ? t('{1} · 1 step · $0 deterministic run', playbook.target)
          : t('{1} · {2} steps · $0 deterministic run', playbook.target, playbook.steps.length)
      }
      isOpen
      width={440}
      canDismiss={!running}
      onClose={onClose}
      error={error}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" disabled={running} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="kit-button kit-button--default" disabled={running || missingRequired} onClick={() => void submit()}>
            {running ? <Spinner /> : <Play size={14} strokeWidth={1.75} aria-hidden />}
            {running ? t('Running…') : t('Run')}
          </button>
        </>
      }
    >
      <div className="playbooks-params">
        {playbook.params.map(param => (
          <label key={param.name} className="settings-field">
            <span>{param.label}</span>
            <input
              className="kit-input"
              aria-label={param.label}
              placeholder={param.defaultValue !== undefined ? String(param.defaultValue) : param.name}
              value={values[param.name] ?? ''}
              disabled={running}
              onChange={event => setValues(prev => ({...prev, [param.name]: event.target.value}))}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing && !running && !missingRequired) {
                  event.preventDefault();
                  void submit();
                }
              }}
            />
          </label>
        ))}
      </div>
    </Dialog>
  );
}

export function PlaybooksSection({env, hidesHeading = false}: {env: Env; hidesHeading?: boolean}) {
  const {daemon, toaster} = env;
  const [busyId, setBusyId] = useState<string>();
  const [busyKind, setBusyKind] = useState<'forget' | 'run' | 'revert'>();
  const [prompting, setPrompting] = useState<CompiledPlaybook>();
  const [teach, setTeach] = useState<TeachStatus>({active: false, stepCount: 0, steps: []});
  const [teachBusy, setTeachBusy] = useState(false);
  const [liveRuns, setLiveRuns] = useState<Record<string, PlaybookLastRun>>({});
  const [expandedId, setExpandedId] = useState<string | undefined>(() => {
    try {
      const search = new URLSearchParams(globalThis.location?.search ?? '');
      const hashQuery = (globalThis.location?.hash ?? '').split('?')[1];
      return search.get('playbook') || (hashQuery ? new URLSearchParams(hashQuery).get('playbook') : null) || undefined;
    } catch {
      return undefined;
    }
  });

  const accountId = async () => (await daemon.binding()).accountId;

  const saved = useLoaded(async (): Promise<CompiledPlaybook[]> => {
    const id = await accountId();
    try {
      return (await daemon.query('playbooks.list', {accountId: id})) as CompiledPlaybook[];
    } catch {
      const legacy = (await daemon.query('chats.computerPlaybooks', {accountId: id})) as {id: string; name: string; target: string; kind?: string; space?: string}[];
      return legacy.map((item): CompiledPlaybook => ({
        id: item.id,
        slug: item.id,
        name: item.name,
        kind: (item.kind === 'mac' || item.kind === 'browser' ? item.kind : 'workflow') as CompiledPlaybook['kind'],
        space: item.space ?? 'home',
        target: item.target,
        params: [],
        steps: [],
      }));
    }
  });

  useEffect(() => {
    let mounted = true;
    void accountId()
      .then(id => daemon.query('playbooks.teachStatus', {accountId: id}))
      .then(status => {
        if (mounted && status && typeof status === 'object') setTeach(status as TeachStatus);
      })
      .catch(() => {});
    const unsubChanged = env.subscribe?.(['playbooks:changed'], () => saved.reread());
    const unsubTeach = env.subscribe?.(['playbooks:teach-changed'], ({data}) => {
      if (mounted && data && typeof data === 'object') setTeach(data as unknown as TeachStatus);
    });
    return () => {
      mounted = false;
      unsubChanged?.();
      unsubTeach?.();
    };
  }, [daemon, env.subscribe]);

  const openUrl = (url: string) => {
    const tabs = (globalThis as {chrome?: {tabs?: {create?(opts: {url: string}): Promise<unknown>}}}).chrome?.tabs;
    if (tabs?.create) void tabs.create({url}).catch(() => window.open(url, '_blank', 'noopener'));
    else window.open(url, '_blank', 'noopener');
  };

  const copyOutput = (text: string) => {
    void navigator.clipboard.writeText(text).then(
      () => toaster.show({kind: 'success', title: t('Copied output')}),
      () => toaster.show({kind: 'error', title: t('Could not copy to clipboard.')}),
    );
  };

  const reportRunOutcome = (result: PlaybookRunResult) => {
    setLiveRuns(prev => ({...prev, [result.playbookId]: lastRunFromResult(result)}));
    setExpandedId(result.playbookId);
    saved.reread();
    if (!result.ok) {
      toaster.show({kind: 'error', title: t('Playbook run failed'), description: result.error || t('Unable to run the playbook.')});
      return;
    }
    const elapsed = formatDurationMs(result.durationMs);
    if (result.repaired) {
      toaster.show({
        kind: 'success',
        title: t('Self-healed and ran {1}', result.playbookName),
        description: result.output?.summary || result.repairEntry?.summary || t('Patched step {1} and saved rollback ({2})', (result.repairEntry?.stepIndex ?? 0) + 1, elapsed),
      });
    } else {
      toaster.show({
        kind: 'success',
        title: t('Ran {1}', result.playbookName),
        description: result.output?.summary || (result.steps.length === 1
          ? t('1 step · {1} · 0 LLM tokens', elapsed)
          : t('{1} steps · {2} · 0 LLM tokens', result.steps.length, elapsed)),
      });
    }
  };

  async function runDirect(playbook: CompiledPlaybook) {
    if (playbook.params.length > 0) {
      setPrompting(playbook);
      return;
    }
    setBusyId(playbook.id);
    setBusyKind('run');
    try {
      const result = (await daemon.mutate('playbooks.run', {accountId: await accountId(), id: playbook.id})) as PlaybookRunResult;
      reportRunOutcome(result);
    } catch (error) {
      toaster.show({kind: 'error', title: t('Unable to run the playbook.'), description: messageOf(error)});
    } finally {
      setBusyId(undefined);
      setBusyKind(undefined);
    }
  }

  async function revertRepair(playbook: CompiledPlaybook) {
    setBusyId(playbook.id);
    setBusyKind('revert');
    try {
      await daemon.mutate('playbooks.revertRepair', {accountId: await accountId(), id: playbook.id});
      toaster.show({kind: 'success', title: t('Reverted self-healing repair for {1}', playbook.name)});
      saved.reread();
    } catch (error) {
      toaster.show({kind: 'error', title: t('Unable to revert repair.'), description: messageOf(error)});
    } finally {
      setBusyId(undefined);
      setBusyKind(undefined);
    }
  }

  async function forget(id: string) {
    setBusyId(id);
    setBusyKind('forget');
    try {
      const acct = await accountId();
      await daemon.mutate('playbooks.delete', {accountId: acct, id}).catch(() =>
        daemon.mutate('chats.forgetComputerPlaybook', {accountId: acct, id}),
      );
      if (expandedId === id) setExpandedId(undefined);
      saved.reread();
    } catch (error) {
      toaster.show({kind: 'error', title: t('Unable to forget the playbook.'), description: messageOf(error)});
    } finally {
      setBusyId(undefined);
      setBusyKind(undefined);
    }
  }

  async function startTeach() {
    setTeachBusy(true);
    try {
      const acct = await accountId();
      const viaWorker = sendRuntimeTeach({type: 'aux-teach:start'});
      const next = (viaWorker
        ? await viaWorker.catch(() => daemon.mutate('playbooks.teachStart', {accountId: acct}))
        : await daemon.mutate('playbooks.teachStart', {accountId: acct})) as TeachStatus;
      setTeach(next);
    } catch (error) {
      toaster.show({kind: 'error', title: t('Unable to start Teach recording.'), description: messageOf(error)});
    } finally {
      setTeachBusy(false);
    }
  }

  async function stopTeach() {
    setTeachBusy(true);
    try {
      const acct = await accountId();
      const viaWorker = sendRuntimeTeach({type: 'aux-teach:stop'});
      const result = (viaWorker
        ? await viaWorker.catch(() => daemon.mutate('playbooks.teachStop', {accountId: acct}))
        : await daemon.mutate('playbooks.teachStop', {accountId: acct})) as {saved: boolean; playbook?: CompiledPlaybook};
      setTeach({active: false, stepCount: 0, steps: []});
      if (result.saved && result.playbook) {
        toaster.show({
          kind: 'success',
          title: t('Saved fast action “{1}”', result.playbook.name),
          description: t('Press ⌘K or ⌘T and type its name to run it anytime.'),
        });
        saved.reread();
      } else {
        toaster.show({kind: 'warning', title: t('Recording stopped with no steps captured.')});
      }
    } catch (error) {
      toaster.show({kind: 'error', title: t('Unable to save recording.'), description: messageOf(error)});
    } finally {
      setTeachBusy(false);
    }
  }

  async function cancelTeach() {
    setTeachBusy(true);
    try {
      const acct = await accountId();
      const viaWorker = sendRuntimeTeach({type: 'aux-teach:cancel'});
      if (viaWorker) await viaWorker.catch(() => daemon.mutate('playbooks.teachCancel', {accountId: acct}));
      else await daemon.mutate('playbooks.teachCancel', {accountId: acct});
      setTeach({active: false, stepCount: 0, steps: []});
    } catch {
      setTeach({active: false, stepCount: 0, steps: []});
    } finally {
      setTeachBusy(false);
    }
  }

  const describe = (playbook: CompiledPlaybook) => {
    const parts = [playbook.target];
    if (playbook.steps.length > 0) {
      parts.push(playbook.steps.length === 1 ? t('1 step') : t('{1} steps', playbook.steps.length));
    }
    if (playbook.params.length > 0) {
      parts.push(playbook.params.length === 1 ? t('1 input') : t('{1} inputs', playbook.params.length));
    }
    if (playbook.stats?.lastDurationMs) {
      parts.push(formatDurationMs(playbook.stats.lastDurationMs));
    }
    parts.push('$0');
    return parts.join(' · ');
  };

  return (
    <Section title={t('Fast Actions')} hidesHeading={hidesHeading}>
      <Group>
        {teach.active ? (
          <div className="settings-row">
            <div className="playbooks-teach-pill" role="status" aria-live="polite">
              <span className="playbooks-teach-pill__dot" aria-hidden />
              <span className="playbooks-teach-pill__meta">
                <span>{t('Recording Fast Action')}</span>
                <span aria-hidden>·</span>
                <span className="playbooks-teach-pill__count">
                  {teach.stepCount === 1 ? t('1 step') : t('{1} steps', teach.stepCount)}
                </span>
              </span>
            </div>
            <div className="playbooks-row__actions">
              <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={teachBusy} onClick={() => void cancelTeach()}>
                {t('Cancel')}
              </button>
              <button type="button" className="kit-button kit-button--default kit-button--sm" disabled={teachBusy} onClick={() => void stopTeach()}>
                <Square size={12} strokeWidth={2} aria-hidden />
                {t('Stop & save')}
              </button>
            </div>
          </div>
        ) : null}
        {saved.failure ? (
          <Row title={t('Unable to load fast actions')} description={saved.failure}>
            <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={saved.retry}>{t('Retry')}</button>
          </Row>
        ) : saved.value === undefined ? (
          <div className="settings-row" role="status" aria-label={t('Loading fast actions')}><Skeleton width={192} height={16} /></div>
        ) : saved.value.length ? (
          <>
            <div className="settings-row playbooks-hint">
              <span className="settings-row__description">
                {t('Run any saved Fast Action by searching its name in ⌘K, ⌘T, or Mini — or click Run below.')}
              </span>
            </div>
            {saved.value.map(playbook => {
              const latestRepair = playbook.repairs?.at(-1);
              const isRowBusy = busyId === playbook.id;
              const lastRun = liveRuns[playbook.id] ?? playbook.stats?.lastRun;
              const isExpanded = expandedId === playbook.id && Boolean(lastRun);
              return (
                <div key={playbook.id} className="playbooks-item">
                  <div className="settings-row">
                    <div className="settings-row__label">
                      <span className="playbooks-row__title-line">
                        <span className="settings-row__title">{playbook.name}</span>
                        {latestRepair ? (
                          <span
                            className="playbooks-badge playbooks-badge--healed"
                            title={t('Self-healed {1}: {2}', dayjs(latestRepair.repairedAt).fromNow(), latestRepair.summary)}
                          >
                            <Wrench size={11} strokeWidth={1.75} aria-hidden />
                            {t('Self-healed')}
                          </span>
                        ) : null}
                      </span>
                      <span className="settings-row__description">{describe(playbook)}</span>
                    </div>
                    <div className="playbooks-row__actions">
                      {lastRun ? (
                        <button
                          type="button"
                          className="kit-button kit-button--ghost kit-button--sm"
                          aria-expanded={isExpanded}
                          onClick={() => setExpandedId(prev => (prev === playbook.id ? undefined : playbook.id))}
                        >
                          {isExpanded ? <ChevronUp size={13} strokeWidth={1.75} aria-hidden /> : <ChevronDown size={13} strokeWidth={1.75} aria-hidden />}
                          {t('Last output')}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="kit-button kit-button--outline kit-button--sm"
                        disabled={busyId !== undefined}
                        aria-label={t('Run {1}', playbook.name)}
                        onClick={() => void runDirect(playbook)}
                      >
                        {isRowBusy && busyKind === 'run' ? <Spinner /> : <Play size={13} strokeWidth={1.75} aria-hidden />}
                        {isRowBusy && busyKind === 'run' ? t('Running…') : t('Run')}
                      </button>
                      {latestRepair ? (
                        <button
                          type="button"
                          className="kit-button kit-button--ghost kit-button--sm"
                          disabled={busyId !== undefined}
                          aria-label={t('Revert repair for {1}', playbook.name)}
                          title={t('Restore step snapshot from before self-healing')}
                          onClick={() => void revertRepair(playbook)}
                        >
                          <RotateCcw size={13} strokeWidth={1.75} aria-hidden />
                          {isRowBusy && busyKind === 'revert' ? t('Reverting…') : t('Revert')}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="kit-button kit-button--ghost kit-button--sm"
                        disabled={busyId !== undefined}
                        aria-label={t('Forget {1}', playbook.name)}
                        onClick={() => void forget(playbook.id)}
                      >
                        {isRowBusy && busyKind === 'forget' ? t('Forgetting…') : t('Forget')}
                      </button>
                    </div>
                  </div>
                  {isExpanded && lastRun ? (
                    <PlaybookOutcomePanel
                      run={lastRun}
                      onOpenUrl={openUrl}
                      onCopy={copyOutput}
                      onClose={() => setExpandedId(undefined)}
                    />
                  ) : null}
                </div>
              );
            })}
          </>
        ) : (
          <Row
            title={t('No fast actions saved yet')}
            description={t('Compile any completed chat from its ⋯ menu, or record a new fast action below.')}
          />
        )}
        {!teach.active ? (
          <Row
            title={t('Record a new fast action')}
            description={t('Demonstrate browser or Mac steps once, then replay anytime from ⌘K, ⌘T, or Mini for $0 tokens.')}
          >
            <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={teachBusy} onClick={() => void startTeach()}>
              <CircleDot size={14} strokeWidth={1.75} aria-hidden />
              {t('Record new')}
            </button>
          </Row>
        ) : null}
      </Group>
      {prompting ? (
        <RunPlaybookDialog
          env={env}
          playbook={prompting}
          onClose={() => setPrompting(undefined)}
          onFinished={reportRunOutcome}
        />
      ) : null}
    </Section>
  );
}
