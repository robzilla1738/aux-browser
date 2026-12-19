// ⌃R: the prompts sent before, from this chat, this device's history, saved prompts and every chat's messages
// (prompt-history.ts), searched as one list. ↑ and ↓ move, Return puts the prompt in the composer, Escape closes.
import {useEffect, useId, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {Dialog} from '../../../settings/kit/Kit.tsx';
import {ago} from '../../../settings/pages/shared.ts';
import {t} from '../../../strings/t.ts';
import type {MessageHit} from '../../../tab-search/messages.ts';
import type {Chat} from '../../session/store.ts';
import type {StashEntry} from '../prompt-stash.ts';
import {movedSelection} from '../menus.ts';
import {rememberedPrompts, searchPromptHistory, type FoundPrompt} from '../prompt-history.ts';

const SEARCH_DELAY_MS = 150;

export function PromptHistoryDialog({chat, hasDraft, onClose, onChoose}: {chat: Chat; hasDraft: boolean; onClose(): void; onChoose(text: string): void}) {
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState(0);
  const [stashed, setStashed] = useState<readonly StashEntry[]>([]);
  const [found, setFound] = useState<{query: string; hits: MessageHit[]}>();
  const [failure, setFailure] = useState('');
  const listId = useId();
  const list = useRef<HTMLUListElement>(null);
  const sessionId = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.id);
  const local = useMemo(() => rememberedPrompts(), []);
  const sent = useMemo(() => chat.transcript.get().rows.flatMap(row => (row.type === 'user-message' && row.steering === undefined && row.text.trim() ? [{text: row.text}] : [])), [chat]);
  useEffect(() => {
    if (!chat.canUseStash()) return;
    let isOpen = true;
    void chat.listStashedPrompts().then(entries => void (isOpen && setStashed(entries)), () => {});
    return () => void (isOpen = false);
  }, [chat]);
  // Every chat's messages are searched once typing pauses; an answer for an older query is not shown.
  const needle = query.trim();
  useEffect(() => {
    if (!needle) return;
    const controller = new AbortController();
    const timer = setTimeout(() => void chat.searchSentMessages(needle, controller.signal).then(hits => setFound({query: needle, hits}), () => {}), SEARCH_DELAY_MS);
    return () => (clearTimeout(timer), controller.abort());
  }, [chat, needle]);
  const results = useMemo(() => searchPromptHistory(query, {
    local, transcriptMessages: sent, stashed, sessionId,
    daemonMatches: found?.query === needle ? found.hits.map(hit => ({chatId: hit.chatId, title: hit.title, snippet: hit.snippet, updatedAt: hit.updatedAt})) : [],
  }), [query, local, sent, stashed, sessionId, found, needle]);
  const selected = Math.min(chosen, Math.max(results.length - 1, 0));
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({block: 'nearest'});
  }, [selected, results.length]);

  async function choose(prompt: FoundPrompt | undefined) {
    if (!prompt) return;
    try {
      const text = prompt.savedId ? ((await chat.stashedPromptText(prompt.savedId)) ?? prompt.text) : prompt.text;
      onChoose(text);
    } catch (error) {
      setFailure(error instanceof Error && error.message ? error.message : t('Could not access saved prompts.'));
    }
  }

  const sourceOf = (prompt: FoundPrompt) =>
    prompt.source === 'saved' ? t('Saved prompt') : prompt.source === 'chat' || prompt.sessionId === sessionId ? t('This chat') : prompt.title || t('Untitled chat');
  const whenOf = (prompt: FoundPrompt) => (prompt.source !== 'chat' && prompt.at ? ago(new Date(prompt.at).toISOString(), Date.now()) : '');

  return (
    <Dialog title={t('Prompt history')} isOpen width={560} onClose={onClose} error={failure}
      footer={<>
        <button type="button" className="kit-button kit-button--secondary" onClick={onClose}>{t('Cancel')}</button>
        <button type="button" className="kit-button kit-button--default" disabled={!results.length} onClick={() => void choose(results[selected])}>{hasDraft ? t('Add to draft') : t('Insert')}</button>
      </>}>
      <input className="kit-input composer-history__search" type="search" role="combobox" aria-expanded aria-controls={listId} aria-autocomplete="list" data-autofocus autoFocus
        aria-label={t('Search prompt history…')} placeholder={t('Search prompt history…')} value={query}
        {...(results.length ? {'aria-activedescendant': `${listId}-${selected}`} : {})}
        onChange={event => (setQuery(event.target.value), setChosen(0))}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setChosen(movedSelection(selected, results.length, event.key === 'ArrowDown' ? 1 : -1));
          } else if (event.key === 'Enter') {
            event.preventDefault();
            void choose(results[selected]);
          }
        }} />
      {results.length ? (
        <ul ref={list} id={listId} className="composer-history" role="listbox" aria-label={t('Prompt history')}>
          {results.map((prompt, index) => (
            <li key={`${prompt.source}:${prompt.savedId ?? prompt.sessionId ?? ''}:${prompt.text}`} id={`${listId}-${index}`} role="option" aria-selected={index === selected} className="composer-history__item"
              onMouseDown={event => event.preventDefault()} onMouseMove={() => (index === selected ? undefined : setChosen(index))} onClick={() => void choose(prompt)}>
              <span className="composer-history__text">{prompt.text}</span>
              <small className="composer-history__source">
                <span className="composer-history__chat">{sourceOf(prompt)}</span>
                {whenOf(prompt) ? <span>{whenOf(prompt)}</span> : null}
              </small>
            </li>
          ))}
        </ul>
      ) : (
        <p className="composer-history__empty" role="status">{needle ? t('No prompts match.') : t('No prompts sent yet.')}</p>
      )}
    </Dialog>
  );
}
