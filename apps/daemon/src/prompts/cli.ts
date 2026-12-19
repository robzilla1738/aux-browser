/** What a chat driven by a local agent CLI (Claude Code, Codex and the others) is told about Aux: the one source for
 * it (provider-cli/aux-daemon.mjs `aboutAux` sends it). Inventory section 3, "Local agent CLIs": which Aux tools the CLI
 * may call and how to ask Aux for a change. Every block names only tools the turn really offers, so each takes the
 * turn's tool list. */
import {blocks, bullets, lines, oneLine} from './text.ts';
import {localAnswers} from './local-answers.ts';
import {attachImageGuidance, widgetGuidance} from './aux-tools.ts';
import {macWorkflow} from './computer.ts';

const has = (tools: readonly string[], name: string): boolean => tools.includes(name);

/** Each CLI shows an MCP server's tools under its own prefix, so the names below may not match its list as written. */
export const cliToolNames = (tools: readonly string[]): string => tools.length
  ? 'Your tool list may show Aux\'s tools by the names used here or with a prefix: mcp__aux__, mcp_aux_, aux. or tools.mcp__aux__.'
  : '';

/** Web work goes through the signed-in browser the user can watch. */
export const cliBrowser = (tools: readonly string[]): string => has(tools, 'repl')
  ? 'Aux\'s browser is the user\'s own: signed in, and they can watch it. To browse (open a site or a tab, read a page, use a site they are signed in to) use Aux\'s repl tool. Your own browser tools stay yours for testing pages.'
  : '';

/** A researched answer cites what Aux's web tools found: their results are the ones the chat shows as sources. */
export const cliWeb = (tools: readonly string[]): string => {
  const aux = ['websearch', 'webfetch'].filter(name => has(tools, name));
  return lines(
    ...(aux.length || has(tools, 'get_time') ? localAnswers(has(tools, 'get_time')) : []),
    aux.length ? `For an answer the user reads that rests on the web (facts, news, prices, docs), search and read with Aux's ${aux.join(' and ')}: each result has a \`source_id\` to cite, and the chat shows it as a source the user can open. Your own web search and fetch, curl and gh stay yours for code, APIs, downloads and local servers.` : '',
    has(tools, 'download') && 'For an explicit download, use Aux’s download tool. It saves in the user’s Downloads folder unless they name another destination, and handles Hugging Face model repositories without installing Python packages.',
  );
};

/** Acting on a page without taking the user's screen. */
export const cliBackgroundBrowser = (tools: readonly string[]): string => has(tools, 'browser_open')
  ? 'To act on a page (fill in a form, click through a site) without taking the user\'s screen, use Aux\'s browser_open, browser_act and browser_observe: they work in a background tab, under this chat\'s access.'
  : '';

/** Working in another Mac app. */
export const cliMac = (tools: readonly string[]): string => has(tools, 'mac_open') ? lines(
  macWorkflow(name => has(tools, name)),
  'Drive other apps\' windows with the mac_ tools, under the chat’s access. Prefer tools that work in the background (these do; your own computer-use tools may); take the whole screen only if needed. Your shell still runs open, mdfind and osascript.',
) : '';

/** Aux's memory of the user. A CLI cannot read Aux's home, so this stands in for the memory section. */
export const cliMemory = (tools: readonly string[]): string => !has(tools, 'memory_search') ? '' : [
  'Aux remembers the user across chats, one memory for each of their Spaces; this chat uses the memory of the Space it began in, and the briefing pages in your context are part of it. For anything else you may have learned before, call Aux\'s memory_search before you ask the user to repeat it. Aux saves what matters from a chat itself, so do not save as you go.',
  has(tools, 'memory_write')
    ? 'When the user asks you to remember something or corrects a fact, save it with memory_write, under `## Confirmed` on the page of its subject (USER.md for the user), adding that heading if the page has none; memory_read lists and reads pages. Never keep such notes in your own files or memory feature.'
    : '',
].filter(Boolean).join(' ');

/** Aux's coding tools (provider-cli/code-tools.mjs): the chat's pull request and issues, work handed to another Aux chat,
 * and routines. */
export const cliCoding = (tools: readonly string[]): string => [
  has(tools, 'pull_request') ? 'For this chat\'s pull request and its repository\'s GitHub issues, use Aux\'s pull_request and issue tools rather than gh: the user sees them on the chat\'s Code card, and Aux asks them before outward actions unless this chat has full access.' : '',
  has(tools, 'subagent') ? 'To hand a task to another agent the user can watch (Codex, Claude or any other model connected in Aux), use Aux\'s subagent tool: list_models names them, and `worktree: true` gives it a branch of its own. Start it in the background and end your turn: Aux wakes you when it finishes. status looks without waiting; cancel stops it.' : '',
  has(tools, 'routine_update') ? 'For recurring work, make an Aux routine with routine_update. During setup ask for missing details one at a time in normal chat, without choice cards.' : '',
  has(tools, 'attach_image') ? attachImageGuidance : '',
  has(tools, 'widget') ? widgetGuidance(has(tools, 'routine_update')) : '',
  has(tools, 'suggest_followup_routine') ? 'Only when finished work genuinely leaves a follow-up for a later date (such as waiting on processing, propagation, a reply, or a future check-in), call suggest_followup_routine to offer a one-time Routine card; never call it for normal completed answers.' : '',
  has(tools, 'simulator') ? 'For an iPhone or iPad simulator, use the simulator tool in this chat. List devices and use the requested deviceId or the chat’s selectedId. Inspect or observe that device and send all input directly to it through the simulator tool. This works in the background while the user types or clicks elsewhere.' : '',
].filter(Boolean).join(' ');

/** Folders the user granted, for a CLI whose own file tools Aux does not let out of its turn folder (Grok, the Cursor SDK):
 * Aux's tools read them, and change them where the turn offers its writing tools. */
export function cliGrantedFolders(folders: readonly string[], tools: readonly string[]): string {
  const reads = ['read_file', 'fd', 'rg'].filter(name => has(tools, name)), writes = ['write_file', 'edit_file', 'bash'].filter(name => has(tools, name));
  if (folders.length === 0 || !reads.includes('read_file')) return '';
  return `The user granted these folders:\n${bullets(folders.map(folder => oneLine(folder, 400)))}\nRead them with Aux's ${reads.join(', ')}${writes.length ? `, change them with ${writes.join(', ')}` : ''}. Aux checks each path against the user's permissions and may ask them first.`;
}

/** The chat's own folder, when the CLI runs in a private one. */
export const cliChatFolder = (folder: string | undefined): string => folder
  ? `This chat works in the user's folder ${oneLine(folder, 400)}. Your own working folder is a private one Aux made for this turn, so use full paths for the user's files.`
  : '';

/** Where the CLI reads what the user attached: Aux's own folders are closed to it, so the turn has copies. */
export const cliAttachments = (folder: string | undefined): string => folder
  ? `Copies of what the user attached are in ${oneLine(folder, 400)}: read them there.`
  : '';

export interface CliPromptOptions {
  readonly tools: readonly string[];
  readonly grantedFolders?: readonly string[];
  readonly chatFolder?: string;
  readonly attachments?: string;
}

/** Everything a CLI turn is told about Aux, in a fixed order: the parts that depend only on the tool
 * list first, the chat's folders last. */
export const buildCliPrompt = ({tools, grantedFolders = [], chatFolder, attachments}: CliPromptOptions): string =>
  blocks(cliToolNames(tools), cliBrowser(tools), cliWeb(tools), cliBackgroundBrowser(tools), cliMac(tools), cliMemory(tools), cliCoding(tools),
    cliGrantedFolders(grantedFolders, tools), cliChatFolder(chatFolder), cliAttachments(attachments));
