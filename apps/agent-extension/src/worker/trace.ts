// An opt-in trace of the bridge's commands and the debugger events the worker forwards or drops, one console line
// each, for a trial to read. Off unless `chrome.storage.session["aux.worker.trace.v1"]` is true; followed live.
export const TRACE_KEY = 'aux.worker.trace.v1';
/** When a command still running is reported again, in seconds. */
export const STILL_WAITING_S = [5, 15, 30, 60, 110];

export function createTrace(log: (line: string) => void) {
  let isOn = false;
  return {
    get isOn() {
      return isOn;
    },
    set(value: unknown) {
      isOn = value === true;
    },
    line(text: string) {
      if (isOn) log(text);
    },
  };
}
export type Trace = ReturnType<typeof createTrace>;

/** The switch in an address: one of Aux's own pages opened with `aux-worker-trace=1` (on) or `=0` (off), so a trial can
 * turn the trace on without the worker's DevTools. Undefined for any other address. The page itself is untouched. */
export function traceSwitchOf(url: string | undefined, extensionOrigin: string): boolean | undefined {
  if (!url?.startsWith(extensionOrigin)) return undefined;
  const asked = new URL(url).searchParams.get('aux-worker-trace');
  return asked === '1' ? true : asked === '0' ? false : undefined;
}

/** A session or task id, short enough for a log line. */
export const shortId = (id: string | undefined) => (id ? id.slice(0, 8) : '-');
