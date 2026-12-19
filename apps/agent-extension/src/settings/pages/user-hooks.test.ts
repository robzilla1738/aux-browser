// Lifecycle hooks: a draft and the rule it saves as, what keeps it from saving, and each row's words.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {draftOf, hookLine, hookProblem, hookTag, hookTitle, parseHeaders, ruleOf, withHook, withoutHook, type UserHookRule} from './user-hooks.ts';

const rule = (more: Partial<UserHookRule> = {}): UserHookRule => ({id: 'h1', event: 'PreToolUse', command: './check.sh', ...more});

test('a rule round-trips through its draft; the default timeout and empty fields are left out', () => {
  const webhook: UserHookRule = {id: 'h1', event: 'PreToolUse', name: 'Notify', matcher: 'bash|edit_file', url: 'https://hooks.example.com/x', headers: {Authorization: 'Bearer a:b'}, timeoutMs: 90_000, enabled: false};
  assert.deepEqual(ruleOf(draftOf(webhook), 'h1'), webhook);
  assert.deepEqual(ruleOf(draftOf(rule()), 'h1'), {...rule(), enabled: true});
  assert.deepEqual(draftOf(), {event: 'PreToolUse', name: '', matcher: '', kind: 'command', command: '', url: '', headers: '', timeout: '30', enabled: true});
});

test('headers are Key: Value per line', () => {
  assert.deepEqual(parseHeaders('X-A: 1\n\nX-B:two: parts'), {headers: {'X-A': '1', 'X-B': 'two: parts'}});
  assert.deepEqual(parseHeaders('X-A: 1\nbroken'), {line: 2});
});

test('what keeps a draft from saving', () => {
  const draft = draftOf(rule());
  assert.equal(hookProblem(draft), undefined);
  assert.equal(hookProblem({...draft, command: ' '}), 'Enter a command to run.');
  assert.equal(hookProblem({...draft, kind: 'url', url: 'ftp://x'}), 'Enter an http or https URL.');
  assert.equal(hookProblem({...draft, kind: 'url', url: 'https://x.dev', headers: 'nope'}), 'Header line 1 needs the form Key: Value.');
  assert.equal(hookProblem({...draft, matcher: '('}), 'The matcher is not a valid regular expression.');
  assert.equal(hookProblem({...draft, timeout: '0'}), 'Timeout must be 1 to 300 seconds.');
  assert.equal(hookProblem({...draft, timeout: '0.5'}), 'Timeout must be 1 to 300 seconds.');
  assert.equal(hookProblem({...draft, timeout: '301'}), 'Timeout must be 1 to 300 seconds.');
  assert.equal(hookProblem({...draft, timeout: '1'}), undefined);
  assert.equal(hookProblem({...draft, timeout: '300'}), undefined);
});

test('a row’s title, tag and line', () => {
  assert.deepEqual([hookTitle(rule()), hookTag(rule()), hookLine(rule())], ['PreToolUse', '', './check.sh']);
  const named = rule({name: 'Lint', matcher: 'edit_file', timeoutMs: 45_000});
  assert.deepEqual([hookTitle(named), hookTag(named), hookLine(named)], ['Lint', 'PreToolUse · edit_file', './check.sh · 45s']);
});

test('a saved rule replaces its own or is added; a deleted one leaves', () => {
  const list = [rule(), rule({id: 'h2'})];
  assert.deepEqual(withHook(list, rule({enabled: false})).map(each => each.enabled), [false, undefined]);
  assert.equal(withHook(list, rule({id: 'h3'})).length, 3);
  assert.deepEqual(withoutHook(list, 'h1').map(each => each.id), ['h2']);
});
