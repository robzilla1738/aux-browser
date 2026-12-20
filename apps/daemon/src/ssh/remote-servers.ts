// A run of an SSH Project's chat on its host: a dev server its agent starts, or a worktree's setup,
// as a chat on this Mac runs one (code-scripts.mjs): in a process group of its own there that outlives the turn, with its
// output streamed back, until its Stop, the chat's end, or a lost connection ends the group. Its group is written to a file
// on the host named by the run's token, so the ports its processes listen on can be read there.
import {shellQuote as q} from './config.ts';
import {parseRemoteListeners} from './port-forward.ts';
import type {RemoteRun} from './remote-workspace.ts';

const TOKEN = /^[a-f\d]{16,64}$/;
const groupFile = (token: string) => {
  if (!TOKEN.test(token)) throw new Error('A host run’s token is hexadecimal.');
  return `"\${TMPDIR:-/tmp}"/aux-run-${token}.pid`;
};

/** The host script for a run: `argv` in `cwd` (already quoted for the host's shell), its group written to the token's file.
 * The job leads its own group as `commandScript`'s does (setsid on Linux, `set -m` on macOS; the watcher reads the
 * connection's input on fd 3). That input closing (a Stop, the chat's end, a dropped connection) ends the group, and what
 * is left of it five seconds later is killed. A command that backgrounded itself ends its shell at once and lives on in the
 * group, so the run lasts until the group is empty, as a server on this Mac does. Jobs are reaped with the shell's stderr
 * closed off, so its report of one a signal ended ("Terminated") never joins the run's output. */
export function hostRunScript({argv, cwd, path: searchPath, token}: {argv: readonly string[]; cwd: string; path: string; token: string}): string {
  const run = argv.map(q).join(' ');
  return [...searchPath ? [`export PATH=${q(searchPath)}`] : [], 'export FORCE_COLOR=0', `cd ${cwd} || exit 1`, `p=${groupFile(token)}`, 'exec 3<&0',
    `if command -v setsid >/dev/null 2>&1; then setsid ${run} </dev/null 3<&- & else set -m 2>/dev/null; ${run} </dev/null 3<&- & fi`, 'c=$!',
    'printf %s "$c" > "$p"',
    '{ cat <&3; kill -TERM -"$c" 2>/dev/null; sleep 5; kill -KILL -"$c" 2>/dev/null; rm -f -- "$p"; } >/dev/null 2>&1 &', 'w=$!', 'set +m 2>/dev/null',
    'wait "$c" 2>/dev/null; s=$?',
    'while kill -0 -"$c" 2>/dev/null; do sleep 1; done',
    'rm -f -- "$p"', '{ kill "$w"; wait "$w"; } 2>/dev/null', 'exit "$s"'].join('\n');
}

/** The TCP ports a run's processes listen on there (its group's members, by `ss` or `lsof`), lowest first; none once it ended. */
export async function hostRunPorts(run: (script: string) => Promise<RemoteRun>, token: string): Promise<number[]> {
  const script = [`g=$(cat ${groupFile(token)} 2>/dev/null) || exit 0`,
    'ps -A -o pid= -o pgid= 2>/dev/null | while read -r pid pg; do [ "$pg" = "$g" ] && printf "M %s\\n" "$pid"; done',
    'if command -v ss >/dev/null 2>&1; then ss -tlnpH 2>/dev/null; elif command -v lsof >/dev/null 2>&1; then lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null; fi', 'exit 0'].join('\n');
  const lines = (await run(script)).stdout.toString('utf8').split('\n');
  const members = new Set(lines.flatMap(line => (pid => pid ? [Number(pid)] : [])(/^M (\d+)$/.exec(line.trim())?.[1])));
  return parseRemoteListeners(lines.filter(line => !line.startsWith('M ')).join('\n'))
    .filter(listener => listener.pid !== undefined && members.has(listener.pid)).map(listener => listener.port).sort((a, b) => a - b);
}
