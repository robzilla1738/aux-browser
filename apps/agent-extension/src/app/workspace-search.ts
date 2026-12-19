import {useEffect, useRef, useState} from 'react';
import {directAddress, queryText} from '../newtab/omnibox/address.ts';
import type {OmniboxApi} from '../newtab/omnibox/controller.ts';
import type {Match} from '../newtab/omnibox/match.ts';
import {steadied} from '../newtab/omnibox/results.ts';
import {createSessions, type SessionApi} from '../newtab/omnibox/session.ts';

export type WorkspaceDestination = {url: string} | {query: string};
type Listener<Callback> = {addListener(callback: Callback): void; removeListener(callback: Callback): void};
export type WorkspaceOmnibox = SessionApi & Pick<OmniboxApi, 'queryAutocomplete'> & {
  onAutocompleteResultChanged: Listener<(id: string, answer: {input: string; matches: Match[]}) => void>;
  onSessionInvalidated: Listener<(id: string) => void>;
};

const PRIVATE_IPV4 = /^(?:0\.0\.0\.0$|10\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/;
const TYPED_IPV4_PORT = /^\d[\d.]*:\d+(?=[/?#]|$)/;
const WEB_SCHEME = /^https?:$/;
const MAX_SUGGESTIONS = 6;

export function workspaceDestination(input: string): WorkspaceDestination | undefined {
  const text = input.trim();
  if (!text) return undefined;
  const address = directAddress(text);
  if (!address) {
    // Only browser search text is sent to the search provider. Explicit unsupported URLs are rejected.
    if (/^(?:[a-z][\w+.-]*:\/\/|(?:about|aux|chrome|data|file|https?|javascript):)/i.test(text)) return undefined;
    return {query: text};
  }
  const url = new URL(address);
  if (!WEB_SCHEME.test(url.protocol)) return undefined;
  if (TYPED_IPV4_PORT.test(text) && PRIVATE_IPV4.test(url.hostname)) {
    return {url: address.replace(/^https:/, 'http:')};
  }
  return {url: address};
}

export type WorkspaceSuggestion = {url: string; match: Match};
export function workspaceSuggestions(matches: readonly Match[]): WorkspaceSuggestion[] {
  const seen = new Set<string>();
  const rows: WorkspaceSuggestion[] = [];
  for (const match of matches) {
    const url = match.destinationUrl && URL.parse(match.destinationUrl);
    if (!url || !WEB_SCHEME.test(url.protocol) || seen.has(url.href)) continue;
    seen.add(url.href);
    rows.push({url: url.href, match});
    if (rows.length === MAX_SUGGESTIONS) break;
  }
  return rows;
}

type Answer = {input: string; rows: WorkspaceSuggestion[]};

export const nextSuggestions = (showing: readonly WorkspaceSuggestion[], matches: readonly Match[]): WorkspaceSuggestion[] =>
  steadied(showing, workspaceSuggestions(matches), row => row.url);

/** The suggestions are for this field only. Navigation is made by the workspace guest. While the browser has not yet
 * answered the text in the field, the rows for the text before stay: dropping them each letter emptied the list and
 * drew it again, moving everything under it. */
export function useWorkspaceSuggestions(api: WorkspaceOmnibox | undefined, text: string, isFocused: boolean) {
  const query = queryText(text);
  const latest = useRef(query);
  latest.current = query;
  const request = useRef<(text: string) => void>(() => {});
  const [answer, setAnswer] = useState<Answer>();

  useEffect(() => {
    if (!api || !isFocused) return;
    const ask = (value: string, id = sessions.id()) => {
      if (!id) return;
      const pending = value ? api.queryAutocomplete(id, value, {preventInlineAutocomplete: true}) : api.stopAutocomplete(id, true);
      void pending.catch(() => { if (sessions.id() === id) sessions.lost(); });
    };
    const sessions = createSessions(api, setTimeout, id => ask(latest.current, id));
    const answered = (id: string, result: {input: string; matches: Match[]}) => {
      if (id === sessions.id() && result.input === latest.current) {
        setAnswer(showing => ({input: result.input, rows: nextSuggestions(showing?.rows ?? [], result.matches)}));
      }
    };
    const invalidated = (id: string) => { if (id === sessions.id()) sessions.lost(); };
    request.current = ask;
    api.onAutocompleteResultChanged.addListener(answered);
    api.onSessionInvalidated.addListener(invalidated);
    sessions.start();
    return () => {
      request.current = () => {};
      sessions.stop();
      api.onAutocompleteResultChanged.removeListener(answered);
      api.onSessionInvalidated.removeListener(invalidated);
      setAnswer(undefined);
    };
  }, [api, isFocused]);

  useEffect(() => {
    request.current(query);
    // Emptied, the field lists nothing, and a new word starts a new list.
    if (!query) setAnswer(undefined);
  }, [query]);
  return isFocused && query && answer ? answer.rows : [];
}
