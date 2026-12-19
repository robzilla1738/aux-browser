import {useEffect, useMemo, useRef, useState} from 'react';
import {t} from '../../../strings/t.ts';
import type {Attachment} from '../../messages.ts';
import {chatAgents, commandItems, customCommandIn} from '../agents.ts';
import {COMMANDS, commandIn, grouped, matching, menuAt, movedSelection, slashList, type McpPrompt, type MenuItem} from '../menus.ts';
import {contextQueryOf, type ContextMentions} from '../context-mentions.ts';
import {captureMentionedTab, unreachableTab, type MentionList} from '../mentions.ts';
import type {AvailableModel} from '../models.ts';
import {skillAttachment, skillItems, skillToken, tokenOf} from '../pills.ts';
import {usePullRequests, type PullRequestSource} from './use-pull-requests.ts';
import {modelItems} from '../references.ts';
import {writtenForm, type Token} from '../rich/query.ts';
import {useModelPreferences} from '../use-model-preferences.ts';
import type {ProviderInvocation, ProviderRuntime} from '../context-meter.ts';

// Commands that take a task activate in place. The slash form is also the saved draft,
// so restoring the draft restores its removable command pill.
const taskCommand = (name: string) => name === 'swarm' || name === 'moa' || name === 'goal';
const commandToken = (name: string): Token => ({id: `builtin:${name}`, type: 'command', name});

type AgentFiles = Parameters<typeof chatAgents>[0];
type Skills = Parameters<typeof skillItems>[0];

export type SuggestionInputs = {
  text: string;
  caret: number;
  mentionable: readonly MenuItem[];
  mentions: (() => Promise<MentionList>) | undefined;
  workspacePaths?: ((query: string) => Promise<MenuItem[]>) | undefined;
  /** What `#` lists, where the chat has a repository to ask (6.2e). */
  pullRequests?: PullRequestSource | undefined;
  skills: Skills;
  provider?: {runtime: ProviderRuntime; name: string};
  agentFiles: AgentFiles;
  models: readonly AvailableModel[] | undefined;
  isIncognito: boolean;
  /** A sub-agent's chat hands nothing to another model. */
  hasParent: boolean;
  offersNew: boolean;
  offersFeedback: boolean;
  /** `/clear` and `/compact` act on a chat that exists. */
  offersChatCommands: boolean;
  /** `/btw <question>` launches a side chat purely from the keyboard. */
  offersBtw?: boolean;
  /** The chat's own commands (`/plan` to `/usage`): where the composer, or the page around it, acts on them. Left out,
   * none is offered. */
  offersCommand?(command: string): boolean;
  attachments: readonly Attachment[];
  /** What `@` gathers as context in a chat that exists: diffs, commits, symbols, the browser's console and network, MCP resources. */
  context?: ContextMentions | undefined;
  /** The MCP servers' prompts `/` offers at the field's start; one that takes arguments asks for them first. */
  mcpPrompts?: {list(): Promise<MenuItem[]>; askArguments(prompt: McpPrompt, insert: (text: string) => void): void} | undefined;
  actions: {
    /** Puts text in the field; with the caret after it where the caller says. */
    typed(text: string): void;
    setCaret(at: number): void;
    attach(attachment: Attachment): void | Promise<unknown>;
    /** What the field holds now, and what is attached now (a choice resolves a moment after it is made). */
    currentText(): string;
    /** The live editor position when its selection is collapsed. */
    currentCaret(): number | undefined;
    currentAttachments(): readonly Attachment[];
    notify(text: string): void;
    /** A command chosen from the list, with the text after it. */
    run(command: string, rest: string): void;
    /** The rich field's way to put a mention in as one unit, where there is one: false when it is not there. */
    insertToken(token: Token, typedBack: number): boolean;
  };
};

export function useSuggestions({text, caret, mentionable, mentions, workspacePaths, pullRequests, skills, provider, agentFiles, models, isIncognito, hasParent, offersNew, offersFeedback, offersChatCommands, offersBtw = false, offersCommand, attachments, context, mcpPrompts, actions}: SuggestionInputs) {
  const [chosen, setChosen] = useState(0);
  const providerChoices = useRef<ProviderInvocation[]>([]);
  const providerItems = (prefix: '/' | '$'): MenuItem[] => (provider?.runtime.commands ?? []).filter(command => command.prefix === prefix)
    .map(command => ({id: `provider:${prefix}${command.name}`, name: command.name, group: t('Provider'),
      detail: [provider?.name, command.description || command.hint].filter(Boolean).join(' · ')}));
  const stillWritten = (choice: ProviderInvocation, content: string) => content.split(/\s+/).includes(choice.prefix + choice.name) &&
    (choice.prefix !== '/' || content.trimStart().startsWith('/' + choice.name));
  const providerInvocations = () => providerChoices.current.filter(choice => stillWritten(choice, actions.currentText()));

  const [isDismissed, setDismissed] = useState(false);
  const open = isDismissed ? undefined : menuAt(text, caret);
  // The tabs `@` offers are asked as its list opens (each source keeps them 5 seconds).
  const [loaded, setLoaded] = useState<MentionList>({items: []});
  const isMentioning = open?.trigger === '@';
  useEffect(() => {
    if (!isMentioning || !mentions) return;
    let current = true;
    void mentions().then(
      next => { if (current) setLoaded(next); },
      () => { if (current) setLoaded({items: []}); },
    );
    return () => { current = false; };
  }, [isMentioning, mentions]);
  const workspaceQuery = isMentioning && !isIncognito ? open.query : '';
  const [pathResults, setPathResults] = useState<{source: typeof workspacePaths; query: string; items: MenuItem[]}>();
  const workspaceSelection = useRef(0);
  useEffect(() => {
    if (!workspacePaths || !workspaceQuery || workspaceQuery.length > 160) return;
    let current = true;
    const timer = setTimeout(() => {
      void workspacePaths(workspaceQuery).then(items => {
        if (current) setPathResults({source: workspacePaths, query: workspaceQuery, items});
      }, () => {
        if (current) setPathResults(undefined);
      });
    }, 100);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [workspacePaths, workspaceQuery]);
  useEffect(() => () => {
    workspaceSelection.current += 1;
  }, [workspacePaths, isIncognito]);
  // `@commits…` and `@symbols…` ask the daemon as they are typed; a later query's answer is the only one shown.
  const contextQuery = isMentioning && context ? contextQueryOf(open.query) : undefined;
  const liveKey = contextQuery && contextQuery.kind !== 'mcp' ? `${contextQuery.kind}:${contextQuery.query}` : undefined;
  const [live, setLive] = useState<{source: ContextMentions; key: string; items: MenuItem[]}>();
  useEffect(() => {
    if (!context || !liveKey) return;
    let current = true;
    const [kind, ...rest] = liveKey.split(':'), query = rest.join(':');
    const timer = setTimeout(() => {
      void (kind === 'commits' ? context.commits(query) : context.symbols(query)).then(
        items => { if (current) setLive({source: context, key: liveKey, items}); },
        () => { if (current) setLive({source: context, key: liveKey, items: []}); },
      );
    }, 100);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [context, liveKey]);
  // The MCP servers' resources are asked as `@` opens (kept five seconds).
  const [resources, setResources] = useState<{source: ContextMentions; items: MenuItem[]}>();
  useEffect(() => {
    if (!isMentioning || !context) return;
    let current = true;
    void context.resources().then(items => { if (current) setResources({source: context, items}); }, () => {});
    return () => { current = false; };
  }, [isMentioning, context]);
  // In the order the list shows them, under their headings, so ↑ and ↓ and the first row follow what is seen.
  const isOffered = (command: string) => (command === 'new' ? offersNew : command === 'feedback' ? offersFeedback : command === 'btw' ? offersBtw : command === 'clear' || command === 'compact' || command === 'moa' ? offersChatCommands : command === 'goal' || command === 'swarm' ? true : offersCommand?.(command) ?? false);
  /** The command the text is, where this page runs it (a built-in, else one of the person's); else it is a message like any other. */
  const builtIns = COMMANDS.map(command => command.id);
  const typedCommand = () => {
    if (providerInvocations().some(choice => choice.prefix === '/')) return undefined;
    const typed = commandIn(text);
    if (typed) return isOffered(typed.command) ? typed : undefined;
    const custom = customCommandIn(text, agentFiles, builtIns);
    return custom && {command: `custom:${custom.command.name}`, rest: custom.rest};
  };
  // The person's commands follow the built-ins; a built-in keeps its name (6.2b). A command is the whole message, so it
  // is offered only at the field's start; the skills follow, anywhere (6.2d).
  const isAtStart = open !== undefined && !text.slice(0, open.start).trim();
  const isSlashAtStart = open?.trigger === '/' && isAtStart, listPrompts = mcpPrompts?.list;
  const [prompts, setPrompts] = useState<{source: () => Promise<MenuItem[]>; items: MenuItem[]}>();
  useEffect(() => {
    if (!isSlashAtStart || !listPrompts) return;
    let current = true;
    void listPrompts().then(items => { if (current) setPrompts({source: listPrompts, items}); }, () => {});
    return () => { current = false; };
  }, [isSlashAtStart, listPrompts]);
  const promptItems = isAtStart && prompts && prompts.source === listPrompts ? prompts.items : [];
  const slashItems = slashList(isAtStart ? [...COMMANDS.filter(command => isOffered(command.id)), ...commandItems(agentFiles, builtIns), ...providerItems('/')] : [], skillItems(skills)).concat(promptItems);
  // `@` also names models and chats (6.2c): the models a part of the message can be handed to, where the chat can start a
  // sub-agent (a sub-agent can't), after the tabs and Spaces; then the recent chats, none for an incognito chat.
  const [preferences] = useModelPreferences();
  const mentionOffers = (query: string) => {
    const all = [...mentionable, ...loaded.items], isChat = (item: MenuItem) => item.reference?.type === 'chat';
    const paths = pathResults?.source === workspacePaths && pathResults?.query === workspaceQuery ? pathResults.items : [];
    return [...matching(all.filter(item => !isChat(item)), query), ...(hasParent ? [] : modelItems(models ?? [], query, preferences)), ...paths, ...contextOffers(query), ...(isIncognito ? [] : matching(all.filter(isChat), query))];
  };
  /** The context rows: live commits or symbols for their query, MCP resources by name, else the quick rows that match. */
  const contextOffers = (query: string): MenuItem[] => {
    if (!context) return [];
    const resourceItems = resources?.source === context ? resources.items : [];
    if (contextQuery?.kind === 'mcp') return contextQuery.query ? matching(resourceItems, contextQuery.query) : resourceItems;
    if (contextQuery) return live?.source === context && live.key === liveKey ? live.items : [];
    return [...matching(context.quick, query), ...(query ? matching(resourceItems, query) : [])];
  };
  // `#` asks GitHub, which matches words in a pull request's body too: its rows are shown as they come (6.2e).
  const prs = usePullRequests(pullRequests, open?.trigger === '#' ? open.query : undefined);
  const offered = open ? grouped(open.trigger === '/' ? matching(slashItems, open.query) : open.trigger === '@' ? mentionOffers(open.query) : open.trigger === '#' ? prs.items : matching([...skillItems(skills), ...providerItems('$')], open.query)).flatMap(group => group.items) : [];
  // The list also opens to say why it has nothing (Spaces that cannot be read, 6.2a; pull requests loading, none, or gh
  // missing or signed out, 6.2e).
  const listError = isMentioning && !offered.length ? loaded.error : undefined;
  const pullRequestState = open?.trigger === '#' && prs.isOpen ? prs.state : undefined;
  const isMenuOpen = offered.length > 0 || listError !== undefined || pullRequestState !== undefined;
  const selected = Math.min(chosen, Math.max(offered.length - 1, 0));

  function choose(item: MenuItem | undefined) {
    if (!open || !item) return;
    if (item.space) return void chooseSpace(item.space, open.start);
    if (item.workspacePath) return void chooseWorkspacePath(item.workspacePath, open.start);
    if (item.narrows !== undefined) return writeOver(`${open.trigger}${item.narrows}`);
    if (item.contextMention) return void chooseContext(item.contextMention, open.start);
    if (item.mcpPrompt) return void choosePrompt(item.mcpPrompt, open.start);
    if (item.id.startsWith('provider:') && provider && (open.trigger === '/' || open.trigger === '$')) {
      const {generation, provider: id, modelId} = provider.runtime, prefix = open.trigger;
      providerChoices.current = [...providerInvocations().filter(choice => choice.prefix !== prefix || choice.name !== item.name),
        {generation, provider: id, modelId, prefix, name: item.name}];
      const written = prefix + item.name + ' ';
      actions.typed(text.slice(0, open.start) + written + text.slice(caret));
      actions.setCaret(open.start + written.length);
      setChosen(0);
      return;
    }

    // Tasks, skills and custom commands become pills. Other built-ins run immediately.
    if (item.skill) return insertPill(skillToken(item.skill));
    if (taskCommand(item.id)) return insertPill(commandToken(item.id));
    if (item.id.startsWith('custom:')) return insertPill({id: item.id, type: 'command', name: item.name});
    if (open.trigger === '/') return actions.run(item.id, text.slice(open.start + 1 + open.query.length).trim());
    // In the rich field a mention is one inline unit; in the plain field it goes in as its name.
    // A tab, model or chat mentioned is also attached (6.2, 6.2c), once.
    if (item.tab && !attachments.some(attachment => attachment.type === 'tab' && attachment.targetId === item.tab!.targetId)) void attachTab(item.id, item.name, item.tab);
    if (item.reference && !attachments.some(attachment => attachment.id === item.reference!.id)) void actions.attach({...item.reference});
    const token: Token = (item.reference && tokenOf(item.reference)) || {id: item.id, type: 'tab', name: item.name};
    if (actions.insertToken(token, caret - open.start)) return void setChosen(0);
    const written = `${writtenForm(token)} `;
    actions.typed(`${text.slice(0, open.start)}${written}${text.slice(caret)}`);
    actions.setCaret(open.start + written.length);
  }

  /** What was typed from the trigger to the caret becomes `written`, the caret after it. */
  function writeOver(written: string) {
    if (!open) return;
    actions.typed(text.slice(0, open.start) + written + text.slice(caret));
    actions.setCaret(open.start + written.length);
    setChosen(0);
  }

  /** A context row: its `@query` leaves the field and what it gathers is attached, or why there is nothing is said. */
  async function chooseContext(mention: NonNullable<MenuItem['contextMention']>, start: number) {
    actions.typed(text.slice(0, start) + text.slice(caret));
    actions.setCaret(start);
    setChosen(0);
    try {
      const gathered = await mention.attach();
      if (!('type' in gathered)) return actions.notify(gathered.error);
      await actions.attach(gathered);
    } catch (failure) {
      actions.notify(t('Couldn’t gather that context. {1}', failure instanceof Error ? failure.message : ''));
    }
  }

  /** An MCP prompt's text takes the place of the `/query` typed (or follows the draft, when it changed meanwhile); one that
   * takes arguments asks for them first. */
  async function choosePrompt(prompt: McpPrompt, start: number) {
    const before = text.slice(0, start), after = text.slice(caret);
    const insert = (body: string) => {
      const current = actions.currentText(), isSame = current === text;
      const next = isSame ? before + body + after : current.trim() ? `${current}\n${body}` : body;
      actions.typed(next);
      actions.setCaret(isSame ? before.length + body.length : next.length);
    };
    setChosen(0);
    if (prompt.arguments?.length && mcpPrompts) return mcpPrompts.askArguments(prompt, insert);
    try {
      insert((await prompt.load()).text);
    } catch (failure) {
      actions.notify(t('Couldn’t get this prompt. {1}', failure instanceof Error ? failure.message : ''));
    }
  }

  /** The typed trigger and query become the pill: one unit in the rich field, its written form in the plain one. */
  function insertPill(token: Token) {
    if (!open) return;
    if (actions.insertToken(token, caret - open.start)) return void setChosen(0);
    const written = `${token.type === 'skill' ? '$' : '/'}${token.name} `;
    actions.typed(`${text.slice(0, open.start)}${written}${text.slice(caret)}`);
    actions.setCaret(open.start + written.length);
  }

  /** What a pill in the field shows: the attachment it went in as, a skill as it goes, or the token itself. */
  const pillItem = (token: Token): Attachment => {
    const skill = token.type === 'skill' ? skills.find(each => skillToken(each).id === token.id) : undefined;
    return attachments.find(each => each.id === token.id) ?? (skill ? skillAttachment(skill) : token);
  };
  // Text set from outside (a restored draft, history) shows the skills, commands and attached mentions it names as pills.
  const activeProviderPrefixChoices = providerChoices.current.filter(choice => stillWritten(choice, text));
  const providerSkillKey = activeProviderPrefixChoices.filter(choice => choice.prefix === '$').map(choice => choice.name).join('\0');
  const hasProviderSlash = activeProviderPrefixChoices.some(choice => choice.prefix === '/');
  const task = /^\/(\w+)\s/.exec(text)?.[1];
  const activeTask = task && taskCommand(task) && isOffered(task) && !hasProviderSlash ? task : undefined;
  const fieldTokens: Token[] = useMemo(() => {
    const providerSkillNames = new Set(providerSkillKey ? providerSkillKey.split('\0') : []);
    return [
      ...(activeTask ? [commandToken(activeTask)] : []),
      ...skills.filter(skill => !providerSkillNames.has(skill.name)).map(skillToken),
      ...commandItems(agentFiles, builtIns).map(item => ({id: item.id, type: 'command' as const, name: item.name})),
      ...attachments.flatMap(each => tokenOf(each) ?? []),
    ];
  }, [activeTask, providerSkillKey, skills, agentFiles, attachments]);

  /** A mentioned tab goes with the reference the browser gives this composer for it, which lets the agent work in that tab,
   * and with the address that reference is for. */
  async function attachTab(id: string, name: string, tab: NonNullable<MenuItem['tab']>) {
    // The chat's own tab is the agent's already; any other needs the browser's reference, else it is context only.
    const reference = tab.isChatTab ? undefined : await captureMentionedTab(tab.targetId, tab.url, loaded.addressOf);
    if (actions.currentAttachments().some(attachment => attachment.type === 'tab' && attachment.targetId === tab.targetId)) return;
    const attachment: Attachment = {
      id,
      type: 'tab',
      targetId: tab.targetId,
      name,
      url: reference?.url ?? tab.url,
      ...(tab.faviconUrl ? {faviconUrl: tab.faviconUrl} : {}),
      ...(tab.pane ? {pane: tab.pane} : {}),
      ...(tab.ghost !== undefined ? {ghost: tab.ghost} : {}),
      ...(tab.splitId ? {splitId: tab.splitId} : {}),
      ...(tab.partnerTargetId ? {partnerTargetId: tab.partnerTargetId} : {}),
      ...(reference ? {documentCapability: reference.documentCapability} : tab.isChatTab ? {isChatTab: true} : {}),
    };
    await actions.attach(tab.isChatTab || reference ? attachment : unreachableTab(attachment));
  }

  async function chooseWorkspacePath(path: NonNullable<MenuItem['workspacePath']>, start: number) {
    const selection = ++workspaceSelection.current;
    const isCurrent = () => selection === workspaceSelection.current && actions.currentText() === text && actions.currentCaret() === caret;
    if (!isCurrent()) return;
    try {
      const attachment = await path.attach(), token = tokenOf(attachment);
      if (!token || !isCurrent()) return;
      if (!actions.currentAttachments().some(each => each.id === attachment.id)) void actions.attach(attachment);
      if (actions.insertToken(token, caret - start)) return void setChosen(0);
      actions.typed(`${text.slice(0, start)}@${token.name} ${text.slice(caret)}`);
      actions.setCaret(start + token.name.length + 2);
    } catch {
      if (isCurrent()) actions.notify(t('This path is no longer available in the workspace.'));
    }
  }

  /** A Space attaches every open tab of it, each as its own mention (6.2a); a refusal, or a composer that moved meanwhile, is said. */
  async function chooseSpace(space: NonNullable<MenuItem['space']>, start: number) {
    const selection = ++workspaceSelection.current;
    const before = text;
    const typed = caret - start;
    const result = await space.attach();
    if (selection !== workspaceSelection.current) return;
    if ('error' in result) return actions.notify(result.error);
    if (actions.currentText() !== before) return actions.notify(t('Composer changed; select the tab again.'));
    for (const tab of result.tabs) {
      if (!actions.currentAttachments().some(attachment => attachment.type === 'tab' && attachment.targetId === tab.targetId)) void actions.attach({id: `tab:${tab.targetId}`, type: 'tab', targetId: tab.targetId, name: tab.name, url: tab.url, ...(tab.faviconUrl ? {faviconUrl: tab.faviconUrl} : {}), ...(tab.documentCapability ? {documentCapability: tab.documentCapability} : {})});
    }
    const inserted = result.tabs.map((tab, index) => actions.insertToken({id: `tab:${tab.targetId}`, type: 'tab', name: tab.name}, index === 0 ? typed : 0));
    if (inserted.some(Boolean)) return void setChosen(0);
    actions.typed(`${before.slice(0, start)}${result.tabs.map(tab => `@${tab.name} `).join('')}${before.slice(start + typed)}`);
  }

  /** The list's own keys: ↑ and ↓ move the mark, Escape closes it; true when one was handled. */
  function menuKey(event: {key: string; isComposing: boolean; preventDefault(): void; stopPropagation(): void}): boolean {
    if (isMenuOpen && !event.isComposing && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      setChosen(movedSelection(selected, offered.length, event.key === 'ArrowDown' ? 1 : -1));
      return true;
    }
    // Escape closes the list and goes no further, so the page around (the mini popup) does not take it too.
    if (isMenuOpen && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setDismissed(true);
      return true;
    }
    return false;
  }

  return {
    open, offered, selected, isMenuOpen, listError, pullRequestState, choose, menuKey, pillItem, fieldTokens, typedCommand, providerInvocations,
    /** The field changed: the mark goes back to the first row and a dismissed list may open again. */
    edited: () => { workspaceSelection.current += 1; providerChoices.current = providerInvocations(); setChosen(0); setDismissed(false); },
    dismiss: () => setDismissed(true),
  };
}
