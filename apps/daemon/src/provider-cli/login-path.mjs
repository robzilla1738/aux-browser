/** The login shell's PATH, for everything that asks a shell for it: the CLI detector (detect.mjs) and the daemon's
 * own helper for MCP servers and ffmpeg (mcp/mcp.ts). Nothing here starts a process. */
import path from 'node:path';

const START = '__AUX_PATH_START__', END = '__AUX_PATH_END__';

/** A login shell's arguments that print its PATH between two markers, clear of whatever its rc files print. */
export const LOGIN_PATH_ARGS = Object.freeze(['-ilc', `echo ${START}; /usr/bin/printenv PATH; echo ${END}`]);

/** The PATH in what that shell printed (fish, zsh and bash all export it colon-joined), less its relative entries
 * (`.`, `node_modules/.bin`, an empty one): those name a folder only from where the shell stood, and one of them
 * must not cost the rest (nvm, fnm and asdf installs live there). Null when the shell printed no PATH. */
export function loginPathOf(printed) {
  const start = printed.indexOf(START), end = printed.indexOf(END, start);
  if (start < 0 || end < 0) return null;
  const value = printed.slice(start + START.length, end).trim().split('\n').pop()?.trim();
  return value?.split(':').filter(entry => path.isAbsolute(entry)).join(':') || null;
}
