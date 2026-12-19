import {Check, CircleAlert, Copy} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';
import {t} from '../../strings/t.ts';

export async function copyText(value: string) {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    // Embedded chat pages can use Chromium's user-initiated Copy command when the async API is unavailable.
    let supplied = false;
    const onCopy = (event: ClipboardEvent) => {
      if (!event.clipboardData) return;
      event.clipboardData.setData('text/plain', value);
      event.preventDefault();
      supplied = true;
    };
    document.addEventListener('copy', onCopy);
    try {
      if (!document.execCommand('copy') || !supplied) throw new Error(t('Failed to copy.'));
    } finally {
      document.removeEventListener('copy', onCopy);
    }
  }
}

type CopyButtonProps = (
  | {value: string; onCopy?: never}
  | {value?: never; onCopy(): Promise<void>}
) & {onError?(error: unknown): void};

export function CopyButton({value, onCopy, onError}: CopyButtonProps) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const reset = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(reset.current), []);
  const label = state === 'copied' ? t('Copied') : state === 'failed' ? t('Failed to copy.') : t('Copy');
  const Icon = state === 'copied' ? Check : state === 'failed' ? CircleAlert : Copy;
  async function copy() {
    try {
      if (onCopy) await onCopy();
      else await copyText(value!);
      setState('copied');
    } catch (error) {
      setState('failed');
      onError?.(error);
    }
    clearTimeout(reset.current);
    reset.current = setTimeout(() => setState('idle'), 2_000);
  }
  return <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs" aria-label={label} title={label} onClick={copy}>
    <Icon size={14} strokeWidth={1.75} aria-hidden />
  </button>;
}
