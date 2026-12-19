// Problems a turn introduced, on the Changes tab: the errors and warnings the language servers
// find in each changed file now that weren't in it when the turn started. Nothing shows when there are none, or no
// server for the files' languages. Each row opens the file at its line in the Files editor.
import {useEffect, useRef, type CSSProperties} from 'react';
import {t} from '../../strings/t.ts';
import type {Changes} from './code.ts';
import {rememberFileTargetLine, type TurnProblems as Answer} from './code-editor-model.ts';
import {invalidateCode, useCode} from './data.ts';
import {useCodeHost} from './parts.tsx';
import './code-editor.css';

export function TurnProblems({changes, isEnabled, onOpenFile}: {changes: Changes | undefined; isEnabled: boolean; onOpenFile(path: string): void}) {
  const {api, sessionId} = useCodeHost();
  const query = useCode<Answer>(api, sessionId, 'turnProblems', {}, {enabled: isEnabled, staleTime: 30_000});
  // The daemon keeps its answer per turn and snapshot: asking again after the changes move costs only what moved.
  const seen = useRef(changes);
  useEffect(() => {
    if (seen.current !== changes) invalidateCode(sessionId, ['turnProblems']);
    seen.current = changes;
  }, [changes, sessionId]);
  if (!isEnabled) return null;
  if (!query.data) {
    return query.error ? null : (
      <div className="code-problems code-problems--loading" role="status" aria-label={t('Checking for problems…')}>
        <span className="code-file-skeleton__row" style={{'--aux-skeleton-width': '38%'} as CSSProperties} />
        <span className="code-file-skeleton__row" style={{'--aux-skeleton-width': '64%'} as CSSProperties} />
      </div>
    );
  }
  const files = query.data.files.filter(file => file.problems.length);
  if (!files.length) return null;
  const open = (path: string, line: number) => {
    rememberFileTargetLine(sessionId, path, line);
    onOpenFile(path);
  };
  return (
    <section className="code-problems" aria-label={t('Problems this turn')}>
      {files.map(file => (
        <div key={file.path} className="code-problems__file">
          <p className="code-problems__head">
            <span className="code-problems__path" title={file.path}>{file.path}</span>
            <span className="code-muted code-tabular">{file.problems.length === 1 ? t('1 problem') : t('{1} problems', file.problems.length)}</span>
          </p>
          <ul className="code-problems__list">
            {file.problems.map((problem, index) => (
              <li key={index}>
                <button type="button" className="code-problems__row" onClick={() => open(file.path, problem.line)}>
                  <span className="code-problems__mark" data-severity={problem.severity} role="img" aria-label={problem.severity === 'error' ? t('Error') : t('Warning')} />
                  <span className="code-muted code-tabular code-problems__line">{problem.line}</span>
                  <span className="code-problems__message" title={problem.message}>{problem.message}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}
