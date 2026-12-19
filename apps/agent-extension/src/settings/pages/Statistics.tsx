import {useLoaded, type Env} from '../env.ts';
import {Spinner} from '../kit/Kit.tsx';
import {PageFailed} from '../shell/Shell.tsx';
import {LEGEND_OPACITIES, statistics, type Statistics as Counted} from './statistics.ts';
import {t} from '../../strings/t.ts';
import './statistics.css';

// The reader's short weekday names, Sunday first: 15 November 2026 is a Sunday.
const WEEKDAYS = Array.from({length: 7}, (_, day) => new Date(2026, 10, 15 + day).toLocaleDateString(undefined, {weekday: 'short'}));

export function Statistics({env}: {env: Env}) {
  // Read fresh every time the page opens: every top-level chat, archived ones too.
  const read = useLoaded<Counted>(async () => {
    const chats = (await env.daemon.query('sessions.list', {accountId: (await env.daemon.binding()).accountId, archived: 'include', parent: 'root'})) as {createdAt: string | number}[];
    return statistics(chats.map(chat => chat.createdAt), new Date());
  }, [env]);
  const counted = read.value;
  return (
    <>
      <header className="settings-title" style={{marginBottom: 24}}>
        <h1>{t('Statistics')}</h1>
      </header>
      {read.failure !== undefined ? (
        <PageFailed failure={read.failure} onRetry={read.retry} />
      ) : !counted ? (
        <div className="settings-stats__loading">
          <Spinner />
        </div>
      ) : (
        <div className="settings-stats">
          { }
          <section className="settings-section">
            <dl className="settings-stats__tiles">
              {[
                [t('Total Sessions'), counted.total],
                [t('Last Active'), counted.lastActive],
                [t('Avg Sessions / Week'), counted.average],
              ].map(([label, value]) => (
                <div key={label} className="settings-stats__tile">
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </section>
          <section className="settings-section">
            <div className="settings-heatmap">
              <h3>{t('Activity Heatmap')}</h3>
              <div className="settings-heatmap__body">
                <ol className="settings-heatmap__weekdays" aria-hidden>
                  {WEEKDAYS.map((day, index) => (
                    <li key={day} style={{visibility: index % 2 ? 'visible' : 'hidden'}}>
                      {day}
                    </li>
                  ))}
                </ol>
                <div className="settings-heatmap__scroll">
                  <div className="settings-heatmap__months" aria-hidden>
                    {counted.months.map(month => (
                      <span key={`${month.week}/${month.label}`} style={{insetInlineStart: month.week * 13}}>
                        {month.label}
                      </span>
                    ))}
                  </div>
                  <div className="settings-heatmap__grid" role="img" aria-label={t('Chats started each day over the last thirteen weeks: {1} in all', counted.total)}>
                    {counted.weeks.map((week, index) => (
                      <div key={index}>
                        {week.map(day => (
                          <span key={day.date} className="settings-heatmap__day" style={{opacity: day.opacity}} title={t('{1} sessions on {2}', day.count, day.date)} />
                        ))}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
              <p className="settings-heatmap__legend">
                {t('Less')}
                <span>
                  {LEGEND_OPACITIES.map(opacity => (
                    <span key={opacity} className="settings-heatmap__day" style={{opacity}} />
                  ))}
                </span>
                {t('More')}
              </p>
            </div>
          </section>
        </div>
      )}
    </>
  );
}
