// Options and commands as one ACP session advertises them. Aux sets the model, effort and mode (plan) itself, so those
// three are its own controls; every other option the agent offers is the person's to set, its approval or sandbox
// settings included.
import {randomUUID} from 'node:crypto';

const valid = (text, cap) => typeof text === 'string' && text.length >= 1 && text.length <= cap;
const bounded = (text, cap) => typeof text === 'string' ? text.slice(0, cap) : '';
// ACP permits grouped choices. Preserve their order, including nested groups.
export function choicesOf(option) {
  const rows = [], stack = Array.isArray(option?.options) ? [...option.options].reverse() : [];
  while (stack.length) {
    const row = stack.pop();
    if (!Array.isArray(row?.options)) rows.push(row);
    else for (let index = row.options.length - 1; index >= 0; index--) stack.push(row.options[index]);
  }
  return rows;
}

export function advertisedOptions(options) {
  if (!Array.isArray(options)) return [];
  return options.flatMap(option => {
    if (!option || (option.type !== undefined && option.type !== 'select') || !valid(option.id, 256) ||
        ['model', 'thought_level', 'mode'].includes(option.id) || ['thought_level', 'mode'].includes(option.category) ||
        (option.category === 'model' && !/(backend|provider)/i.test(option.id))) return [];
    const rows = [...new Map(choicesOf(option).filter(choice => valid(choice?.value, 4096)).map(choice => [choice.value, choice])).values()]
      .map(choice => ({value: choice.value, label: bounded(choice.name, 128) || choice.value.slice(0, 128)}));
    if (!rows.length || !rows.some(choice => choice.value === option.currentValue)) return [];
    return [{id: option.id, label: bounded(option.name, 128) || option.id, value: option.currentValue, choices: rows}];
  });
}

export function advertisedCommands(commands) {
  return [...new Map((Array.isArray(commands) ? commands : []).flatMap(command => {
    if (!command || !valid(command.name, 100)) return [];
    const prefix = command.name.startsWith('$') ? '$' : '/', name = command.name.replace(/^[$/]/, '');
    if (!/^[\p{L}\p{N}][\p{L}\p{N}_:.-]*$/u.test(name)) return [];
    return [[prefix + name, {prefix, name, description: bounded(command.description, 300), hint: bounded(command.input?.hint, 160)}]];
  })).values()];
}

export function controlsFor(host, sessionId) {
  const generation = randomUUID();
  let commands = [], listener, prior, pending = Promise.resolve(), closed = false;
  // An empty acknowledgement leaves even the previous selection uncertain.
  // A replacement catalog from the session is authoritative for every option.
  const unconfirmed = new WeakMap();
  const snapshot = () => {
    const options = advertisedOptions(host.configOptions), unknown = unconfirmed.get(host.configOptions);
    if (unknown) for (const option of options) if (unknown.has(option.id)) option.unconfirmed = true;
    return {generation, options, commands};
  };
  const update = () => {
    const value = snapshot(), serialized = JSON.stringify(value);
    if (closed || prior === serialized) return;
    prior = serialized;
    listener?.(value, set, generation);
  };
  function set(id, value) {
    const work = pending.then(async () => {
      if (closed) throw Error('This provider session is no longer connected.');
      const option = snapshot().options.find(option => option.id === id);
      if (!option?.choices.some(choice => choice.value === value)) throw Error('The provider no longer offers this choice.');
      if (option.value === value && !option.unconfirmed) return snapshot();
      const before = host.configOptions;
      const result = await host.peer.request('session/set_config_option', {sessionId, configId: id, value});
      if (closed) throw Error('This provider session is no longer connected.');
      // Notifications can supersede a pending RPC. Never restore its older choice list.
      if (host.configOptions === before) {
        if (!Array.isArray(result?.configOptions)) {
          if (!unconfirmed.has(before)) unconfirmed.set(before, new Set());
          unconfirmed.get(before).add(id);
          update();
          throw Object.assign(Error('The provider did not confirm this choice.'), {code: 'unconfirmed'});
        }
        host.configOptions = result.configOptions;
      }
      update();
      const current = snapshot();
      if (!current.options.some(option => option.id === id && option.value === value)) throw Error('The provider did not keep this choice. Its current options are shown.');
      return current;
    });
    pending = work.catch(() => {});
    return work;
  }
  void host.exit.then(() => { closed = true; listener?.(null, undefined, generation); });
  return {
    configure(next) {
      if (listener !== next) {
        listener = next;
        prior = undefined;
      }
      update();
    },
    update(advertised) {
      if (advertised?.sessionUpdate === 'available_commands_update') commands = advertisedCommands(advertised.availableCommands);
      update();
    },
    set,
  };
}
