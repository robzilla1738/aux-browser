// Runs shell commands, at most JOBS at a time (4 by default; AUX_TEST_JOBS or --jobs N to change it): the first streams its
// output, the rest print theirs as each finishes. Exits non-zero if any command fails. Running every suite at once can
// time a gate out on a busy Mac; a few at a time keeps each within its limits.
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { repoRoot } from './lib/repo-root.mjs';

function run(command, stream) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn('sh', ['-c', command], { cwd: repoRoot, stdio: stream ? 'inherit' : ['ignore', 'pipe', 'pipe'] });
    const output = [];
    child.stdout?.on('data', (chunk) => output.push(chunk));
    child.stderr?.on('data', (chunk) => output.push(chunk));
    child.on('close', (code, signal) => {
      const status = code ?? 1;
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      if (!stream) process.stdout.write(`\n=== ${command} (${status ? `failed ${signal ?? status}` : 'ok'}, ${seconds} s)\n${Buffer.concat(output)}`);
      resolve({ command, status });
    });
  });
}

/** How many commands run at once: `--jobs N` in `argv`, else AUX_TEST_JOBS, else 4. */
export function jobsFrom(argv = process.argv, env = process.env) {
  const given = argv.find((arg, at) => arg.startsWith('--jobs=') || argv[at - 1] === '--jobs');
  const value = Number(given?.replace(/^--jobs=/, '') ?? env.AUX_TEST_JOBS ?? 4);
  return Number.isInteger(value) && value > 0 ? value : 4;
}

/** Runs the commands, at most `jobs` at a time in their order, and resolves to 0 when all of them passed, else 1. */
export async function runAll(commands, {jobs = jobsFrom(), runner = run} = {}) {
  const started = Date.now(), results = [];
  let next = 0;
  const worker = async () => {
    while (next < commands.length) {
      const at = next++;
      results[at] = await runner(commands[at], at === 0);
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, commands.length) }, worker));
  const failed = results.filter(({ status }) => status);
  for (const { command } of failed) console.error(`FAILED: ${command}`);
  console.log(`\n${results.length} commands, ${failed.length} failed, ${((Date.now() - started) / 1000).toFixed(1)} s`);
  return failed.length ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const commands = process.argv.slice(2).filter((arg, at, all) => !arg.startsWith('--jobs') && all[at - 1] !== '--jobs');
  if (!commands.length) {
    console.error('Usage: node scripts/run-parallel.mjs <command> [command...]');
    process.exit(2);
  }
  process.exitCode = await runAll(commands);
}
