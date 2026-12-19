// The terminal client as Aux CLI.app ships it, for the native `aux code`, `aux .`, `aux continue` and `aux sessions`.
// The native aux asks Aux for a terminal session and hands it over on file descriptor 3 (local.mjs), then runs this with
// the command's own words:
//   main.mjs code|continue|sessions [words] [--here] [--plain] [--pick] [--copy] [--release <pid>] [--folder <dir>]
//                [--query <words>] [--limit <n>] [--all] [--json] [-m provider/model]
import {codeCommand, continueCommand, sessionsCommand} from './launch.mjs';
import {credentialChannel, localTransport} from './local.mjs';

const VALUES = {'--release': 'release', '--folder': 'folder', '--query': 'query', '--limit': 'limit', '--cursor': 'cursor', '-m': 'model', '--model': 'model'};
const FLAGS = {'--here': 'here', '--plain': 'plain', '--pick': 'pick', '--copy': 'copy', '--json': 'json', '--all': 'all'};

export function parseArguments(argv) {
  const options = {}, words = [];
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at];
    if (arg === '--') { words.push(...argv.slice(at + 1)); break; }
    if (VALUES[arg]) {
      if (argv[at + 1] === undefined) throw new Error(`${arg} needs a value.`);
      options[VALUES[arg]] = argv[++at];
    } else if (FLAGS[arg]) options[FLAGS[arg]] = true;
    else words.push(arg);
  }
  if (options.model) {
    const at = options.model.indexOf('/');
    if (at <= 0 || at === options.model.length - 1) throw new Error('-m takes provider/model, such as anthropic/claude-sonnet-4-5.');
    options.model = {provider: options.model.slice(0, at), modelId: options.model.slice(at + 1)};
  }
  return {command: words.shift(), words, options};
}

const COMMANDS = {code: codeCommand, '.': (transport, options, io) => codeCommand(transport, {...options, words: ['.', ...options.words]}, io),
  continue: continueCommand, sessions: sessionsCommand};

async function main() {
  const {command, words, options} = parseArguments(process.argv.slice(2));
  const run = COMMANDS[command];
  if (!run) throw new Error(`aux’s terminal client runs code, ., continue and sessions, not ${command ?? 'nothing'}.`);
  const transport = await localTransport(credentialChannel(3));
  try {
    return await run(transport, {...options, words}, {out: text => process.stdout.write(`${text}\n`), input: process.stdin, output: process.stdout, env: process.env});
  } finally {
    transport.close();
  }
}

if (import.meta.main) {
  main().then(code => process.exit(code ?? 0), error => {
    process.stderr.write(`aux: ${error.message}\n`);
    process.exit(error.exitCode ?? 1);
  });
}
