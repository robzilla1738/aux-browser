import assert from 'node:assert/strict';
import {test} from 'node:test';
import {widgetTool} from '../src/tools/widget.ts';
import {widgetSummary} from '../src/widgets/model.ts';
import {smallToolCatalog} from '../src/engine/model-tools.ts';
import {chatToolset} from '../src/engine/toolset.ts';
import {buildSystemPrompt} from '../src/prompts/system.ts';
import {buildCliPrompt} from '../src/prompts/cli.ts';
import {MCP_TOOLS} from '../src/provider-cli/aux-daemon.mjs';

test('chat previews reference a saved widget, revisioned edits preserve pins, routines publish data', async () => {
  let current;
  const tool = widgetTool(0, async () => ({
    list: async account => {
      assert.equal(account, 0);
      return {enabled: true, widgets: [current]};
    },
    save: async (account, {id, spec, revision}) => {
      assert.equal(account, 0);
      assert.equal(id, current?.id);
      if (revision !== current?.revision) throw Error('Stale revision');
      return current = {...spec, id: 'local', revision: (revision ?? 0) + 1};
    },
    publish: async (account, id, data) => {
      assert.deepEqual([account, id], [0, 'local']);
      return current = {...current, data};
    },
    refresh: async (account, id) => {
      assert.deepEqual([account, id], [0, 'local']);
      return {...current, error: 'offline'};
    },
  }));
  const execute = input => tool.execute('call', input);
  const created = await execute({action: 'create', accountId: 99, spec: {
    title: 'Inbox', kind: 'list', source: {kind: 'agent'}, pins: {mini: true}, secret: 'never copy',
  }});
  assert.deepEqual(created.details, {kind: 'widget', action: 'create', widgetId: 'local', title: 'Inbox'});
  assert.deepEqual(current.pins, {home: false, mini: true});
  assert.equal(current.secret, undefined);
  await execute({action: 'pin', id: 'local', surface: 'home'});
  const position = {dock: 'free', x: 0.72, y: 1, width: 288, height: 210};
  await execute({action: 'update', id: 'local', spec: {position}});
  await assert.rejects(execute({action: 'update', id: 'local', spec: {position: {...position, x: 3}}}), /placement/);
  await assert.rejects(execute({action: 'update', id: 'local', revision: 1, spec: {title: 'Stale'}}), /Stale/);
  await execute({action: 'update', id: 'local', spec: {size: 'wide', actions: [{kind: 'routine', label: 'Update', target: 'r1'}]}});
  assert.deepEqual(current.position, position);
  assert.equal(current.title, 'Inbox');
  assert.equal(current.actions[0].target, 'r1');
  assert.deepEqual(current.pins, {home: true, mini: true});
  const data = [{label: 'Urgent', value: 3}];
  await execute({action: 'publish', id: 'local', data});
  assert.deepEqual(JSON.parse((await execute({action: 'inspect', id: 'local'})).content[0].text).data, data);
  assert.equal(JSON.parse((await execute({action: 'refresh', id: 'local'})).content[0].text).error, 'offline');
  assert.equal(JSON.parse((await execute({action: 'list'})).content[0].text).widgets[0].data, undefined);
});

test('chat edits patch appearance without replacing custom HTML, other styles or pins', async () => {
  let current;
  const widget = widgetTool(0, async () => ({
    list: async () => ({enabled: true, widgets: [current]}),
    save: async (_account, {spec}) => current = {...spec, id: 'custom', revision: (current?.revision ?? 0) + 1},
  }));
  const html = '<script>document.body.textContent = window.widgetData</script>', compactHtml = '<b>Compact</b>';
  const appearance = {preset: 'orchid', fill: 'glow', hideTitle: true, radius: 10};
  await widget.execute('create', {action: 'create', spec: {
    title: 'Custom', kind: 'custom', source: {kind: 'manual', data: 12}, html, compactHtml, appearance, font: 'mono',
  }});
  const update = patch => widget.execute('edit', {action: 'update', id: 'custom', spec: {appearance: patch}});
  await update({radius: 0, hideTitle: false});
  await widget.execute('pin', {action: 'pin', id: 'custom', surface: 'mini'});
  const result = await widget.execute('inspect', {action: 'inspect', id: 'custom'});
  assert.deepEqual(JSON.parse(result.content[0].text).appearance, {...appearance, radius: 0, hideTitle: false});
  await assert.rejects(update({textScale: 0}), /textScale/);
  await assert.rejects(update([]), /object/);
  await update({});
  assert.deepEqual(current.appearance, {});
  assert.deepEqual([current.html, current.compactHtml, current.font, current.pins.mini], [html, compactHtml, 'mono', true]);
});

test('chat and CLI expose widgets and routines with existing access controls', () => {
  const host = {controlHome: 'control', taskHome: 'task', accountRoot: 'task/u/0', accountId: 0, saveToolState() {}, widgets: async () => assert.fail()};
  const toolset = extra => chatToolset({id: 'test', cwd: process.cwd(), permissionMode: 'guard', ...extra}, host);
  const verdict = (extra, action) => toolset(extra).permit({tool: 'widget', args: {action}}).verdict;
  assert.ok(MCP_TOOLS.includes('widget'));
  assert.ok(toolset({trigger: {type: 'routine'}}).names.includes('widget'));
  assert.ok(!toolset({trigger: {type: 'onboarding'}}).names.includes('widget'));
  for (const extra of [{permissionMode: 'read-only'}, {permissionMode: 'full-access', toolState: {plan: true}}]) {
    assert.equal(verdict(extra, 'describe'), 'allow');
    assert.equal(verdict(extra, 'inspect'), 'allow');
    assert.equal(verdict(extra, 'publish'), 'deny');
  }
  assert.equal(verdict({}, 'create'), 'allow');
  assert.equal(verdict({permissionMode: 'full-access'}, 'publish'), 'allow');
  assert.equal(verdict({permission: {rules: {deny: [{type: 'tool', tool: 'widget'}]}}}, 'create'), 'deny');
  for (const prompt of [buildCliPrompt, buildSystemPrompt]) {
    const base = {harness: 'agent', agent: {}, chat: {timeZone: 'America/Chicago'}};
    assert.match(prompt({...base, tools: ['widget', 'routine_update']}), /action=publish/);
    const instructions = prompt({...base, tools: ['widget']});
    assert.match(instructions, /spec\.appearance/);
    assert.match(instructions, /intent=track/);
    assert.match(instructions, /localStorage/);
    assert.doesNotMatch(prompt({...base, tools: ['routine_update']}), /action=publish/);
  }
});

test('widget summaries use the selected provider/model and no tools or CLI chat session', async () => {
  const seen = [];
  const models = {
    resolve: async (id, provider) => ({model: {id, provider, api: 'aux-provider-cli', contextWindow: 4096, maxTokens: 4096}}),
    streamSimple(model, context, options) {
      seen.push([model.provider, model.id]);
      assert.equal(options.noTools, true);
      assert.equal(options.sessionId, undefined);
      assert.equal(context.tools, undefined);
      assert.match(JSON.stringify(context), /42/);
      return {result: async () => ({content: [{type: 'text', text: ' 42 '}], stopReason: 'stop', usage: {totalTokens: 36}})};
    },
  };
  const input = {widgetId: 'w', data: 42, prompt: 'Show the value', signal: new AbortController().signal};
  const fallback = async () => ({provider: 'default', modelId: 'a'});
  assert.deepEqual(await widgetSummary(models, 0, {...input, model: 'selected/org/model'}, fallback), {summary: '42', tokens: 36});
  await widgetSummary(models, 0, input, fallback);
  await assert.rejects(widgetSummary(models, 0, {...input, model: 'invalid'}, fallback));
  assert.deepEqual(seen, [['selected', 'org/model'], ['default', 'a']]);
});

test('compact models can load widget instructions and deferred tool_call can create', async () => {
  const appearance = {preset: 'lime', chart: 'bars', textScale: 110};
  const widget = widgetTool(0, async () => ({
    save: async (account, {spec}) => {
      assert.deepEqual(spec.appearance, appearance);
      return {...spec, id: 'w', revision: 1};
    },
  }));
  const catalog = smallToolCatalog([widget], 4096, {force: true});
  await catalog.tools().find(tool => tool.name === 'select_tools').execute('select', {names: ['widget']});
  assert.match(catalog.declarations().find(item => item.name === 'widget').description, /action=describe/);
  const call = smallToolCatalog([widget], 32000, {force: true}).tools().find(tool => tool.name === 'tool_call');
  const run = args => call.execute('test', {name: 'widget', arguments: args});
  const description = await run({action: 'describe'});
  assert.match(description.content[0].text, /window.widgetData/);
  assert.match(description.content[0].text, /spec\.appearance/);
  assert.match(description.content[0].text, /compactHtml/);
  assert.match(description.content[0].text, /appearance\.clock=calendar/);
  assert.deepEqual(widget.parameters.properties.spec.properties.appearance.properties.clock.enum, ['digital', 'analog', 'calendar']);
  for (const dock of ['below', 'top', 'bottom', 'left', 'right', 'free']) {
    const result = await run({action: 'create', spec: {title: 'Week', kind: 'trend', source: {kind: 'manual', data: [3, 6]}, appearance, position: {dock}}});
    assert.equal(JSON.parse(result.content[0].text).position.dock, dock);
    assert.equal(result.details.results[0].details.widgetId, 'w');
    assert.equal(result.details.results[0].details.title, 'Week');
  }
});

test('connected research prepares a real routine carrying the widget id and the task without embedding private widget data', async () => {
  const saved = {title: 'Inbox', id: 'w1', source: {kind: 'agent'}, data: 'private sample'};
  const widget = widgetTool(0, async () => ({list: async () => ({enabled: true, widgets: [saved]})}));
  const input = {action: 'prepareRoutine', id: 'w1', task: 'Read my calendar to find the next event.', rrule: 'FREQ=DAILY;BYHOUR=9'};
  const prepared = JSON.parse((await widget.execute('draft', input)).content[0].text);
  assert.equal(prepared.scheduled, false);
  let created;
  const chat = chatToolset({id: 'parent', cwd: process.cwd(), permissionMode: 'full-access'}, {
    controlHome: 'control', taskHome: 'task', accountRoot: 'task/u/0', accountId: 0, saveToolState() {},
    routines: {
      accessMode: () => 'full-access', lastUserMessage: async () => ({id: 'm1'}),
      create: async routine => {created = routine; return {...routine, id: 'r1'};},
    },
  });
  const create = chat.tools.find(tool => tool.name === 'routine_update');
  const result = await create.execute('schedule', prepared.routine_update);
  assert.equal(result.details.routineId, 'r1');
  assert.equal(created.rrule, input.rrule);
  assert.equal(created.parentSessionId, 'parent');
  assert.ok(created.prompt.includes(input.task));
  assert.match(created.prompt, /action=publish, id="w1"/);
  assert.doesNotMatch(created.prompt, /private sample/);
  await chat.dispose();
});
