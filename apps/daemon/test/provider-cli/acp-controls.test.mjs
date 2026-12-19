import assert from 'node:assert/strict';
import test from 'node:test';
import {advertisedCommands, advertisedOptions, controlsFor} from '../../src/provider-cli/acp-controls.mjs';

const choices = Array.from({length: 1000}, (_, index) => ({name: 'same', value: String(index + 1)}));
const option = {id: 'route', currentValue: '1000', options: [{options: [{options: choices}]}]};

test('all ACP controls, choices and commands remain reachable, including a late selection', () => {
  const options = advertisedOptions(Array.from({length: 21}, (_, i) => ({...option, id: String(i)})));
  assert.equal(options.length, 21);
  assert.equal(options[20].choices.length, 1000);
  assert.equal(options[20].value, '1000');
  assert.equal(advertisedCommands(Array.from({length: 101}, (_, i) => ({name: 'cmd' + i}))).at(-1).name, 'cmd100');
});

test('selection 101 survives a newer catalog but cannot overwrite it with a stale response', async () => {
  const host = {configOptions: [option], exit: new Promise(() => {}), peer: {
    request: async (_, {value}) => {
      host.configOptions = [{...option, currentValue: value, options: choices.slice(0, 101)}];
      return {configOptions: [option]};
    },
  }};
  const controls = controlsFor(host, 'chat');
  const chosen = await controls.set('route', '101');
  assert.equal(chosen.options[0].value, '101');
  assert.equal(chosen.options[0].choices.length, 101);
  await assert.rejects(controls.set('route', '102'), /no longer offers/);
});

test('empty ACP replies are not confirmation, and newer notifications and reconnects win', async () => {
  const exit = Promise.withResolvers();
  const host = {configOptions: [option], exit: exit.promise, peer: {request: async () => ({})}};
  const controls = controlsFor(host, 'chat');
  const events = [];
  controls.configure(snapshot => events.push(snapshot));
  await assert.rejects(controls.set('route', '25'), {code: 'unconfirmed'});
  assert.equal(events.at(-1).options[0].unconfirmed, true);
  await assert.rejects(controls.set('route', '1000'), {code: 'unconfirmed'});
  assert.equal(host.configOptions[0].currentValue, '1000');
  host.peer.request = async (_, {value}) => {
    host.configOptions = [{...option, currentValue: value}];
    controls.update({sessionUpdate: 'config_option_update'});
    return {};
  };
  assert.equal((await controls.set('route', '25')).options[0].value, '25');
  exit.resolve();
  await assert.rejects(controls.set('route', '26'), /no longer connected/);
  const reconnected = controlsFor({...host, configOptions: [option], exit: new Promise(() => {})}, 'other');
  reconnected.configure(snapshot => events.push(snapshot));
  assert.notEqual(events.at(-1).generation, events[0].generation);
  assert.equal(events.at(-1).options[0].value, '1000');
});
