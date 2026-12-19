import type {WidgetAppearance} from '../../../shared/widgets.ts';

export function clockOptions(appearance: WidgetAppearance = {}) {
  const analog = appearance.clock === 'analog';
  const calendar = appearance.clock === 'calendar';
  const seconds = !calendar && appearance.seconds !== 'off';
  const digitalSeconds = seconds && (!analog || appearance.seconds === 'on');
  return {analog, calendar, seconds, digitalSeconds};
}

/** Always sample wall time. A suspended tab can miss any number of ticks. */
export function watchClock(resolution: number, render: (date: Date) => void) {
  let timer: ReturnType<typeof setTimeout>;
  function sync() {
    clearTimeout(timer);
    if (document.hidden) return;
    const now = Date.now();
    render(new Date(now));
    timer = setTimeout(sync, resolution - now % resolution);
  }
  document.addEventListener('visibilitychange', sync);
  window.addEventListener('pageshow', sync);
  window.addEventListener('focus', sync);
  sync();
  return () => {
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', sync);
    window.removeEventListener('pageshow', sync);
    window.removeEventListener('focus', sync);
  };
}

export function clockFormats(zone: string | undefined, hourCycle: WidgetAppearance['hourCycle'], seconds: boolean) {
  const timeZone = zone?.trim() || undefined;
  return {
    time: new Intl.DateTimeFormat(undefined, {
      timeZone, hourCycle: hourCycle === 'local' ? undefined : hourCycle,
      hour: 'numeric', minute: '2-digit', second: seconds ? '2-digit' : undefined,
    }),
    date: new Intl.DateTimeFormat(undefined, {timeZone, weekday: 'long', month: 'short', day: 'numeric'}),
    dial: new Intl.DateTimeFormat('en-GB', {timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit'}),
  };
}

export function clockAngles(date: Date, dial: Intl.DateTimeFormat, showSeconds: boolean) {
  const pieces = dial.formatToParts(date);
  const part = (field: string) => Number(pieces.find(piece => piece.type === field)?.value);
  const seconds = showSeconds ? part('second') : 0;
  const minutes = part('minute') + seconds / 60;
  return {hours: (part('hour') % 12) * 30 + minutes / 2, minutes: minutes * 6, seconds: seconds * 6};
}
