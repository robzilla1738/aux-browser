// New Tab's Aux mode once the composer's editor has taken the field: the editor, its `@`, `/` and `$` lists, the pills and
// the commands. Fetched with the editor the first time Aux mode is shown, so Search mode carries none of it.
import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject} from 'react';
import {createPortal} from 'react-dom';
import {NO_AGENT_FILES, commandRun, type AgentFiles} from '../../chat/composer/agents.ts';
import {PASTED_TEXT_FROM, pastedText, textAsBase64} from '../../chat/composer/attachments.ts';
import {pageMentions} from '../../chat/composer/mentions.ts';
import {modelOf, type AvailableModel, type ModelChoice} from '../../chat/composer/models.ts';
import {activatedSkills, commandAttachment, type ListedSkill} from '../../chat/composer/pills.ts';
import {loadRichEditor, RichField, type RichHandle, type RichModule} from '../../chat/composer/rich/RichField.tsx';
import {SuggestionList} from '../../chat/composer/view/SuggestionList.tsx';
import {useSuggestions} from '../../chat/composer/view/use-suggestions.ts';
import {workspaceMentionItems} from '../../chat/composer/workspace-mentions.ts';
import type {Attachment} from '../../chat/messages.ts';
import {Pill} from '../../chat/view/Pill.tsx';
import type {Binding} from '../../platform/binding.ts';
import type {Daemon} from '../../platform/daemon.ts';
import type {Around} from './Around.tsx';
import type {NewTabProps} from './NewTab.tsx';

/** What the page asks of this part when it sends. */
export type AskRichApi = {
  /** The skills a message names, which go with it. */
  activated(message: string): Attachment[];
  /** Runs a custom command. The page handles built-in tasks before the rich editor has loaded, too. */
  runTyped(): boolean;
};

export type AskRichProps = {
  editor: NewTabProps['editor'];
  around: Around;
  isIncognito: boolean;
  /** The field's text, and the mentions attached, as the page holds them. */
  typed: string;
  attached: MutableRefObject<Attachment[]>;
  attachments: Attachment[];
  models: readonly AvailableModel[] | undefined;
  model: ModelChoice | undefined;
  account: Binding | undefined;
  projectId: string | null;
  card: Element | null;
  api: MutableRefObject<AskRichApi | undefined>;
  attach(files: File[]): void;
  addAttachment(attachment: Attachment): void;
  fail(text: string): void;
  /** Sends the message with the mentions attached and `extra` beside them. */
  send(message: string, extra?: Attachment[]): void;
};

export default function AskRich({editor, around, isIncognito, typed, attached, attachments, models, model, account, projectId, card, api, attach, addAttachment, fail, send}: AskRichProps) {
  const [richModule, setRichModule] = useState<RichModule>();
  const [richHost, setRichHost] = useState<HTMLElement>();
  const richHandle = useRef<RichHandle>(null);
  const [richStart] = useState(() => editor.text());
  const [caret, setCaret] = useState(0);
  const [skills, setSkills] = useState<ListedSkill[]>([]);
  const [agentFiles, setAgentFiles] = useState<AgentFiles>(NO_AGENT_FILES);
  const daemonOf = useMemo(() => ({binding: () => around.loadDaemon().then(daemon => daemon.binding()), query: ((...call: Parameters<Daemon['query']>) => around.loadDaemon().then(daemon => daemon.query(...call))) as Daemon['query']}), [around]);
  const mentions = useMemo(() => pageMentions(around.bridge, daemonOf, () => undefined), [around, daemonOf]);
  const accountId = account?.accountId;
  const workspacePaths = useCallback((query: string) => accountId === undefined || !projectId ? Promise.resolve([]) : workspaceMentionItems(daemonOf, accountId, {kind: 'project', id: projectId}, query), [accountId, daemonOf, projectId]);
  useEffect(() => void loadRichEditor().then(setRichModule, () => {}), []);
  useEffect(() => {
    if (!richModule) return;
    const host = document.createElement('div');
    host.className = 'nt-rich';
    editor.field.after(host);
    setRichHost(host);
    return () => host.remove();
  }, [richModule]);
  useLayoutEffect(() => {
    if (!richHost) return;
    return editor.attachRich({setText: next => richHandle.current?.setText(next), setCaret: offset => richHandle.current?.setCaret(offset), caret: () => richHandle.current?.caret() ?? 0, focus: () => richHandle.current?.focus()});
  }, [richHost]);
  // The person's skills and commands, for the chosen Project, as a chat's composer reads them.
  useEffect(() => {
    if (!account) return;
    void around.loadDaemon().then(daemon => {
      void daemon.query('projects.listSkills', {accountId: account.accountId, projectId}).then(list => setSkills(Array.isArray(list) ? (list as ListedSkill[]) : []), () => setSkills([]));
      void daemon.query('projects.listAgentFiles', {accountId: account.accountId, projectId}).then(files => setAgentFiles(Array.isArray((files as AgentFiles | null)?.commands) && Array.isArray((files as AgentFiles).agents) ? (files as AgentFiles) : NO_AGENT_FILES), () => setAgentFiles(NO_AGENT_FILES));
    }, () => {});
  }, [account?.accountId, projectId]);

  const run = (command: string, rest: string) => {
    const custom = command.startsWith('custom:') ? agentFiles.commands.find(each => each.enabled && !each.overriddenBy && `custom:${each.name}` === command) : undefined;
    if (!custom) return;
    const ran = commandRun(custom, rest, agentFiles, {agent: undefined, model: model ?? undefined}, named => !!modelOf(models, named));
    if ('refusal' in ran) return fail(ran.refusal);
    send(ran.text, [commandAttachment(custom.name)]);
  };
  const suggest = useSuggestions({
    text: typed, caret, mentionable: [], mentions, workspacePaths: projectId ? workspacePaths : undefined, skills, agentFiles, models, isIncognito, hasParent: false, offersNew: false, offersFeedback: false, offersChatCommands: false, attachments,
    actions: {
      typed: next => editor.write(next),
      setCaret,
      attach: attachment => addAttachment(attachment),
      currentText: editor.text,
      currentCaret: () => editor.mode() === 'ask' ? richHandle.current?.collapsedCaret() : undefined,
      currentAttachments: () => attached.current,
      notify: fail,
      run,
      insertToken: (token, typedBack) => (richHandle.current ? (richHandle.current.insertToken(token, typedBack), true) : false),
    },
  });
  useEffect(() => {
    api.current = {
      activated: message => activatedSkills(message, skills),
      runTyped: () => {
        const typedCommand = suggest.typedCommand();
        if (!typedCommand?.command.startsWith('custom:')) return false;
        run(typedCommand.command, typedCommand.rest);
        return true;
      },
    };
    return () => void (api.current = undefined);
  });
  /** The editor's keys: the list's first, then the page's (Tab switches the mode, Return sends). */
  const richKey = (event: KeyboardEvent) => {
    if (suggest.menuKey(event)) return true;
    if (suggest.isMenuOpen && !event.isComposing && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey && (event.key === 'Enter' || event.key === 'Tab')) {
      event.preventDefault();
      if (event.key === 'Enter') suggest.choose(suggest.offered[suggest.selected]);
      return true;
    }
    return editor.richKey(event);
  };
  return (
    <>
      {richHost && richModule
        ? createPortal(
            <RichField module={richModule} text={richStart} placeholder={editor.field.dataset.placeholderAsk ?? ''} label={editor.field.getAttribute('aria-label') ?? ''} longTextFrom={PASTED_TEXT_FROM} handle={richHandle} tokens={suggest.fieldTokens} pill={(token, remove) => <Pill item={suggest.pillItem(token)} onRemove={remove} />} onKey={richKey} onChange={(next, at) => (editor.fromRich(next), setCaret(at), suggest.edited())} onCaret={setCaret} onFiles={attach} onLongText={text => addAttachment(pastedText(text, crypto.randomUUID(), textAsBase64))} />,
            richHost,
          )
        : null}
      {card && suggest.isMenuOpen ? createPortal(<SuggestionList open={suggest.open} offered={suggest.offered} selected={suggest.selected} listError={suggest.listError} onChoose={suggest.choose} />, card) : null}
    </>
  );
}
