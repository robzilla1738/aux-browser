import {lazy, Suspense, useId, useMemo, useState, useSyncExternalStore, type ReactNode} from 'react';
import {ProviderLogo} from '../../../kit/ProviderLogo.tsx';
import {MenuToggle} from '../../../kit/MenuToggle.tsx';
import {useMenuBounds} from '../../../kit/use-menu-bounds.ts';
import {t} from '../../../strings/t.ts';
import type {Chat} from '../../session/store.ts';
import {
  chatContext,
  cliWindows,
  compactNumber,
  compactsAt,
  dotOf,
  fullPercent,
  liveContextTokens,
  recordedCost,
  subscriptionWindows,
  type PlanWindow,
} from '../context-meter.ts';
import {modelOf, providerName} from '../models.ts';

// Preload on hover, but keep one component identity throughout a streaming turn.
const loadInspector = () => import('./ContextInspector.tsx');
const ContextInspector = lazy(async () => ({default: (await loadInspector()).ContextInspector}));

const RADIUS = 6;
const tokenFormat = new Intl.NumberFormat();
const usdFormat = new Intl.NumberFormat(undefined, {style: 'currency', currency: 'USD', currencyDisplay: 'code', minimumFractionDigits: 2, maximumFractionDigits: 6});
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
const WINDOW_NAMES: Readonly<Record<string, () => string>> = {'five-hours': () => t('5 hours'), weekly: () => t('Weekly'), monthly: () => t('Monthly')};

function Row({label, children}: {label: ReactNode; children: ReactNode}) {
  return (
    <span className="context-meter__row">
      <span className="context-meter__label">{label}</span>
      <span className="context-meter__value">{children}</span>
    </span>
  );
}

function WindowRow({window}: {window: PlanWindow}) {
  const dot = dotOf(window);
  return (
    <Row label={WINDOW_NAMES[window.label]?.() ?? window.label}>
      {dot ? <span className="context-meter__dot" data-level={dot} aria-hidden /> : null}
      {t('{1}% left', window.left)}
    </Row>
  );
}

export function ContextMeter({chat}: {chat: Chat}) {
  const tooltipId = useId();
  const inspectorId = useId();
  const anchor = `--ctx-${inspectorId.replaceAll(':', '')}`;
  const [isInspectorOpen, setInspectorOpen] = useState(false);
  const {trigger: triggerRef, popup: inspectorRef, mounted} = useMenuBounds(isInspectorOpen, 304, 520, 'around');

  const messages = useSyncExternalStore(chat.transcript.subscribe, () => chat.transcript.get().stream.messages);
  const session = useSyncExternalStore(chat.session.subscribe, chat.session.get);
  const liveTokens = useSyncExternalStore(
    chat.transcript.subscribe,
    () => liveContextTokens(chat.transcript.get().stream.live, chat.session.get()?.model),
  );
  const models = useSyncExternalStore(chat.models.subscribe, chat.models.get);
  const cli = useSyncExternalStore(chat.cliStatus.subscribe, chat.cliStatus.get);
  const compaction = useSyncExternalStore(chat.compaction.subscribe, chat.compaction.get);
  const usage = useSyncExternalStore(chat.usage.subscribe, chat.usage.get);
  const cost = useMemo(() => recordedCost(messages), [messages]);
  const size = modelOf(models, session?.model)?.contextWindow;
  const current = useMemo(
    () => chatContext(messages, session?.model, session?.contextWindow, cli, size, liveTokens),
    [messages, session?.model, session?.contextWindow, cli, size, liveTokens],
  );

  if (!messages.length || !session) return null;
  const context = current?.context;
  const percent = context ? fullPercent(context.used, context.size) : 0;
  const threshold = context && !current?.isCli ? compactsAt(compaction, session.model, context.size) : undefined;
  const provider = session.model?.provider;
  const limits = cli?.provider === provider ? cliWindows(cli) : [];
  const plan = subscriptionWindows(usage).filter(window => !limits.some(limit => limit.label === window.label));
  const fullness = Math.round(percent);
  const label = context === undefined ? t('Context usage unavailable')
    : current?.isEstimated ? t('Estimated {1}% full', fullness) : t('{1}% Full', fullness);

  const closeInspector = () => {
    const popup = inspectorRef.current;
    if (popup?.matches(':popover-open')) popup.hidePopover();
    else setInspectorOpen(false);
    triggerRef.current?.focus();
  };

  const ring = (
    <svg width={16} height={16} viewBox="0 0 16 16" aria-hidden>
      <circle cx={8} cy={8} r={RADIUS} fill="none" stroke="currentColor" strokeOpacity={0.1} strokeWidth={2} />
      {context ? (
        <circle
          cx={8}
          cy={8}
          r={RADIUS}
          fill="none"
          stroke="currentColor"
          strokeOpacity={0.7}
          strokeWidth={2}
          strokeLinecap="round"
          strokeDasharray={CIRCUMFERENCE}
          strokeDashoffset={CIRCUMFERENCE * (1 - percent / 100)}
          transform="rotate(-90 8 8)"
        />
      ) : null}
    </svg>
  );
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="context-meter"
        aria-label={label}
        aria-expanded={isInspectorOpen}
        aria-haspopup="dialog"
        aria-describedby={isInspectorOpen ? undefined : tooltipId}
        popoverTarget={inspectorId}
        onPointerEnter={loadInspector}
        onFocus={loadInspector}
        style={{anchorName: anchor}}
        {...{interestfor: isInspectorOpen ? undefined : tooltipId}}
      >
        {ring}
      </button>

      <span
        id={tooltipId}
        className="context-meter__tip"
        role="tooltip"
        popover="hint"
        onBeforeToggle={event => {
          if (event.newState === 'open' && (isInspectorOpen || event.currentTarget.closest('.composer')?.querySelector('.kit-menu:popover-open'))) {
            event.preventDefault();
          }
        }}
        data-detailed={!!context || cost.apiEstimated > 0 || cost.apiReported !== undefined || cost.cliEstimated !== undefined || plan.length > 0 || limits.length > 0 || undefined}
      >
        <span className="context-meter__row context-meter__row--first">
          <span className="context-meter__value">{label}</span>
          {context ? <span className="context-meter__label">{t('{1}/{2} tokens', tokenFormat.format(context.used), tokenFormat.format(context.size))}</span> : null}
        </span>
        {context && threshold !== undefined ? <Row label={t('Auto-compacts at')}>{`${compactNumber(threshold)} (${Math.round((threshold / context.size) * 100)}%)`}</Row> : null}
        {cost.apiReported !== undefined ? <Row label={t('Reported API cost')}>{usdFormat.format(cost.apiReported)}</Row> : null}
        {cost.apiEstimated > 0 ? <Row label={t('Estimated API cost')}>{usdFormat.format(cost.apiEstimated)}</Row> : null}
        {cost.cliEstimated !== undefined ? <Row label={t('CLI cost estimate')}>{usdFormat.format(cost.cliEstimated)}</Row> : null}
        {plan.length > 0 && provider ? (
          <>
            <span className="context-meter__provider">
              <ProviderLogo provider={provider} size={12} isPlain />
              {providerName(provider)}
            </span>
            {plan.map(window => <WindowRow key={window.label} window={window} />)}
          </>
        ) : null}
        {limits.length ? (
          <>
            <span className="context-meter__separator" role="separator" />
            {limits.map(window => <WindowRow key={window.label} window={window} />)}
          </>
        ) : null}
      </span>

      <div
        ref={inspectorRef}
        id={inspectorId}
        popover="auto"
        role="dialog"
        aria-label={t('Context window breakdown')}
        className="kit-menu kit-menu--model context-inspector-popover"
        style={{positionAnchor: anchor}}
        onBeforeToggle={event => {
          if (event.target !== event.currentTarget) return;
          if (event.newState === 'open') {
            const hint = document.getElementById(tooltipId);
            if (hint?.matches(':popover-open')) hint.hidePopover();
          }
          setInspectorOpen(event.newState === 'open');
        }}
        onToggle={event => {
          if (event.target !== event.currentTarget || event.newState !== 'closed') return;
          const active = document.activeElement;
          if (!active || active === document.body || event.currentTarget.contains(active)) {
            triggerRef.current?.focus();
          }
        }}
        onKeyDown={event => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closeInspector();
          }
        }}
      >
        {mounted && <>
          <MenuToggle label={label} icon={ring} />
          <div className="kit-menu__body">
            <Suspense fallback={<span role="status">{label}</span>}>
              <ContextInspector chat={chat} onClose={closeInspector} />
            </Suspense>
          </div>
        </>}
      </div>
    </>
  );
}
