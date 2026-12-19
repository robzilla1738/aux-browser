/* See THIRD_PARTY.md for applicable source credits. */
import {existsSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {run, toolEnv, which} from './code-git.mjs';

/* See THIRD_PARTY.md for applicable source credits. */
export const OPEN_TARGETS = Object.freeze([
  {id: 'cursor', label: 'Cursor', commands: ['cursor'], app: 'Cursor', scheme: 'cursor', style: 'goto'},
  {id: 'vscode', label: 'VS Code', commands: ['code'], app: 'Visual Studio Code', scheme: 'vscode', style: 'goto'},
  {id: 'vscode-insiders', label: 'VS Code Insiders', commands: ['code-insiders'], app: 'Visual Studio Code - Insiders', scheme: 'vscode-insiders', style: 'goto'},
  {id: 'vscodium', label: 'VSCodium', commands: ['codium'], app: 'VSCodium', scheme: 'vscodium', style: 'goto'},
  {id: 'windsurf', label: 'Windsurf', commands: ['windsurf'], app: 'Windsurf', scheme: 'windsurf', style: 'goto'},
  {id: 'zed', label: 'Zed', commands: ['zed'], app: 'Zed', scheme: 'zed', style: 'direct-path'},
  {id: 'sublime', label: 'Sublime Text', commands: ['subl'], app: 'Sublime Text', style: 'direct-path'},
  {id: 'xcode', label: 'Xcode', commands: ['xed'], app: 'Xcode', style: 'xed'},
  ...[['idea', 'IntelliJ IDEA'], ['webstorm', 'WebStorm'], ['pycharm', 'PyCharm'], ['goland', 'GoLand'], ['rider', 'Rider'], ['rubymine', 'RubyMine'],
    ['phpstorm', 'PhpStorm'], ['clion', 'CLion'], ['rustrover', 'RustRover']].map(([id, label]) => ({id, label, commands: [id], style: 'line-column'})),
  {id: 'finder', label: 'Finder', kind: 'finder'},
  {id: 'terminal', label: 'Terminal', app: 'Terminal', kind: 'terminal'},
  {id: 'iterm', label: 'iTerm', app: 'iTerm', kind: 'terminal'},
  {id: 'warp', label: 'Warp', app: 'Warp', kind: 'terminal'},
].map(target => Object.freeze({kind: 'editor', ...target})));

/* See THIRD_PARTY.md for applicable source credits. */
export function editorArgs(target, folder, file, line, column) {
  const at = file && line ? `${file}:${line}${column ? `:${column}` : ''}` : file;
  if (target.style === 'line-column') return file && line ? ['--line', String(line), ...(column ? ['--column', String(Math.max(0, column - 1))] : []), file] : [file ?? folder];
  if (target.style === 'xed') return file && line ? ['-l', String(line), file] : [file ?? folder];
  if (target.style === 'goto') return file ? [folder, ...(line ? ['--goto', at] : [file])] : [folder];
  return file ? [folder, at] : [folder];
}

/** What's installed, read again after a minute, and opening one. */
export function createOpenIn({refuse}) {
  let installed = null;
  const openTargets = async () => {
    if (installed && Date.now() - installed.at < 60_000) return installed.value;
    const {PATH} = await toolEnv(), app = name => [`/Applications/${name}.app`, path.join(homedir(), 'Applications', `${name}.app`), `/System/Applications/Utilities/${name}.app`]
      .find(file => existsSync(file));
    const value = OPEN_TARGETS.flatMap(target => {
      const cli = target.commands?.map(command => which(command, PATH)).find(Boolean) ?? null, bundle = target.app ? app(target.app) : null;
      return target.kind === 'finder' || cli || bundle ? [{...target, cli, bundle}] : [];
    });
    installed = {at: Date.now(), value};
    return value;
  };
  /** Opens `folder`, or a file in it at a line, with the target the user picked. */
  const openIn = async (folder, input) => {
    const target = (await openTargets()).find(entry => entry.id === input.target);
    if (!target) throw refuse('NOT_FOUND', 'That app isn’t installed.');
    const file = input.path ? path.resolve(folder, input.path) : null;
    if (file && (path.relative(folder, file).startsWith('..') || path.isAbsolute(path.relative(folder, file)))) throw refuse('BAD_REQUEST', 'That file isn’t in this chat’s folder.');
    if (target.kind === 'finder' && !existsSync(file ?? folder)) throw refuse('NOT_FOUND', file ? 'File not found.' : 'Folder not found.');
    const [command, args] = target.kind === 'finder' ? ['/usr/bin/open', file ? ['-R', file] : [folder]]
      : target.kind === 'terminal' ? ['open', ['-a', target.bundle, folder]]
        : target.cli ? [target.cli, [...(target.id === 'cursor' ? ['--classic'] : []), ...editorArgs(target, folder, file, input.line, input.column)]]
          : target.scheme && file && input.line ? ['open', [`${target.scheme}://file${file}:${input.line}${input.column ? `:${input.column}` : ''}`]]
            : ['open', ['-a', target.bundle, file ?? folder]];
    const result = await run(command, args, {timeout: 15_000});
    if (result.code !== 0) throw refuse('BAD_REQUEST', result.stderr.trim() || `${target.label} didn’t open.`);
    return {opened: true};
  };
  return {openTargets, openIn};
}
