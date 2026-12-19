// Stable argument shapes advertised to models. engine/toolset.ts applies the
// current limits, descriptions and per-session capabilities at construction.
const string = {type: 'string'}, number = {type: 'number'}, boolean = {type: 'boolean'};
const text = {minLength: 1, ...string}, integer = {type: 'integer'}, positive = {minimum: 1, ...integer};
const choices = (...names) => ({anyOf: names.map(name => ({const: name, ...string}))});
const array = (items, bounds) => ({items, ...bounds, type: 'array'});
const object = (properties, ...required) => required.length
  ? {properties, required, type: 'object'} : {properties, type: 'object'};
const strict = (...args) => ({additionalProperties: false, ...object(...args)});
const tool = (name, label, parameters) => ({name, label, parameters});
const sequential = (...args) => ({...tool(...args), executionMode: 'sequential'});

const wait = {maximum: 30_000, minimum: 250, ...number};
const dimension = {maximum: 1000, minimum: 1, ...number};
const edit = {newText: string, oldText: string};
const model = strict({modelId: string, provider: string}, 'provider', 'modelId');
const date = {pattern: /^\d{4}-\d{2}-\d{2}$/.source, ...string};
const time = {pattern: /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/.source, ...string};
const queries = array(text, {maxItems: 3, minItems: 1});
const limit = {maximum: 100, ...positive}, offset = {minimum: 0, ...integer};
const bash = tool('bash', 'Bash', object({
  command: string, timeout_ms: {maximum: 86_400_000, minimum: 1000, ...number}, title: string, tty: boolean, yield_ms: wait,
}, 'title', 'command'));
const write = tool('write_file', 'Write File', object({content: string, file_path: string}, 'file_path', 'content'));
const search = tool('memory_search', 'Memory search', object({
  from: date, max_results: {maximum: 10, ...positive}, queries, to: date,
}, 'queries'));
const history = tool('history_search', 'History Search', object({app: text, domain: text, from: time, limit, offset, queries, to: time}));
const recent = tool('history_search', 'History Search', object({
  domain: text, from: time, limit, queries: array(text, {minItems: 1}), to: time,
}));
const read = tool('history_read', 'Read History', object({
  contextLines: {default: 10, maximum: 100, ...offset}, ids: array(text, {maxItems: 20, minItems: 1}),
  match: {maxLength: 200, ...text}, offset,
}, 'ids'));
const subagent = tool('subagent', 'Subagent', object({
  action: choices('spawn', 'resume', 'list_models', 'request_approval'), description: string, limit: {maximum: 50, ...positive},
  model, model_category: choices('inherit', 'fast', 'standard', 'deep', 'visual'), prompt: string, query: string,
  request_id: string, run_in_background: boolean, subagent_profile: string, task_id: string,
}, 'action'));
const confirmation = sequential('request_action_confirmation', 'Request Action Confirmation', object({
  artifact: object({
    alt: string, caption: string, data: {additionalProperties: true, ...object({})}, path: string, type: string,
  }, 'type'),
  message: string, title: string,
}, 'title', 'message', 'artifact'));

// Variant offsets are also used by tools outside the named lists. Keep a slot
// for each role even when two roles currently use identical parameters.
const general = [
  sequential('repl', 'REPL', object({code: string, title: string}, 'title', 'code')),
  tool('read_file', 'Read File', object({limit: number, offset: number, path: string}, 'path')),
  bash,
  tool('bash_interact', 'Bash interact', object({
    exec_session_id: integer, input: string, resize: object({cols: dimension, rows: dimension}, 'cols', 'rows'),
    signal: choices('interrupt', 'terminate', 'kill'), wait_ms: wait,
  }, 'exec_session_id')),
  tool('webfetch', 'webfetch', object({
    include_images: {default: false, ...boolean}, timeout: number, url: string, useCookies: boolean,
  }, 'url')),
  tool('websearch', 'Web Search', object({
    mode: choices('basic', 'advanced'), objective: string, search_queries: array(string, {maxItems: 3, minItems: 3}),
  }, 'objective', 'search_queries')),
  tool('get_time', 'Get Time', object({})),
  write,
  tool('edit_file', 'Edit File', strict({
    appendText: string, edits: array(strict({...edit, replaceAll: boolean}, 'oldText', 'newText')), path: string, replaceAll: boolean,
  }, 'path', 'edits')),
  search,
  tool('write_todos', 'Manage Todos', object({
    merge: {default: true, ...boolean},
    todos: array(object({
      content: {maxLength: 200, ...string}, id: string, status: choices('pending', 'in_progress', 'completed', 'cancelled'),
    }, 'id', 'content', 'status'), {minItems: 1}),
  }, 'todos', 'merge')),
  history, read,
  tool('message_agent', 'Message agent', object({action: choices('send', 'list'), message: string, to: string})),
  subagent,
  tool('subagent_wait', 'Subagent wait', object({task_ids: array(string)}, 'task_ids')),
  tool('routine_update', 'Update Routine', object({
    id: string, mode: choices('create', 'update', 'delete'), name: text, notificationsEnabled: boolean,
    permissionMode: choices('read-only', 'guard', 'full-access'), prompt: text, rrule: string, status: choices('active', 'paused'),
  }, 'mode')),
  tool('notification', 'Notification', object({
    message: string, requireInteraction: boolean, silent: boolean, title: string,
  }, 'title', 'message')),
  sequential('ask_user_question', 'Ask User Question', object({
    questions: array(object({
      header: {maxLength: 30, ...string}, multiple: boolean,
      options: array(object({description: string, label: string}, 'label', 'description')), question: string,
    }, 'question', 'header', 'options'), {minItems: 1}),
  }, 'questions')),
];
const coding = [
  bash, write,
  tool('bg_start', 'Start Background Terminal', object({
    command: string, title: string, working_dir: string, watch_patterns: array(string, {maxItems: 10}),
    watch_cooldown_ms: {minimum: 500, ...number}, heartbeat_seconds: {minimum: 1, ...number},
  }, 'command', 'title')),
  tool('bg_monitor', 'Start Monitor', object({
    command: string, description: string, timeout_ms: number, working_dir: string,
  }, 'command', 'description')),
  tool('bg_status', 'Check Background Terminal', object({id: string}, 'id')),
  tool('bg_list', 'List Background Terminals', object({})),
  tool('bg_kill', 'Kill Background Terminals', object({ids: array(string)}, 'ids')),
  tool('fd', 'Find Files', object({
    extension: string, glob: boolean, hidden: boolean, limit: number, max_depth: number, path: string,
    pattern: string, sort: choices('mtime', 'name'), type: choices('file', 'directory'),
  })),
  tool('rg', 'Search Content', object({
    case_sensitive: boolean, context: number, count: boolean, file_type: string, files_with_matches: boolean,
    fixed_strings: boolean, glob: string, hidden: boolean, limit: number, max_matches: positive,
    multiline: boolean, path: string, pattern: string,
  }, 'pattern')),
  tool('memory_read', 'Memory read', object({history: boolean, limit: positive, offset: positive, path: string}, 'path')),
  tool('memory_write', 'Memory write', object({
    append: string, content: string, edits: array(object(edit, 'oldText', 'newText')), path: string,
  }, 'path')),
  subagent,
  tool('workflow', 'Workflow', object({args: string, background: boolean, script: string}, 'script')),
  tool('automation_create', 'Create Automation', object({
    interval: string, max_runs: positive, prompt: string, title: string,
  }, 'title', 'prompt', 'interval')),
  tool('automation_list', 'List Automations', object({})),
  tool('automation_delete', 'Delete Automations', object({ids: array(string)}, 'ids')),
];
const variants = [
  ...general, ...coding, search, recent,
  tool('notify_parent', 'Notify Parent', object({message: text}, 'message')),
  confirmation, subagent,
  tool('start_coder', 'Start Aux Code', strict({
    description: text, model, prompt: text, working_dir: string,
  }, 'description', 'prompt')),
  read, history, recent, tool('structured_output', 'Structured Output', object({a: string})), confirmation, search,
];

const agent = general.map((_, i) => i);
const coder = [0, 1, 19, 3, 8, 20, 21, 22, 23, 24, 25, 26, 27, 5, 4, 6, 9, 28, 29, 13, 30, 15, 31, 32, 33, 34];
const without = (list, ...names) => list.filter(i => !names.includes(variants[i].name));
const readOnly = list => without(list, 'write_file', 'edit_file');
const child = list => list.slice(0, list.indexOf(13) + 1);
const routine = without(agent, 'message_agent', 'routine_update', 'notification', 'ask_user_question');
const lists = {};
function roles(mode, standard, code = coder) {
  lists['agent/' + mode] = standard;
  lists['channel/' + mode] = standard;
  lists['coder/' + mode] = code;
}
roles('root', agent);
roles('readOnly', readOnly(agent), readOnly(coder));
roles('incognito', without(agent, 'memory_search', 'history_search', 'history_read', 'message_agent'),
  without(coder, 'memory_search', 'memory_read', 'memory_write', 'message_agent'));
roles('ephemeral', without(agent, 'message_agent'), without(coder, 'message_agent'));
roles('cli', without(agent, 'ask_user_question'));
roles('onboarding', [...agent.slice(0, 9), 35, 10, 36, ...agent.slice(14)],
  without(coder, 'message_agent').map(i => i === 9 ? 35 : i));
roles('subagent', child(agent), child(coder));
roles('readOnlySubagent', readOnly(child(agent)), readOnly(child(coder)));
roles('routine', [...routine, 18]);
roles('routineChild', [...routine, 37]);
roles('finalConfirm', [...agent, 38]);
export default {variants, lists};
