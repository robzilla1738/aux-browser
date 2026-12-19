// A playbook stores a verified, named batch. Text and choices become inputs supplied by the new run.
const BROWSER_ACTIONS = new Set(['click', 'type', 'select', 'hover', 'scroll', 'wait']);
const INPUT_FIELDS = {text: 'text', value: 'value'};
const EXPECT_FIELDS = ['value', 'textIncludes', 'textGone', 'urlIncludes', 'titleIncludes'];

const verified = step => step.expect && Object.keys(step.expect).some(key => key !== 'ms');
const byName = ({target}) => target && typeof target.role === 'string' && typeof target.name === 'string';
const byMacName = ({name, menu}) => typeof name === 'string' && name.trim() || Array.isArray(menu) && menu.length || typeof menu === 'string' && menu.trim();

/** Capture only batches that replay against fresh controls and verify every action. */
export function playbookTemplate(kind, steps) {
  if (!steps.length || !steps.every(step => verified(step) && (kind === 'browser'
    ? BROWSER_ACTIONS.has(step.type) && (step.type === 'wait' && !step.target || byName(step))
    : byMacName(step) && step.ref === undefined))) return null;

  const inputs = [];
  const fields = new Map();
  const template = steps.map(step => structuredClone(step));
  function parameter(value, label, path) {
    const index = inputs.length;
    fields.set(value, index);
    inputs.push({name: label, type: typeof value, locations: [path]});
  }
  for (const [index, step] of template.entries()) {
    for (const [key, label] of Object.entries(INPUT_FIELDS)) {
      const value = step[key];
      if (!['string', 'number', 'boolean'].includes(typeof value)) continue;
      parameter(value, `Step ${index + 1} ${label}`, [index, key]);
      delete step[key];
    }
    for (const key of EXPECT_FIELDS) {
      const value = step.expect[key], previous = fields.get(value);
      if (previous !== undefined) inputs[previous].locations.push([index, 'expect', key]);
      else if (typeof value === 'string' && [...fields.keys()].some(field => typeof field === 'string' && field && value.includes(field)))
        parameter(value, `Step ${index + 1} expected ${key}`, [index, 'expect', key]);
      else continue;
      delete step.expect[key];
    }
  }
  return {steps: template, inputs};
}

export function replaySteps(playbook, values = []) {
  if (values.length !== playbook.inputs.length || playbook.inputs.some((input, index) => typeof values[index] !== input.type))
    throw Error(`Playbook inputs in order: ${playbook.inputs.map(input => `${input.name} (${input.type})`).join(', ') || 'none'}.`);
  const steps = structuredClone(playbook.steps);
  for (const [index, input] of playbook.inputs.entries()) {
    for (const [step, field, key] of input.locations) {
      if (key) steps[step][field][key] = values[index];
      else steps[step][field] = values[index];
    }
  }
  return steps;
}

export const playbookInput = T => ({
  remember: T.Optional(T.String({minLength: 1, description: 'Save a successful named batch for later. Give each step an expect. Text and values become replay inputs.'})),
  replay: T.Optional(T.Object({id: T.String(), values: T.Optional(T.Array(T.Union([T.String(), T.Number(), T.Boolean()])))},
    {description: 'Run a listed playbook on this app or site with new values, in the listed order.'})),
});

export const showPlaybooks = entries => entries?.length
  ? `\nVerified playbooks:\n${entries.map(({id, name, inputs}) => `- ${JSON.stringify(name)} (id ${id}${inputs.length ? `; inputs: ${inputs.map(input => `${input.name} (${input.type})`).join(', ')}` : ''})`).join('\n')}`
  : '';

export function expandPlaybook(entries, replay, steps) {
  if (!replay) return steps;
  const found = entries.find(entry => entry.id === replay.id);
  if (!found) throw Error('This playbook is unavailable for the current app or website in this Space.');
  return [...replaySteps(found, replay.values), ...steps];
}
