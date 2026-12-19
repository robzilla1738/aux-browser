// A chat's page before it can draw: the app's chat pages while their chunk or their account is on the way (App.tsx,
// main.tsx), and New Tab's New chat section while the new chat's code is (newtab/view/Sections.tsx). Its box and bars are
// chat-page.css's; the frame's lines are frame.css's.
import '../chat/frame/frame.css';
import './chat-page.css';
import {LoadingRows} from '../chat/LoadingRows.tsx';
import {t} from '../strings/t.ts';
import {Skeleton} from '../settings/kit/Kit.tsx';

/** A chat's page before it can draw (its chunk on the way, or the account not yet known): the chat frame's own header,
 * transcript and composer with bars where their words and marks come, so the chat draws over the same lines. A new chat is
 * its idle mark over the composer, as it draws; a chat, its header's crumbs and controls, the first turn shapes until
 * its rows arrive whole. */
export function ChatSkeleton({isNew}: {isNew: boolean}) {
  const mark = <Skeleton width={16} height={16} radius="var(--aux-radius-sm)" />;
  return (
    <div className="app-chat-page" role="status" aria-label={t('Loading…')}>
      <div className="chat-frame app-chat-skeleton" data-frame="page">
        {isNew ? null : (
          <header className="chat-frame__header">
            <span className="app-chat-skeleton__icon">{mark}</span>
            <Skeleton width={180} height={12} />
            <span className="app-chat-skeleton__end">
              <span className="app-chat-skeleton__icon">{mark}</span>
              <span className="app-chat-skeleton__icon">{mark}</span>
            </span>
          </header>
        )}
        <div className="chat-frame__transcript">{isNew ? <span className="chat-frame__empty-mark aux-idle-mark" /> : <LoadingRows kind="messages" />}</div>
        <div className="chat-frame__composer">
          <ComposerSkeleton />
        </div>
      </div>
    </div>
  );
}

export function ComposerSkeleton() {
  return (
    <div className="composer">
      <div className="composer-card">
        <span className="app-chat-skeleton__field"><Skeleton width={180} height={13} /></span>
      </div>
      <div className="composer-below app-chat-skeleton__below">
        <Skeleton width={64} height={11} />
        <Skeleton width={104} height={11} />
      </div>
    </div>
  );
}
