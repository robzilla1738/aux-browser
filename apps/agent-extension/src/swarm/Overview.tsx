import {CircleAlert, Flag, Sparkles, TriangleAlert} from 'lucide-react';
import type {ReactNode} from 'react';
import {ago} from '../app/chat-row.ts';
import {EmptyState} from '../settings/kit/Kit.tsx';
import {t} from '../strings/t.ts';
import {autoSummary, memberColor, previewOf, threadState, viewOf} from './model.ts';
import {Avatar, PostText, stateWord, type TextActions} from './parts.tsx';
import type {SwarmDetail, SwarmMessage, ViewItem, ViewRef, ViewWorkstream} from './types.ts';

const WORK_WORDS: Readonly<Record<string, string>> = {queued: t('Queued'), active: t('Active'), blocked: t('Blocked'), review: t('In review'), done: t('Done'), failed: t('Failed')};
const workWord = (state: string) => WORK_WORDS[state] ?? state;

export function Overview({detail, messages, now, actions}: {detail: SwarmDetail; messages: readonly SwarmMessage[]; now: number; actions: TextActions}) {
  const view = viewOf(detail.view);
  if (!view) return <AutoSummary detail={detail} messages={messages} actions={actions} />;
  const title = view.headline ?? view.goal?.title;
  const progress = view.progress;
  const loose = view.threads.length ? view.workstreams.filter(stream => !view.threads.some(thread => thread.workstreams.some(each => each.id === stream.id))) : view.workstreams;
  const looseAttention = view.threads.length ? view.attention.filter(item => !view.threads.some(thread => thread.attention.some(each => each.id === item.id))) : view.attention;
  return (
    <div className="swarm-overview">
      <section className="swarm-overview__hero">
        {title ? <h2 className="swarm-overview__headline">{title}</h2> : null}
        {view.goal?.line ? <p className="swarm-overview__goal">{view.goal.line}</p> : null}
        {view.phase || progress ? (
          <div className="swarm-overview__phase">
            {view.phase ? <span className="swarm-chip">{view.phase.total ? t('Phase {1} of {2}', view.phase.index, view.phase.total) : null}{view.phase.total ? ' · ' : null}{view.phase.label}</span> : null}
            {progress && progress.total ? <Progress done={progress.done} total={progress.total} /> : null}
          </div>
        ) : null}
        {view.runningSummary ? <PostText text={view.runningSummary} actions={actions} /> : null}
        <p className="swarm-overview__asof">
          {view.updatedAt ? <time dateTime={view.updatedAt} title={new Date(view.updatedAt).toLocaleString()}>{t('Updated {1}', ago(view.updatedAt, now))}</time> : null}
          {view.asOfSeq ? <>{view.updatedAt ? ' · ' : null}<button type="button" className="swarm-ref" onClick={() => actions.onRef?.(view.asOfSeq)}>{t('as of #{1}', view.asOfSeq)}</button></> : null}
        </p>
      </section>
      {looseAttention.length ? (
        <Section icon={<CircleAlert size={14} strokeWidth={1.75} aria-hidden />} title={t('Needs attention')}>
          <ul className="swarm-overview__items">{looseAttention.map(item => <Item key={item.id} item={item} actions={actions} />)}</ul>
        </Section>
      ) : null}
      {view.threads.length ? (
        <Section title={t('Threads')}>
          <div className="swarm-overview__threads">
            {view.threads.map(thread => {
              const state = threadState(thread);
              return (
                <article key={thread.id} className="swarm-thread" data-state={state}>
                  <header className="swarm-thread__head">
                    <h4>{thread.title}</h4>
                    <span className="swarm-work-state" data-state={state}>{workWord(state)}</span>
                  </header>
                  {thread.goal ? <p className="swarm-thread__goal">{thread.goal}</p> : null}
                  {thread.now ? <p className="swarm-thread__now">{thread.now}</p> : null}
                  {thread.attention.length ? <ul className="swarm-overview__items">{thread.attention.map(item => <Item key={item.id} item={item} actions={actions} />)}</ul> : null}
                  {thread.workstreams.length ? <ul className="swarm-streams">{thread.workstreams.map(stream => <Stream key={stream.id} stream={stream} actions={actions} />)}</ul> : null}
                </article>
              );
            })}
          </div>
        </Section>
      ) : null}
      {loose.length ? (
        <Section title={t('Workstreams')}>
          <ul className="swarm-streams swarm-streams--card">{loose.map(stream => <Stream key={stream.id} stream={stream} actions={actions} />)}</ul>
        </Section>
      ) : null}
      {view.milestones.length || view.risks.length ? (
        <div className="swarm-overview__pair">
          {view.milestones.length ? (
            <Section icon={<Flag size={14} strokeWidth={1.75} aria-hidden />} title={t('Milestones')}>
              <ul className="swarm-overview__items">{view.milestones.map(item => <Item key={item.id} item={item} actions={actions} />)}</ul>
            </Section>
          ) : null}
          {view.risks.length ? (
            <Section icon={<TriangleAlert size={14} strokeWidth={1.75} aria-hidden />} title={t('Risks')}>
              <ul className="swarm-overview__items">{view.risks.map(item => <Item key={item.id} item={item} actions={actions} />)}</ul>
            </Section>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function Section({icon, title, children}: {icon?: ReactNode; title: string; children: ReactNode}) {
  return (
    <section className="swarm-overview__section">
      <h3 className="swarm-overview__title">{icon}{title}</h3>
      {children}
    </section>
  );
}

function Progress({done, total}: {done: number; total: number}) {
  const share = Math.min(1, total ? done / total : 0);
  return (
    <span className="swarm-progress">
      <span className="swarm-progress__track" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={Math.min(done, total)} aria-label={t('{1} of {2} done', done, total)}>
        <span className="swarm-progress__fill" style={{inlineSize: `${Math.round(share * 100)}%`}} />
      </span>
      <span className="swarm-progress__words">{t('{1} of {2} done', done, total)}</span>
    </span>
  );
}

function Refs({refs, actions}: {refs: readonly ViewRef[]; actions: TextActions}) {
  if (!refs.length) return null;
  return (
    <span className="swarm-refs">
      {refs.map((ref, index) => ref.seq !== undefined ? (
        <button key={index} type="button" className="swarm-ref" aria-label={t('Go to post {1}', ref.seq)} onClick={() => actions.onRef?.(ref.seq!)}>#{ref.seq}</button>
      ) : ref.member ? (
        <button key={index} type="button" className="swarm-mention" data-project-color={memberColor(ref.member)} onClick={() => actions.onMember?.(ref.member!)}><span>@{ref.member}</span></button>
      ) : null)}
    </span>
  );
}

const ALARMING = new Set(['failure', 'error', 'critical', 'high']);

function Item({item, actions}: {item: ViewItem; actions: TextActions}) {
  const isAlarming = ALARMING.has(item.kind ?? '') || ALARMING.has(item.severity ?? '');
  return (
    <li className="swarm-item">
      {isAlarming ? <CircleAlert className="swarm-item__alert" size={14} strokeWidth={1.75} aria-hidden /> : null}
      <div className="swarm-item__text">
        <span className="swarm-item__title">{item.title}</span>
        {item.line ? <span className="swarm-item__line">{item.line}</span> : null}
      </div>
      <Refs refs={item.refs} actions={actions} />
    </li>
  );
}

function Stream({stream, actions}: {stream: ViewWorkstream; actions: TextActions}) {
  return (
    <li className="swarm-stream" data-state={stream.state}>
      <div className="swarm-stream__head">
        <span className="swarm-stream__title">{stream.title}</span>
        <span className="swarm-work-state" data-state={stream.state}>{workWord(stream.state)}</span>
      </div>
      {stream.note ? <p className="swarm-stream__note">{stream.note}</p> : null}
      <div className="swarm-stream__foot">
        {stream.owners.length ? <span className="swarm-stream__owners">{stream.owners.map(owner => <Avatar key={owner} name={owner} size="sm" label={owner} />)}</span> : null}
        {stream.progress && stream.progress.total ? <Progress done={stream.progress.done} total={stream.progress.total} /> : null}
        <Refs refs={stream.refs} actions={actions} />
      </div>
    </li>
  );
}

/** No narrator yet: the board's own account of who is doing what, what is done and what went wrong. */
function AutoSummary({detail, messages, actions}: {detail: SwarmDetail; messages: readonly SwarmMessage[]; actions: TextActions}) {
  const {activity, done, warnings} = autoSummary(detail.members, messages);
  const post = (message: SwarmMessage) => (
    <li key={message.seq} className="swarm-item">
      <Avatar name={message.agent} size="sm" />
      <div className="swarm-item__text">
        <span className="swarm-item__title" dir="ltr">{message.agent}</span>
        <span className="swarm-item__line">{previewOf(message.text, 180)}</span>
      </div>
      <button type="button" className="swarm-ref" aria-label={t('Go to post {1}', message.seq)} onClick={() => actions.onRef?.(message.seq)}>#{message.seq}</button>
    </li>
  );
  return (
    <div className="swarm-overview">
      <EmptyState icon={<Sparkles size={20} strokeWidth={1.75} aria-hidden />} title={t('No overview yet')} description={t('A narrator writes one as the swarm works. Until then, this is what the board shows.')} />
      {warnings.length ? (
        <Section icon={<TriangleAlert size={14} strokeWidth={1.75} aria-hidden />} title={t('Needs attention')}>
          <ul className="swarm-overview__items">{warnings.map(post)}</ul>
        </Section>
      ) : null}
      {activity.length ? (
        <Section title={t('Who is doing what')}>
          <ul className="swarm-overview__items">
            {activity.map(({member, latest}) => (
              <li key={member.name} className="swarm-item">
                <Avatar name={member.name} state={member.state} size="sm" />
                <div className="swarm-item__text">
                  <span className="swarm-item__title"><span dir="ltr">{member.name}</span> <span className="swarm-item__state">{member.now ?? stateWord(member)}</span></span>
                  {latest ? <span className="swarm-item__line">{previewOf(latest.text, 180)}</span> : null}
                </div>
                {latest ? <button type="button" className="swarm-ref" aria-label={t('Go to post {1}', latest.seq)} onClick={() => actions.onRef?.(latest.seq)}>#{latest.seq}</button> : null}
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      {done.length ? (
        <Section icon={<Flag size={14} strokeWidth={1.75} aria-hidden />} title={t('Done')}>
          <ul className="swarm-overview__items">{done.map(post)}</ul>
        </Section>
      ) : null}
    </div>
  );
}
