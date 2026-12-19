import {LoadingRows} from '../LoadingRows.tsx';
import {GitCommitHorizontal, Search} from 'lucide-react';
import {useEffect, useId, useRef, useState} from 'react';
import {Dialog} from '../../settings/kit/Kit.tsx';
import {t} from '../../strings/t.ts';
import {codeError, type ChangedFileEntry, type Compare, type DiffAgainst} from './code.ts';
import {useCode} from './data.ts';
import {CodeEmpty, useCodeHost} from './parts.tsx';

export type CommitReview = {commit: {hash: string; parent: string | null; subject: string; author: string}; files: ChangedFileEntry[]};
export type DiffHit = {path: string; side: 'additions' | 'deletions'; line: number; snippet: string; digest: string};
export type DiffJump = DiffHit & {query: string; request: number};

export const hitSide = (hit: DiffHit) => hit.side === 'additions' ? t('After') : t('Before');

export function MatchedSnippet({text, query}: {text: string; query: string}) {
  const start = text.toLowerCase().indexOf(query.toLowerCase());
  if (start < 0 || !query) return text;
  const end = start + query.length;
  return <>{text.slice(0, start)}<mark>{text.slice(start, end)}</mark>{text.slice(end)}</>;
}

export function DiffSearch({against, commit, onJump}: {against: DiffAgainst; commit?: string; onJump(hit: DiffHit, query: string): void}) {
  const {api, sessionId} = useCodeHost();
  const [typed, setTyped] = useState('');
  const [query, setQuery] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setQuery(typed.trim()), 250);
    return () => clearTimeout(timer);
  }, [typed]);
  const {data, error} = useCode<{matches: DiffHit[]; limited: boolean}>(api, sessionId, 'searchDiff', {query, against, ...(commit ? {commit} : {})}, {enabled: !!query, staleTime: 1000});
  const ready = !!query && query === typed.trim();
  return (
    <section className="code-diff-search" aria-label={t('Search diffs')}>
      <label className="code-diff-search__field">
        <Search size={15} strokeWidth={1.75} aria-hidden />
        <input className="kit-input" type="search" placeholder={t('Find text in changed files')} aria-label={t('Find text in changed files')} maxLength={200}
          value={typed} onChange={event => setTyped(event.target.value)} autoFocus />
      </label>
      {ready && !data && !error ? <LoadingRows /> : null}
      {ready && error ? <CodeEmpty>{codeError(error)}</CodeEmpty> : null}
      {ready && data && !data.matches.length ? <CodeEmpty>{t('No matches in the diff.')}</CodeEmpty> : null}
      {ready && data?.matches.length ? (
        <>
          <div className="code-diff-search__results" role="region" aria-label={t('Diff search results')}>
            {data.matches.map(hit => (
              <button key={`${hit.path}:${hit.side}:${hit.line}`} type="button" className="code-row" title={hit.path} onClick={() => onJump(hit, query)}>
                <span className="code-row__name">{hit.path}</span>
                <span className="code-muted">{hitSide(hit)} · {t('Line {1}', hit.line)}</span>
                <code><MatchedSnippet text={hit.snippet} query={query} /></code>
              </button>
            ))}
          </div>
          {data.limited ? <CodeEmpty>{t('Showing the first {1} matches.', data.matches.length)}</CodeEmpty> : null}
        </>
      ) : null}
    </section>
  );
}

export function CommitReviewDialog({commits, onClose, onOpen}: {commits: Compare['commits']; onClose(): void; onOpen(result: CommitReview): void}) {
  const {api} = useCodeHost();
  const form = useId();
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const requestId = useRef(0);
  useEffect(() => () => {requestId.current++;}, []);
  async function open(revision: string) {
    if (!revision || busy) return;
    const request = ++requestId.current;
    setBusy(true);
    setError('');
    try {
      const result = await api.query<CommitReview>('commitDiff', {revision});
      if (request === requestId.current) onOpen(result);
    } catch (failure) {
      if (request === requestId.current) setError(codeError(failure));
    } finally {
      if (request === requestId.current) setBusy(false);
    }
  }
  return (
    <Dialog title={t('Review a commit')} isOpen onClose={onClose} width={460}
      footer={<button type="submit" form={form} className="kit-button kit-button--default" disabled={busy || !typed.trim()}>{t('Open commit')}</button>}>
      <form id={form} className="code-commit-search" onSubmit={event => (event.preventDefault(), void open(typed.trim()))}>
        <input className="kit-input" aria-label={t('Commit hash or GitHub link')} placeholder={t('Commit hash or GitHub link')} value={typed}
          onChange={event => setTyped(event.target.value)} maxLength={2048} disabled={busy} autoFocus />
        {error ? <p className="code-empty" role="alert">{error}</p> : null}
        {commits.length ? (
          <div className="code-commit-search__recent">
            {commits.map(commit => (
              <button key={commit.hash} type="button" className="code-row" disabled={busy} onClick={() => void open(commit.hash)}>
                <GitCommitHorizontal size={15} aria-hidden />
                <span className="code-row__name" title={commit.subject}>{commit.subject}</span>
                <span className="code-muted code-tabular">{commit.hash}</span>
              </button>
            ))}
          </div>
        ) : null}
      </form>
    </Dialog>
  );
}
