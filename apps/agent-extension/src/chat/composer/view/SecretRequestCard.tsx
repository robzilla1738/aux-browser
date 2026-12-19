// Private masked SecretRequestCard for in-thread `request_secret` suspensions.
// Accepts a direct masked value OR a 1Password `op://` secret reference; never writes plaintext into
// transcript, drafts, localStorage, or DOM attributes, and clears its in-memory value on submit/unmount.
import {Eye, EyeOff, FileKey2, KeyRound, Lock, Terminal} from 'lucide-react';
import {useEffect, useId, useState, type KeyboardEvent} from 'react';
import {t} from '../../../strings/t.ts';
import type {Chat, Session} from '../../session/store.ts';

export type SecretRequestPayload = {
  name?: string;
  label?: string;
  description?: string;
  delivery?: 'env' | 'file';
  envVar?: string;
  filename?: string;
  format?: string;
  supportsOnePassword?: boolean;
  lifetimeSeconds?: number;
};

type Waiting = NonNullable<Session['suspension']>;

/** Canonical Aux 1Password op:// reference grammar (vendor/aux-daemon/secret-reference.mjs). */
const OP_REFERENCE_PATTERN = /^op:\/\/[^/?\x00-\x1f]+(?:\/[^/?\x00-\x1f]+){2,3}(?:\?[A-Za-z-]+=[\w-]+)?$/;

export const isValidOnePasswordRef = (value: string): boolean => OP_REFERENCE_PATTERN.test(value.trim());

export function SecretRequestCard({
  chat,
  waiting,
  request,
  isAnswering,
  onSubmit,
}: {
  chat: Chat;
  waiting: Waiting;
  request: SecretRequestPayload;
  isAnswering: boolean;
  onSubmit?(response: {mode: 'value'; value: string} | {mode: 'onepassword'; reference: string} | {mode: 'cancel'}): void;
}) {
  const supportsOp = request.supportsOnePassword !== false;
  const [mode, setMode] = useState<'value' | 'onepassword'>('value');
  const [secretValue, setSecretValue] = useState('');
  const [opRef, setOpRef] = useState('');
  const [revealed, setRevealed] = useState(false);
  const [error, setError] = useState('');
  const inputId = useId();

  // Scrub in-memory buffers on unmount so secrets never linger in component state.
  useEffect(() => () => {
    setSecretValue('');
    setOpRef('');
  }, []);

  const title = request.label || request.name || t('Secret requested');
  const deliveryTarget = request.delivery === 'file'
    ? (request.filename || t('0600 temporary file'))
    : (request.envVar || request.name || t('Environment variable'));

  const lifetime = request.lifetimeSeconds === 604800 ? t('Up to 7 days') : '';
  const deliveryHint = request.delivery === 'file'
    ? lifetime ? t('0600 temporary file') : t('Written to a private 0600 temp file (24h TTL)')
    : t('Injected directly into tool environment');

  const canSubmit = !isAnswering && (
    mode === 'value' ? secretValue.length > 0 : isValidOnePasswordRef(opRef)
  );

  const deliver = (response: {mode: 'value'; value: string} | {mode: 'onepassword'; reference: string} | {mode: 'cancel'}) => {
    setSecretValue('');
    setOpRef('');
    setRevealed(false);
    setError('');
    if (onSubmit) onSubmit(response);
    else void chat.answer(response, waiting);
  };

  const handleSubmit = () => {
    if (isAnswering) return;
    if (mode === 'value') {
      if (!secretValue) {
        setError(t('Enter a value to continue.'));
        return;
      }
      deliver({mode: 'value', value: secretValue});
      return;
    }
    const trimmed = opRef.trim();
    if (!isValidOnePasswordRef(trimmed)) {
      setError(t('Use a 1Password reference like op://Vault/Item/field.'));
      return;
    }
    deliver({mode: 'onepassword', reference: trimmed});
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (isAnswering || event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      deliver({mode: 'cancel'});
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && canSubmit) {
      event.preventDefault();
      handleSubmit();
    }
  };

  return (
    <div className="suspension suspension--secret" role="group" aria-label={t('Private secret request')} onKeyDown={handleKeyDown}>
      <div className="suspension__top suspension--secret__top">
        <div className="secret-card__header">
          <div className="secret-card__titles">
            <p className="suspension__title secret-card__title">
              <KeyRound className="secret-card__icon" size={14} strokeWidth={1.75} aria-hidden />
              <span>{title}</span>
            </p>
            {request.description ? (
              <details className="secret-card__description">
                <summary>{[t('Details'), lifetime].filter(Boolean).join(' · ')}</summary>
                <p>{request.description}</p>
              </details>
            ) : lifetime ? <span className="secret-card__description">{lifetime}</span> : null}
          </div>
          <span className="secret-card__delivery" title={[deliveryTarget, deliveryHint, lifetime].filter(Boolean).join(' · ')}>
            {request.delivery === 'file' ? <FileKey2 size={12} strokeWidth={1.75} aria-hidden /> : <Terminal size={12} strokeWidth={1.75} aria-hidden />}
            <span className="secret-card__delivery-text" dir="ltr">{deliveryTarget}</span>
          </span>
        </div>

        {supportsOp ? (
          <div className="secret-card__modes" role="tablist" aria-label={t('Secret input method')}>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'value'}
              className="secret-card__mode"
              disabled={isAnswering}
              onClick={() => { setMode('value'); setError(''); }}
            >
              {t('Enter secret')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'onepassword'}
              className="secret-card__mode"
              disabled={isAnswering}
              onClick={() => { setRevealed(false); setMode('onepassword'); setError(''); }}
            >
              {t('1Password (op://)')}
            </button>
          </div>
        ) : null}

        <div className="secret-card__input-wrap">
          {mode === 'value' ? (
            <>
              <input
                id={inputId}
                type={revealed ? 'text' : 'password'}
                className="secret-card__input"
                autoComplete="new-password"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                data-1p-ignore="true"
                data-lpignore="true"
                placeholder={request.format ? t('Value ({1})', request.format) : t('Paste or type secret value')}
                aria-label={title}
                value={secretValue}
                disabled={isAnswering}
                onChange={event => { setSecretValue(event.target.value); if (error) setError(''); }}
              />
              <button
                type="button"
                className="kit-button kit-button--ghost kit-button--icon-xs kit-button--pill"
                aria-label={revealed ? t('Hide value') : t('Show value')}
                aria-pressed={revealed}
                disabled={isAnswering}
                onClick={() => setRevealed(current => !current)}
              >
                {revealed ? <EyeOff size={14} strokeWidth={1.75} aria-hidden /> : <Eye size={14} strokeWidth={1.75} aria-hidden />}
              </button>
            </>
          ) : (
            <input
              id={inputId}
              type="text"
              dir="ltr"
              className="secret-card__input secret-card__input--mono"
              autoComplete="off"
              spellCheck={false}
              placeholder="op://Vault/Item/field"
              aria-label={t('1Password secret reference')}
              value={opRef}
              disabled={isAnswering}
              onChange={event => { setOpRef(event.target.value); if (error) setError(''); }}
            />
          )}
        </div>

        {error ? <p className="secret-card__error" role="alert">{error}</p> : null}

        <p className="secret-card__privacy">
          <Lock size={12} strokeWidth={1.75} aria-hidden />
          <span>{t('Delivered directly to the tool — never stored in chat history or model context.')}</span>
        </p>
      </div>

      <div className="suspension__buttons">
        <button
          type="button"
          className="kit-button kit-button--ghost kit-button--sm kit-button--pill"
          disabled={isAnswering}
          onClick={() => deliver({mode: 'cancel'})}
        >
          {t('Cancel')}
        </button>
        <button
          type="button"
          className="kit-button kit-button--default kit-button--sm kit-button--pill"
          aria-busy={isAnswering}
          disabled={!canSubmit}
          onClick={handleSubmit}
        >
          {t('Provide privately')}
        </button>
      </div>
    </div>
  );
}
