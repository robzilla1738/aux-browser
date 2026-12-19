import {ChevronDown, CircleAlert, CircleCheck, CircleStop, CircleX, Clock} from 'lucide-react';
import {useEffect, useRef, useState, useSyncExternalStore} from 'react';
import type {Chat} from '../chat/session/store.ts';
import {agentLine, agentsOf, folderOf, isUnderWay, showsLine, statusOf, type AgentStatus, type AuxCodeAgent} from '../chat/view/aux-code.ts';
import {useLiveToolCalls} from '../chat/view/live-activity.ts';
import {Elapsed, ModelBadge} from '../chat/view/SubagentRows.tsx';
import {Spinner} from '../settings/kit/Kit.tsx';
import {t} from '../strings/t.ts';
import {UNDER_WAY_MS, useChatProgress} from './chat-progress.ts';
import type {AppEnv} from './env.ts';

/** The agents this chat started, read when the chat moves on, and every second while any is under way and the page is visible. */
export function useAuxCodeAgents(env: AppEnv, chat: Chat, chatId: string): AuxCodeAgent[] {
  const [agents, setAgents] = useState<AuxCodeAgent[]>([]);
  const progress = useChatProgress(chat);
  const isActive = useRef(false);
  const accountId = Number(env.accountId);
  useEffect(() => {
    if (progress === undefined) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      timer = setTimeout(() => {
        if (document.visibilityState === 'visible') void read();
        else schedule();
      }, UNDER_WAY_MS);
    };
    const read = async () => {
      await env.daemon.query('sessions.listPreviewItems', {accountId, starterId: chatId, pinnedFirst: false, limit: 100}).then(list => {
        if (!current) return;
        const next = agentsOf((list ?? []) as AuxCodeAgent[], chatId);
        isActive.current = isUnderWay(next);
        setAgents(next);
      }, () => {});
      if (current && isActive.current) schedule();
    };
    void read();
    return () => { current = false; clearTimeout(timer); };
  }, [env.daemon, accountId, chatId, progress]);
  return agents;
}

function StatusIcon({status}: {status: AgentStatus}) {
  if (status === 'starting' || status === 'working') return <Spinner />;
  const Icon = {waiting: Clock, 'needs-you': CircleAlert, done: CircleCheck, failed: CircleX, stopped: CircleStop}[status];
  return <Icon className="app-aux-code__status" data-status={status} size={14} strokeWidth={2} aria-hidden />;
}

function AgentRow({env, chat, agent}: {env: AppEnv; chat: Chat; agent: AuxCodeAgent}) {
  const status = statusOf(agent);
  const models = useSyncExternalStore(chat.models.subscribe, chat.models.get);
  const calls = useLiveToolCalls(() => env.daemon.query('sessions.liveToolCalls', {accountId: Number(env.accountId), sessionId: agent.id}), status === 'working');
  const isRunning = status === 'working' || status === 'starting';
  return (
    <button type="button" className="app-aux-code__row" title={agent.cwd} onClick={() => env.openChat(agent.id)}>
      <span className="app-aux-code__icon">
        <StatusIcon status={status} />
      </span>
      <span className="app-aux-code__body">
        <span className="app-aux-code__line">
          <span className="app-aux-code__folder">{folderOf(agent.cwd)}</span>
          <span className="app-aux-code__title">{agent.title || t('Aux Code')}</span>
        </span>
        {showsLine(status) ? (
          <span className="chat-agent-activity" data-running={status === 'working' || undefined}>
            {agentLine(status, agent, calls)}
          </span>
        ) : null}
        <span className="app-aux-code__meta">
          {agent.model ? <ModelBadge model={agent.model} models={models} /> : null}
          {agent.model ? <span aria-hidden>·</span> : null}
          <Elapsed from={Date.parse(agent.latestRun?.startedAt ?? '') || undefined} updatedAt={Date.parse(agent.updatedAt ?? '') || undefined} isRunning={isRunning} />
        </span>
      </span>
    </button>
  );
}

export function AuxCodeTab({env, chat, agents}: {env: AppEnv; chat: Chat; agents: readonly AuxCodeAgent[]}) {
  const [isOpen, setOpen] = useState(true);
  return (
    <div className="app-aux-code">
      <button type="button" className="app-aux-code__header" aria-expanded={isOpen} onClick={() => setOpen(!isOpen)}>
        <span className="app-aux-code__name">{t('Aux Code')}</span>
        <span className="app-aux-code__count">{agents.length}</span>
        <ChevronDown className="app-aux-code__chevron" size={14} strokeWidth={1.75} aria-hidden />
      </button>
      {isOpen ? (
        <div className="app-aux-code__rows">
          {agents.map(agent => (
            <AgentRow key={agent.id} env={env} chat={chat} agent={agent} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
