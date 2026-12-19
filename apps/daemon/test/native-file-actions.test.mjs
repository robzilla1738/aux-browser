import assert from 'node:assert/strict';
import {mkdirSync, writeFileSync, symlinkSync, chmodSync, realpathSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon, tempHome} from './helpers.mjs';

const server = await startTestDaemon(), api = await server.running.api(), {daemon} = server.running;
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
const paths = daemon.data.paths, outside = tempHome('aux-native-file-actions-');
const chat = await caller.sessions.create({accountId: 0, title: 'Native file actions'}), id = chat.id ?? chat.session.id;
const root = path.join(paths.accountTaskRoot(0), 'sessions', id, 'artifacts'), memory = path.join(paths.accountTaskRoot(0), 'memory');
mkdirSync(root, {recursive:true}); mkdirSync(memory,{recursive:true});
const report = path.join(root, 'report.txt'), note = path.join(memory, 'MEMORY.md');
writeFileSync(report, 'Synthetic report.'); writeFileSync(note, 'Synthetic memory.');
const profileId = '753af127-eec2-4fb9-8269-ccaa78325bce';
assert.equal(daemon.data.accounts.ensureProfileAccount({profileId, profilePath: path.join(paths.controlHome, 'Default'), boundAccountId: 0}).id, 0);
const calls = [], launched = [], originalBinding = process._linkedBinding, originalLauncher = daemon.launcher;
let refusal;
process._linkedBinding = function (name) {
  if (name !== 'aux_owned_native') return originalBinding.call(this, name);
  return {run(command, text) {
    assert.equal(command, 'file-action'); const input = JSON.parse(text); calls.push(input);
    assert.equal(input.identity.account.id, input.accountId);
    assert.equal(input.identity.profileBinding.accountId, input.accountId);
    assert.equal(input.identity.profileBinding.profileId, profileId);
    if (refusal) return JSON.stringify(refusal);
    return JSON.stringify({success:true,...input.action === 'list-apps' && {apps:[{appName:'TextEdit',appPath:'/System/Applications/TextEdit.app',default:true,iconDataUrl:'data:image/png;base64,fixture'}]}});
  }};
};
daemon.launcher = (file, args) => {
  launched.push([file,...args]);
  return {done:Promise.resolve({exitCode:0,signal:null}),kill(){}};
};
after(async()=>{process._linkedBinding=originalBinding;daemon.launcher=originalLauncher;await server.close();outside.remove();});
async function call(procedure, input, method = 'POST') {
  const target = '/trpc/meta.'+procedure;
  const value = {accountId:0,...input};
  const reply = method === 'GET' ? await server.authorized('GET',target+'?input='+encodeURIComponent(JSON.stringify(value))) : await server.authorized('POST',target,{body:value});
  return reply.body.result ? reply.body.result.data ?? null : {error:reply.body.error.message,code:reply.body.error.data.code};
}

test('private chat outputs and memory use native exact-file actions, with no child process exemption', async()=>{
  for (const mode of ['open','reveal']) assert.equal(await call('open',{path:'artifacts/report.txt',session:{id},mode}),null);
  assert.equal(await call('copyFile',{path:report,session:{id}}),null);
  assert.equal(await call('openWith',{path:report,session:{id},appPath:'/System/Applications/TextEdit.app'}),null);
  assert.equal(await call('open',{path:note}),null);
  const listed = await call('listOpenApps',{path:report,session:{id}},'GET');
  assert.equal(listed.apps[0].appName,'TextEdit');
  assert.deepEqual(calls.map(value=>value.action),['open','reveal','copy','open-with','open','list-apps']);
  assert.ok(calls.slice(0,4).every(value=>value.sessionId===id && value.path===realpathSync(report)));
  assert.equal(calls[4].path,realpathSync(note)); assert.equal(calls[4].sessionId,undefined);
  assert.deepEqual(launched,[]);
});

test('native identity/app failures remain failures, without a subprocess fallback', async()=>{
  for (const error of [{error:'The selected file or account changed. Try again.',code:'CONFLICT'},{error:'App not found',code:'NOT_FOUND'},{error:'Path is outside the allowed folders.',code:'FORBIDDEN'}]) {
    refusal=error;
    assert.deepEqual(await call('openWith',{path:report,session:{id},appPath:'/System/Applications/TextEdit.app'}),error);
  }
  refusal=undefined;
  assert.deepEqual(launched,[]);
});

test('out-of-scope paths are refused before native file actions; a file that runs code opens only with an app the person picks', async()=>{
  const secret=path.join(outside.home,'not-granted.txt');writeFileSync(secret,'Synthetic denied file.');
  const script=path.join(root,'launch.command'), executable=path.join(root,'marked');
  writeFileSync(script,'echo synthetic');writeFileSync(executable,'synthetic');chmodSync(executable,0o700);
  const before=calls.length;
  assert.equal((await call('open',{path:secret,session:{id}})).code,'FORBIDDEN');
  for (const file of [script,executable]) assert.equal((await call('open',{path:file,session:{id}})).code,'FORBIDDEN');
  assert.equal(calls.length,before);
  // Open with is the person's own choice of app: the native route gets it, with no runs-code flag.
  for (const file of [script,executable]) await call('openWith',{path:file,session:{id},appPath:'/System/Applications/TextEdit.app'});
  assert.deepEqual(calls.slice(before).map(each=>[each.action,each.approved]),[['open-with',undefined],['open-with',undefined]]);
  assert.equal(await call('open',{path:script,session:{id},mode:'reveal'}),null);
  assert.equal(calls.at(-1).action,'reveal');
});

test('a link within a private root remains in the native request for deny-only descriptor validation', async()=>{
  const alias=path.join(root,'alias.txt');symlinkSync(report,alias);
  refusal={error:'The selected file or account changed. Try again.',code:'CONFLICT'};
  assert.deepEqual(await call('open',{path:alias,session:{id}}),refusal);
  assert.equal(calls.at(-1).path,path.join(realpathSync(root),'alias.txt'));
  refusal=undefined;
});

test('pure letter-case differences on case-insensitive APFS normalize to exact disk casing for native reveal', async()=>{
  if (process.platform !== 'darwin') return;
  const before = calls.length;
  assert.equal(await call('open', {path: 'artifacts/REPORT.TXT', session: {id}, mode: 'reveal'}), null);
  assert.equal(calls.length, before + 1);
  assert.equal(calls.at(-1).action, 'reveal');
  assert.equal(calls.at(-1).path, realpathSync(report));
});

test('selectNativeProfileBinding prefers a valid registered Default/UUID binding over stale or incomplete entries', async()=>{
  const {selectNativeProfileBinding} = await import('../src/native-file-actions.ts');
  const stale = {profileId: 'Default', accountId: 0, updatedAt: 999};
  const incomplete = {profileId: '00000000-0000-4000-8000-000000000001', accountId: 0, updatedAt: 500};
  const isolated = {profileId: '00000000-0000-4000-8000-000000000002', accountId: 0, profilePath: '/Users/test/Aux/Profile 1', profileIndex: 1, updatedAt: 600};
  const primary = {profileId: '00000000-0000-4000-8000-000000000003', accountId: 0, profilePath: '/Users/test/Aux/Default', profileIndex: 0, updatedAt: 400};
  assert.equal(
    selectNativeProfileBinding({
      [stale.profileId]: stale,
      [incomplete.profileId]: incomplete,
      [isolated.profileId]: isolated,
      [primary.profileId]: primary,
    }, 0)?.profileId,
    primary.profileId,
  );
  // Without Default, selects valid isolated Space binding over incomplete/stale ones.
  assert.equal(
    selectNativeProfileBinding({
      [stale.profileId]: stale,
      [incomplete.profileId]: incomplete,
      [isolated.profileId]: isolated,
    }, 0)?.profileId,
    isolated.profileId,
  );
  // Stale/incomplete bindings that Swift would reject are never selected.
  assert.equal(
    selectNativeProfileBinding({
      [stale.profileId]: stale,
      [incomplete.profileId]: incomplete,
    }, 0),
    undefined,
  );
});
