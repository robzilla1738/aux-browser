// The swarm's small parts, shared by the board, the strip over a member's composer and the side panel's Swarm tab:
// a member's avatar and state, a role badge, the swarm's status, and a post's text with its mentions.
import './swarm-parts.css';
import {Bird, Bot, Cat, Check, Dog, Fish, Rabbit, Squirrel, Turtle, User} from 'lucide-react';
import type {ReactNode} from 'react';
import {t} from '../strings/t.ts';
import {blocksOf, inlineOf, memberCharacter, memberColor, PERSON, type Inline, type Tag} from './model.ts';
import type {MemberState, SwarmMember, SwarmMessage, SwarmRole, SwarmStatus} from './types.ts';

export const STATE_WORDS: Readonly<Record<MemberState, string>> = {working: t('Working'), waiting: t('Waiting'), stopped: t('Stopped'), killed: t('Killed')};
export const STATUS_WORDS: Readonly<Record<SwarmStatus, string>> = {working: t('Working'), waiting: t('Waiting'), stopped: t('Stopped'), done: t('Done')};
const TAG_WORDS: Readonly<Record<Tag, string>> = {done: t('Done'), stall: t('Stalled'), quota: t('Out of quota'), blocked: t('Blocked'), error: t('Error'), failed: t('Failed'), 'needs-you': t('Needs you')};
const TAG_TONES: Readonly<Record<Tag, string>> = {done: 'done', stall: 'warning', quota: 'warning', blocked: 'warning', error: 'error', failed: 'error', 'needs-you': 'attention'};
/** Who a post is from, as the person reads it: the swarm's own lines are Aux's, an old board's person posts theirs. */
export const authorOf = (message: Pick<SwarmMessage, 'agent' | 'kind'>): string =>
  message.kind === 'system' ? 'Aux' : message.agent === PERSON || message.kind === 'user' ? t('You') : message.agent;

/** A member's state in a word; a member parked on its quota says so. */
export const stateWord = (member: Pick<SwarmMember, 'state' | 'quotaPaused'>): string =>
  member.quotaPaused && member.state === 'waiting' ? t('Out of quota') : STATE_WORDS[member.state];

export const ROLE_WORDS: Readonly<Record<SwarmRole, string>> = {coordinator: t('Coordinator'), worker: t('Worker'), narrator: t('Narrator'), monitor: t('Monitor')};

const characters = [Bird, Cat, Dog, Fish, Rabbit, Squirrel, Turtle];

export function Character({name}: {name: string}) {
  const Icon = name === PERSON ? User : name === 'coordinator' ? Bot : characters[memberCharacter(name) % characters.length]!;
  return <Icon className="swarm-character" size={16} strokeWidth={1.8} aria-hidden />;
}

/** A member's character on their colour, and their state's dot at its corner when given. */
export function Avatar({name, state, size = 'md', label}: {name: string; state?: MemberState | undefined; size?: 'sm' | 'md' | 'lg'; label?: string}) {
  return (
    <span className="swarm-avatar" data-size={size} data-project-color={memberColor(name)} data-state={state} {...(label ? {role: 'img', 'aria-label': label, title: label} : {'aria-hidden': true})}>
      <Character name={name} />
      {state ? <StateDot state={state} /> : null}
    </span>
  );
}

/** A state as a dot: working pulses, waiting is calm, stopped is amber and killed is an empty ring. */
export function StateDot({state, label}: {state: MemberState | SwarmStatus; label?: string}) {
  return <span className="swarm-dot" data-state={state} {...(label ? {role: 'img', 'aria-label': label} : {'aria-hidden': true})} />;
}

/** The roles other than worker, named beside a member. */
export function RoleBadge({role}: {role: SwarmRole}) {
  return role === 'worker' ? null : <span className="swarm-role" data-role={role}>{ROLE_WORDS[role]}</span>;
}

/** The swarm's status as a pill with its dot. */
export function StatusPill({status}: {status: SwarmStatus}) {
  return (
    <span className="swarm-status" data-status={status}>
      {status === 'done' ? <Check size={12} strokeWidth={2.25} aria-hidden /> : <StateDot state={status} />}
      {STATUS_WORDS[status]}
    </span>
  );
}

export type TextActions = {
  isMember(name: string): boolean;
  /** A `#12` reference was pressed. */
  onRef?(seq: number): void;
  /** An `@name` was pressed. */
  onMember?(name: string): void;
  /** A link was pressed; without it a link opens in a new tab. */
  onLink?(url: string): void;
};

/** One line of a post: its markers, code, links, mentions and `#refs` drawn, without paragraphs. */
export function Runs({text, actions}: {text: string; actions: TextActions}) {
  return inlineOf(text, actions.isMember).map((run, index) => <Run key={index} run={run} actions={actions} />);
}

function Run({run, actions}: {run: Inline; actions: TextActions}): ReactNode {
  switch (run.kind) {
    case 'text':
      return run.text;
    case 'tag':
      return <span className="swarm-tag" data-tone={TAG_TONES[run.tag]}>{TAG_WORDS[run.tag]}</span>;
    case 'code':
      return <code className="swarm-text__code">{run.text}</code>;
    case 'bold':
      return <strong>{run.text}</strong>;
    case 'link':
      return (
        <a className="swarm-text__link" href={run.url} target="_blank" rel="noreferrer noopener" dir="ltr" onClick={actions.onLink ? event => (event.preventDefault(), actions.onLink!(run.url)) : undefined}>
          {run.url}
        </a>
      );
    case 'all':
      return <span className="swarm-mention" data-kind="all">@all</span>;
    case 'channel':
      return <span className="swarm-mention" data-kind="channel">@#{run.name}</span>;
    case 'mention':
      return actions.onMember ? (
        <button type="button" className="swarm-mention" data-project-color={memberColor(run.name)} onClick={() => actions.onMember!(run.name)}><span>@{run.name}</span></button>
      ) : (
        <span className="swarm-mention" data-project-color={memberColor(run.name)}><span>@{run.name}</span></span>
      );
    case 'ref':
      return actions.onRef ? (
        <button type="button" className="swarm-ref" aria-label={t('Go to post {1}', run.seq)} onClick={() => actions.onRef!(run.seq)}>#{run.seq}</button>
      ) : (
        <span className="swarm-ref">#{run.seq}</span>
      );
  }
}

/** A post's text: paragraphs, lists, quotes, headings, tables and code as the board writes them, its mentions drawn in
 * their members' colours and its `#12` references pressable. */
export function PostText({text, actions}: {text: string; actions: TextActions}) {
  return (
    <div className="swarm-text" dir="auto">
      {blocksOf(text).map((block, index) => {
        switch (block.kind) {
          case 'paragraph':
            return <p key={index}><Runs text={block.text} actions={actions} /></p>;
          case 'heading':
            return <p key={index} className="swarm-text__heading"><Runs text={block.text} actions={actions} /></p>;
          case 'quote':
            return <blockquote key={index}><Runs text={block.text} actions={actions} /></blockquote>;
          case 'code':
            return <pre key={index} className="swarm-text__pre" dir="ltr"><code>{block.text}</code></pre>;
          case 'list': {
            const List = block.ordered ? 'ol' : 'ul';
            return <List key={index}>{block.items.map((item, at) => <li key={at}><Runs text={item} actions={actions} /></li>)}</List>;
          }
          case 'table':
            return (
              <div key={index} className="swarm-text__table">
                <table>
                  <thead><tr>{block.header.map((cell, at) => <th key={at}><Runs text={cell} actions={actions} /></th>)}</tr></thead>
                  <tbody>{block.rows.map((row, at) => <tr key={at}>{row.map((cell, column) => <td key={column}><Runs text={cell} actions={actions} /></td>)}</tr>)}</tbody>
                </table>
              </div>
            );
        }
      })}
    </div>
  );
}

/** A row of avatars, overlapping, with a count for the rest. */
export function AvatarStack({members, most = 6}: {members: readonly {name: string; state: MemberState}[]; most?: number}) {
  const shown = members.slice(0, most);
  return (
    <span className="swarm-stack">
      {shown.map(member => <Avatar key={member.name} name={member.name} state={member.state} size="sm" label={`${member.name} · ${stateWord(member)}`} />)}
      {members.length > shown.length ? <span className="swarm-stack__more">+{members.length - shown.length}</span> : null}
    </span>
  );
}
