import {
  Cloud,
  CloudFog,
  CloudLightning,
  CloudMoon,
  CloudRain,
  CloudSnow,
  CloudSun,
  Moon,
  Pause,
  RefreshCw,
  Sun,
  TriangleAlert,
} from 'lucide-react';
import {useEffect, useMemo, useState, type ReactNode} from 'react';
import {widgetContent, widgetField, widgetUrl, type Widget, type WidgetAction, type WidgetBlock, type WidgetSpec} from '../../../shared/widgets.ts';
import {t} from '../strings/t.ts';
import {calendarMonth} from './calendar.ts';
import {widgetDefaults, widgetStyle} from './appearance.ts';
import {clockFormats, clockOptions, watchClock} from './clock.ts';
import {Custom} from './Custom.tsx';
import type {WidgetStorage} from './storage.ts';
import {Dial} from './Dial.tsx';

type Props = {
  widget: WidgetSpec | Widget;
  storage?: WidgetStorage;
  compact?: boolean;
  expanded?: boolean;
  onOpen?: () => void;
  onAction?: (action: WidgetAction) => void;
};

const format = new Intl.NumberFormat(undefined, {maximumFractionDigits: 6});
const display = (value: unknown): string => {
  if (value == null) return '—';
  if (typeof value === 'number') return format.format(value);
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
};
const item = (value: unknown, key: string) => widgetField(value, key);
function Line({children, trailing}: {children: ReactNode; trailing?: ReactNode}) {
  return (
    <div className="widget-line">
      <span>{children}</span>
      {trailing}
    </div>
  );
}
function monthView(date: Date, zone: string | undefined, compact: boolean) {
  if (compact) return <strong>{date.toLocaleDateString(undefined, {timeZone: zone, weekday: 'short', month: 'short', day: 'numeric'})}</strong>;
  const month = calendarMonth(date, zone);
  return (
    <div className="widget-calendar">
      <b>{month.label}</b>
      <div className="widget-month">
        {month.weekdays.map((name, i) => <small key={i}>{name}</small>)}
        {Array.from({length: month.days}, (_, i) => (
          <span key={i} style={i ? undefined : {gridColumnStart: month.offset + 1}} aria-current={i + 1 === month.day ? 'date' : undefined}>{i + 1}</span>
        ))}
      </div>
    </div>
  );
}

function Clock({widget, compact}: {widget: WidgetSpec; compact: boolean}) {
  const {analog, calendar, seconds, digitalSeconds} = clockOptions(widget.appearance);
  const [date, setDate] = useState(() => new Date());
  useEffect(() => {
    return watchClock(seconds ? 1000 : 60000, setDate);
  }, [seconds]);
  // Re-resolve local time after travel, even if the UTC offset didn't change.
  const requested = widget.source.timezone?.trim();
  const minute = Math.floor(date.getTime() / 60000);
  const zone = useMemo(() => requested || new Intl.DateTimeFormat().resolvedOptions().timeZone, [requested, minute]);
  const cycle = widget.appearance?.hourCycle;
  const formats = useMemo(() => {
    try {
      return clockFormats(zone, cycle, digitalSeconds);
    } catch {
      // Incomplete time zones are expected while typing in the editor.
      return undefined;
    }
  }, [zone, cycle, digitalSeconds]);
  if (!formats) return <small>{t('Check the time zone.')}</small>;
  if (calendar) return monthView(date, zone, compact);
  return (
    <>
      {analog && <Dial date={date} dial={formats.dial} showSeconds={seconds} />}
      <strong className="widget-time" data-seconds={digitalSeconds}>
        <time dateTime={date.toISOString()}>{formats.time.format(date)}</time>
      </strong>
      {!compact && widget.appearance?.date !== 'hide' && <small>{formats.date.format(date)}</small>}
    </>
  );
}

function Sky({code, night}: {code: unknown; night: boolean}) {
  const n = typeof code === 'number' || typeof code === 'string' ? Number(code) : NaN;
  if (!Number.isFinite(n)) return null;
  const Icon =
    n >= 95
      ? CloudLightning
      : n >= 85 || (n >= 71 && n < 80)
        ? CloudSnow
        : n >= 51
          ? CloudRain
          : n >= 45
            ? CloudFog
            : n === 3
              ? Cloud
              : n
                ? night
                  ? CloudMoon
                  : CloudSun
                : night
                  ? Moon
                  : Sun;
  const label =
    n >= 95
      ? t('Thunderstorms')
      : Icon === CloudSnow
        ? t('Snow')
        : Icon === CloudRain
          ? t('Rain')
          : n >= 45
            ? t('Fog')
            : n === 3
              ? t('Overcast')
              : n
                ? t('Partly cloudy')
                : t('Clear');
  return (
    <span className="widget-sky" data-sun={n < 3 && !night}>
      <Icon strokeWidth={1.6} aria-label={label} />
      <span>{label}</span>
    </span>
  );
}

function Plot({series, bars}: {series: unknown; bars: boolean}) {
  if (!Array.isArray(series)) return null;
  const points = series.map((point) => item(point, 'value') ?? point).filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  if (!points.length) return null;

  const min = points.reduce((a, b) => Math.min(a, b)),
    max = points.reduce((a, b) => Math.max(a, b));
  const description = t('Range {1} to {2}', display(min), display(max));
  if (bars) {
    const low = Math.min(0, min);
    const high = Math.max(0, max);
    const span = high - low || 1;
    // One path regardless of series length. Negative values extend below zero.
    const step = 240 / points.length;
    const stroke = Math.min(20, step * 0.66);
    const y = (v: number) => (stroke / 2 + (high - v) / span * (40 - stroke)).toFixed(2);
    const zero = y(0);
    const d = points.map((p, i) => `M${((i + 0.5) * step).toFixed(2)} ${zero}V${y(p)}`).join('');
    return (
      <svg className="widget-plot widget-bars" viewBox="0 0 240 40" preserveAspectRatio="none" role="img" aria-label={description}>
        <path d={d} stroke="currentColor" strokeLinecap="round" strokeWidth={stroke} />
      </svg>
    );
  }
  if (points.length === 1) points.push(points[0]!);
  const line = points.map(
    (p, i) => ((i * 240) / (points.length - 1)).toFixed(2) + ',' + (min === max ? 20 : 38 - (36 * (p - min)) / (max - min)).toFixed(2),
  );
  return (
    <svg
      className="widget-plot"
      viewBox="0 0 240 40"
      preserveAspectRatio="none"
      role="img"
      aria-label={description}
    >
      <polygon points={`0,40 ${line.join(' ')} 240,40`} fill="currentColor" opacity={0.10} />
      <polyline
        points={line.join(' ')}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.8}
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

function Items({data, limit, onAction}: {data: unknown; limit?: number; onAction?: Props['onAction']}) {
  if (!Array.isArray(data)) return <span>{display(data)}</span>;
  if (data.length === 0) return <small>{t('Nothing to show yet')}</small>;
  return (
    <div className="widget-items">
      {data.slice(0, limit).map((entry, index) => {
        const sender = item(entry, 'sender') ?? item(entry, 'from');
        const subject = item(entry, 'subject');
        const heading = sender ?? item(entry, 'label') ?? item(entry, 'title') ?? item(entry, 'name') ?? subject;
        const fallback = entry && typeof entry === 'object'
          ? Object.values(entry).filter(v => typeof v === 'string' || typeof v === 'number').join(' · ')
          : entry;
        const label = display(heading ?? fallback);
        const detail = item(entry, 'value') ?? item(entry, 'time');
        const url = widgetUrl(item(entry, 'url'));
        if (subject != null && sender != null) {
          const snippet = item(entry, 'snippet');
          const content = <>
            <span className="widget-message__head">
              <b>{label}</b>
              {detail != null && <small>{display(detail)}</small>}
            </span>
            <span>{display(subject)}</span>
            {limit === undefined && snippet != null && <small>{display(snippet)}</small>}
          </>;
          return (
            <div key={index} className="widget-message" data-unread={item(entry, 'unread') === true}>
              {url && onAction ? <button type="button" onClick={() => onAction({kind: 'url', target: url, label})}>{content}</button> : content}
            </div>
          );
        }
        return (
          <Line key={index} trailing={heading != null && detail != null && <small>{display(detail)}</small>}>
            {url && onAction ? <button onClick={() => onAction({kind: 'url', target: url, label})}>{label}</button> : label}
          </Line>
        );
      })}
    </div>
  );
}

function Block({block, data, limit, onAction, bars}: {bars: boolean; block: WidgetBlock; data: unknown; limit?: number; onAction?: Props['onAction']}) {
  const value = item(data, block.path);
  const label = block.label && <small>{block.label}</small>;
  switch (block.kind) {
    case 'list':
      return (
        <>
          {label}
          <Items data={value} limit={limit} onAction={onAction} />
        </>
      );
    case 'trend':
      return (
        <>
          {label}
          <Plot series={value} bars={bars} />
        </>
      );
    case 'progress':
      return (
        <>
          {label}
          <progress aria-label={block.label ?? t('Progress')} max={100} value={typeof value === 'number' || typeof value === 'string' ? Number(value) || 0 : 0} />
        </>
      );
    case 'image': {
      const src = widgetUrl(value) ?? (typeof value === 'string' && value.startsWith('data:image/') ? value : undefined);
      return src ? <img className="widget-image" src={src} alt={block.label ?? ''} loading="lazy" referrerPolicy="no-referrer" /> : label;
    }
    case 'table': {
      if (!Array.isArray(value) || !value.length)
        return (
          <>
            {label}
            <small>{t('No rows')}</small>
          </>
        );
      const columns = Object.keys(value[0] ?? {});
      return (
        <table>
          {block.label && <caption>{block.label}</caption>}
          <thead>
            <tr>
              {columns.map((k) => (
                <th key={k}>{k}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {value.slice(0, limit).map((row, i) => (
              <tr key={i}>
                {columns.map((k) => (
                  <td key={k}>{display(row?.[k])}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      );
    }
    case 'value':
      return (
        <>
          {label}
          <strong>
            {display(value)}
            {block.unit}
          </strong>
        </>
      );
    case 'text':
      return (
        <>
          {label}
          <span>
            {display(value)}
            {block.unit}
          </span>
        </>
      );
  }
}

export function WidgetCard({widget, storage, compact = false, expanded = false, onOpen, onAction}: Props) {
  const saved = 'id' in widget ? widget : undefined;
  const {data, summary} = widgetContent(widget);
  const label = display(item(data, 'label') ?? widget.title);
  const detail = item(data, 'detail');
  const series = item(data, 'series') ?? (Array.isArray(data) ? data : undefined);
  const last = Array.isArray(series) ? series.at(-1) : undefined;
  const value = item(data, 'value') ?? item(last, 'value') ?? last ?? data;
  const delta = item(data, 'delta');
  const html = (compact && widget.compactHtml) || widget.html;
  const limit = expanded ? undefined : compact ? 1 : widget.size === 'large' ? 5 : 2;
  const trend = widget.kind === 'trend';
  const bars = widget.appearance?.chart === 'bars';
  const analog = widget.kind === 'clock' && widget.appearance?.clock === 'analog';
  const calendar = widget.kind === 'clock' && widget.appearance?.clock === 'calendar';
  const defaults = widgetDefaults(widget);
  const fill = widget.appearance?.fill;
  const hideTitle = widget.appearance?.hideTitle && !expanded;
  const weather = widget.kind === 'weather';
  const status = saved?.error ? (
    <TriangleAlert size={14} aria-label={saved.error} />
  ) : widget.paused ? (
    <Pause size={13} aria-label={t('Paused')} />
  ) : null;
  const badge = status ?? (!compact && detail != null && !weather ? <small>{display(detail)}</small> : null);
  const custom = widget.kind === 'custom' && html;
  const missing = data == null && !custom && widget.kind !== 'clock';
  const compactValue = compact && !missing && (trend || weather || widget.kind === 'metric');
  const progress = compact && widget.kind === 'blocks' ? widget.blocks?.find(block => block.kind === 'progress') : undefined;
  const action = expanded && onAction ? onAction : undefined;
  const number = (
    <strong>
      {display(value)}
      {widget.unit && <span className="widget-unit">{widget.unit}</span>}
    </strong>
  );
  const change = delta != null && (
    <span className="widget-change" data-down={display(delta).startsWith('-')}>
      {display(delta)}
    </span>
  );
  return (
    <div
      className="widget-card"
      data-kind={widget.kind}
      data-font={widget.font}
      data-density={widget.density}
      data-compact={compact}
      data-expanded={expanded}
      data-analog={analog}
      data-accent={!!widget.accent}
      data-native={defaults.auto}
      data-calendar={calendar}
      data-centered={widget.kind === 'metric' && !compact && !expanded && (widget.appearance?.align ?? defaults.align) === 'center'}
      data-glow={(!fill || fill === 'default' ? defaults.fill : fill) === 'glow'}
      style={widgetStyle(widget, compact)}
    >
      {onOpen && (
        <button
          type="button"
          className="widget-open"
          onClick={onOpen}
          aria-label={t('Open {1}', widget.title)}
          title={saved?.error || widget.title}
        />
      )}
      {!compactValue && !custom && ((!hideTitle && (!expanded || label !== widget.title)) || !!badge) && (
        <Line trailing={badge}>
          <small title={label}>{hideTitle || (expanded && label === widget.title) ? null : label}</small>
        </Line>
      )}
      {custom ? (
        <Custom key={JSON.stringify([storage?.account, saved?.id])} html={custom} data={data} spec={widget}
          storage={saved && storage && {...storage, id: saved.id}} version={saved?.stateVersion} />
      ) : widget.kind === 'clock' ? (
        <Clock widget={widget} compact={compact} />
      ) : missing ? (
        <small>{summary || saved?.error || t('Waiting for data')}</small>
      ) : weather ? (
        <>
          <Line trailing={<Sky code={item(data, 'code')} night={!!item(data, 'night')} />}>{number}</Line>
          <Line trailing={compact ? status : <small>{display(detail)}</small>}>
            <small>{compact ? (hideTitle ? null : label) : item(data, 'night') ? t('Tonight') : t('Today')}</small>
          </Line>
        </>
      ) : widget.kind === 'blocks' ? (
        <>
          {(compact ? widget.blocks?.slice(0, 1) : widget.blocks)?.map((block, i) => (
            <Block bars={bars} key={i} block={compact && !hideTitle ? {...block, label: undefined} : block} data={data} limit={limit} onAction={action} />
          ))}
          {progress && widget.blocks?.[0]?.kind === 'value' && (
            <Block bars={bars} block={{...progress, label: undefined}} data={data} />
          )}
        </>
      ) : widget.kind === 'list' ? (
        <Items data={item(data, 'items') ?? data} limit={limit} onAction={action} />
      ) : widget.kind === 'text' ? (
        <span className="widget-copy">{summary || display(item(data, 'text') ?? data)}</span>
      ) : (
        <>
          <Line trailing={change}>{number}</Line>
          {compact && (trend || status || !hideTitle) ? (
            <Line trailing={status ?? (trend && <Plot series={series} bars={bars} />)}>
              <small>{hideTitle ? null : label}</small>
            </Line>
          ) : (
            trend && <Plot series={series} bars={bars} />
          )}
        </>
      )}
      {expanded && (
        <>
          {summary && widget.kind !== 'text' && !missing && <span className="widget-copy">{summary}</span>}
          {trend && series && Array.isArray(series) ? (
            <details>
              <summary>{t('All values')}</summary>
              {series.length > 0 && series.every(value => typeof value === 'number') ? (
                <ol className="widget-values">
                  {series.map((value, index) => <li key={index}>{display(value)}{widget.unit}</li>)}
                </ol>
              ) : <Items data={series} />}
            </details>
          ) : null}
          {action && (
            <div className="widget-actions">
              {widget.actions?.map((a, i) => (
                <button className="kit-button kit-button--sm" type="button" key={i} onClick={() => action(a)}>
                  {a.kind === 'refresh' && <RefreshCw size={14} />} {a.label}
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
