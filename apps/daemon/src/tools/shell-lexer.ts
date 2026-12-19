/* See THIRD_PARTY.md for applicable source credits. */
import path from 'node:path';

export type ShellTokenKind = 'word' | 'op' | 'redirect' | 'newline';

export interface ShellToken {
  kind: ShellTokenKind;
  /** Raw source slice as written. */
  raw: string;
  /** Unquoted/unescaped value for `word`, or operator text for `op`/`redirect`. */
  value: string;
  /** Nested command substitution snippets extracted from `$(...)` or backticks inside this word. */
  substitutions: string[];
  start: number;
  end: number;
}

export interface ShellRedirect {
  fd?: string;
  operator: string;
  target?: string;
}

export interface ParsedShellCommand {
  env: Record<string, string>;
  argv: string[];
  redirects: ShellRedirect[];
  substitutions: ParsedShellCommand[];
  operatorAfter?: string;
}

export interface CommandPrefixInfo {
  program: string;
  subcommand?: string;
  /** Subcommand-aware grant prefix, e.g. `git stash *`, `docker compose *`, or `ls *`. */
  prefix: string;
  argv: string[];
}

const DOUBLE_OPS = new Set(['&&', '||', ';;', '|&', '>>', '<<', '>&', '<&', '<>', '>|', '&>']);
const TRIPLE_OPS = new Set(['<<<', '<<-', '&>>']);
const SINGLE_CONTROL_OPS = new Set(['|', '&', ';', '(', ')']);
const REDIRECT_OPS = new Set(['>', '>>', '<', '<<', '<<-', '<<<', '>&', '<&', '<>', '>|', '&>', '&>>']);
const ENV_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

/** Transparent shell wrappers stripped when identifying the effective program & subcommand prefix. */
const WRAPPERS = new Set(['env', 'command', 'nohup', 'time', 'builtin', 'exec']);

/** Programs whose meaningful grant unit is 2 words (or 3 words for nested subcommand families). */
const SUBCOMMAND_PROGRAMS = new Set([
  'git', 'docker', 'podman', 'kubectl', 'helm', 'cargo', 'rustup', 'npm', 'pnpm', 'yarn', 'bun',
  'gh', 'glab', 'brew', 'swift', 'uv', 'pip', 'pip3', 'poetry', 'pytest', 'aws', 'gcloud', 'az',
  'terraform', 'tofu', 'systemctl', 'launchctl', 'defaults', 'xcrun', 'xcodebuild', 'tart', 'aux',
  'tailscale', 'tmux', 'sqlite3', 'go', 'dotnet', 'mix', 'bundle', 'composer', 'fly', 'vercel',
]);

/** Two-word groups that take a third subcommand action (e.g. `git stash pop`, `docker compose up`). */
const MULTI_WORD_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  git: new Set(['stash', 'worktree', 'remote', 'submodule', 'branch', 'tag', 'config', 'notes', 'reflog', 'bisect', 'lfs', 'sparse-checkout']),
  docker: new Set(['compose', 'buildx', 'container', 'image', 'volume', 'network', 'system', 'context', 'manifest', 'plugin', 'stack', 'swarm']),
  podman: new Set(['compose', 'container', 'image', 'volume', 'network', 'machine', 'pod', 'system']),
  kubectl: new Set(['config', 'rollout', 'auth', 'cluster-info', 'certificate', 'top']),
  gh: new Set(['pr', 'issue', 'run', 'workflow', 'repo', 'release', 'gist', 'auth', 'api', 'cache', 'secret', 'variable']),
  brew: new Set(['services', 'tap', 'cask', 'bundle']),
  npm: new Set(['run', 'cache', 'config', 'pkg', 'dist-tag', 'owner', 'team', 'token']),
  pnpm: new Set(['run', 'store', 'config', 'env', 'patch', 'deploy']),
  cargo: new Set(['nextest', 'clippy', 'fmt', 'audit', 'deny']),
  swift: new Set(['package', 'build', 'test', 'run']),
  uv: new Set(['pip', 'venv', 'python', 'tool', 'cache']),
  aws: new Set(['s3', 's3api', 'ec2', 'iam', 'sts', 'lambda', 'logs', 'eks', 'ecr', 'rds', 'ssm', 'secretsmanager', 'cloudformation']),
  gcloud: new Set(['compute', 'container', 'storage', 'iam', 'auth', 'config', 'projects', 'run', 'functions', 'sql']),
  tailscale: new Set(['serve', 'funnel', 'ssh', 'file', 'cert', 'dns', 'netcheck']),
  aux: new Set(['thread', 'pair', 'login', 'daemon', 'trace', 'space', 'skill']),
};

/** Global flags that consume one following value argument before the subcommand token. */
const VALUE_FLAGS_BEFORE_SUBCOMMAND: Readonly<Record<string, ReadonlySet<string>>> = {
  git: new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env']),
  docker: new Set(['-H', '--host', '--context', '--config', '-l', '--log-level']),
  kubectl: new Set(['-n', '--namespace', '--context', '--kubeconfig', '--cluster', '--user']),
  pnpm: new Set(['--dir', '-C', '--filter', '-F']),
  npm: new Set(['--prefix', '-C', '--workspace', '-w']),
  cargo: new Set(['--manifest-path', '-p', '--package']),
  gh: new Set(['-R', '--repo']),
};

function scanArithmeticExpansion(input: string, start: number): {inner: string; end: number; nestedSubstitutions: string[]} {
  // `start` points right after `$((`.
  let i = start;
  let parenDepth = 0;
  const nestedSubstitutions: string[] = [];
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '\'') {
      i++;
      while (i < input.length && input[i] !== '\'') i++;
      if (i < input.length) i++;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < input.length && input[i] !== '"') {
        if (input[i] === '\\') i += 2;
        else if (input[i] === '$' && input[i + 1] === '(' && input[i + 2] === '(') {
          const nestedArith = scanArithmeticExpansion(input, i + 3);
          nestedSubstitutions.push(...nestedArith.nestedSubstitutions);
          i = nestedArith.end;
        } else if (input[i] === '$' && input[i + 1] === '(') {
          const sub = scanCommandSubstitution(input, i + 2);
          nestedSubstitutions.push(sub.inner);
          i = sub.end;
        } else if (input[i] === '`') {
          i++;
          let bt = '';
          while (i < input.length && input[i] !== '`') {
            if (input[i] === '\\' && i + 1 < input.length && (input[i + 1] === '`' || input[i + 1] === '$' || input[i + 1] === '\\')) {
              bt += input[i + 1]!;
              i += 2;
            } else {
              bt += input[i]!;
              i++;
            }
          }
          if (i < input.length) i++;
          nestedSubstitutions.push(bt);
        } else {
          i++;
        }
      }
      if (i < input.length) i++;
      continue;
    }
    if (ch === '$' && input[i + 1] === '(' && input[i + 2] === '(') {
      const nestedArith = scanArithmeticExpansion(input, i + 3);
      nestedSubstitutions.push(...nestedArith.nestedSubstitutions);
      i = nestedArith.end;
      continue;
    }
    if (ch === '$' && input[i + 1] === '(') {
      const sub = scanCommandSubstitution(input, i + 2);
      nestedSubstitutions.push(sub.inner);
      i = sub.end;
      continue;
    }
    if (ch === '`') {
      i++;
      let bt = '';
      while (i < input.length && input[i] !== '`') {
        if (input[i] === '\\' && i + 1 < input.length) {
          bt += input[i + 1]!;
          i += 2;
        } else {
          bt += input[i]!;
          i++;
        }
      }
      if (i < input.length) i++;
      nestedSubstitutions.push(bt);
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      i++;
      continue;
    }
    if (ch === ')') {
      if (parenDepth === 0 && input[i + 1] === ')') {
        return {inner: input.slice(start, i), end: i + 2, nestedSubstitutions};
      }
      if (parenDepth > 0) parenDepth--;
      i++;
      continue;
    }
    i++;
  }
  return {inner: input.slice(start, i), end: i, nestedSubstitutions};
}

function scanCommandSubstitution(input: string, start: number): {inner: string; end: number} {
  // `start` points right after `$(`.
  let i = start;
  let depth = 1;
  while (i < input.length && depth > 0) {
    const ch = input[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '\'') {
      i++;
      while (i < input.length && input[i] !== '\'') i++;
      i++;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < input.length && input[i] !== '"') {
        if (input[i] === '\\') i += 2;
        else if (input[i] === '$' && input[i + 1] === '(' && input[i + 2] === '(') {
          const nested = scanArithmeticExpansion(input, i + 3);
          i = nested.end;
        } else if (input[i] === '$' && input[i + 1] === '(') {
          const nested = scanCommandSubstitution(input, i + 2);
          i = nested.end;
        } else i++;
      }
      i++;
      continue;
    }
    if (ch === '$' && input[i + 1] === '(' && input[i + 2] === '(') {
      const nested = scanArithmeticExpansion(input, i + 3);
      i = nested.end;
      continue;
    }
    if (ch === '$' && input[i + 1] === '(') {
      depth++;
      i += 2;
      continue;
    }
    if (ch === '(') {
      depth++;
      i++;
      continue;
    }
    if (ch === ')') {
      depth--;
      if (depth === 0) return {inner: input.slice(start, i), end: i + 1};
      i++;
      continue;
    }
    i++;
  }
  return {inner: input.slice(start, i), end: i};
}

function scanAnsiCQuote(input: string, start: number): {value: string; end: number} {
  // `start` points right after `$'`.
  let i = start;
  let out = '';
  while (i < input.length && input[i] !== '\'') {
    const ch = input[i]!;
    if (ch === '\\' && i + 1 < input.length) {
      const next = input[i + 1]!;
      const mapped: Record<string, string> = {n: '\n', r: '\r', t: '\t', '\\': '\\', '\'': '\'', '"': '"', a: '\x07', b: '\b', e: '\x1b', f: '\f', v: '\v'};
      out += mapped[next] ?? next;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return {value: out, end: i < input.length ? i + 1 : i};
}

/** Lexes a POSIX shell script into typed tokens preserving quote semantics, escapes, redirects, and substitutions. */
export function scanShell(input: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;

    // Horizontal whitespace.
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }

    // Line continuation outside quotes.
    if (ch === '\\' && input[i + 1] === '\n') {
      i += 2;
      continue;
    }

    // Newline separates commands.
    if (ch === '\n') {
      tokens.push({kind: 'newline', raw: '\n', value: '\n', substitutions: [], start: i, end: i + 1});
      i++;
      continue;
    }

    // Comment to end of line.
    if (ch === '#') {
      while (i < input.length && input[i] !== '\n') i++;
      continue;
    }

    // Optional file descriptor prefix directly before a redirection operator (e.g. `2>&1`, `1>>file`).
    const fdMatch = /^\d+(?=(?:<<<|<<-|>>|<<|>&|<&|<>|>\|)|[<>])/.exec(input.slice(i));
    if (fdMatch) {
      const fd = fdMatch[0];
      const opStart = i + fd.length;
      const tri = input.slice(opStart, opStart + 3);
      const dbl = input.slice(opStart, opStart + 2);
      const op = TRIPLE_OPS.has(tri) ? tri : DOUBLE_OPS.has(dbl) ? dbl : input[opStart]!;
      const end = opStart + op.length;
      tokens.push({kind: 'redirect', raw: input.slice(i, end), value: input.slice(i, end), substitutions: [], start: i, end});
      i = end;
      continue;
    }

    // 3-char, 2-char, and 1-char operators & redirections.
    const tri = input.slice(i, i + 3);
    if (TRIPLE_OPS.has(tri)) {
      tokens.push({kind: 'redirect', raw: tri, value: tri, substitutions: [], start: i, end: i + 3});
      i += 3;
      continue;
    }
    const dbl = input.slice(i, i + 2);
    if (DOUBLE_OPS.has(dbl)) {
      const kind: ShellTokenKind = REDIRECT_OPS.has(dbl) ? 'redirect' : 'op';
      tokens.push({kind, raw: dbl, value: dbl, substitutions: [], start: i, end: i + 2});
      i += 2;
      continue;
    }
    if (ch === '>' || ch === '<') {
      tokens.push({kind: 'redirect', raw: ch, value: ch, substitutions: [], start: i, end: i + 1});
      i++;
      continue;
    }
    if (SINGLE_CONTROL_OPS.has(ch)) {
      tokens.push({kind: 'op', raw: ch, value: ch, substitutions: [], start: i, end: i + 1});
      i++;
      continue;
    }

    // Word (may concatenate unquoted text, single quotes, double quotes, $'...', $(...), and `...`).
    const start = i;
    let value = '';
    const substitutions: string[] = [];

    while (i < input.length) {
      const c = input[i]!;
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || SINGLE_CONTROL_OPS.has(c) || c === '>' || c === '<') break;

      if (c === '\\') {
        if (input[i + 1] === '\n') {
          i += 2;
          continue;
        }
        if (i + 1 < input.length) {
          value += input[i + 1]!;
          i += 2;
          continue;
        }
        value += '\\';
        i++;
        continue;
      }

      if (c === '\'') {
        i++;
        while (i < input.length && input[i] !== '\'') {
          value += input[i]!;
          i++;
        }
        if (i < input.length) i++;
        continue;
      }

      if (c === '$' && input[i + 1] === '\'') {
        const parsed = scanAnsiCQuote(input, i + 2);
        value += parsed.value;
        i = parsed.end;
        continue;
      }

      if (c === '"') {
        i++;
        while (i < input.length && input[i] !== '"') {
          const inner = input[i]!;
          if (inner === '\\' && i + 1 < input.length) {
            const next = input[i + 1]!;
            if (next === '\n') { i += 2; continue; }
            if (next === '"' || next === '\\' || next === '$' || next === '`') {
              value += next;
              i += 2;
              continue;
            }
          }
          if (inner === '$' && input[i + 1] === '(' && input[i + 2] === '(') {
            const arith = scanArithmeticExpansion(input, i + 3);
            substitutions.push(...arith.nestedSubstitutions);
            value += `$((${arith.inner}))`;
            i = arith.end;
            continue;
          }
          if (inner === '$' && input[i + 1] === '(') {
            const sub = scanCommandSubstitution(input, i + 2);
            substitutions.push(sub.inner);
            value += `$(${sub.inner})`;
            i = sub.end;
            continue;
          }
          if (inner === '`') {
            i++;
            let bt = '';
            while (i < input.length && input[i] !== '`') {
              if (input[i] === '\\' && i + 1 < input.length && (input[i + 1] === '`' || input[i + 1] === '$' || input[i + 1] === '\\')) {
                bt += input[i + 1]!;
                i += 2;
              } else {
                bt += input[i]!;
                i++;
              }
            }
            if (i < input.length) i++;
            substitutions.push(bt);
            value += `\`${bt}\``;
            continue;
          }
          value += inner;
          i++;
        }
        if (i < input.length) i++;
        continue;
      }

      if (c === '$' && input[i + 1] === '(' && input[i + 2] === '(') {
        const arith = scanArithmeticExpansion(input, i + 3);
        substitutions.push(...arith.nestedSubstitutions);
        value += `$((${arith.inner}))`;
        i = arith.end;
        continue;
      }

      if (c === '$' && input[i + 1] === '(') {
        const sub = scanCommandSubstitution(input, i + 2);
        substitutions.push(sub.inner);
        value += `$(${sub.inner})`;
        i = sub.end;
        continue;
      }

      if (c === '`') {
        i++;
        let bt = '';
        while (i < input.length && input[i] !== '`') {
          if (input[i] === '\\' && i + 1 < input.length) {
            bt += input[i + 1]!;
            i += 2;
          } else {
            bt += input[i]!;
            i++;
          }
        }
        if (i < input.length) i++;
        substitutions.push(bt);
        value += `\`${bt}\``;
        continue;
      }

      value += c;
      i++;
    }

    tokens.push({kind: 'word', raw: input.slice(start, i), value, substitutions, start, end: i});
  }

  return tokens;
}

/** Parses POSIX shell text into structured simple commands (including pipeline stages, lists, redirects, and nested substitutions). */
export function parseShell(input: string, maxDepth = 4): ParsedShellCommand[] {
  const tokens = scanShell(input);
  const commands: ParsedShellCommand[] = [];
  let current: ParsedShellCommand = {env: {}, argv: [], redirects: [], substitutions: []};

  const flush = (operatorAfter?: string) => {
    if (current.argv.length || Object.keys(current.env).length || current.redirects.length || current.substitutions.length) {
      if (operatorAfter) current.operatorAfter = operatorAfter;
      commands.push(current);
    }
    current = {env: {}, argv: [], redirects: [], substitutions: []};
  };

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind === 'newline' || token.kind === 'op') {
      if (token.value === '(' || token.value === ')') {
        flush(token.value);
        continue;
      }
      flush(token.kind === 'op' ? token.value : undefined);
      continue;
    }

    if (token.kind === 'redirect') {
      const fdMatch = /^(\d+)(.+)$/.exec(token.value);
      const fd = fdMatch?.[1];
      const operator = fdMatch ? fdMatch[2]! : token.value;
      const next = tokens[i + 1];
      const target = next?.kind === 'word' ? (i++, next.value) : undefined;
      current.redirects.push({...(fd ? {fd} : {}), operator, ...(target !== undefined ? {target} : {})});
      if (next?.kind === 'word' && next.substitutions.length && maxDepth > 0) {
        for (const sub of next.substitutions) current.substitutions.push(...parseShell(sub, maxDepth - 1));
      }
      continue;
    }

    // Word token.
    if (token.substitutions.length && maxDepth > 0) {
      for (const sub of token.substitutions) current.substitutions.push(...parseShell(sub, maxDepth - 1));
    }

    // Leading VAR=value assignments (only before the first argv word, and not quoted `=`).
    if (current.argv.length === 0) {
      const assign = ENV_ASSIGNMENT.exec(token.value);
      if (assign && !token.raw.startsWith('"') && !token.raw.startsWith('\'')) {
        current.env[assign[1]!] = assign[2]!;
        continue;
      }
    }

    current.argv.push(token.value);
  }

  flush();
  return commands;
}

/** Strips transparent wrappers (`env VAR=1`, `command`, `nohup`, `time`) from an argv array. */
function unwrapArgv(argv: readonly string[]): string[] {
  let args = [...argv];
  let guard = 0;
  while (args.length > 0 && guard++ < 6) {
    const base = path.basename(args[0]!);
    if (!WRAPPERS.has(base)) break;
    args.shift();
    if (base === 'env') {
      while (args.length > 0 && (args[0]!.startsWith('-') || ENV_ASSIGNMENT.test(args[0]!))) {
        const flag = args.shift()!;
        if ((flag === '-u' || flag === '-C' || flag === '-S') && args.length > 0) args.shift();
      }
    } else {
      while (args.length > 0 && args[0]!.startsWith('-')) args.shift();
    }
  }
  return args;
}

/** Resolves a parsed command's program name and multi-word subcommand prefix (e.g. `git stash *`, `docker compose *`). */
export function commandPrefixOf(argv: readonly string[]): CommandPrefixInfo | null {
  const effective = unwrapArgv(argv);
  if (!effective.length) return null;
  const program = path.basename(effective[0]!);
  if (!program) return null;

  if (!SUBCOMMAND_PROGRAMS.has(program)) {
    return {program, prefix: `${program} *`, argv: effective};
  }

  const valueFlags = VALUE_FLAGS_BEFORE_SUBCOMMAND[program];
  const positional: string[] = [];
  for (let i = 1; i < effective.length && positional.length < 2; i++) {
    const arg = effective[i]!;
    if (arg === '--') break;
    if (arg.startsWith('-')) {
      if (valueFlags?.has(arg)) i++;
      continue;
    }
    positional.push(arg);
  }

  const firstSub = positional[0];
  if (!firstSub) return {program, prefix: `${program} *`, argv: effective};

  const nestedSet = MULTI_WORD_SUBCOMMANDS[program];
  const secondSub = positional[1];
  if (nestedSet?.has(firstSub)) {
    const sub = secondSub ? `${firstSub} ${secondSub}` : firstSub;
    return {program, subcommand: sub, prefix: `${program} ${firstSub} *`, argv: effective};
  }

  return {program, subcommand: firstSub, prefix: `${program} ${firstSub} *`, argv: effective};
}

/** Extracts prefix info for every command in a shell line (including pipelines, lists, and command substitutions). */
export function extractCommandPrefixes(command: string): CommandPrefixInfo[] {
  const results: CommandPrefixInfo[] = [];
  const visit = (list: readonly ParsedShellCommand[]) => {
    for (const cmd of list) {
      const info = commandPrefixOf(cmd.argv);
      if (info) results.push(info);
      if (cmd.substitutions.length) visit(cmd.substitutions);
    }
  };
  visit(parseShell(command));
  return results;
}

/** True when a shell script contains unquoted bash process substitution (`<(` or `>(`), respecting quotes, escapes, and comments. */
export function hasProcessSubstitution(command: string, maxDepth = 4): boolean {
  const tokens = scanShell(command);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind === 'redirect' && (token.raw === '<' || token.raw === '>')) {
      const next = tokens[i + 1];
      if (next?.kind === 'op' && next.raw === '(' && next.start === token.end) return true;
    }
    if (maxDepth > 0 && token.substitutions.length) {
      for (const sub of token.substitutions) {
        if (hasProcessSubstitution(sub, maxDepth - 1)) return true;
      }
    }
  }
  return false;
}
