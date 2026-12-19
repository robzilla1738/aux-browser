import {clockAngles} from './clock.ts';

export function Dial({date, dial, showSeconds}: {date: Date; dial: Intl.DateTimeFormat; showSeconds: boolean}) {
  const {hours, minutes, seconds} = clockAngles(date, dial, showSeconds);
  return (
    <svg viewBox="-50 -50 100 100" aria-hidden="true" className="widget-dial" stroke="currentColor" strokeLinecap="round">
      {Array.from({length: 12}, (_, index) => (
        <path d="M0 -47v7" strokeWidth={2.4} opacity={index % 3 ? 0.38 : 0.75} transform={`rotate(${index * 30})`} key={index} />
      ))}
      <path d="M0 3V-25" transform={`rotate(${hours})`} strokeWidth={4} />
      <path d="M0 4V-37" transform={`rotate(${minutes})`} strokeWidth={2.6} />
      {showSeconds && <path className="widget-second-hand" d="M0 8V-41" strokeWidth={1.45} opacity={0.8} transform={`rotate(${seconds})`} />}
      <circle r="2.9" fill="currentColor" />
      <circle r="1.5" fill="#241524" stroke="none" />
    </svg>
  );
}
