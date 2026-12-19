// Hand-built streams for the command-line adapters. All models and sessions here run in memory.
export const lines = ['row 1\n', 'row 2\n', 'row 3\n', 'row 4\n'];
const text = text => ({type: 'text', text});
const call = (id, name, input) => ({type: 'tool_use', id, name, input});
const answer = (id, content) => ({type: 'user', message: {content: [{type: 'tool_result', tool_use_id: id, content}]}});
const task = (id, status, summary) => ({type: 'system', subtype: 'task_notification', task_id: id, status, summary});
const agent = (id, background = false) => call(id, 'Agent', {description: 'Check ' + id, run_in_background: background});
const launch = (id, parent) => [
  {type: 'system', subtype: 'task_started', task_type: 'local_agent', task_id: id, tool_use_id: id},
  {...answer(id, 'Started'), parent_tool_use_id: parent, tool_use_result: {isAsync: true}},
];
const init = {type: 'system', subtype: 'init', session_id: 'example-chat'};
const result = count => ({type: 'result', subtype: 'success', usage: {input_tokens: 60, output_tokens: count},
  modelUsage: {'claude-opus-4-6': {contextWindow: 200000}}});

export function claudeFrames(name) {
  let index = 0;
  const message = (content, parent, model = parent ? 'claude-sonnet-4-6' : 'claude-opus-4-6') => ({
    type: 'assistant', parent_tool_use_id: parent,
    message: {id: 'message-' + ++index, model, content, usage: {input_tokens: parent ? 312 : 60, output_tokens: 9}},
  });
  switch (name) {
    case 'claude-signed-out':
    case 'claude-usage-limit': {
      const limited = name === 'claude-usage-limit';
      const reason = limited ? 'Plan usage limit reached.' : 'Sign in to continue.';
      return [init, {...message([text(reason)]), error: limited ? 'rate_limit' : 'authentication_failed',
        ...limited && {api_error_params: {rate_limit_info: {resetsAt: Date.UTC(2030, 0, 1) / 1000}}}},
      {type: 'result', subtype: 'error_during_execution', is_error: true, result: reason}];
    }
    case 'claude-command-output':
      return [init, message([text('Checking rows. '), call('list', 'Bash', {command: 'cat rows.txt'})]),
        answer('list', lines.join('')), message([text('Found four rows.')]), result(9)];
    case 'claude-subagent':
      return [init, message([text('Checking both files. '), agent('notes'), agent('index')]),
        ...['notes', 'index'].flatMap(id => [message([call('read-' + id, 'Read', {file_path: id + '.md'})], id),
          message([text('Read ' + id)], id)]),
        answer('notes', 'Reviewed notes'), answer('index', 'Reviewed index'), message([text('Both passed.')]), result(9)];
    case 'claude-background':
      return [init, message([agent('manual', true), agent('index', true)]),
        ...launch('manual'), ...launch('index'),
        message([text('Reading.')], 'manual', 'claude-haiku-4-5'), message([text('Reading.')], 'index'),
        message([text('Started. ')]), result(10), task('manual', 'completed', 'Manual ready'),
        init, message([text('Reviewed. ')]), result(4),
        message([call('stop', 'TaskStop', {task_id: 'index'})]), task('index', 'stopped', 'Stopped'),
        answer('stop', JSON.stringify({message: 'Stopped'})), message([text('Stopped. ')]), result(8),
        init, message([text('Finished.')]), result(3)];
    case 'claude-nested':
      return [init, message([agent('section', true)]), ...launch('section'),
        message([agent('paragraph', true)], 'section'), ...launch('paragraph', 'section'),
        message([text('Internal note.')], 'paragraph'), task('paragraph', 'completed', 'Pass'),
        message([text('Started. ')]), result(5), task('section', 'completed', 'Section done'),
        init, message([text('Reviewed.')]), result(4)];
    default: throw Error('Unexpected Claude scenario ' + name);
  }
}

export function museFrames() {
  const item = (phase, item) => ({method: 'item/' + phase, params: {item: {turnId: 'main', ...item}}});
  const spawn = {kind: 'toolCall', tool: 'subagent_spawn', itemId: 'spawn'};
  const task = {kind: 'subagent', itemId: 'check', role: 'reviewer', objective: 'Check the index', childSessionId: 'child'};
  return [
    {method: 'turn/started', params: {turnId: 'main'}},
    item('started', spawn), item('completed', {...spawn, status: 'completed'}),
    item('started', task), item('completed', {turnId: 'child', kind: 'agentMessage', itemId: 'a', text: 'Internal note.'}),
    {method: 'turn/completed', params: {turnId: 'child'}},
    item('completed', {...task, controlStatus: 'resultReady', result: {text: 'Index ready'}}),
    item('completed', {kind: 'agentMessage', itemId: 'b', text: 'Reviewed.'}),
    {method: 'turn/completed', params: {turnId: 'main', terminal: 'completed'}},
  ];
}
