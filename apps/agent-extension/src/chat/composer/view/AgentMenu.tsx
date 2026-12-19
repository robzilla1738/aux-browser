import {Bot, Check, TriangleAlert} from 'lucide-react';
import {agentId, agentName, chosenAgent, type AgentFile, type AgentFiles} from '../agents.ts';
import {MenuShortcut, menuShortcutAttrs} from '../../../kit/menu-keys.ts';
import {Menu, useMenuClose} from './Menus.tsx';
import {t} from '../../../strings/t.ts';

export function AgentMenu({files, agents, current, isCompact = false, onChoose}: {files: AgentFiles; agents: readonly AgentFile[]; current: string | null | undefined; isCompact?: boolean; onChoose(id: string | null): void}) {
  const chosen = current ? chosenAgent(files, current) : undefined, missing = current && !chosen ? agentName(current) : undefined;
  if (!agents.length && !current) return null;
  const label = chosen?.name ?? (missing ? t('{1} is missing', missing) : t('Agent'));
  return (
    <Menu label={label} icon={missing ? TriangleAlert : Bot} isCompact={isCompact && !current} width={264} menuClassName="kit-menu--model kit-menu--agent"
      triggerClassName={`kit-button kit-button--ghost kit-button--xs kit-button--pill composer-trigger${missing ? ' composer-trigger--missing' : ''}`}
      title={chosen ? t('Runs as {1}', chosen.name) : missing ? t('{1} is gone, turned off or can’t be read. Choose an agent, or No agent.', missing) : t('Choose an agent')}>
      <AgentRows agents={agents} current={chosen ? agentId(chosen) : null} missing={missing} onChoose={onChoose} />
    </Menu>
  );
}

function AgentRows({agents, current, missing, onChoose}: {agents: readonly AgentFile[]; current: string | null; missing: string | undefined; onChoose(id: string | null): void}) {
  const close = useMenuClose();
  const row = (id: string | null, label: string, hint: string, shortcutKey?: string) => (
    <button key={id ?? ''} type="button" role="radio" aria-checked={!missing && id === current} className="kit-menu__item kit-menu__item--two-line" {...menuShortcutAttrs(shortcutKey)} onClick={() => (onChoose(id), close())}>
      <span className="composer-agent__text">
        {label}
        {hint ? <span className="kit-menu__hint">{hint}</span> : null}
      </span>
      {!missing && id === current ? <Check className="kit-menu__check" size={16} strokeWidth={1.75} aria-hidden /> : null}
      <MenuShortcut shortcutKey={shortcutKey} />
    </button>
  );
  return (
    <>
      {missing ? <p className="composer-agent__missing" role="status">{t('{1} is gone, turned off or can’t be read. Choose an agent, or No agent.', missing)}</p> : null}
      <div role="radiogroup" aria-label={t('Agent')}>
        {row(null, t('No agent'), t('Aux as you set it up'), 'n')}
        {agents.map(agent => row(agentId(agent), agent.name, agent.description))}
      </div>
    </>
  );
}
