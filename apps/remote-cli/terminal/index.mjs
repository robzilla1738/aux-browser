// The terminal client's entry: the full client on a terminal, plain mode for a screen reader (--plain), a pipe or a
// terminal that can't draw (TERM=dumb).
import {detectTheme, runApp} from './app.mjs';
import {runPlain} from './plain.mjs';

/** Runs one chat until the person leaves; resolves with the chat it ended on. */
export async function runClient({transport, chatId, plain = false, input = process.stdin, output = process.stdout, env = process.env}) {
  const terminal = !!(input.isTTY && output.isTTY);
  if (plain || !terminal || env.TERM === 'dumb') return runPlain({transport, chatId, input, output, interactive: !!input.isTTY});
  input.setRawMode(true);
  input.resume();
  try {
    const theme = await detectTheme(input, output, env);
    return await runApp({transport, chatId, input, output, theme});
  } finally {
    input.setRawMode(false);
    input.pause();
  }
}
