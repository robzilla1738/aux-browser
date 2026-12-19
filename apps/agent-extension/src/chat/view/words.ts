import type {RunItem, ToolStep} from '../rows.ts';
import {t, tSense} from '../../strings/t.ts';
import {isAbortText, type ToolResultMessage} from '../messages.ts';
import {isSkillRead, patchedFiles, settingName, settingsChange, stepPath} from '../steps.ts';
import {isSpawn} from './subagents.ts';

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const fileName = (path: string) => path.split('/').at(-1) ?? path;

const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).host : url);

/** A command as it was meant: a coding CLI that runs each one through a login shell (Codex's `/bin/zsh -lc '…'`) names the
 * shell around it, which says nothing. */
export function shellCommand(command: unknown): string {
  const words = Array.isArray(command) ? command.map(String).join(' ') : text(command);
  const wrapped = /^(?:\S*\/)?(?:ba|z|da|fi)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/.exec(words.trim());
  if (!wrapped) return words;
  return wrapped[1] === "'" ? wrapped[2]!.replaceAll(`'\\''`, "'") : wrapped[2]!.replace(/\\(["\\$`])/g, '$1');
}

/** A step's three forms (16a): while its arguments stream, once it has a result, and before either. */
type Words = {running: string; done: string; idle: string; failed?: string};
const words = (running: string, done: string, idle: string, failed?: string): Words => ({running, done, idle, ...(failed ? {failed} : {})});

/** The action word for a tool by its phase, and on error where the step words table (16a) names one. */
const ACTIONS: Readonly<Record<string, Words>> = {
  read_file: words(t('Reading'), t('Read'), t('Read'), t('Read failed')),
  write_file: words(t('Writing'), t('Wrote'), t('Write'), t('Write failed')),
  edit_file: words(t('Editing'), t('Edited'), t('Edit'), t('Edit failed')),
  apply_patch: words(t('Editing'), t('Edited'), t('Edit'), t('Edit failed')),
  fd: words(t('Finding'), t('Found'), t('Find')),
  rg: words(t('Searching'), t('Searched'), t('Search')),
  bg_start: words(t('Starting'), t('Started'), t('Start')),
  bg_monitor: words(t('Watching'), t('Watching'), t('Watching')),
  bg_status: words(t('Checking'), t('Checked'), t('Check')),
  bg_kill: words(t('Stopping'), t('Stopped'), t('Stop')),
  memory_read: words(t('Reading memory'), t('Read memory'), t('Read memory')),
  webfetch: words(t('Fetching'), t('Fetched'), t('Fetch'), t('Fetch failed')),
  websearch: words(t('Searching'), t('Searched'), t('Search'), t('Search failed')),
  browsing_history_search: words(t('Searching'), t('Searched'), t('Search')),
  history_search: words(t('Searching'), t('Searched'), t('Search')),
  memory_search: words(t('Searching'), t('Searched'), t('Search')),
  history_read: words(t('Reading'), t('Read'), t('Read'), t('Read failed')),
  message_agent: words(t('Messaging'), t('Messaged'), t('Message'), t('Could not message')),
  notification: words(t('Notifying'), t('Notified'), t('Notify'), t('Notification failed')),
  subagent_wait: words(t('Waiting'), t('Waited'), t('Wait')),
  ask_user_question: words(t('Preparing'), t('Asked'), t('Ask')),
  submit_feedback: words(t('Sending feedback'), t('Sent feedback'), t('Send feedback'), t('Feedback not sent')),
  suggest_followup_routine: words(t('Preparing follow-up routine'), t('Suggested follow-up routine'), t('Suggest follow-up routine'), t('Could not suggest follow-up')),
  write_todos: words(t('Updating'), t('Updated'), t('Update'), t('Failed to update')),
  automation_create: words(t('Scheduling'), t('Scheduled'), t('Schedule')),
  automation_delete: words(t('Deleting'), t('Deleted'), t('Delete')),
  // Aux's own tools, which the table doesn't name.
  repl: words(t('Running actions'), t('Ran actions'), t('Run actions')),
  browser: words(t('Browsing'), t('Browsed'), t('Browse')),
  // The chat's own background tabs and Mac windows: what a person would say it is doing, never the tool's name.
  browser_open: words(tSense('open', 'Opening'), tSense('open', 'Opened'), t('Open'), t('Could not open')),
  browser_observe: words(t('Reading'), t('Read'), t('Read'), t('Read failed')),
  browser_act: words(t('Working in'), t('Worked in'), t('Work in')),
  browser_look: words(t('Looking at'), t('Looked at'), t('Look at')),
  browser_close: words(t('Closing'), t('Closed'), t('Close')),
  mac_windows: words(t('Finding'), t('Found'), t('Find')),
  mac_open: words(tSense('open', 'Opening'), tSense('open', 'Opened'), t('Open'), t('Could not open')),
  mac_observe: words(t('Reading'), t('Read'), t('Read'), t('Read failed')),
  mac_act: words(t('Working in'), t('Worked in'), t('Work in')),
  mac_look: words(t('Looking at'), t('Looked at'), t('Look at')),
  request_action_confirmation: words(t('Asking to confirm'), t('Asked to confirm'), t('Ask to confirm')),
  attach_image: words(t('Loading…'), t('Image attachment'), t('Attach'), t('Failed')),
  generate_image: words(t('Generating image'), t('Generated image'), t('Generate image'), t('Image generation failed')),
};
const READING = words(t('Reading'), t('Read'), t('Read')), COMMENTING = words(t('Commenting'), t('Commented'), t('Comment'));
/** What `browser_act` does in its tab, by its first action: the step says the click or the typing, not "working". */
const PAGE_ACTIONS: Readonly<Record<string, Words>> = {
  click: words(t('Clicking on'), t('Clicked on'), t('Click on'), t('Could not click on')),
  type: words(t('Typing'), t('Typed'), tSense('keyboard', 'Type'), t('Could not type')),
  select: words(t('Choosing'), t('Chose'), t('Choose'), t('Could not choose')),
  scroll: words(t('Scrolling'), t('Scrolled'), t('Scroll')),
  key: words(t('Pressing'), t('Pressed'), t('Press')),
  navigate: words(t('Going to'), t('Went to'), t('Go to'), t('Could not go to')),
  back: words(t('Going back'), t('Went back'), t('Go back')),
  forward: words(t('Going forward'), t('Went forward'), t('Go forward')),
  drag: words(t('Dragging'), t('Dragged'), t('Drag')),
  wait: words(t('Waiting for'), t('Waited for'), t('Wait for')),
};
/** The site a look at the page is of: the address under its title, which that look opens with ("# title", then the
 * address; render.mjs), after any notices and inside its page-content fence. */
function pageHost(result: ToolResultMessage | undefined): string {
  const lines = (result?.content ?? []).flatMap(part => (part.type === 'text' ? part.text.split('\n') : []));
  const title = lines.findIndex(line => line.startsWith('# '));
  const address = title < 0 ? '' : lines[title + 1] ?? '';
  return URL.canParse(address) ? new URL(address).host : '';
}
/** `browser_observe` with `find`: it searches the page, which is not reading it. */
const LOOKING_FOR = words(t('Looking for'), t('Looked for'), t('Look for'));
const MOST_QUOTED = 40;
const quoted = (value: string) => (value.trim() ? `“${value.trim().length > MOST_QUOTED ? `${value.trim().slice(0, MOST_QUOTED)}…` : value.trim()}”` : '');
type PageAction = {type: string; target?: unknown; text?: unknown; value?: unknown; key?: unknown; url?: unknown};
/** `browser_act`'s actions as far as they have streamed in: each one that names what it does. */
const pageActions = (args: Record<string, unknown>): PageAction[] => (Array.isArray(args.actions) ? args.actions.filter((action): action is PageAction => typeof (action as PageAction | null)?.type === 'string') : []);
/** The first thing a batch does that is not a wait, else its first action. */
const leadAction = (args: Record<string, unknown>): PageAction | undefined => pageActions(args).find(action => action.type !== 'wait') ?? pageActions(args)[0];
/** Where in its batch the action a `browser_act` step is titled by stands; -1 before any has streamed in. */
export const leadActionIndex = (args: Record<string, unknown>): number => {
  const lead = leadAction(args);
  return lead && Array.isArray(args.actions) ? args.actions.indexOf(lead) : -1;
};
/** A `browser_act` action by its place in the batch, as a step would be titled by it ("Click on “Send”"). */
export function pageActionName(args: Record<string, unknown>, index: number): string | undefined {
  const action = Array.isArray(args.actions) ? args.actions[index] as PageAction | null | undefined : undefined;
  const named = typeof action?.type === 'string' ? PAGE_ACTIONS[action.type] : undefined;
  return action && named ? [named.idle, pageActionDetail(action)].filter(Boolean).join(' ') : undefined;
}
/** What an action is done to, in the page's own words where the call has them: a control's name, the text typed, the option, the key, the site. */
function pageActionDetail(action: PageAction): string {
  switch (action.type) {
    case 'click':
      // A ref says nothing a person can read, so a click on one is a click on the page.
      return quoted(text((action.target as {name?: unknown} | null)?.name)) || t('the page');
    case 'type':
      return quoted(text(action.text));
    case 'select':
      return quoted(text(action.value));
    case 'key':
      return text(action.key);
    case 'navigate':
      return hostOf(text(action.url));
    case 'scroll':
    case 'wait':
      return t('the page');
    default:
      return '';
  }
}
const CODE_ACTIONS: Readonly<Record<string, Readonly<Record<string, Words>>>> = {
  pull_request: {read: READING, logs: READING, watch: words(t('Watching'), t('Watching'), t('Watching')), unwatch: words(t('Stopping'), t('Stopped'), t('Stop')),
    rerun: words(t('Re-running'), t('Re-ran'), t('Re-run')), merge: words(t('Merging'), t('Merged'), t('Merge')), comment: COMMENTING, push: words(t('Pushing'), t('Pushed'), t('Push')), create: words(t('Opening'), t('Opened'), t('Open'))},
  issue: {list: words(t('Finding'), t('Found'), t('Find')), read: READING, comment: COMMENTING, link: words(t('Linking'), t('Linked'), t('Link')),
    unlink: words(t('Unlinking'), t('Unlinked'), t('Unlink'))},
  // Settings from a chat (the daemon's aux_settings): reads say so, a change says what changed. A `call` is a read or a
  // change as its result says (`settingsCallWords`).
  desk_note: {
    list: READING, read: READING,
    create: words(t('Creating'), t('Created'), t('Create')),
    move: words(t('Updating'), t('Updated'), t('Move')),
    append: words(t('Updating'), t('Updated'), t('Update')),
    replace: words(t('Updating'), t('Updated'), t('Update')),
  },
  widget: {
    list: READING, inspect: READING,
    create: words(t('Creating'), t('Created'), t('Create')),
    refresh: words(t('Refreshing'), t('Refreshed'), t('Refresh')),
    update: words(t('Updating'), t('Updated'), t('Update')),
    publish: words(t('Updating'), t('Updated'), t('Update')),
    pin: words(t('Updating'), t('Updated'), t('Update')),
  },
  aux_settings: {list: READING, get: READING, describe: READING, set: words(t('Changing'), t('Changed'), t('Change'), t('Could not change'))},
};
const SETTINGS_CALL = {read: READING, change: words(t('Updating'), t('Updated'), t('Update'), t('Could not update')), unknown: words(t('Running'), t('Ran'), t('Run'))};
/** A settings `call`: a read or an update as the daemon's answer says; one recorded before it said, only that it ran. */
const settingsCallWords = (step: ToolStep): Words => {
  const changes = settingsChange(step);
  return changes === undefined ? SETTINGS_CALL.unknown : changes ? SETTINGS_CALL.change : SETTINGS_CALL.read;
};
/** `getMcpTools`, a coding CLI looking up an MCP server's tools (Grok's): the tool it asked for, else the server's tools. */
const LOOKING_UP = words(t('Looking up'), t('Looked up'), t('Look up'));
const lookupDetail = (args: Record<string, unknown>): string => text(args.toolName) || text(args.tool) || (text(args.server) ? t('{1} tools', text(args.server)) : t('tools'));

/** Short names a tool's name spells in capitals. */
const INITIALISMS = new Set(['ai', 'api', 'cli', 'css', 'html', 'http', 'id', 'json', 'mcp', 'pdf', 'pr', 'sql', 'ui', 'url', 'uri']);
/** A tool the table doesn't name, in words: `getMcpTools` is "Get MCP tools", `list_open_files` "List open files". */
export function toolWords(name: string): string {
  const parts = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[\s_\-.:]+/).filter(Boolean).map(part => (INITIALISMS.has(part.toLowerCase()) ? part.toUpperCase() : part.toLowerCase()));
  const phrase = parts.join(' ');
  return phrase ? phrase[0]!.toUpperCase() + phrase.slice(1) : name;
}
/** The image tool's detail: the model that made the picture and what it cost (a list price marked `~`), as the daemon's result gives them. */
function imageDetail(details: Record<string, unknown>): string {
  const cost = typeof details.cost === 'number' ? `$${details.cost.toFixed(4).replace(/0{1,2}$/, '')}` : '';
  return [text((details.model as {name?: unknown} | undefined)?.name), cost && (details.costSource === 'listed' ? `~${cost}` : cost)].filter(Boolean).join(' · ');
}
/** What an aux_settings step names: the setting, the Settings page, or the procedure in plain words (`routines.create` is
 * "routines create"; a browser setting drops its prefix). */
function settingsDetail(args: Record<string, unknown>): string {
  const target = text(args.key) || text(args.procedure);
  if (!target) return text(args.section) ? t('{1} settings', text(args.section)) : t('settings');
  return settingName(target);
}
const LISTING_AGENTS = words(t('Finding'), t('Found'), t('Find'), t('Agent lookup failed'));
const SKILL = words(t('Using'), t('Used'), t('Use'), t('Failed to read'));
const MCP = words(t('Using'), t('Used'), t('Use'));
/** Tools whose step is their detail alone: a shell's title, and a tool the table doesn't name. */
const NO_ACTION = ['bash', 'bash_interact', 'bg_list', 'automation_list', 'get_time'];

/** A step's title: an action word by its phase, and a detail. */
export function toolTitle(step: ToolStep): {action: string; detail: string} {
  const {name, arguments: args, state, result} = step;
  const replTitle = name === 'repl' ? text(args.title).trim() : '';
  if (replTitle) return {action: replTitle, detail: ''};
  const details = result?.details ?? {};
  const isSkill = isSkillRead(step);
  const isListing = name === 'message_agent' && args.action === 'list';
  const lead = name === 'browser_act' ? leadAction(args) : undefined;
  const tool = name.startsWith('mcp__') ? MCP : isSkill ? SKILL : isListing ? LISTING_AGENTS : name === 'getMcpTools' ? LOOKING_UP
    : name === 'aux_settings' && args.action === 'call' ? settingsCallWords(step)
      : CODE_ACTIONS[name] ? CODE_ACTIONS[name][text(args.action)] : (lead && PAGE_ACTIONS[lead.type]) || (name === 'browser_observe' && text(args.find).trim() ? LOOKING_FOR : ACTIONS[name]);
  const detail = (() => {
    if (isSkill) return `${text(details.skillName) || (stepPath(args).split('/').at(-2) ?? '')} skill`;
    switch (name) {
      case 'read_file':
      case 'write_file':
      case 'edit_file':
        return fileName(stepPath(args)) + (Array.isArray(args.paths) && args.paths.length > 1 ? ` +${args.paths.length - 1}` : '');
      case 'apply_patch':
        return patchedFiles(args).map(fileName).join(', ');
      case 'bash':
        return state === 'error' && isAbortText(result?.content.map(part => ('text' in part ? part.text : '')).join('')) ? t('Interrupted') : text(args.title) || text(args.description) || shellCommand(args.command).split('\n')[0] || t('Run command');
      case 'bash_interact':
        return text(args.input);
      case 'bg_list':
        return t('Background commands');
      case 'automation_list':
        return t('Automations');
      case 'get_time':
        return t('Get Time');
      case 'aux_settings':
        return settingsDetail(args);
      case 'getMcpTools':
        return lookupDetail(args);
      case 'submit_feedback':
        return t('to the Aux team');
      case 'desk_note':
        return text(details.title) || (args.action === 'create' ? text(args.title) : '') || (args.action === 'list' ? t('Desk notes') : t('Desk note'));
      case 'widget':
        return text(details.title) || text((args.spec as {title?: unknown} | undefined)?.title) || t('Widgets');
      case 'suggest_followup_routine':
        return text(args.title);
      case 'websearch': {
        // Aux's search asks several queries at once (search_queries, with the objective they serve); a coding CLI's asks one.
        // Each once, as the search asks them.
        const queries = new Set(Array.isArray(args.search_queries) ? args.search_queries.map(query => text(query).trim()).filter(Boolean) : []);
        return [...queries].map(quoted).join(', ') || quoted(text(args.query) || text(args.objective));
      }
      case 'memory_search':
      case 'browsing_history_search':
      case 'history_search':
        return text(args.query);
      case 'webfetch':
        return text(details.title) || hostOf(text(args.url));
      case 'message_agent':
        return isListing ? '' : text(details.recipientTitle) || text(args.to) || 'parent agent';
      case 'write_todos':
        return t('to-do list');
      case 'generate_image':
        return imageDetail(details);
      case 'pull_request':
        return typeof args.number === 'number' ? t('PR #{1}', args.number) : t('pull request');
      case 'issue':
        return args.action === 'list' ? text(args.query) || t('issues') : t('Issue #{1}', String(args.number ?? ''));
      case 'rg':
      case 'fd':
        return text(args.pattern) || text(args.query);
      case 'browser_open':
        // The address streams in after the step's name: until it has, the step still says what it opens.
        return hostOf(text(args.url)) || t('a page');
      case 'browser_observe':
        return quoted(text(args.find)) || (args.read ? '' : pageHost(result)) || t('the page');
      case 'browser_act': {
        // Until its first action has streamed in the step is "Working in the page"; then it is that action, and how many follow.
        if (!lead || !PAGE_ACTIONS[lead.type]) return t('the page');
        const more = pageActions(args).length - 1;
        return [pageActionDetail(lead), more > 0 ? `+${more}` : ''].filter(Boolean).join(' ');
      }
      case 'browser_look':
        return t('the page');
      case 'browser_close':
        return t('the tab');
      case 'mac_windows':
        return t('open windows');
      case 'mac_open':
        return text(args.app) || t('an app');
      case 'mac_observe':
      case 'mac_act':
      case 'mac_look':
        return t('the window');
      default:
        return name.startsWith('mcp__') ? name.split('__').slice(1).join(' · ') : '';
    }
  })();
  // A tool the table doesn't name says what it is in words, as the action, where a person reads what a step did.
  if (!tool && !NO_ACTION.includes(name)) return {action: toolWords(name), detail};
  if (!tool || NO_ACTION.includes(name)) return {action: '', detail};
  if (state === 'error') return {action: tool.failed ?? tool.idle, detail};
  if (state === 'running' || state === 'waiting') return {action: tool.running, detail};
  if (!result) return {action: tool.idle, detail};
  // An update that left nothing listed says what it did instead (16a).
  const todos = name === 'write_todos' ? details.updatedTodos : undefined;
  if (Array.isArray(todos) && todos.length === 0) return {action: Array.isArray(details.previousTodos) && details.previousTodos.length ? t('Cleared') : t('Checked'), detail};
  return {action: tool.done, detail};
}

export const STATE_WORDS = {running: t('Running'), waiting: t('Waiting for input'), error: t('Error'), done: t('Done')} as const;

/** A thinking step is titled with the last bold line of its text, or "Thinking". */
export const thinkingTitle = (thinking: string): string => [...thinking.matchAll(/^\s*\*\*(.+?)\*\*\s*$/gm)].at(-1)?.[1] ?? t('Thinking');

/** What a thought without a heading is about, beside "Thought": its first line in plain words (its Markdown marks left
 * out), which the row cuts to fit. Nothing when it has a heading, which says it. */
export function thinkingGist(thinking: string): string {
  if (thinkingTitle(thinking) !== t('Thinking')) return '';
  const first = thinking.split('\n').map(line => line.trim()).find(Boolean) ?? '';
  return first.replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, '').replace(/(\*\*|__|`)/g, '').trim();
}

/** The current tool may precede commentary or a completed parallel step. A result belongs in the finished activity. */
export function liveWords(items: readonly RunItem[]): string {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!;
    if (item.kind !== 'steps') continue;
    const current = item.steps.findLast(step => step.kind === 'tool' && (step.state === 'running' || step.state === 'waiting') && !isSpawn(step));
    if (current?.kind === 'tool') return Object.values(toolTitle(current)).filter(Boolean).join(' ');
  }
  const tail = items.at(-1);
  const thought = tail?.kind === 'steps' ? tail.steps.at(-1) : undefined;
  return thought?.kind === 'thinking' ? thinkingTitle(thought.text) : '';
}

/** A thinking step's text under its title: without its first line when that line is the title itself, in bold. */
export function thinkingBody(thinking: string): string {
  const first = /^\s*\*\*(.+?)\*\*[ \t]*(?:\n|$)/.exec(thinking);
  return first && first[1] === thinkingTitle(thinking) ? thinking.slice(first[0].length).trimStart() : thinking;
}

const MOST_OUTPUT = 8_000;

/** Output over 8,000 characters is cut, keeping the end. */
export const cutOutput = (output: string): {shown: string; isCut: boolean} => (output.length > MOST_OUTPUT ? {shown: output.slice(-MOST_OUTPUT), isCut: true} : {shown: output, isCut: false});

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
export const runTime = (time: number, now: number, locale?: string): string => {
  const today = new Date(now).setHours(0, 0, 0, 0);
  const day = time >= today ? {} : now - time < WEEK_MS ? {weekday: 'long' as const} : {month: 'short' as const, day: 'numeric' as const};
  return new Date(time).toLocaleString(locale, {...day, hour: '2-digit', minute: '2-digit'}).replace(',', '');
};
