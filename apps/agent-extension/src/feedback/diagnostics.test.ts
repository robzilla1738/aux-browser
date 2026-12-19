import assert from 'node:assert/strict';
import test from 'node:test';
import {diagnosticDraft, diagnosticReport} from './diagnostics.ts';

const build = {version: '1.0.0 (673)', system: '15.7.7'};
const health = {service: 'aux-daemon', version: '1.0.0-673', ready: true, pid: 123,
  host: 'secret-mac.ts.net', detail: 'secret token'};
test('diagnostics choose the installed-build playbook and include only the reviewed facts', () => {
  assert.match(diagnosticReport({...build, service: undefined}), /\(673\)[\s\S]*Unavailable[\s\S]*aux status/);
  assert.match(diagnosticReport({...build, service: {...health, ready: false}}), /Starting[\s\S]*finish starting/);
  const missing = diagnosticReport({...build, service: health, model: {provider: 'openai-codex', modelId: 'gpt-5'}, available: false, cliState: 'not-installed'});
  assert.match(missing, /CLI missing[\s\S]*Install or update/);
  assert.doesNotMatch(missing, /secret|123/);
  const disconnected = diagnosticReport({...build, service: health, remote: 'errored'});
  assert.match(disconnected, /Disconnected[\s\S]*paired Mac/);
});

test('a diagnostic draft stays with the intended account and expires', () => {
  let value = JSON.stringify({accountId: 5, at: 10, text: 'Reviewed evidence'});
  const storage = {getItem: () => value} as unknown as Storage;
  const id = '74039a3c-0718-440c-95dc-7db06c6cc98a';
  assert.equal(diagnosticDraft(storage, id, 5, 12), 'Reviewed evidence');
  assert.equal(diagnosticDraft(storage, id, 2, 12), undefined);
  assert.equal(diagnosticDraft(storage, id, 5, 3_600_011), undefined);
  value = '{';
  assert.equal(diagnosticDraft(storage, id, 5, 12), undefined);
});
