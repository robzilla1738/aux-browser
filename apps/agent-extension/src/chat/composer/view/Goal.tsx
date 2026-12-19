// Keep the draft at its natural height. Only expanding the goal reveals the full objective and latest check.
import {Check, ChevronDown, Pause, Play, Target, X} from 'lucide-react';
import {useSyncExternalStore} from 'react';
import type {Chat} from '../../session/store.ts';
import {goalState} from '../goal.ts';
import {t} from '../../../strings/t.ts';

export function GoalLine({chat}: {chat: Chat}) {
  const goal = useSyncExternalStore(chat.goal.subscribe, chat.goal.get);
  if (!goal) return null;
  const {state, detail} = goalState(goal);
  const active = goal.status === 'active';
  const done = goal.status === 'done';
  const Icon = done ? Check : Target;
  const Control = active ? Pause : Play;
  const label = active ? t('Pause goal') : t('Resume goal');
  return (
    <div className="composer-goal" role="group" aria-label={t('Goal')} data-status={goal.status}>
      <details key={goal.id}>
        <summary>
          <Icon size={15} strokeWidth={1.75} aria-hidden />
          <span className="composer-goal__state" role="status">{state}</span>
          <span className="composer-goal__objective" dir="auto">{goal.objective}</span>
          <ChevronDown size={14} strokeWidth={1.75} aria-hidden />
        </summary>
        <div className="composer-goal__detail" tabIndex={0}>
          <p dir="auto">{goal.objective}</p>
          {detail ? <p dir="auto">{detail}</p> : null}
        </div>
      </details>
      {!done ? (
        <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs" aria-label={label} title={label} onClick={() => void chat.controlGoal(active ? 'pause' : 'resume')}>
          <Control size={14} strokeWidth={1.75} aria-hidden />
        </button>
      ) : null}
      <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs" aria-label={t('Clear goal')} title={t('Clear goal')} onClick={() => void chat.controlGoal('clear')}>
        <X size={14} strokeWidth={1.75} aria-hidden />
      </button>
    </div>
  );
}
