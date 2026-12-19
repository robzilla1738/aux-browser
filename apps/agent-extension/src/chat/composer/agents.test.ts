import assert from 'node:assert/strict';
import {test} from 'node:test';
import {agentId, chatAgents, chosenAgent, commandItems, commandRun, customCommandIn, expandTemplate, type AgentFile, type AgentFiles, type CommandFile} from './agents.ts';

const base = {description: '', source: 'aux' as const, path: '/x.md', enabled: true, notes: []};
const command = (name: string, more: Partial<CommandFile> = {}): CommandFile => ({...base, kind: 'command', name, template: 'Do $ARGUMENTS', subagent: false, ...more});
const agent = (name: string, mode: AgentFile['mode'], more: Partial<AgentFile> = {}): AgentFile => ({...base, kind: 'agent', name, mode, prompt: 'p', ...more});

test('a template takes the whole text, each word, a quoted phrase as one word, and the last placeholder takes the rest', () => {
  assert.equal(expandTemplate('Fix issue $ARGUMENTS now', ' 123 fast '), 'Fix issue 123 fast now');
  assert.equal(expandTemplate('Review $1 for $2', '"pull request 4" security and speed'), 'Review pull request 4 for security and speed');
  assert.equal(expandTemplate('A $1, B $2, C $3', 'one'), 'A one, B , C ');
  assert.equal(expandTemplate('Summarise the day.', 'with links'), 'Summarise the day.\n\nwith links', 'with no placeholder, what was typed follows');
  assert.equal(expandTemplate('Run !`git status` on @README.md for $1', 'me'), 'Run !`git status` on @README.md for me', 'shell lines and @files stay text');
});

test('the person’s commands follow the built-ins, which keep their names; one turned off or overridden is not offered', () => {
  const files: AgentFiles = {agents: [], problems: [], commands: [command('git:pr', {description: 'Open a PR'}), command('clear'), command('old', {enabled: false}), command('git:pr', {overriddenBy: '/y.md'}), command('hint', {argumentHint: '[title]'})]};
  assert.deepEqual(commandItems(files, ['clear', 'new']), [
    {id: 'custom:git:pr', name: 'git:pr', group: 'Commands', detail: 'Open a PR'}, {id: 'custom:hint', name: 'hint', group: 'Commands', detail: '[title]'}]);
  assert.deepEqual(customCommandIn('/git:pr  add tests ', files, ['clear'])?.rest, 'add tests');
  assert.equal(customCommandIn('/clear', files, ['clear']), undefined);
  assert.equal(customCommandIn('/old', files, ['clear']), undefined);
});

test('a command’s agent and model are for its run only: a different one runs it in a sub-agent; the chat keeps its own', () => {
  const files: AgentFiles = {problems: [], commands: [], agents: [agent('writer', 'primary'), agent('checker', 'subagent'), agent('both', 'all'), agent('hidden', 'all', {hidden: true})]};
  assert.deepEqual(chatAgents(files).map(each => each.name), ['writer', 'both']);
  const haiku = {provider: 'anthropic', modelId: 'claude-haiku'}, has = () => true, chat = {agent: 'aux/both', model: {provider: 'muse', modelId: 'ember'}};
  assert.deepEqual(commandRun(command('plain'), 'the API', files, chat, has), {text: 'Do the API'}, 'nothing of its own: sent in the chat');
  assert.deepEqual(commandRun(command('same', {agent: 'both'}), 'x', files, chat, has), {text: 'Do x'}, 'the chat’s own agent: sent in the chat');
  const handed = commandRun(command('check', {agent: 'checker', selection: haiku}), 'the diff', files, chat, has);
  assert.deepEqual(handed, {text: 'Use the subagent tool to hand this to the checker agent on model anthropic/claude-haiku, then tell me what it reports:\n\nDo the diff'});
  assert.deepEqual(commandRun(command('fast', {selection: haiku}), '', files, chat, () => false), {text: 'Do '}, 'a model the account lacks is left out');
  assert.match((commandRun(command('bg', {subagent: true}), '', files, chat, has) as {text: string}).text, /^Use the subagent tool to hand this to a sub-agent, then tell me what it reports:\n\nDo $/);
  assert.match((commandRun(command('doc', {agent: 'writer'}), '', files, chat, has) as {refusal: string}).refusal, /works only as a chat’s agent/, 'a chat-only agent is never switched to behind the person’s back');
  assert.match((commandRun(command('gone', {agent: 'nobody'}), '', files, chat, has) as {refusal: string}).refusal, /missing or turned off/);
});

test('the agent a chat chose is that file, by source and name; another file of the name never stands in', () => {
  const files: AgentFiles = {problems: [], commands: [], agents: [agent('reviewer', 'all'), agent('reviewer', 'all', {source: 'project-claude', overriddenBy: '/x.md'}), agent('off', 'all', {enabled: false})]};
  assert.equal(chosenAgent(files, 'aux/reviewer')?.source, 'aux');
  assert.equal(chosenAgent(files, 'claude/reviewer'), undefined, 'gone from that source: missing, not the other one');
  assert.equal(chosenAgent(files, 'aux/off'), undefined, 'turned off: missing');
  assert.equal(agentId({source: 'project-claude', name: 'git:pr'}), 'project-claude/git:pr');
});
