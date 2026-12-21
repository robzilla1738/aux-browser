import {Spinner} from '../settings/kit/Kit.tsx';
import {t} from '../strings/t.ts';

export function StepStatus({message, onRetry, pending = false}: {message: string; onRetry?: (() => void) | undefined; pending?: boolean}) {
  return (
    <div className="setup-models__list setup-muted setup-status" role={pending ? 'status' : 'alert'}>
      {pending ? <Spinner /> : null}
      <span>{message}</span>
      {onRetry ? (
        <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={onRetry}>
          {t('Retry')}
        </button>
      ) : null}
    </div>
  );
}
