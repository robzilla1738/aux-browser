// The plan panel beside a full-page chat: the to-do list as the agent keeps it, live while it writes,
// how far along it is, and a planning chat's plan. With neither, one quiet line.
import {Circle, CircleCheck, CircleDot, CircleSlash} from 'lucide-react';
import {useMemo, useSyncExternalStore} from 'react';
import type {Chat} from '../session/store.ts';
import {Markdown} from '../view/Markdown.tsx';
import {t} from '../../strings/t.ts';
import {planOf, progressOf, type PlanItem} from './plan.ts';
import './plan.css';

const ICONS = {pending: Circle, in_progress: CircleDot, completed: CircleCheck, cancelled: CircleSlash} as const;
const STATUS_WORDS = {pending: t('To do'), in_progress: t('In progress'), completed: t('Done'), cancelled: t('Dropped')} as const;

export function PlanPanel({chat}: {chat: Chat}) {
  const stream = useSyncExternalStore(chat.transcript.subscribe, () => chat.transcript.get().stream);
  const toolState = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.toolState);
  const plan = useMemo(() => planOf(stream.messages, stream.live, toolState), [stream.messages, stream.live, toolState]);
  if (!plan.items.length && !plan.text) return <p className="plan-panel__empty">{t('No plan yet. The agent’s to-do list shows here as it works.')}</p>;
  const {done, total} = progressOf(plan.items);
  return (
    <div className="plan-panel">
      {plan.items.length ? (
        <section className="plan-panel__todos" aria-label={t('To-dos')}>
          <div className="plan-panel__progress" role="status">
            <span>{total && done === total ? t('All {1} done', total) : t('{1} of {2} done', done, total)}</span>
            <span className="plan-panel__track" aria-hidden>
              <span className="plan-panel__fill" style={{transform: `scaleX(${total ? done / total : 0})`}} />
            </span>
          </div>
          <ol className="plan-panel__items" aria-busy={plan.isWriting}>
            {plan.items.map(item => <Item key={item.id} item={item} />)}
          </ol>
        </section>
      ) : null}
      {plan.text ? (
        <section className="plan-panel__text" aria-label={t('Plan')}>
          <Markdown text={plan.text} isStreaming={stream.isStreaming} />
        </section>
      ) : null}
    </div>
  );
}

function Item({item}: {item: PlanItem}) {
  const Icon = ICONS[item.status];
  return (
    <li className="plan-panel__item" data-status={item.status}>
      <Icon size={16} strokeWidth={1.75} aria-hidden />
      <span>
        {item.content}
        <span className="kit-visually-hidden"> ({STATUS_WORDS[item.status]})</span>
      </span>
    </li>
  );
}
