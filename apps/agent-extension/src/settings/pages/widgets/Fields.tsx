import {ArrowDown, ArrowUp, ChevronRight, Trash2} from 'lucide-react';
import type {ReactNode} from 'react';
import {t} from '../../../strings/t.ts';
import {Row} from '../../kit/Kit.tsx';

export function Fold({title, value, children, expanded = false}: {title: string; value?: string; children: ReactNode; expanded?: boolean}) {
  return <details className="wgt-fold" open={expanded}>
    <summary className="settings-row">
      <span className="settings-row__title">{title}</span>
      <span className="wgt-value">{value}</span>
      <ChevronRight size={15} aria-hidden />
    </summary>
    <div>{children}</div>
  </details>;
}

export function Field({label, value, placeholder, hint, onChange, rows, code, required}: {
  label: string; value?: string; placeholder?: string; hint?: string; onChange(value: string): void; rows?: number; code?: boolean; required?: boolean;
}) {
  const input = {'aria-label': label, value: value ?? '', placeholder, required, className: code ? 'kit-input wgt-code' : 'kit-input'};
  return <Row title={label} description={hint} isStacked={!!rows || !!code}>
    {rows ? <textarea {...input} rows={rows} spellCheck={!code} onChange={e => onChange(e.target.value)} />
      : <input {...input} onChange={e => onChange(e.target.value)} />}
  </Row>;
}

export function MoveControls({label, index, count, move, remove}: {label: string; index: number; count: number; move(by: number): void; remove(): void}) {
  return <div className="settings-buttons">
    <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" disabled={index === 0} aria-label={t('Move {1} up', label)} onClick={() => move(-1)}><ArrowUp size={15} /></button>
    <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" disabled={index === count - 1} aria-label={t('Move {1} down', label)} onClick={() => move(1)}><ArrowDown size={15} /></button>
    <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Remove {1}', label)} onClick={remove}><Trash2 size={15} /></button>
  </div>;
}
