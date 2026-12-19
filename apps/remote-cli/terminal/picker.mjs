// `aux continue --pick`: the other tools' sessions to choose from, newest first, filtered as you type.
import {clip, textWidth} from './ansi.mjs';
import {createScreen, detectTheme} from './app.mjs';
import {createKeyReader} from './keys.mjs';

export const TOOL_NAMES = {claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', grok: 'Grok Build', cursor: 'Cursor', droid: 'Droid', muse: 'Muse',
  pi: 'Pi', t3: 'T3 Code', gemini: 'Gemini CLI', copilot: 'Copilot CLI', kiro: 'Kiro', antigravity: 'Antigravity'};
const STATES = {inAux: 'in Aux', openElsewhere: 'open', running: 'running'};

/** "3m", "5h", "Yesterday", "Dec 3": when a session was last used. */
export function ago(when, now = Date.now()) {
  const at = new Date(when).getTime();
  if (!Number.isFinite(at)) return '';
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)}h`;
  if (minutes < 48 * 60) return 'Yesterday';
  return new Date(at).toLocaleDateString('en-US', {month: 'short', day: 'numeric'});
}

/** The row chosen, or undefined when the person leaves without one. */
export async function pickSession(transport, {folder, tool, query, input, output, env = process.env, now = Date.now}) {
  if (!input.isTTY || !output.isTTY) throw new Error('--pick needs a terminal. aux sessions lists the sessions as JSON.');
  const scope = {...tool ? {tool} : {}, ...query ? {query} : {}, limit: 200};
  let {sessions} = await transport.query('cli.sessions', {folder, ...scope}), everywhere = false;
  // Nothing here: the newest from every folder, so there is always something to pick when any tool has a session.
  if (!sessions.length) { ({sessions} = await transport.query('cli.sessions', scope)); everywhere = true; }
  if (!sessions.length) throw new Error(tool ? `No ${TOOL_NAMES[tool] ?? tool} sessions to continue.` : 'No sessions from other tools to continue.');
  input.setRawMode(true);
  input.resume();
  const theme = await detectTheme(input, output, env);
  const screen = createScreen(text => output.write(text)), keys = createKeyReader();
  let filter = '', index = 0;
  const shown = () => sessions.filter(row => !filter || `${row.title} ${TOOL_NAMES[row.tool] ?? row.tool} ${row.cwd}`.toLowerCase().includes(filter.toLowerCase()));
  const draw = () => {
    const width = Math.max(40, (output.columns || 80) - 1), rows = shown(), room = Math.max(5, Math.min(rows.length, (output.rows || 24) - 6));
    index = Math.min(index, Math.max(0, rows.length - 1));
    const start = Math.max(0, Math.min(index - Math.floor(room / 2), rows.length - room));
    const toolWidth = Math.max(...rows.map(row => textWidth(TOOL_NAMES[row.tool] ?? row.tool)), 4);
    const lines = ['', `  ${theme.paint('Continue in Aux', 'bold')}  ${filter || theme.paint(everywhere ? 'every folder · type to filter' : 'type to filter', 'dim')}`, ''];
    for (const [at, row] of rows.slice(start, start + room).entries()) {
      const selected = start + at === index, state = STATES[row.state] ? `  ${STATES[row.state]}` : '';
      const when = ago(row.lastActive, now()), place = everywhere ? `  ${row.cwd}` : '';
      const fixed = 4 + toolWidth + 2 + when.length + 2 + state.length;
      const title = clip(`${row.title || row.nativeId}${place}`, Math.max(10, width - fixed));
      lines.push(`  ${theme.paint(selected ? '›' : ' ', 'accent')} ${theme.paint((TOOL_NAMES[row.tool] ?? row.tool).padEnd(toolWidth), 'dim')}  ${theme.paint(title, selected ? 'accent' : '')}  ${theme.paint(`${when}${state}`, 'dim')}`);
    }
    if (!rows.length) lines.push(theme.paint('  Nothing matches.', 'dim'));
    lines.push('', theme.paint('  ↑↓ choose · Enter continues it in Aux · Esc', 'dim'));
    screen.draw([], lines, {row: 1, column: 0, hidden: true});
  };
  draw();
  return new Promise(resolve => {
    const done = row => {
      input.off('data', onData);
      output.off('resize', draw);
      screen.draw([], [''], {row: 0, column: 0});
      input.setRawMode(false);
      input.pause();
      resolve(row);
    };
    const onData = chunk => {
      for (const event of [...keys.feed(chunk.toString('utf8')), ...keys.flush()]) {
        const rows = shown();
        if (event.name === 'escape' || (event.ctrl && (event.name === 'c' || event.name === 'd'))) return done(undefined);
        if (event.name === 'enter') return done(rows[index]);
        if (event.name === 'up' || event.name === 'down') index = rows.length ? (index + (event.name === 'up' ? -1 : 1) + rows.length) % rows.length : 0;
        else if (event.name === 'backspace') { filter = filter.slice(0, -1); index = 0; }
        else if (event.name === 'text' || event.name === 'paste') { filter += event.text; index = 0; }
      }
      draw();
    };
    input.on('data', onData);
    output.on('resize', draw);
  });
}
