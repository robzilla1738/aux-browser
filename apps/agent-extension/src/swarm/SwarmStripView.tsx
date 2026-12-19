// Rendered body of SwarmStrip, loaded lazily only for chats that belong to a swarm.
import './swarm-strip.css';
import {ArrowUpRight, Network} from 'lucide-react';
import {t} from '../strings/t.ts';
import {StorageWarning} from './StorageWarning.tsx';
import {countsOf, previewOf, stateSummary} from './model.ts';
import {authorOf, Avatar, AvatarStack, RoleBadge, StateDot, STATUS_WORDS} from './parts.tsx';
import type {ChatSwarm} from './use-swarm.ts';

export function SwarmStripView({swarm, onOpenBoard}: {swarm: ChatSwarm; onOpenBoard?: ((swarmId: string) => void) | undefined}) {
  const {detail, membership} = swarm;
  const {swarm: summary, members} = detail;
  const alive = members.filter(member => member.state !== 'killed');
  const counts = countsOf(members);
  const me = membership.member ? members.find(member => member.name === membership.member) : undefined;
  const last = summary.lastMessage;
  const open = onOpenBoard ? () => onOpenBoard(summary.swarmId) : undefined;
  return (
    <section className="swarm-strip" aria-label={t('Swarm: {1}', summary.title)} data-status={summary.status}>
      <div className="swarm-strip__row">
        <span className="swarm-strip__mark" aria-hidden><Network size={14} strokeWidth={1.75} /></span>
        <span className="swarm-strip__title" title={summary.title}>{summary.title || t('Swarm')}</span>
        <StateDot state={summary.status} label={STATUS_WORDS[summary.status]} />
        <span className="swarm-strip__counts">{summary.status === 'done' ? STATUS_WORDS.done : stateSummary(counts)}</span>
        {me && me.role !== 'coordinator' ? (
          <span className="swarm-strip__me">
            <Avatar name={me.name} size="sm" />
            <span dir="ltr">@{me.name}</span>
            <RoleBadge role={me.role} />
          </span>
        ) : null}
        <span className="swarm-strip__end">
          <AvatarStack members={alive} most={5} />
          {open ? (
            <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs kit-button--pill swarm-strip__open" aria-label={t('View swarm')} title={t('View swarm')} onClick={open}>
              <ArrowUpRight size={14} strokeWidth={1.75} aria-hidden />
            </button>
          ) : null}
        </span>
      </div>
      <StorageWarning pressure={detail.storagePressure} />
      {last ? (
        <button type="button" className="swarm-strip__last" disabled={!open} onClick={open} title={last.text.slice(0, 600)}>
          {last.kind === 'system' ? null : <Avatar name={last.agent} size="sm" />}
          <span className="swarm-strip__who">{authorOf(last)}</span>
          <span className="swarm-strip__preview">{previewOf(last.text, 220)}</span>
          <span className="swarm-strip__seq" dir="ltr">#{last.seq}</span>
        </button>
      ) : null}
    </section>
  );
}
