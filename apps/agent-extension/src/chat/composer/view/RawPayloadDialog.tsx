// The last request a chat sent its model, as the daemon captured it (`sessions.lastPayload`): the system prompt (with
// what changed since the turn before), the tools, the messages and the provider options, each folded until opened.
import {Check, ChevronRight, Copy, RefreshCw} from 'lucide-react';
import {useEffect, useMemo, useRef, useState, type ReactNode} from 'react';
import {DaemonError, type Daemon} from '../../../platform/daemon.ts';
import {formatBytes} from '../../../settings/pages/diagnostics-definition.ts';
import {Dialog, Spinner} from '../../../settings/kit/Kit.tsx';
import {t} from '../../../strings/t.ts';

export type LastPayload = {
  available: boolean;
  capturedAt?: number;
  model?: {provider?: string; modelId?: string};
  systemPrompt?: string;
  previousSystemPrompt?: string | null;
  tools?: unknown[];
  messages?: unknown[];
  options?: Record<string, unknown>;
  truncated?: boolean;
  totalBytes?: number;
};

export type DiffLine = {op: 'same' | 'add' | 'del'; text: string};

/** Beyond this many cells (changed lines before × after) the middle is shown as removed then added rather than aligned
 * line by line: it keeps a very long rewritten prompt from taking the page's memory. */
const ALIGNED_CELLS = 4_000_000;

/** A line diff from `before` to `after`: shared head and tail kept, the middle aligned by longest common subsequence. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split('\n'), b = after.split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const x = a.slice(head, a.length - tail), y = b.slice(head, b.length - tail);
  const middle: DiffLine[] = [];
  if (x.length * y.length > ALIGNED_CELLS) {
    middle.push(...x.map(text => ({op: 'del' as const, text})), ...y.map(text => ({op: 'add' as const, text})));
  } else {
    const width = y.length + 1;
    const lengths = new Uint32Array((x.length + 1) * width);
    for (let i = x.length - 1; i >= 0; i--)
      for (let j = y.length - 1; j >= 0; j--)
        lengths[i * width + j] = x[i] === y[j] ? lengths[(i + 1) * width + j + 1]! + 1 : Math.max(lengths[(i + 1) * width + j]!, lengths[i * width + j + 1]!);
    let i = 0, j = 0;
    while (i < x.length && j < y.length) {
      if (x[i] === y[j]) (middle.push({op: 'same', text: x[i]!}), i++, j++);
      else if (lengths[(i + 1) * width + j]! >= lengths[i * width + j + 1]!) middle.push({op: 'del', text: x[i++]!});
      else middle.push({op: 'add', text: y[j++]!});
    }
    while (i < x.length) middle.push({op: 'del', text: x[i++]!});
    while (j < y.length) middle.push({op: 'add', text: y[j++]!});
  }
  const same = (lines: string[]) => lines.map(text => ({op: 'same' as const, text}));
  return [...same(a.slice(0, head)), ...middle, ...same(a.slice(a.length - tail))];
}

/** A tool's name, from the shapes providers use: `{name}`, `{function: {name}}`. */
export function toolName(tool: unknown): string {
  if (!tool || typeof tool !== 'object') return t('Tool');
  const record = tool as {name?: unknown; function?: {name?: unknown}};
  return typeof record.name === 'string' ? record.name : typeof record.function?.name === 'string' ? record.function.name : t('Tool');
}

const json = (value: unknown) => JSON.stringify(value, null, 2);

/** A section folded until opened; its body is drawn only while open, so a large payload costs nothing until asked for. */
function Fold({title, meta, children}: {title: string; meta?: string; children(): ReactNode}) {
  const [isOpen, setOpen] = useState(false);
  return (
    <details className="raw-payload__fold" open={isOpen} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="raw-payload__summary">
        <ChevronRight className="raw-payload__chevron" size={14} strokeWidth={1.75} aria-hidden />
        <span>{title}</span>
        {meta ? <span className="raw-payload__count">{meta}</span> : null}
      </summary>
      {isOpen ? <div className="raw-payload__fold-body">{children()}</div> : null}
    </details>
  );
}

/** Unchanged runs longer than this fold to one line in the diff, keeping three lines of context on each side. */
const CONTEXT = 3;

function Diff({lines}: {lines: readonly DiffLine[]}) {
  const shown: ReactNode[] = [];
  for (let at = 0; at < lines.length;) {
    let end = at;
    while (end < lines.length && lines[end]!.op === 'same') end++;
    const run = end - at;
    if (run > CONTEXT * 2 + 1) {
      const keepsHead = at > 0 ? CONTEXT : 0, keepsTail = end < lines.length ? CONTEXT : 0;
      for (let i = at; i < at + keepsHead; i++) shown.push(<span key={i} data-op="same">{`  ${lines[i]!.text}`}</span>);
      shown.push(<span key={`gap-${at}`} className="raw-payload__gap">{t('… {1} unchanged lines', run - keepsHead - keepsTail)}</span>);
      for (let i = end - keepsTail; i < end; i++) shown.push(<span key={i} data-op="same">{`  ${lines[i]!.text}`}</span>);
      at = end;
      continue;
    }
    const stop = run > 0 ? end : at + 1;
    for (let i = at; i < stop; i++) {
      const line = lines[i]!;
      shown.push(<span key={i} data-op={line.op}>{`${line.op === 'add' ? '+' : line.op === 'del' ? '-' : ' '} ${line.text}`}</span>);
    }
    at = stop;
  }
  return <pre className="raw-payload__code raw-payload__diff">{shown}</pre>;
}

function SystemPrompt({prompt, previous}: {prompt: string; previous: string | null | undefined}) {
  const [showsDiff, setShowsDiff] = useState(false);
  const changed = typeof previous === 'string' && previous !== prompt;
  const lines = useMemo(() => (showsDiff && changed ? diffLines(previous, prompt) : undefined), [showsDiff, changed, previous, prompt]);
  return (
    <>
      {changed ? (
        <label className="raw-payload__toggle">
          <input type="checkbox" role="switch" className="kit-switch" checked={showsDiff} onChange={event => setShowsDiff(event.target.checked)} />
          {t('Show diff from previous turn')}
        </label>
      ) : null}
      {lines ? <Diff lines={lines} /> : <pre className="raw-payload__code">{prompt}</pre>}
    </>
  );
}

type Load = {status: 'loading'} | {status: 'failed'; message: string} | {status: 'unsupported'} | {status: 'ready'; payload: LastPayload};

const isUnsupported = (error: unknown) => error instanceof DaemonError && error.code === 'NOT_FOUND' && /No procedure found/i.test(error.message);

export function RawPayloadDialog({daemon, accountId, sessionId, isOpen, onClose}: {daemon: Daemon; accountId: number; sessionId: string; isOpen: boolean; onClose(): void}) {
  const [load, setLoad] = useState<Load>({status: 'loading'});
  const [asked, setAsked] = useState(0);
  const [isCopied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(copyTimer.current), []);
  useEffect(() => {
    if (!isOpen) return;
    let isCurrent = true;
    setLoad({status: 'loading'});
    daemon.query('sessions.lastPayload', {accountId, sessionId}).then(
      reply => void (isCurrent && setLoad({status: 'ready', payload: (reply as LastPayload | undefined) ?? {available: false}})),
      error => void (isCurrent && setLoad(isUnsupported(error) ? {status: 'unsupported'} : {status: 'failed', message: error instanceof Error ? error.message : String(error)})),
    );
    return () => { isCurrent = false; };
  }, [isOpen, daemon, accountId, sessionId, asked]);

  const payload = load.status === 'ready' && load.payload.available ? load.payload : undefined;
  const copy = () => {
    if (!payload) return;
    void navigator.clipboard.writeText(json(payload)).then(() => {
      setCopied(true);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 1_600);
    }, () => {});
  };
  const options = payload?.options && Object.keys(payload.options).length ? payload.options : undefined;
  const model = payload?.model && [payload.model.provider, payload.model.modelId].filter(Boolean).join('/');
  const meta = payload && [model, payload.capturedAt ? new Date(payload.capturedAt).toLocaleString() : undefined, payload.totalBytes !== undefined ? formatBytes(payload.totalBytes) : undefined].filter(Boolean).join(' · ');
  const prompt = payload?.systemPrompt;

  return (
    <Dialog
      title={t('Last request payload')}
      isOpen={isOpen}
      onClose={onClose}
      width={680}
      className="raw-payload"
      footer={
        <>
          {payload ? (
            <button type="button" className="kit-button kit-button--ghost" onClick={copy}>
              {isCopied ? <Check size={14} strokeWidth={2} aria-hidden /> : <Copy size={14} strokeWidth={1.75} aria-hidden />}
              {isCopied ? t('Copied') : t('Copy JSON')}
            </button>
          ) : null}
          <button type="button" className="kit-button kit-button--ghost" disabled={load.status === 'loading'} onClick={() => setAsked(count => count + 1)}>
            <RefreshCw size={14} strokeWidth={1.75} aria-hidden />
            {t('Refresh')}
          </button>
          <button type="button" className="kit-button kit-button--secondary" data-autofocus onClick={onClose}>
            {t('Close')}
          </button>
        </>
      }
    >
      <div className="raw-payload__body">
        {load.status === 'loading' ? (
          <p className="raw-payload__state" role="status"><Spinner />{t('Loading…')}</p>
        ) : load.status === 'failed' ? (
          <div className="raw-payload__state" role="alert">
            <span>{t('Could not load the last payload.')} {load.message}</span>
            <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => setAsked(count => count + 1)}>{t('Retry')}</button>
          </div>
        ) : !payload ? (
          <p className="raw-payload__state">
            {load.status === 'unsupported' ? t('This version of Aux can’t show request payloads yet.') : t('No payload captured yet for this chat.')}
          </p>
        ) : (
          <>
            {meta || payload.truncated ? (
              <p className="raw-payload__meta">
                {meta}
                {payload.truncated ? <span className="raw-payload__note">{meta ? ' · ' : ''}{t('Truncated')}</span> : null}
              </p>
            ) : null}
            {prompt !== undefined ? (
              <Fold title={t('System prompt')} meta={t('{1} characters · {2} lines', prompt.length.toLocaleString(), prompt.split('\n').length.toLocaleString())}>
                {() => <SystemPrompt prompt={prompt} previous={payload.previousSystemPrompt} />}
              </Fold>
            ) : null}
            {payload.tools ? (
              <Fold title={t('Tools')} meta={String(payload.tools.length)}>
                {() => payload.tools!.map((tool, index) => (
                  <Fold key={index} title={toolName(tool)}>
                    {() => <pre className="raw-payload__code">{json(tool)}</pre>}
                  </Fold>
                ))}
              </Fold>
            ) : null}
            {payload.messages ? (
              <Fold title={t('Messages')} meta={String(payload.messages.length)}>
                {() => <pre className="raw-payload__code">{json(payload.messages)}</pre>}
              </Fold>
            ) : null}
            {options ? (
              <Fold title={t('Options')} meta={String(Object.keys(options).length)}>
                {() => <pre className="raw-payload__code">{json(options)}</pre>}
              </Fold>
            ) : null}
          </>
        )}
      </div>
    </Dialog>
  );
}
