// Settings › Models › Custom agents: a custom ACP agent's optional settings as the form holds them, checked and turned into
// `models.providerCliAddAgent` (empty ones left out) or `models.providerCliUpdateAgent` (cleared ones sent as null).
import {t} from '../../strings/t.ts';

export type LocalAgent = {id: string; name: string; command: string; env?: Record<string, string>; model?: string; fullAccessArgs?: string[]; noToolsArgs?: string[]; auth?: string; updateCommand?: string};
/** The text fields: environment as KEY=VALUE lines, each argument list one argument per line. */
export type AgentOptions = {model: string; env: string; fullAccessArgs: string; noToolsArgs: string; auth: string; updateCommand: string};
type Parsed = {model?: string; env?: Record<string, string>; fullAccessArgs?: string[]; noToolsArgs?: string[]; auth?: string; updateCommand?: string};

export const EMPTY_OPTIONS: AgentOptions = {model: '', env: '', fullAccessArgs: '', noToolsArgs: '', auth: '', updateCommand: ''};
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MAX_ARGS = 64;
const MAX_ENV_VALUE = 4096;
const LIMITS = {model: 256, auth: 128, updateCommand: 512} as const;

export const optionsOf = (agent: LocalAgent): AgentOptions => ({
  model: agent.model ?? '',
  env: Object.entries(agent.env ?? {}).map(([key, value]) => `${key}=${value}`).join('\n'),
  fullAccessArgs: (agent.fullAccessArgs ?? []).join('\n'),
  noToolsArgs: (agent.noToolsArgs ?? []).join('\n'),
  auth: agent.auth ?? '',
  updateCommand: agent.updateCommand ?? '',
});

export const hasOptions = (options: AgentOptions): boolean => Object.values(options).some(value => value.trim());

const lines = (text: string) => text.split('\n').map(line => line.trim()).filter(Boolean);

export const parseEnv = (text: string): {env: Record<string, string>} | {error: string} => {
  const env: Record<string, string> = {};
  // A value is kept exactly as typed; only blank lines are skipped.
  for (const line of text.split('\n').map(each => each.replace(/\r$/, '')).filter(each => each.trim())) {
    const at = line.indexOf('=');
    const key = at < 0 ? line : line.slice(0, at).trim();
    if (at < 0 || !ENV_KEY.test(key)) return {error: t('“{1}” isn’t KEY=VALUE with a valid variable name.', line.trim())};
    const value = line.slice(at + 1);
    if (value.length > MAX_ENV_VALUE) return {error: t('{1} is longer than {2} characters.', key, MAX_ENV_VALUE)};
    env[key] = value;
  }
  return {env};
};

export const parseArgs = (text: string, label: string): {args: string[]} | {error: string} => {
  const args = lines(text);
  return args.length > MAX_ARGS ? {error: t('{1} takes at most {2} arguments.', label, MAX_ARGS)} : {args};
};

/** The non-empty options, or the first problem in the person's words. */
export const parseOptions = (options: AgentOptions): {parsed: Parsed} | {error: string} => {
  const parsed: Parsed = {};
  for (const [field, label] of [['model', t('Default model')], ['auth', t('Auth note')], ['updateCommand', t('Update command')]] as const) {
    const value = options[field].trim();
    if (value.length > LIMITS[field]) return {error: t('{1} is longer than {2} characters.', label, LIMITS[field])};
    if (value) parsed[field] = value;
  }
  const env = parseEnv(options.env);
  if ('error' in env) return env;
  if (Object.keys(env.env).length) parsed.env = env.env;
  for (const [field, label] of [['fullAccessArgs', t('Full access args')], ['noToolsArgs', t('No-tools args')]] as const) {
    const args = parseArgs(options[field], label);
    if ('error' in args) return args;
    if (args.args.length) parsed[field] = args.args;
  }
  return {parsed};
};

/** `models.providerCliAddAgent`'s optional part: only what was filled in. */
export const addOptions = (options: AgentOptions): {input: Parsed} | {error: string} => {
  const result = parseOptions(options);
  return 'error' in result ? result : {input: result.parsed};
};

/** `models.providerCliUpdateAgent`'s optional part: every field, a cleared one as null so the daemon removes it. */
export const updateOptions = (options: AgentOptions): {input: {[Key in keyof Parsed]-?: Parsed[Key] | null}} | {error: string} => {
  const result = parseOptions(options);
  if ('error' in result) return result;
  const {parsed} = result;
  return {input: {model: parsed.model ?? null, env: parsed.env ?? null, fullAccessArgs: parsed.fullAccessArgs ?? null, noToolsArgs: parsed.noToolsArgs ?? null, auth: parsed.auth ?? null, updateCommand: parsed.updateCommand ?? null}};
};

/** A custom agent's row: its command, and its default model when it has one. */
export const agentLine = (agent: LocalAgent): string => [agent.command, agent.model].filter(Boolean).join(' · ');
