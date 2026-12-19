import {Type} from 'typebox';
import {DEV_SERVER_TOOL, DEV_SERVER_TOOL_NAME} from '../prompts/code.ts';
import {text, type Tool} from './common.ts';

export type DevServerAction = 'start' | 'stop' | 'restart' | 'logs' | 'status';

/** Input accepted by the `dev_server` tool (defaults to `action: 'start'` when omitted). */
export type DevServerInput = {
  action?: DevServerAction | undefined;
  command?: string | undefined;
  id?: string | undefined;
  tail?: number | undefined;
};

/** A dev-server request sent to the code namespace (`sandboxed` runs local servers unconfined). */
export type DevServerStart = DevServerInput & {
  command?: string | undefined;
  sandboxed(file: string, args: string[]): {file: string; args: string[]; unconfined?: boolean};
};

export interface DevServerSummary {
  id: string;
  command: string;
  running: boolean;
  exitCode: number | null;
  ports: number[];
  localPorts?: number[] | undefined;
  startedAt?: number | undefined;
  cwd?: string | undefined;
  host?: string | undefined;
  outputLength?: number | undefined;
}

/** What the code namespace answers for `devServer`. A server on an SSH Project's host (`host`) has `ports` there,
 * where the agent's own commands reach it, and `localPorts` on this Mac, where the person's browser does. */
export type DevServerAnswer = {
  id?: string | undefined;
  action?: DevServerAction | undefined;
  existing: boolean;
  running: boolean;
  stopped?: boolean | undefined;
  exitCode: number | null;
  ports: number[];
  cwd: string;
  output: string;
  host?: string | undefined;
  localPorts?: number[] | undefined;
  command?: string | undefined;
  servers?: DevServerSummary[] | undefined;
};

const formatAddresses = (ports: number[], host?: string, localPorts?: number[]) => {
  const addresses = ports.map(port => `http://localhost:${port}`).join(', ');
  const here = host && localPorts?.length ? ` (Mac: ${localPorts.map(port => `http://localhost:${port}`).join(', ')})` : '';
  return addresses ? `${addresses}${host ? ` on ${host}` : ''}${here}` : 'no listening port yet';
};

/** The result the agent reads: status/logs/stop/restart/start summary, plus the tail of output. */
export function devServerText(command: string, answer: DevServerAnswer): string {
  const action = answer.action ?? 'start';
  const effectiveCommand = answer.command || command;
  const place = answer.host ? `${answer.cwd} on ${answer.host}` : answer.cwd;

  if (action === 'status') {
    const list = answer.servers ?? [];
    if (!list.length) return `No dev servers are currently running in ${place}.`;
    const lines = list.map(server => `- [${server.id}] \`${server.command}\` — ${server.running ? 'running' : `exited (${server.exitCode ?? 'unknown'})`}, ${formatAddresses(server.ports, server.host, server.localPorts)}`);
    return `Dev servers (${list.length}) in ${place}:\n${lines.join('\n')}`;
  }

  if (action === 'logs') {
    if (!effectiveCommand && !answer.id && !answer.output.trim()) {
      return `No running dev server found in ${place} to read logs from.`;
    }
    const header = `Logs for ${effectiveCommand ? `\`${effectiveCommand}\`` : `dev server ${answer.id ?? ''}`.trim()} (${answer.running ? `running, ${formatAddresses(answer.ports, answer.host, answer.localPorts)}` : `exited ${answer.exitCode ?? 'unknown'}`}):`;
    return answer.output.trim() ? `${header}\n\n${answer.output.trim()}` : `${header}\n\n(no output yet)`;
  }

  if (action === 'stop') {
    if (!answer.stopped) return `No matching running dev server was found in ${place}.`;
    const label = effectiveCommand ? `\`${effectiveCommand}\`` : answer.id ? `dev server ${answer.id}` : 'dev server(s)';
    return `Stopped ${label} in ${place}.`;
  }

  const addresses = answer.ports.map(port => `http://localhost:${port}`).join(', ');
  const here = answer.host && answer.localPorts?.length ? ` The user opens it on their Mac at ${answer.localPorts.map(port => `http://localhost:${port}`).join(', ')}.` : '';
  const verb = action === 'restart' ? 'Restarted' : answer.existing ? 'Already running' : 'Started';
  const idTag = answer.id ? ` [id: ${answer.id}]` : '';
  const head = !answer.running
    ? `\`${effectiveCommand}\` ended (exit ${answer.exitCode ?? 'unknown'}) in ${place}. It is not running.`
    : `${verb}: \`${effectiveCommand}\` in ${place}. ${addresses ? `It listens on ${addresses}${answer.host ? ` there` : ''}.${here}` : 'It does not listen on a port yet.'}${idTag} The user sees it in the chat and can stop it there.`;
  return answer.output.trim() ? `${head}\n\nOutput so far:\n${answer.output.trim()}` : head;
}

const DEV_SERVER_DESCRIPTION = `${DEV_SERVER_TOOL.description} Supports actions: "start" (default, requires command), "stop" (stops matching server by id/command or all chat servers), "restart" (restarts by id/command), "logs" (returns recent stdout/stderr tail), and "status" (lists running dev servers and their ports).`;

export function devServerTool(runServer: (input: DevServerInput) => Promise<DevServerAnswer>): Tool<DevServerInput> {
  return {
    name: DEV_SERVER_TOOL_NAME,
    label: 'Dev server',
    description: DEV_SERVER_DESCRIPTION,
    parameters: Type.Object({
      action: Type.Optional(Type.Union([
        Type.Literal('start'),
        Type.Literal('stop'),
        Type.Literal('restart'),
        Type.Literal('logs'),
        Type.Literal('status'),
      ], {description: 'Action to perform: start (default), stop, restart, logs, or status.'})),
      command: Type.Optional(Type.String({minLength: 1, maxLength: 2000, description: DEV_SERVER_TOOL.params.command})),
      id: Type.Optional(Type.String({minLength: 1, maxLength: 128, description: 'Optional dev server run id from status/start.'})),
      tail: Type.Optional(Type.Integer({minimum: 100, maximum: 100_000, description: 'For logs: max characters to return from the end of output (default 8000).'})),
    }),
    async execute(_toolCallId, input) {
      const action: DevServerAction = input.action ?? 'start';
      const command = input.command?.trim();
      if (action === 'start' && !command) {
        throw new Error('dev_server with action="start" requires a non-empty `command`.');
      }
      const answer = await runServer({
        action,
        ...(command ? {command} : {}),
        ...(input.id ? {id: input.id.trim()} : {}),
        ...(input.tail !== undefined ? {tail: input.tail} : {}),
      });
      const finalCommand = answer.command ?? command ?? '';
      return text(devServerText(finalCommand, {...answer, action}), {...answer, action, command: finalCommand});
    },
  };
}
