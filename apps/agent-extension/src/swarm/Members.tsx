// The board's Members (the pane's Members): a card for each member with its state, model, channels, workspace and the
// narrator's line for it, and what the person can do to it: open its chat, wake it, switch its model or kill it.
import {AlarmClock, MessageSquare, Trash2} from 'lucide-react';
import {useMemo, useState} from 'react';
import {ago} from '../app/chat-row.ts';
import {providerLabel, type AvailableModel} from '../chat/composer/models.ts';
import {ProviderLogo} from '../kit/ProviderLogo.tsx';
import {Select} from '../settings/kit/Kit.tsx';
import {t} from '../strings/t.ts';
import {PERSON, previewOf} from './model.ts';
import {Avatar, RoleBadge, stateWord} from './parts.tsx';
import type {SwarmDetail, SwarmMember, SwarmMessage} from './types.ts';

const ROLE_ORDER = {coordinator: 0, worker: 1, narrator: 2, monitor: 3} as const;
const WORKSPACE_WORDS = {inherit: t('Shared folder'), share: t('Own worktree'), branch: t('Own branch')} as const;
/** A member's branch or worktree, on one line; cut short in a narrow column, so it carries its whole name. */
const WorkspaceChip = ({name}: {name: string}) => <code dir="ltr" title={name}>{name}</code>;
export const modelKey = (provider: string, modelId: string) => `${provider}\n${modelId}`;
/** The models a member can run on, each named with its provider where two providers share the name. */
export function modelOptions(models: readonly AvailableModel[] | undefined): {value: string; label: string}[] {
  const all = models ?? [];
  const isShared = (name: string) => all.filter(model => model.name === name).length > 1;
  return all.map(model => ({value: modelKey(model.provider, model.id), label: isShared(model.name) ? `${model.name} · ${providerLabel(models, model.provider)}` : model.name}));
}

export type MemberActions = {
  onOpenChat(sessionId: string): void;
  onWake(name: string): void;
  /** Settles once the member's chat runs on the model and the board shows it, or the switch was refused. */
  onSetModel(name: string, provider: string, modelId: string): Promise<void>;
  onKill(name: string): void;
  onRef(seq: number): void;
};

export function Members({detail, messages, models, now, actions}: {detail: SwarmDetail; messages: readonly SwarmMessage[]; models: readonly AvailableModel[] | undefined; now: number; actions: MemberActions}) {
  const bySeq = useMemo(() => new Map(messages.map(message => [message.seq, message])), [messages]);
  const members = useMemo(() => [...detail.members].sort((a, b) => Number(a.state === 'killed') - Number(b.state === 'killed') || ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || a.createdAt.localeCompare(b.createdAt)), [detail.members]);
  const view = detail.view as {now?: Record<string, unknown>} | null;
  return (
    <ul className="swarm-members" aria-label={t('Members')}>
      {members.map(member => (
        <MemberCard key={member.name} member={member} doing={member.now ?? (typeof view?.now?.[member.name] === 'string' ? view.now[member.name] as string : undefined)} lastPost={member.lastPostSeq === null ? undefined : bySeq.get(member.lastPostSeq)} head={detail.swarm.head} models={models} now={now} actions={actions} />
      ))}
    </ul>
  );
}

function MemberCard({member, doing, lastPost, head, models, now, actions}: {member: SwarmMember; doing: string | undefined; lastPost: SwarmMessage | undefined; head: number; models: readonly AvailableModel[] | undefined; now: number; actions: MemberActions}) {
  const isKilled = member.state === 'killed';
  const isCoordinator = member.role === 'coordinator';
  const options = useMemo(() => {
    const list = modelOptions(models);
    if (member.model && !list.some(option => option.value === modelKey(member.model!.provider, member.model!.modelId))) list.unshift({value: modelKey(member.model.provider, member.model.modelId), label: member.model.modelId});
    return list;
  }, [models, member.model]);
  const modelName = member.model ? (models?.find(model => model.provider === member.model!.provider && model.id === member.model!.modelId)?.name ?? member.model.modelId) : undefined;
  const since = member.state === 'waiting' && member.waitSince ? member.waitSince : isKilled && member.killedAt ? member.killedAt : undefined;
  const behind = Math.max(0, head - member.lastReadSeq);
  // The model asked for shows at once, with a spinner, while the member's chat loads again on it.
  const [pendingModel, setPendingModel] = useState<string>();
  const current = member.model ? modelKey(member.model.provider, member.model.modelId) : undefined;
  return (
    <li className="swarm-member" data-state={member.state} data-role={member.role}>
      <header className="swarm-member__head">
        <Avatar name={member.name} state={member.state} size="lg" label={stateWord(member)} />
        <div className="swarm-member__who">
          <div className="swarm-member__name-row">
            <h3 className="swarm-member__name" dir="ltr">{member.name}</h3>
            <RoleBadge role={member.role} />
          </div>
          <p className="swarm-member__state">
            {stateWord(member)}
            {since ? <> · <time dateTime={since} title={new Date(since).toLocaleString()}>{ago(since, now)}</time></> : null}
            {member.wakeMode === 'anything' && !isKilled ? <> · {t('Wakes on any post')}</> : null}
          </p>
        </div>
        {isKilled || isCoordinator ? null : (
          <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm swarm-member__kill" aria-label={t('Kill {1}', member.name)} title={t('Kill {1}', member.name)} onClick={() => actions.onKill(member.name)}>
            <Trash2 size={14} strokeWidth={1.75} aria-hidden />
          </button>
        )}
      </header>
      {doing ? <p className="swarm-member__now">{doing}</p> : null}
      <dl className="swarm-member__facts">
        <div>
          <dt>{t('Model')}</dt>
          <dd>{member.model ? <><ProviderLogo provider={member.model.provider} size={14} /><span>{modelName}</span></> : <span>{t('Default')}</span>}</dd>
        </div>
        <div>
          <dt>{t('Channels')}</dt>
          <dd className="swarm-member__channels">{['main', ...member.channels.filter(each => each !== 'main')].map(each => <span key={each} className="swarm-chip" dir="ltr">#{each}</span>)}</dd>
        </div>
        <div>
          <dt>{t('Workspace')}</dt>
          <dd title={member.workspace.path}><span>{WORKSPACE_WORDS[member.workspace.mode]}</span>{member.workspace.mode !== 'inherit' && (member.workspace.branch || member.workspace.path) ? <WorkspaceChip name={member.workspace.branch ?? member.workspace.path.split('/').at(-1)!} /> : null}</dd>
        </div>
        <div>
          <dt>{t('Read to')}</dt>
          <dd><span dir="ltr">#{member.lastReadSeq}</span>{behind && !isKilled ? <span className="swarm-member__behind">{t('{1} behind', behind)}</span> : null}</dd>
        </div>
        {member.addedBy && member.addedBy !== PERSON ? (
          <div>
            <dt>{t('Added by')}</dt>
            <dd dir="ltr">{member.addedBy}</dd>
          </div>
        ) : null}
      </dl>
      {lastPost ? (
        <button type="button" className="swarm-member__last" onClick={() => actions.onRef(lastPost.seq)}>
          <span className="swarm-member__last-seq" dir="ltr">#{lastPost.seq}</span>
          <span className="swarm-member__last-text">{previewOf(lastPost.text, 160)}</span>
        </button>
      ) : null}
      <footer className="swarm-member__actions">
        <button type="button" className="kit-button kit-button--secondary kit-button--sm" onClick={() => actions.onOpenChat(member.sessionId)}>
          <MessageSquare size={14} strokeWidth={1.75} aria-hidden />
          {t('Open chat')}
        </button>
        {isKilled ? null : (
          <>
            <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={member.state === 'working'} onClick={() => actions.onWake(member.name)}>
              <AlarmClock size={14} strokeWidth={1.75} aria-hidden />
              {t('Wake')}
            </button>
            {options.length ? (
              <span className="swarm-member__model">
                <Select
                  label={t('Switch model')}
                  isSmall
                  value={pendingModel ?? current}
                  placeholder={t('Switch model')}
                  options={options}
                  isDisabled={pendingModel !== undefined}
                  onChange={value => {
                    const [provider = '', modelId = ''] = value.split('\n');
                    if (!provider || !modelId || value === current) return;
                    setPendingModel(value);
                    void actions.onSetModel(member.name, provider, modelId).finally(() => setPendingModel(undefined));
                  }}
                />
                {pendingModel ? <span className="kit-spinner" role="status" aria-label={t('Switching model…')} /> : null}
              </span>
            ) : null}
          </>
        )}
      </footer>
    </li>
  );
}
