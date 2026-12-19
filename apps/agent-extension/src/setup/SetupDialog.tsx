import {useEffect, useId, useRef, useState, type ReactNode} from 'react';
import {DialogError} from '../settings/kit/Kit.tsx';

export function SetupDialog({title, description, bar, canDismiss = true, onClose, children, error, footer}: {
  title?: string; description?: string; /** The shrunk title over the body's top, shown once the body's own title has scrolled out of view (the connect list). */ bar?: ReactNode;
  canDismiss?: boolean; onClose(): void; children?: ReactNode; /** Its own action's failure, said over the footer's buttons. */ error?: string | undefined; footer: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const header = useRef<HTMLElement>(null);
  const [isTitleAway, setTitleAway] = useState(false);
  useEffect(() => {
    const element = header.current;
    if (!bar || !element || typeof IntersectionObserver === 'undefined') return;
    const watch = new IntersectionObserver(([entry]) => setTitleAway(!entry!.isIntersecting), {root: element.parentElement});
    watch.observe(element);
    return () => watch.disconnect();
  }, [Boolean(bar)]);
  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    return () => element?.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="setup-dialog"
      aria-labelledby={title ? titleId : undefined}
      // As the kit's Dialog: Escape reaches it only while it may close, and a cancel it can't refuse closes it for real.
      closedby={canDismiss ? 'closerequest' : 'none'}
      onCancel={event => (event.target === event.currentTarget && event.cancelable ? (event.preventDefault(), onClose()) : undefined)}
      onClose={event => (event.target === event.currentTarget && dialog.current?.isConnected ? onClose() : undefined)}
      onClick={event => (event.target === dialog.current && canDismiss ? onClose() : undefined)}
    >
      {bar ? (
        <div className="setup-dialog__bar" data-shown={isTitleAway || undefined} aria-hidden>
          {bar}
        </div>
      ) : null}
      <div className="setup-dialog__body">
        {title ? (
          <header ref={header} className="setup-dialog__header">
            <h2 id={titleId}>{title}</h2>
            {description ? <p>{description}</p> : null}
          </header>
        ) : null}
        {children}
      </div>
      <DialogError message={error} />
      <footer className="setup-dialog__footer">{footer}</footer>
    </dialog>
  );
}
