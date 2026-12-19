/** The chat terminal's command marks: the shell itself says where each command starts, with its line, and where it
 * ends, with its exit status (OSC 133 C and D, as kitty, Ghostty and VS Code read them). The terminal's chips come from
 * these. Nothing outside the shell can say which job is in front: `ps` is the one tool that gives a terminal's
 * foreground group (tpgid), and it is set-user-ID, which macOS refuses under the sandbox every daemon child runs in.
 *
 * fish 4 marks its commands by itself. zsh, bash and older fish get Aux's own small integration, which reads the
 * person's own startup files and changes nothing in them: zsh through ZDOTDIR and fish through XDG_DATA_DIRS, as
 * Ghostty's shell integration does, and bash through --rcfile, as VS Code's does (bash 3.2, the one macOS ships, reads
 * $ENV in no mode a terminal can start it in). Any other shell marks nothing, and its chips stay empty. */
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdir, rename, writeFile} from 'node:fs/promises';
import {hostname, tmpdir} from 'node:os';
import path from 'node:path';

// A mark's command line is URL-encoded where it has to be: `%`, `;` and control characters (kitty's cmdline_url).
const ZSH_ENV = `# Aux's terminal: the person's own ZDOTDIR again, their .zshenv, then Aux's command marks.
if [[ -n \${AUX_SHELL_ZDOTDIR+x} ]]; then
  builtin export ZDOTDIR=$AUX_SHELL_ZDOTDIR
  builtin unset AUX_SHELL_ZDOTDIR
else
  builtin unset ZDOTDIR
fi
{
  builtin typeset __aux_file=\${ZDOTDIR-$HOME}/.zshenv
  [[ ! -r $__aux_file ]] || builtin source -- $__aux_file
} always {
  [[ -o interactive ]] && builtin source -- \${\${(%):-%x}:A:h}/aux.zsh
  builtin unset __aux_file
}
`;
const ZSH_MARKS = `# Aux's command marks (OSC 133) and working directory (OSC 7): C with the command's line as it starts, D with its exit status as it ends.
builtin autoload -Uz add-zsh-hook
typeset -g __aux_running=
__aux_osc7() {
  builtin emulate -L zsh -o extended_glob -o no_multibyte
  builtin print -rn -- $'\\e]7;file://'"\${HOST}\${PWD//(#m)[^A-Za-z0-9_.\\/~-]/%\${(l:2::0:)\$(( [##16] #MATCH ))}}"$'\\a'
}
__aux_preexec() {
  builtin emulate -L zsh -o extended_glob
  __aux_running=1
  builtin print -rn -- $'\\e]133;C;cmdline_url='"\${1//(#m)[[:cntrl:]%;]/%\${(l:2::0:)$(( [##16] #MATCH ))}}"$'\\a'
}
__aux_precmd() {
  local code=$?
  if [[ -n $__aux_running ]]; then
    __aux_running=
    builtin print -rn -- $'\\e]133;D;'$code$'\\a'
  fi
  __aux_osc7
  return $code
}
add-zsh-hook preexec __aux_preexec
add-zsh-hook chpwd __aux_osc7
precmd_functions=(__aux_precmd $precmd_functions)
`;
const BASH_RC = `# Aux's terminal: bash reads this file in place of ~/.bashrc (--rcfile, the one way in that bash 3.2, the one macOS
# ships, has too). It reads the person's own login files as a login bash would, then adds Aux's command marks (OSC 133) and OSC 7 CWD.
[ -r /etc/profile ] && builtin source /etc/profile
for __aux_file in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do
  [ -r "$__aux_file" ] && { builtin source "$__aux_file"; break; }
done
builtin unset __aux_file

__aux_running= __aux_ready= __aux_seen=
__aux_osc7() {
  local s=$PWD out= c i n
  local LC_ALL=C
  for (( i = 0; i < \${#s}; i++ )); do
    c=\${s:i:1}
    case "$c" in
      [A-Za-z0-9_./~-]) out+=$c ;;
      *) builtin printf -v n '%d' "'$c"; builtin printf -v c '%%%02X' "$((n & 255))"; out+=$c ;;
    esac
  done
  builtin printf '\\033]7;file://%s%s\\007' "\${HOSTNAME:-localhost}" "$out"
}
__aux_mark_start() {
  local s=\${1//%/%25} out= c i
  s=\${s//;/%3B}
  if [[ $s == *[[:cntrl:]]* ]]; then
    for (( i = 0; i < \${#s}; i++ )); do
      c=\${s:i:1}
      [[ $c == [[:cntrl:]] ]] && builtin printf -v c '%%%02X' "'$c"
      out+=$c
    done
    s=$out
  fi
  __aux_running=1
  builtin printf '\\033]133;C;cmdline_url=%s\\007' "$s"
}
# First in PROMPT_COMMAND: the command that just ended, and the shell's current folder (OSC 7).
__aux_precmd() {
  local code=$?
  if [ -n "$__aux_running" ]; then __aux_running=; builtin printf '\\033]133;D;%s\\007' "$code"; fi
  __aux_osc7
  return $code
}
if [[ -n \${bash_preexec_imported:-}\${__bp_imported:-} ]]; then
  # bash-preexec owns the DEBUG trap and PROMPT_COMMAND; it gives each hook the line, and $? as it was.
  preexec_functions+=(__aux_mark_start)
  precmd_functions+=(__aux_precmd)
else
  # Last in PROMPT_COMMAND: the shell is at its prompt, and the history entry there is not the next command's.
  __aux_prompt() {
    local entry re='^[[:space:]]*([0-9]+)'
    entry=$(HISTTIMEFORMAT= builtin history 1)
    if [[ $entry =~ $re ]]; then __aux_seen=\${BASH_REMATCH[1]}; else __aux_seen=; fi
    __aux_ready=1
  }
  # The first command after a prompt: its line is the newest history entry, or the command itself when it wasn't saved.
  __aux_preexec() {
    [ -n "$__aux_ready" ] || return 0
    __aux_ready=
    # Enter on an empty line runs only PROMPT_COMMAND.
    [ "$BASH_COMMAND" != __aux_precmd ] || return 0
    local entry line=$BASH_COMMAND re='^[[:space:]]*([0-9]+)[*[:space:]]+(.*)$'
    entry=$(HISTTIMEFORMAT= builtin history 1)
    if [[ $entry =~ $re ]] && [ "\${BASH_REMATCH[1]}" != "$__aux_seen" ]; then line=\${BASH_REMATCH[2]}; fi
    __aux_mark_start "$line"
  }
  # A DEBUG trap the person's files set still runs, with $_ as it was.
  __aux_prior_trap=$(builtin trap -p DEBUG)
  __aux_prior_trap=\${__aux_prior_trap#"trap -- '"}
  __aux_prior_trap=\${__aux_prior_trap%"' DEBUG"}
  __aux_prior_trap=\${__aux_prior_trap//"'\\\\''"/"'"}
  __aux_debug() {
    __aux_preexec
    [ -z "$__aux_prior_trap" ] || { : "$1"; builtin eval -- "$__aux_prior_trap"; }
  }
  builtin trap '__aux_debug "$_"' DEBUG
  if (( BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1) )); then
    PROMPT_COMMAND=(__aux_precmd "\${PROMPT_COMMAND[@]}" __aux_prompt)
  else
    PROMPT_COMMAND="__aux_precmd\${PROMPT_COMMAND:+; $PROMPT_COMMAND}; __aux_prompt"
  fi
fi
`;
const FISH_CONF = `# Aux's terminal: XDG_DATA_DIRS as it was (Aux put its folder first only so that fish reads this file), then, in a fish
# that doesn't mark its commands itself (before 4.0, or with mark-prompt turned off), Aux's command marks (OSC 133).
if set -q AUX_SHELL_XDG_DATA_DIRS
    set -gx XDG_DATA_DIRS $AUX_SHELL_XDG_DATA_DIRS
    set -e AUX_SHELL_XDG_DATA_DIRS
else
    set -e XDG_DATA_DIRS
end
if status is-interactive
    function __aux_osc7 --on-variable PWD
        set -l host (hostname 2>/dev/null; or echo localhost)
        printf '\\e]7;file://%s%s\\a' $host (string escape --style=url -- $PWD | string replace -a '%2F' '/')
    end
end
if status is-interactive; and not status test-feature mark-prompt 2>/dev/null
    function __aux_preexec --on-event fish_preexec
        printf '\\e]133;C;cmdline_url=%s\\a' (string escape --style=url -- $argv[1])
    end
    function __aux_postexec --on-event fish_postexec
        printf '\\e]133;D;%s\\a' $status
    end
end
`;
// This runs after the user's config. Readiness is separate from the optional command/status marks.
const FISH_READY = `function __aux_first_prompt --on-event fish_prompt
    if not status test-feature mark-prompt 2>/dev/null
        set -l mode plain
        functions -q __aux_preexec __aux_postexec; and set mode marked
        printf '\\e]6973;fish-ready=%s\\a' $mode
    end
    functions -e __aux_first_prompt
end`;
export const SHELL_FILES = Object.freeze({
  'zsh/.zshenv': ZSH_ENV,
  'zsh/aux.zsh': ZSH_MARKS,
  'bash/aux.bash': BASH_RC,
  'fish/vendor_conf.d/aux-shell-integration.fish': FISH_CONF,
});

// The files live in a folder named by their contents, so a shell that started from one version keeps reading it.
const version = createHash('sha256').update(JSON.stringify(SHELL_FILES)).digest('hex').slice(0, 12);
const writing = new Map();
let written;
/** The integration's folder, written once per daemon (and again if the temporary folder was cleaned since). */
export async function shellFilesRoot(root = path.join(tmpdir(), `aux-shell-marks-${version}`)) {
  const pending = writing.get(root);
  if (pending) return pending;
  if (written === root && Object.keys(SHELL_FILES).every(name => existsSync(path.join(root, name)))) return root;
  const done = (async () => {
    for (const [name, text] of Object.entries(SHELL_FILES)) {
      const file = path.join(root, name), temporary = `${file}.${process.pid}.tmp`;
      await mkdir(path.dirname(file), {recursive: true, mode: 0o700});
      await writeFile(temporary, text, {mode: 0o644});
      await rename(temporary, file);
    }
    written = root;
    return root;
  })();
  writing.set(root, done);
  try { return await done; } finally { writing.delete(root); }
}

/** How the terminal starts `shell` (an absolute path) with Aux's marks: the arguments after it, what its environment adds,
 * and whether it marks its commands (`marks`). A shell Aux has no integration for starts as a plain login shell. */
export function shellLaunch(shell, env, root) {
  const name = path.basename(shell).replace(/^-/, '');
  const keep = (variable, saved) => variable in env ? {[saved]: env[variable]} : {};
  if (name === 'zsh') return {args: ['-l'], env: {...keep('ZDOTDIR', 'AUX_SHELL_ZDOTDIR'), ZDOTDIR: path.join(root, 'zsh')}, marks: true};
  if (name === 'bash') return {args: ['--rcfile', path.join(root, 'bash', 'aux.bash'), '-i'], env: {}, marks: true};
  if (name === 'fish') return {args: ['-l', '--init-command', FISH_READY], env: {...keep('XDG_DATA_DIRS', 'AUX_SHELL_XDG_DATA_DIRS'),
    XDG_DATA_DIRS: [root, env.XDG_DATA_DIRS || '/usr/local/share:/usr/share'].join(':')}, marks: true};
  return {args: ['-l'], env: {}, marks: false};
}

// C (the command's output starts) may carry its line (cmdline_url=, URL-encoded; cmdline=, as typed); VS Code's
// integration sends the line apart, in 633;E (escaped as \xHH, then its nonce). D ends it, with its exit status when the shell says.
// OSC 7 (`file://host/path`) reports the shell's current working directory without polling `lsof`.
const MARK = /\x1b\](?:(133|633);([ACDE])((?:;[^\x07\x1b]*)?)|6973;fish-ready=(marked|plain)|7;(file:\/\/[^\x07\x1b]*))(?:\x07|\x1b\\)/g;
// The start of a mark the next read finishes (as long as the terminal keeps output).
const UNFINISHED = /\x1b(?:\](?:1(?:3(?:3(?:;[^\x07\x1b]*\x1b?)?)?)?|6(?:3(?:3(?:;[^\x07\x1b]*\x1b?)?)?|9(?:7(?:3(?:;[^\x07\x1b]*\x1b?)?)?)?)?|7(?:;[^\x07\x1b]*\x1b?)?)?)?$/;
const decodeUrl = text => { try { return decodeURIComponent(text); } catch { return text; } };
const decodeVsCode = text => text.replace(/\\(?:x([0-9a-fA-F]{2})|\\)/g, (match, hex) => hex ? String.fromCharCode(parseInt(hex, 16)) : '\\');
const localHost = hostname().toLowerCase();
const localShortHost = localHost.split('.')[0];

/** Parses an OSC 7 `file://host/path` URI for this Mac, returning the decoded POSIX path or null. */
export function parseOsc7Path(uri) {
  if (typeof uri !== 'string' || !/^file:\/\//i.test(uri)) return null;
  const rest = uri.slice(7);
  const slash = rest.indexOf('/');
  if (slash < 0) return null;
  const host = rest.slice(0, slash).toLowerCase();
  if (host && host !== 'localhost' && host !== localHost && host !== localShortHost && host.split('.')[0] !== localShortHost) return null;
  const decoded = decodeUrl(rest.slice(slash));
  if (!decoded.startsWith('/') || decoded.includes('\0')) return null;
  return decoded.length > 1 && decoded.endsWith('/') ? decoded.slice(0, -1) : decoded;
}

function startLine(fields) {
  for (const field of fields) {
    if (field.startsWith('cmdline_url=')) return decodeUrl(field.slice(12));
    if (field.startsWith('cmdline=')) return field.slice(8);
  }
  return null;
}

/** The marks in `text`, after `carry` (an unfinished mark from the read before): `marks` holds command marks
 * ([{type: 'ready', marked}, {type: 'prompt'}, {type: 'start', line}, {type: 'line', line}, {type: 'end', code}])
 * in order, `cwds` holds any OSC 7 working-directory paths in order (`cwd` is the latest or null), and `carry`
 * is the trailing unfinished escape sequence for the next read. */
export function readMarks(carry, text, keep = 512 * 1024) {
  const scan = carry + text, marks = [], cwds = [];
  let after = 0;
  for (const match of scan.matchAll(MARK)) {
    after = match.index + match[0].length;
    const fields = match[3] ? match[3].slice(1).split(';') : [];
    if (match[4]) marks.push({type: 'ready', marked: match[4] === 'marked'});
    else if (match[5]) {
      const cwd = parseOsc7Path(match[5]);
      if (cwd) cwds.push(cwd);
    } else if (match[2] === 'A') marks.push({type: 'prompt'});
    else if (match[2] === 'C') marks.push({type: 'start', line: startLine(fields)});
    else if (match[2] === 'E' && match[1] === '633') marks.push({type: 'line', line: fields[0] ? decodeVsCode(fields[0]) : null});
    else if (match[2] === 'D') marks.push({type: 'end', code: /^-?\d+$/.test(fields[0] ?? '') ? Number(fields[0]) : null});
  }
  const open = UNFINISHED.exec(scan.slice(after))?.[0] ?? '';
  return {marks, cwd: cwds.at(-1) ?? null, cwds, carry: open.length <= keep ? open : ''};
}

/** The chip's words for a command line: one line, as typed. */
export const commandLabel = line => line ? line.replace(/\s+/g, ' ').trim() || null : null;
