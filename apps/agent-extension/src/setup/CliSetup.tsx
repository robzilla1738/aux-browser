import {useEffect, useMemo, useRef, useState} from 'react';
import {codeApi, type CodeApi} from '../chat/code/data.ts';
import type {TerminalHost} from '../chat/code/Terminal.tsx';
import {failureText} from '../chat/session/reach.ts';
import {ProviderLogo} from '../kit/ProviderLogo.tsx';
import {t} from '../strings/t.ts';
import {cliView, isConnected, settle, type CliRow, type CliRun, type CliTask} from './clis.ts';
import type {SetupEnv} from './env.ts';

/** The account's own terminal, which belongs to no chat (vendor/aux-daemon/namespaces/code.mjs). */
const HOME_TERMINAL = '~';
/** How long each wait for the command's end lasts, and so how often the agent is checked while it runs. */
const CHECK_MS = 3_000;

type RunResult = {done: boolean; exitCode: number | null} | null;
type TerminalView = typeof import('../chat/code/Terminal.tsx').TerminalSurface;
/** The terminal's code: loaded once a row is shown (and awaited when it runs its command), so setup's first paint carries
 * none of it and a press still opens the terminal at once. */
const loadTerminal = (): Promise<TerminalView> => import('../chat/code/Terminal.tsx').then(module => module.TerminalSurface);
/** The row's terminal: its slot, the command's run there once started, and whether that has ended. */
type Live = {slot: string; id?: string; hasEnded: boolean};

const closeTerminal = (api: CodeApi, slot: string) => void api.mutate('terminalClose', {slot}).catch(() => {});
/** A command still running when its row goes (setup moved on) finishes first, then its terminal closes. */
async function closeWhenDone(api: CodeApi, slot: string, id: string) {
  for (;;) {
    const result = await api.query<RunResult>('terminalRunResult', {slot, id, wait: 15_000}).catch(() => null);
    if (!result || result.done) return closeTerminal(api, slot);
  }
}

export function CliSetupRow({env, accountId, row, name, onRow}: {env: SetupEnv; accountId: number; row: CliRow; name: string; onRow(row: CliRow): void}) {
  const host = useMemo<TerminalHost>(() => ({
    api: codeApi(env.daemon, accountId, HOME_TERMINAL),
    sessionId: HOME_TERMINAL,
    toast: (kind, text) => env.toaster.show({kind, title: text}),
  }), [env, accountId]);
  const [run, setRun] = useState<CliRun>();
  const [Terminal, setTerminal] = useState<TerminalView>();
  useEffect(() => void loadTerminal().catch(() => undefined), []);
  const [failure, setFailure] = useState<string>();
  const live = useRef<Live>(undefined);
  const latest = useRef({row, onRow});
  latest.current = {row, onRow};
  // A terminal that opens below the fold of the list is brought into view (Chrome's scrollIntoView answers a promise, which
  // an effect must not return).
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => void box.current?.scrollIntoView?.({block: 'nearest'}), [run?.slot]);

  useEffect(() => () => {
    const current = live.current;
    live.current = undefined;
    if (current?.id && !current.hasEnded) void closeWhenDone(host.api, current.slot, current.id);
    else if (current) closeTerminal(host.api, current.slot);
  }, [host]);

  const check = async (): Promise<CliRow | undefined> => {
    try {
      const {row: checked} = (await env.daemon.mutate('models.providerCliCheck', {accountId, providerId: row.providerId})) as {row?: CliRow};
      setFailure(undefined);
      return checked && {...checked, providerId: row.providerId};
    } catch (error) {
      setFailure(failureText(error, t('Aux couldn’t check it')));
      return undefined;
    }
  };
  /** The terminal goes and the row stands as it is: connected, or ready for its next step. */
  const finish = (mine: Live) => {
    live.current = undefined;
    closeTerminal(host.api, mine.slot);
    setRun(undefined);
  };
  // Each step gets a fresh shell, so one that installed something into a new folder on PATH reads it again.
  const start = async (task: CliTask, command: string) => {
    const surface = Terminal ?? (await loadTerminal().catch(() => undefined));
    if (!surface) return setFailure(t('The terminal didn’t start'));
    setTerminal(() => surface);
    if (live.current) closeTerminal(host.api, live.current.slot);
    const mine: Live = {slot: crypto.randomUUID(), hasEnded: false};
    live.current = mine;
    setFailure(undefined);
    setRun({task, command, slot: mine.slot});
    try {
      mine.id = (await host.api.mutate<{id: string}>('terminalRun', {slot: mine.slot, command, cols: 80, rows: 12})).id;
    } catch (error) {
      if (live.current === mine) setRun({task, command, slot: mine.slot, outcome: 'refused', error: failureText(error, t('The terminal didn’t start'))});
      return;
    }
    while (live.current === mine) {
      const result = await host.api.query<RunResult>('terminalRunResult', {slot: mine.slot, id: mine.id, wait: CHECK_MS}).catch(() => null);
      const checked = await check();
      if (live.current !== mine) return;
      // Connected: its terminal closes first, as the row then turns into a choice and goes.
      if (checked && isConnected(checked)) finish(mine);
      if (checked) latest.current.onRow(checked);
      const hasEnded = !result || result.done;
      if (live.current !== mine) return;
      if (!hasEnded) continue;
      mine.hasEnded = true;
      const outcome = settle(task, result?.exitCode, checked ?? latest.current.row);
      // Ended short: its terminal stays, to show why.
      return outcome === 'failed' || outcome === 'missing' ? setRun({task, command, slot: mine.slot, outcome}) : finish(mine);
    }
  };
  const checkAgain = async () => {
    const checked = await check();
    if (!checked) return;
    if (live.current) finish(live.current);
    latest.current.onRow(checked);
  };

  const view = cliView(row, run);
  const next = view.next;
  return (
    <div className="setup-model setup-cli" data-unready>
      <div className="setup-cli__head">
        <ProviderLogo provider={row.providerId} size={28} />
        <span className="setup-model__text">
          {name}
          <small role="status">{failure ?? view.status}</small>
          {view.command ? <code className="setup-cli__command" title={view.command}>{view.command}</code> : null}
        </span>
        {next ? (
          <button
            type="button"
            className="kit-button kit-button--outline kit-button--sm setup-cli__action"
            onClick={() => (next.kind === 'run' ? void start(next.task, next.command) : next.kind === 'open' ? env.open(next.url) : void checkAgain())}
          >
            {next.label}
          </button>
        ) : null}
      </div>
      {run && run.outcome !== 'refused' && Terminal ? (
        <div ref={box} className="setup-cli__terminal">
          <Terminal
            key={run.slot}
            host={host}
            title={t('{1} terminal', name)}
            label={undefined}
            folder={undefined}
            slot={run.slot}
            isVisible
            shells={null}
            addShell={null}
            splitToggle={null}
            onClose={() => {
              live.current = undefined;
              setRun(undefined);
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
