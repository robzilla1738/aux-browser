import {LoadingRows} from '../LoadingRows.tsx';
import {useState} from 'react';
import {ChevronDown, ChevronRight, Layers} from 'lucide-react';
import {t} from '../../strings/t.ts';
import {codeError} from './code.ts';
import {useCode} from './data.ts';
import {CodeEmpty, useCodeHost} from './parts.tsx';

type Layer = {position: number; number: number; title: string; url: string; head: string; branch: string; base: string;
  state?: string; draft: boolean; merge?: string; review?: string; checks?: string; queue?: {position: number; state: string}};
type Stack = {kind: 'single' | 'unsupported'} |
  {kind: 'stack'; number: number; base: string; selected: number; prerequisite?: number; layers: Layer[]};

function layerState(layer: Layer) {
  if (layer.state === 'MERGED') return t('Merged');
  if (layer.state === 'CLOSED') return t('Closed');
  if (layer.draft) return t('Draft');
  if (layer.queue) return t('Merge queue · position {1}', layer.queue.position);
  if (layer.merge === 'DIRTY') return t('Conflicts');
  if (layer.merge === 'BEHIND') return t('Branch behind');
  if (layer.merge === 'BLOCKED') return t('Merge blocked');
  return layer.state === 'OPEN' ? t('Open') : t('Status unavailable');
}

function checkState(checks: Layer['checks']) {
  switch (checks) {
    case 'FAILURE':
    case 'ERROR': return t('Failing checks');
    case 'PENDING':
    case 'EXPECTED': return t('Checks pending');
    case 'SUCCESS': return t('Checks passed');
  }
  return undefined;
}

export function PullRequestStack({number, head, base}: {number: number; head: string; base: string}) {
  const {api, sessionId, openTab} = useCodeHost();
  const [open, setOpen] = useState(false);
  const {data, error} = useCode<Stack>(api, sessionId, 'reviewStack', {number, head, base}, {enabled: open, staleTime: 15_000, refetchOnFocus: true});
  return <section className="code-stack" aria-label={t('Pull request stack')}>
    <button type="button" className="kit-button kit-button--outline kit-button--sm" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <Layers size={14} aria-hidden />{t('Pull request stack')}{open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
    </button>
    {open && (error ? <CodeEmpty>{codeError(error)}</CodeEmpty> : !data ? <LoadingRows /> :
      data.kind !== 'stack' ? <CodeEmpty>{data.kind === 'single' ? t('This pull request is outside a GitHub stack.') : t('This GitHub connection does not provide stacks.')}</CodeEmpty> :
        <div className="code-stack__layers">
          <p>{t('Stack #{1} · Base {2}', data.number, data.base)}</p>
          {data.prerequisite !== undefined && <p>{t('Earlier layer to review · #{1}', data.prerequisite)}</p>}
          <ol>
            {data.layers.map(layer => {
              const isCurrent = layer.position === data.selected, checks = checkState(layer.checks);
              return <li key={layer.number} aria-current={isCurrent ? 'true' : undefined}>
                <button type="button" className="kit-button kit-button--ghost code-stack__layer" onClick={() => openTab(layer.url)}>
                  <span>{layer.position}. <strong>#{layer.number} {layer.title}</strong></span>
                  <small>{layer.branch} → {layer.base} · {layerState(layer)}{checks && ` · ${checks}`}</small>
                </button>
              </li>;
            })}
          </ol>
        </div>)}
  </section>;
}
