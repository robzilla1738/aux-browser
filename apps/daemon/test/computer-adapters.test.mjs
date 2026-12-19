// Provider-native computer tools over Aux's Mac tools (computer-use plan P2): the actions as mac_ steps, the frame mapping,
// the toolset swap in Anthropic's payload, and the wiring that offers it only where a chat asked for it.
import assert from 'node:assert/strict';
import {test} from 'node:test';

const adapters = await import(new URL('../src/engine/computer-adapters.ts', import.meta.url).href);
const {toolsForModel} = await import(new URL('../src/engine/model-tools.ts', import.meta.url).href);
const {computerToolsetOptions} = await import(new URL('../src/models/image-detail.ts', import.meta.url).href);
const {anthropicSteps, openAiActions, geminiAction, macChord, nativeComputer, anthropicToolset, NATIVE_MARK, ANTHROPIC_TOOLSET} = adapters;

// A 2000 × 1000 picture of a window whose points run 100-1100 across and 50-550 down.
const frame = {width: 2000, height: 1000, region: [100, 50, 1000, 500]};

test('the models trained on Anthropic\'s toolset, on its own API only', () => {
  for (const id of ['claude-opus-5-5', 'claude-sonnet-5-5-20261101', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-mythos-5-2']) assert.equal(nativeComputer({id, api: 'anthropic-messages'}), 'anthropic', id);
  for (const model of [{id: 'claude-opus-4-8', api: 'anthropic-messages'}, {id: 'claude-fable-5-1', api: 'anthropic-messages'}, {id: 'claude-opus-5-5', api: 'aux-provider-cli'},
    {id: 'claude-opus-5-5', api: 'openai-completions'}, {id: 'gpt-5.5', api: 'openai-responses'}, undefined]) assert.equal(nativeComputer(model), undefined, JSON.stringify(model));
});

test('key names from xdotool and OpenAI become the helper\'s', () => {
  assert.equal(macChord('ctrl+shift+Tab'), 'ctrl+shift+tab');
  assert.equal(macChord('super+Return'), 'cmd+return');
  assert.equal(macChord('BackSpace'), 'delete');
  assert.equal(macChord('CTRL+A'), 'ctrl+a');
  assert.equal(macChord('Page_Down'), 'pagedown');
});

test('Anthropic actions as mac_ steps, in window points', () => {
  assert.deepEqual(anthropicSteps('screenshot', {}, undefined), [{tool: 'mac_look', input: {}}]);
  assert.deepEqual(anthropicSteps('left_click', {coordinate: [1000, 500]}, frame), [{tool: 'mac_pointer', input: {kind: 'click', points: [[600, 300]]}}]);
  assert.deepEqual(anthropicSteps('left_click_drag', {start_coordinate: [0, 0], coordinate: [2000, 1000]}, frame), [{tool: 'mac_pointer', input: {kind: 'drag', points: [[100, 50], [1100, 550]]}}]);
  assert.deepEqual(anthropicSteps('zoom', {region: [0, 0, 1000, 500]}, frame), [{tool: 'mac_look', input: {region: [100, 50, 500, 250]}}]);
  assert.deepEqual(anthropicSteps('scroll', {scroll_direction: 'down', scroll_amount: 2}, frame), [{tool: 'mac_pointer', input: {kind: 'scroll', points: [[600, 300]], dy: 100}}]);
  assert.deepEqual(anthropicSteps('key', {text: 'ctrl+s Return', repeat: 2}, frame), [{tool: 'mac_keys', input: {keys: ['ctrl+s', 'return', 'ctrl+s', 'return']}}]);
  assert.deepEqual(anthropicSteps('type', {text: 'hi'}, frame), [{tool: 'mac_keys', input: {text: 'hi'}}]);
  assert.deepEqual(anthropicSteps('wait', {duration: 2}, frame), [{wait: 2000}]);
  assert.deepEqual(anthropicSteps('hold_key', {text: 'ctrl+s', duration: 0.25}, frame), [{tool: 'mac_keys', input: {keys: ['ctrl+s'], holdMs: 250}}]);
  assert.ok(anthropicSteps('left_click', {coordinate: [1, 1]}, undefined)[0].unsupported);
  assert.deepEqual(anthropicSteps('triple_click', {coordinate: [1000, 500], text: 'shift+super'}, frame),
    [{tool: 'mac_pointer', input: {kind: 'tripleClick', points: [[600, 300]], modifiers: ['shift', 'cmd']}}]);
  assert.deepEqual(anthropicSteps('middle_click', {}, frame, [600, 300]),
    [{tool: 'mac_pointer', input: {kind: 'middleClick', points: [[600, 300]]}}]);
  assert.deepEqual(anthropicSteps('scroll', {scroll_direction: 'left', scroll_amount: 2, text: 'ctrl'}, frame, [120, 60]),
    [{tool: 'mac_pointer', input: {kind: 'scroll', points: [[120, 60]], dx: -100, modifiers: ['ctrl']}}]);
});

test('OpenAI\'s batched actions and Gemini\'s 0-999 grid map onto the same steps', () => {
  assert.deepEqual(openAiActions([{type: 'click', x: 1000, y: 500}, {type: 'keypress', keys: ['CTRL', 'A']}, {type: 'scroll', x: 0, y: 0, scroll_x: 0, scroll_y: 120}], frame), [
    {tool: 'mac_pointer', input: {kind: 'click', points: [[600, 300]]}},
    {tool: 'mac_keys', input: {keys: ['ctrl+a']}},
    {tool: 'mac_pointer', input: {kind: 'scroll', points: [[100, 50]], dx: 0, dy: 120}},
  ]);
  assert.deepEqual(geminiAction('click', {x: 500, y: 500}, frame), [{tool: 'mac_pointer', input: {kind: 'click', points: [[600, 300]]}}]);
  assert.deepEqual(geminiAction('type', {text: 'x', press_enter: true}, frame), [{tool: 'mac_keys', input: {text: 'x'}}, {tool: 'mac_keys', input: {keys: ['return']}}]);
  assert.deepEqual(geminiAction('triple_click', {x: 500, y: 500}, frame), [{tool: 'mac_pointer', input: {kind: 'tripleClick', points: [[600, 300]]}}]);
  assert.deepEqual(geminiAction('scroll', {x: 0, y: 0, direction: 'left', magnitude_in_pixels: 80}, frame), [{tool: 'mac_pointer', input: {kind: 'scroll', points: [[100, 50]], dx: -40}}]);
  assert.ok(geminiAction('scroll', {x: 0, y: 0, direction: 'unknown'}, frame)[0].unsupported);
  assert.ok(geminiAction('click', {x: 1e9, y: 0}, frame)[0].unsupported);
});

const macTool = (name, calls, details = {}) => ({name, label: name, description: name, parameters: {}, async execute(_id, args) {
  calls.push([name, args]);
  return {content: [{type: 'text', text: name}, ...name === 'mac_look' ? [{type: 'image', data: 'AA', mimeType: 'image/png'}] : []], details: {...details, ...name === 'mac_look' && !args.region ? {width: 2000, height: 1000, region: [100, 50, 1000, 500]} : {}}};
}});

test('a chat that asked for it gets the toolset members, acting on the window the mac_ tools last worked in', async () => {
  const calls = [], tools = ['mac_look', 'mac_pointer', 'mac_keys', 'bash'].map(name => macTool(name, calls));
  const model = {id: 'claude-opus-5-5', api: 'anthropic-messages', input: ['text', 'image']};
  assert.deepEqual(toolsForModel(tools, model).map(tool => tool.name), ['mac_look', 'mac_pointer', 'mac_keys', 'bash'], 'off unless the chat asks');
  assert.equal(toolsForModel(tools, {...model, id: 'claude-opus-4-8'}, {nativeComputer: true}).length, 4, 'only on the models trained on it');
  const offered = toolsForModel(tools, model, {nativeComputer: true}), named = name => offered.find(tool => tool.name === name);
  assert.ok(named('left_click') && named('screenshot') && named('zoom'));
  assert.ok(named('left_click').description.startsWith(NATIVE_MARK));
  assert.equal((await named('left_click').execute('c0', {coordinate: [1, 1]})).isError, true, 'no window yet');
  await named('mac_look').execute('c1', {windowId: 42});
  const shot = await named('screenshot').execute('c2', {});
  assert.deepEqual(calls.at(-1), ['mac_look', {windowId: 42}]);
  assert.match(shot.content[0].text, /Window 42, 2000×1000 pixels/);
  assert.equal(shot.content[1].type, 'image');
  await named('left_click').execute('c3', {coordinate: [1000, 500]});
  assert.deepEqual(calls.at(-1), ['mac_pointer', {windowId: 42, kind: 'click', points: [[600, 300]]}]);
  assert.match((await named('cursor_position').execute('c4', {})).content[0].text, /\(1000, 500\)/);
});

test('native computer actions keep an explicitly read window and its exact frame', async () => {
  const calls = [];
  const tools = [
    macTool('mac_windows', calls, {windows: [{windowId: 70}, {windowId: 71}]}),
    macTool('mac_open', calls, {windows: [{windowId: 72}, {windowId: 73}]}),
    macTool('mac_pointer', calls), macTool('mac_keys', calls),
    {...macTool('mac_look', calls), async execute(_id, args) {
      if (args.windowId === 90) return {content: [], details: {}, isError: true};
      return {content: [], details: {windowId: args.windowId, ...frame, frameId: args.screen ? 'display' : 'window'}};
    }},
  ];
  const model = {id: 'claude-opus-5-5', api: 'anthropic-messages', input: ['text', 'image']};
  const offered = toolsForModel(tools, model, {nativeComputer: true}), named = name => offered.find(tool => tool.name === name);
  await named('mac_windows').execute('list', {});
  await named('mac_open').execute('ambiguous', {});
  assert.equal((await named('left_click').execute('no-aim', {coordinate: [1, 1]})).isError, true);
  await named('mac_look').execute('read-window', {windowId: 42});
  await named('mac_look').execute('failed-window', {windowId: 90});
  await named('mac_look').execute('read-display', {windowId: 42, screen: true});
  await named('left_click').execute('click', {coordinate: [1000, 500]});
  assert.deepEqual(calls.at(-1), ['mac_pointer', {windowId: 42, kind: 'click', points: [[1000, 500]], frameId: 'window'}]);
});

test('Anthropic\'s payload sends the toolset in place of its members, and marks their calls and results', async () => {
  const payload = () => ({
    tools: [{name: 'bash', description: 'Run'}, {name: 'left_click', description: `${NATIVE_MARK} left_click`}, {name: 'screenshot', description: `${NATIVE_MARK} screenshot`}],
    messages: [
      {role: 'assistant', content: [{type: 'tool_use', id: 't1', name: 'left_click', input: {}}, {type: 'tool_use', id: 't2', name: 'bash', input: {}}]},
      {role: 'user', content: [{type: 'tool_result', tool_use_id: 't1', content: []}, {type: 'tool_result', tool_use_id: 't2', content: []}]},
    ],
  });
  const sent = anthropicToolset(payload());
  assert.deepEqual(sent.tools, [{name: 'bash', description: 'Run'}, {type: ANTHROPIC_TOOLSET, configs: {zoom: {enabled: true}}}]);
  assert.deepEqual(sent.messages.flatMap(message => message.content.map(block => block.toolset_name)), ['computer', undefined, 'computer', undefined]);
  // Without the members, nothing changes; the hook runs after the caller's and only on the trained models.
  const plain = {tools: [{name: 'bash', description: 'Run'}], messages: []};
  assert.deepEqual(anthropicToolset(structuredClone(plain)), plain);
  const model = {id: 'claude-opus-5-5', api: 'anthropic-messages'};
  const hooked = await computerToolsetOptions(model, {onPayload: body => ({...body, cached: true})}).onPayload(payload(), model);
  assert.equal(hooked.cached, true);
  assert.equal(hooked.tools.at(-1).type, ANTHROPIC_TOOLSET);
  const options = {};
  assert.equal(computerToolsetOptions({id: 'claude-opus-4-8', api: 'anthropic-messages'}, options), options);
});

test('Gemini native actions respect provider decisions and capture feedback without retrying an action', async () => {
  const calls = [], tools = ['mac_look', 'mac_pointer', 'mac_keys'].map(name => macTool(name, calls));
  const model = {id: 'gemini-3.8-flash', api: 'google-generative-ai', provider: 'google', input: ['text', 'image']};
  assert.equal(nativeComputer({...model, provider: 'custom'}), undefined);
  assert.equal(nativeComputer({...model, id: 'gemini-2.5-pro'}), undefined);
  assert.equal(nativeComputer({...model, api: 'google-vertex'}), undefined);
  assert.deepEqual(toolsForModel(tools, model), tools);
  const offered = toolsForModel(tools, model, {nativeComputer: true});
  const named = name => offered.find(tool => tool.name === name);
  const click = {x: 500, y: 500};
  assert.equal((await named('click').execute('no-window', click)).isError, true);
  await named('mac_look').execute('select', {windowId: 42});
  const blocked = await named('click').execute('blocked', {...click, safety_decision: {decision: 'require_confirmation'}});
  assert.equal(blocked.isError, true);
  assert.deepEqual(calls, [['mac_look', {windowId: 42}]]);
  const result = await named('click').execute('click', click);
  assert.deepEqual(calls.slice(1), [['mac_pointer', {windowId: 42, kind: 'click', points: [[600, 300]]}], ['mac_look', {windowId: 42}]]);
  assert.equal(result.content.at(-1).type, 'image');

  tools[0].execute = async (_id, args) => ({content: [{type: 'text', text: `Window ${args.windowId} is closing.`}], details: {}, isError: true});
  const retryTools = toolsForModel([...tools, macTool('mac_open', calls, {windowId: 51, windows: [{windowId: 51}]})], model, {nativeComputer: true});
  await retryTools.find(tool => tool.name === 'mac_open').execute('other-window', {});
  const typed = await retryTools.find(tool => tool.name === 'type').execute('type', {text: 'x'});
  assert.deepEqual(calls.at(-1), ['mac_keys', {windowId: 51, text: 'x'}]);
  assert.equal(typed.isError, undefined);
  assert.match(typed.content.at(-1).text, /closing/);
});

test('native targets use delivered whole frames, including resize recovery, in invocation order', () => {
  const target = adapters.computerTarget();
  const first = target.begin(), second = target.begin();
  const picture = {windowId: 41, width: 800, height: 600, region: [0, 0, 800, 600], frameId: 'f1', whole: true};
  target.saw('mac_observe', {windowId: 41, look: true}, {details: {windowId: 41, picture}}, second);
  assert.equal(target.state.frame.frameId, 'f1');
  target.saw('mac_look', {windowId: 42}, {details: {...picture, windowId: 42}}, first);
  assert.equal(target.state.windowId, 41);
  target.state.cursor = [100, 100];
  target.saw('mac_pointer', {windowId: 41}, {isError: true, details: {...picture, frameId: 'f2', resized: true}});
  assert.equal(target.state.cursor, undefined);
  assert.equal(target.state.frame.frameId, 'f2');
  target.saw('mac_look', {windowId: 41, region: [0, 0, 100, 100]}, {details: {...picture, whole: false, frameId: 'crop'}});
  assert.equal(target.state.frame.frameId, 'f2');
});

test('Gemini receives one fresh image for a drag and keeps the delivered prefix of type and Return', async () => {
  const target = adapters.computerTarget();
  const picture = {windowId: 41, width: 800, height: 600, region: [0, 0, 800, 600], frameId: 'f1', whole: true};
  target.saw('mac_look', {windowId: 41}, {details: picture});
  let mode, shots = 0;
  const keys = [];
  const tools = adapters.geminiComputerTools([
    {name: 'mac_pointer', execute: async id => ({details: {...picture, frameId: 'f2', captureAction: id}, content: [{type: 'image', data: 'AQID'}]})},
    {name: 'mac_look', execute: async () => { shots++; throw new Error('Capture unavailable.'); }},
    {name: 'mac_keys', execute: async (_, args) => {
      keys.push(args);
      if (args.text) return {details: {result: {sent: 4}}, content: []};
      if (mode === 'thrown') throw new Error('Transport unavailable.');
      return {details: {result: {sent: 0}}, isError: true, content: [{type: 'text', text: 'Return failed.'}]};
    }},
  ], target);
  const run = (name, args) => tools.find(tool => tool.name === name).execute(name, args);
  const drag = await run('drag_and_drop', {start_x: 10, start_y: 30, end_x: 110, end_y: 120});
  assert.equal(shots, 0);
  assert.equal(drag.content.filter(item => item.type === 'image').length, 1);
  for (mode of ['error', 'thrown']) {
    const result = await run('type', {text: 'abcd', press_enter: true});
    assert.equal(result.isError, true);
    assert.equal(result.details.steps[0].sent, 4);
    assert.equal(result.details.steps[1].status, mode === 'thrown' ? 'unknown' : 'failed');
    assert.match(result.content[0].text, /Typed 4 characters/);
    assert.doesNotMatch(JSON.stringify(result), /abcd/);
  }
  assert.equal(keys.length, 4);
  const typed = await run('type', {text: 'abcd'});
  assert.equal(typed.details.captureFailed, true);
  assert.equal(typed.isError, undefined);
  assert.equal(keys.length, 5);
});
