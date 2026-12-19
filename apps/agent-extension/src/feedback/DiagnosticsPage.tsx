import {useEffect, useState} from 'react';
import {t} from '../strings/t.ts';

export type Review = {report: string; accountId?: number};

export function DiagnosticsPage({read, openDraft, openFeedback, copy}: {
  read(): Promise<Review>;
  openDraft(text: string, accountId: number): void;
  openFeedback(text: string): void;
  copy(text: string): Promise<void>;
}) {
  const [review, setReview] = useState<Review>();
  const [report, setReport] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    let current = true;
    setBusy(true);
    setNotice('');
    void read().then(result => {
      if (!current) return;
      setReview(result);
      setReport(result.report);
    }, () => { if (current) setNotice(t('Could not read diagnostics.')); }).finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [read, refresh]);
  const canShare = !!report.trim() && !busy;
  return <main className="feedback-shell">
    <div className="feedback-page">
      <header>
        <h1>{t('Troubleshoot Aux')}</h1>
        <p>{t('Review the report, then open it in an editable chat or feedback draft.')}</p>
      </header>
      <label className="feedback-field">
        <span>{t('Diagnostic report')}</span>
        <textarea className="kit-input feedback-diagnostic-report" spellCheck={false} maxLength={4_000} value={report} disabled={busy}
          placeholder={busy ? t('Checking Aux…') : undefined} onChange={event => setReport(event.currentTarget.value)} />
      </label>
      <div className="feedback-diagnostic-actions">
        <button className="kit-button kit-button--secondary" disabled={busy} onClick={() => setRefresh(count => count + 1)}>{t('Refresh')}</button>
        <button className="kit-button kit-button--secondary" disabled={!canShare} onClick={() => void copy(report).then(() => setNotice(t('Copied')), () => setNotice(t('Could not copy the report.')))}>{t('Copy')}</button>
        <button className="kit-button kit-button--secondary" disabled={!canShare} onClick={() => openFeedback(report)}>{t('Open feedback draft')}</button>
        <button className="kit-button kit-button--default" disabled={!canShare || review?.accountId === undefined}
          onClick={() => review?.accountId !== undefined && openDraft(report, review.accountId)}>{t('Open chat draft')}</button>
      </div>
      {notice && <p role="status">{notice}</p>}
    </div>
  </main>;
}
