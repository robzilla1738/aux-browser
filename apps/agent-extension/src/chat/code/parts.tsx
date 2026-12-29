/* See THIRD_PARTY.md for applicable source credits. */
import {Check, Circle, CircleAlert, Minus, X} from 'lucide-react';
import {createContext, useContext, useState, type ReactNode} from 'react';
import type {Chat} from '../session/store.ts';
import {attachedFiles} from '../composer/attachments.ts';
import {t} from '../../strings/t.ts';
import {Keycaps} from '../../kit/Keycaps.tsx';
import type {Key} from '../../kit/shortcut.ts';
import {useTooltip} from '../../kit/Tooltip.tsx';
import {codeError, CODE_WORDS, DIFF_PAGE_LINES, patchLines, STAGE_WORDS, type Setup, type Stage} from './code.ts';
import type {DevPreview} from '../../platform/dev-preview.ts';
import type {CodeApi} from './data.ts';
import {LineCounts} from './LineCounts.tsx';
import './code.css';
export {LineCounts};

/** What the card's parts need from the page around them. */
export type CodeHost = {
  api: CodeApi;
  sessionId: string;
  chat: Chat;
  /** `action`: one button on the toast, as an Undo. */
  toast(kind: 'error' | 'warning' | 'success', text: string, action?: {label: string; run(): void}): void;
  /** Asks before a destructive step; runs it on yes. */
  confirm(question: {title: string; description: string; action: string}, run: () => Promise<unknown>): void;
  /** Opens an address in a new active tab. */
  openTab(url: string): void;
  /** Opens an address in a tab beside this chat; where it can't split, on its own. */
  openBeside(url: string): void;
  openDevPreview?(url: string): Promise<DevPreview | null>;
  pickFolder?(): Promise<{status?: string; path?: string}>;
  openChat?(chatId: string): void;
};
// ── SSH Projects, the Files editor on a Project's page: begin ──
/** What the Files editor needs from its page: a chat's, or one with no chat (a Project's page, for a file on its SSH host),
 * where it offers nothing that goes to a chat. */
export type FileHost = Pick<CodeHost, 'api' | 'sessionId' | 'toast'> & {chat?: Chat};
export const CodeHostContext = createContext<FileHost | undefined>(undefined);
/** The card's parts, which are drawn only on a chat's page (a page with no chat draws the Files editor alone). */
export const useCodeHost = (): CodeHost => useContext(CodeHostContext) as CodeHost;
export const useFileHost = (): FileHost => useContext(CodeHostContext)!;
// ── SSH Projects, the Files editor on a Project's page: end ──

export function focusMainComposer() {
  const field = document.querySelector<HTMLElement>('.app-chat-page > .chat-frame .composer-field')
    ?? document.querySelector<HTMLElement>('.chat-frame:not(.app-panel .chat-frame) .composer-field')
    ?? document.querySelector<HTMLElement>('.composer-field');
  field?.focus();
}

/** Adds files to the chat's draft, as the composer does with a chosen file. */
export async function attachToChat(chat: Chat, files: File[]): Promise<void> {
  const {notice} = await chat.whileReading(attachedFiles(files), files);
  if (notice) chat.notify(notice);
}

/** A quiet text button inside a diff or list. */
export function CodeTextButton({onClick, children, className}: {onClick(): void; children: ReactNode; className?: string}) {
  return (
    <button type="button" className={`code-text-button${className ? ` ${className}` : ''}`} onClick={onClick}>
      {children}
    </button>
  );
}

/** A patch drawn as coloured lines, a page at a time (E-14): binary or very large files, and the fallback. */
export function PatchLines({patch}: {patch: string}) {
  const [limit, setLimit] = useState(DIFF_PAGE_LINES);
  const lines = patchLines(patch);
  const more = Math.min(DIFF_PAGE_LINES, lines.length - limit);
  const showMore = () => setLimit(value => value + DIFF_PAGE_LINES);
  return (
    <div className="code-patch">
      {lines.slice(0, limit).map((line, index) => (
        <div key={index} className="code-patch__line" data-kind={line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : line.startsWith('@@') ? 'hunk' : undefined}>
          {line || ' '}
        </div>
      ))}
      {more === 1 ? <CodeTextButton onClick={showMore}>{t('Show 1 more line')}</CodeTextButton> : null}
      {more > 1 ? <CodeTextButton onClick={showMore}>{t('Show {1} more lines', more)}</CodeTextButton> : null}
    </div>
  );
}

/** A section's caption, with an optional action on the right. */
export function CodeCaption({children, action}: {children: ReactNode; action?: ReactNode}) {
  return (
    <div className="code-caption" data-has-action={action ? '' : undefined}>
      <span className="code-caption__text">{children}</span>
      {action}
    </div>
  );
}

/** A muted line where a list has nothing to show, or what kept it from loading. */
export const CodeEmpty = ({children}: {children: ReactNode}) => <p className="code-empty">{children}</p>;

/** An icon button named by the kit's tooltip, with its keycaps when it has `keys`. Never a `title`: the browser holds that
 * tip itself, and it outlived its button (setup's terminal closing under the pointer left "End the shell" floating over
 * the next step and the Continue in Aux sheet). The kit's closes with its button, on leaving or pressing it, and when a
 * dialog opens. */
export function CodeIconButton({label, keys, onClick, children, isDisabled, isPressed}: {label: string; keys?: readonly Key[]; onClick(): void; children: ReactNode; isDisabled?: boolean; isPressed?: boolean}) {
  const tooltip = useTooltip(keys ? <>{label}<Keycaps keys={keys} hasTip={false} /></> : label);
  return (
    <>
      <button
        type="button"
        className="kit-button kit-button--ghost kit-button--icon-xs code-icon-button"
        aria-label={label}
        aria-pressed={isPressed}
        data-pressed={isPressed || undefined}
        disabled={isDisabled}
        onClick={event => (event.stopPropagation(), onClick())}
        {...tooltip.trigger}
      >
        {children}
      </button>
      {tooltip.tip}
    </>
  );
}

/** A spinner the size of an icon. */
export const CodeSpinner = () => <span className="code-spinner" role="status" aria-label={t('Loading')} />;

/** A stage's mark on the setup card. */
function StageMark({status}: {status: Stage['status']}) {
  if (status === 'running') return <CodeSpinner />;
  const Icon = status === 'done' ? Check : status === 'failed' ? X : status === 'warning' ? CircleAlert : status === 'skipped' ? Minus : Circle;
  return <Icon className="code-stage__mark" data-status={status} size={14} strokeWidth={2} aria-hidden />;
}

/* See THIRD_PARTY.md for applicable source credits. */
export function SetupStages({setup}: {setup: Setup}) {
  return (
    <div className="code-stages">
      {setup.stages.map(stage => (
        <div key={stage.id} className="code-stage" data-pending={stage.status === 'pending' || undefined}>
          <StageMark status={stage.status} />
          <span className="code-stage__name">{STAGE_WORDS[stage.id]}</span>
          {stage.detail ? (
            <span className="code-stage__detail" title={stage.detail}>
              {codeError(stage.detail)}
            </span>
          ) : null}
        </div>
      ))}
    </div>
  );
}

/** The setup card in the Code card while New branch runs, and after it when something needs saying. */
export function SetupCard({setup, onCancel, onDismiss, onShowOutput}: {setup: Setup; onCancel(): void; onDismiss(): void; onShowOutput: (() => void) | null}) {
  const hasScriptFailed = setup.stages.some(stage => stage.id === 'setup-script' && stage.status === 'failed');
  const header = setup.phase === 'running' ? CODE_WORDS.setupRunning : setup.phase === 'failed' ? CODE_WORDS.setupFailed : setup.phase === 'cancelled' ? CODE_WORDS.setupCancelled : hasScriptFailed ? CODE_WORDS.setupScriptFailed : CODE_WORDS.setupDone;
  return (
    <div className="code-setup" role="status">
      <div className="code-setup__head" data-failed={setup.phase === 'failed' || hasScriptFailed || undefined}>
        <span className="code-setup__title">{header}</span>
        {setup.runId && onShowOutput ? <CodeTextButton onClick={onShowOutput}>{t('Show output')}</CodeTextButton> : null}
        {setup.phase === 'running' ? <CodeTextButton onClick={onCancel}>{t('Cancel')}</CodeTextButton> : <CodeTextButton onClick={onDismiss}>{t('Dismiss')}</CodeTextButton>}
      </div>
      {setup.error ? <p className="code-setup__error">{codeError(setup.error)}</p> : null}
      <SetupStages setup={setup} />
    </div>
  );
}
