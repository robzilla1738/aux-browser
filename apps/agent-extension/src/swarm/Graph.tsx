// The board's Graph (the pane's mention graph): who mentions whom, the coordinator at the centre, each arrow as thick as
// its share of the most mentions. Hovering or focusing a member keeps its own arrows and dims the rest.
import {ArrowRight, Share2} from 'lucide-react';
import {useMemo, useState} from 'react';
import {EmptyState, Switch} from '../settings/kit/Kit.tsx';
import {t} from '../strings/t.ts';
import {graphLayout, memberColor} from './model.ts';
import {Avatar, Character, STATE_WORDS} from './parts.tsx';
import type {SwarmDetail} from './types.ts';

const WIDTH = 720;
const HEIGHT = 520;

export function Graph({detail, onMember}: {detail: SwarmDetail; onMember(name: string): void}) {
  const [hidesQuiet, setHidesQuiet] = useState(false);
  const [showsKilled, setShowsKilled] = useState(false);
  const [lit, setLit] = useState<string>();
  const layout = useMemo(() => graphLayout(detail.members, detail.graph.edges, {width: WIDTH, height: HEIGHT, hidesQuiet, showsKilled}), [detail.members, detail.graph.edges, hidesQuiet, showsKilled]);
  const touches = (line: {from: string; to: string}) => !lit || line.from === lit || line.to === lit;
  const hasKilled = detail.members.some(member => member.state === 'killed');
  const byCount = layout.lines.toSorted((a, b) => b.count - a.count);
  const member = (name: string) => (
    <button type="button" className="swarm-graph__member" onClick={() => onMember(name)} title={t('View posts for {1}', name)}>
      <Avatar name={name} size="sm" />
      <span dir="ltr">{name}</span>
    </button>
  );
  return (
    <div className="swarm-graph">
      <div className="swarm-graph__options">
        <label className="swarm-graph__option"><Switch label={t('Hide members with no mentions')} isOn={hidesQuiet} onChange={setHidesQuiet} /><span aria-hidden>{t('Hide members with no mentions')}</span></label>
        {hasKilled ? <label className="swarm-graph__option"><Switch label={t('Show killed members')} isOn={showsKilled} onChange={setShowsKilled} /><span aria-hidden>{t('Show killed members')}</span></label> : null}
      </div>
      {layout.lines.length === 0 ? (
        <EmptyState icon={<Share2 size={20} strokeWidth={1.75} aria-hidden />} title={t('No mentions yet')} description={t('When a member mentions a teammate, their exchanges appear here.')} />
      ) : (
        <>
          <div className="swarm-graph__pairs">
            <div className="swarm-graph__head">
              <span>{t('From')}</span><span /><span>{t('To')}</span><span>{t('Mentions')}</span>
            </div>
            {byCount.map(({key, from, to, count}) => (
              <div className="swarm-graph__pair" key={key}>
                {member(from)}
                <ArrowRight className="swarm-graph__arrow" size={14} aria-hidden />
                {member(to)}
                <span className="swarm-graph__total">{count}</span>
              </div>
            ))}
          </div>
          {!hidesQuiet && layout.nodes.some(node => !node.sent && !node.received) ? (
            <div className="swarm-graph__quiet">
              <span>{t('No mentions')}</span>
              {layout.nodes.filter(node => !node.sent && !node.received).map(node => <div key={node.name}>{member(node.name)}</div>)}
            </div>
          ) : null}
          <details className="swarm-graph__figure">
            <summary>{t('Network diagram')}</summary>
            <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} role="group" aria-label={t('Who mentions whom')} data-lit={lit ? '' : undefined}>
              <defs>
                <marker id="swarm-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
                  <path d="M0,0 L10,5 L0,10 z" fill="context-stroke" />
                </marker>
              </defs>
              <g className="swarm-graph__lines">
                {layout.lines.map(line => (
                  <g key={line.key} className="swarm-graph__line" data-on={touches(line) || undefined} data-project-color={memberColor(line.from)}>
                    <path d={line.d} strokeWidth={line.width} markerEnd="url(#swarm-arrow)">
                      <title>{t('{1} mentioned {2} {3} times', line.from, line.to, line.count)}</title>
                    </path>
                    {lit && touches(line) ? <text x={line.label.x} y={line.label.y} className="swarm-graph__count">{line.count}</text> : null}
                  </g>
                ))}
              </g>
              <g className="swarm-graph__nodes">
                {layout.nodes.map(node => {
                  const isOn = !lit || node.name === lit || layout.lines.some(line => (line.from === lit && line.to === node.name) || (line.to === lit && line.from === node.name));
                  const label = t('{1}, {2}: sent {3}, received {4}', node.name, STATE_WORDS[node.state], node.sent, node.received);
                  return (
                    <g key={node.name} className="swarm-graph__node" data-on={isOn || undefined} data-state={node.state} data-role={node.role} data-project-color={memberColor(node.name)}
                      transform={`translate(${node.x} ${node.y})`} tabIndex={0} role="button" aria-label={label}
                      onPointerEnter={() => setLit(node.name)} onPointerLeave={() => setLit(undefined)} onFocus={() => setLit(node.name)} onBlur={() => setLit(undefined)}
                      onClick={() => onMember(node.name)} onKeyDown={event => (event.key === 'Enter' || event.key === ' ') && (event.preventDefault(), onMember(node.name))}>
                      <circle r={node.r} className="swarm-graph__disc" />
                      <g transform={`scale(${node.r / 12}) translate(-8 -8)`}><Character name={node.name} /></g>
                      <circle r={4} cx={node.r * 0.72} cy={node.r * 0.72} className="swarm-graph__state" data-state={node.state} />
                      <text className="swarm-graph__name" y={node.r + 16}>{node.name}</text>
                    </g>
                  );
                })}
              </g>
            </svg>
            <p className="swarm-graph__caption">{t('Arrows point from who wrote to who was mentioned. Press a member to see their posts.')}</p>
          </details>
        </>
      )}
    </div>
  );
}
