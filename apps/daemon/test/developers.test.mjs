import assert from 'node:assert/strict';
import {chmodSync, mkdirSync, symlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const ran = [], replies = new Map();
const launcher = (file, args, {onStdout}) => {
  ran.push([file, ...args]);
  const reply = replies.get(path.basename(file)) ?? {stdout: '', exitCode: 1};
  if (reply.stdout) onStdout(Buffer.from(reply.stdout));
  return {done: Promise.resolve({exitCode: reply.exitCode, signal: null}), kill() {}};
};
const server = await startTestDaemon({start: {launcher}});
const saved = {HOME: process.env.HOME, SHELL: process.env.SHELL, execPath: process.execPath};
after(async () => {
  const {execPath, ...environment} = saved;
  Object.assign(process.env, environment);
  process.execPath = execPath;
  await server.close();
});
const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
const supported = process.platform === 'darwin' && process.arch === 'arm64';

test('the command as the login shell finds it, its version the first word aux --version prints; an older command than the bundled CLI is an update', {skip: !supported && 'macOS on Apple silicon only'}, async () => {
  process.env.HOME = server.home;
  process.env.SHELL = '/bin/zsh';
  const command = path.join(server.home, 'tools', 'aux');
  mkdirSync(path.dirname(command), {recursive: true});
  writeFileSync(command, '');
  chmodSync(command, 0o755);
  replies.set('zsh', {stdout: `noise from .zshrc\n__AUX_CLI_PATH_BEGIN__\n${command}\n__AUX_CLI_PATH_END__\n`, exitCode: 0});
  replies.set('aux', {stdout: '1.0.0-600 (arm64)\n', exitCode: 0});
  assert.deepEqual(await caller.developers.checkCliInstallation(), {platform: 'darwin-arm64', installCommand: null, installed: true, commandPath: command, currentVersion: '1.0.0-600', latestVersion: null, updateAvailable: false});
  assert.deepEqual(ran.at(-2), ['/bin/zsh', '-ilc', "printf '%s\\n' __AUX_CLI_PATH_BEGIN__; whence -p aux; printf '%s\\n' __AUX_CLI_PATH_END__"]);
  assert.deepEqual(ran.at(-1), [command, '--version']);

  // Not found by the shell: ~/.local/bin/aux; a version that fails is null.
  replies.set('zsh', {stdout: '__AUX_CLI_PATH_BEGIN__\n__AUX_CLI_PATH_END__\n', exitCode: 0});
  replies.set('aux', {stdout: '', exitCode: 1});
  const linked = path.join(server.home, '.local', 'bin', 'aux');
  mkdirSync(path.dirname(linked), {recursive: true});
  writeFileSync(linked, '');
  assert.deepEqual(await caller.developers.checkCliInstallation(), {platform: 'darwin-arm64', installCommand: null, installed: true, commandPath: linked, currentVersion: null, latestVersion: null, updateAvailable: false});

  // Found nowhere; two paths from the shell are not one.
  replies.set('zsh', {stdout: `__AUX_CLI_PATH_BEGIN__\n${command}\n${command}\n__AUX_CLI_PATH_END__\n`, exitCode: 0});
  process.env.HOME = path.join(server.home, 'elsewhere');
  assert.deepEqual(await caller.developers.checkCliInstallation(), {platform: 'darwin-arm64', installCommand: null, installed: false, commandPath: null, currentVersion: null, latestVersion: null, updateAvailable: false});
});

test('an aux on PATH older than the CLI bundled in this app is an update; the bundled one, or a newer one, is not', {skip: !supported && 'macOS on Apple silicon only'}, async () => {
  process.env.HOME = server.home;
  process.env.SHELL = '/bin/zsh';
  const app = path.join(server.home, 'bundle', 'apps');
  const bundled = path.join(app, 'cli', 'Aux CLI.app', 'Contents', 'MacOS', 'aux-cli');
  const old = path.join(server.home, 'old', 'aux'), linked = path.join(server.home, 'linked', 'aux');
  for (const file of [bundled, old]) {
    mkdirSync(path.dirname(file), {recursive: true});
    writeFileSync(file, '');
    chmodSync(file, 0o755);
  }
  mkdirSync(path.dirname(linked), {recursive: true});
  symlinkSync(bundled, linked);
  process.execPath = path.join(app, 'daemon', 'Aux Daemon.app', 'Contents', 'MacOS', 'aux-daemon');
  const status = async (command, version) => {
    replies.set('zsh', {stdout: `__AUX_CLI_PATH_BEGIN__\n${command}\n__AUX_CLI_PATH_END__\n`, exitCode: 0});
    replies.set('aux', {stdout: `${version} (arm64)\n`, exitCode: 0});
    const {installed, currentVersion, latestVersion, updateAvailable} = await caller.developers.checkCliInstallation();
    return {installed, currentVersion, latestVersion, updateAvailable};
  };
  replies.set('aux-cli', {stdout: '1.0.0-665 (arm64)\n', exitCode: 0});
  assert.deepEqual(await status(old, '1.0.0-610'), {installed: true, currentVersion: '1.0.0-610', latestVersion: '1.0.0-665', updateAvailable: true});
  assert.deepEqual(await status(linked, '1.0.0-665'), {installed: true, currentVersion: '1.0.0-665', latestVersion: '1.0.0-665', updateAvailable: false});
  assert.deepEqual(await status(old, '1.0.0-700'), {installed: true, currentVersion: '1.0.0-700', latestVersion: '1.0.0-665', updateAvailable: false});
  replies.delete('aux-cli');
});
