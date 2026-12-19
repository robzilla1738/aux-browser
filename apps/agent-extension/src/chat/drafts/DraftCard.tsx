import {CalendarDays, ChartNoAxesColumn, Heart, MessageCircle, MessageSquare, Paperclip, Repeat2, ThumbsUp, type LucideIcon} from 'lucide-react';
import {Component, memo, useMemo, type ReactNode} from 'react';
import {siGmail, siImessage, siX} from 'simple-icons';
import {CodeBlock, CodeBlockCopyButton, CodeBlockDownloadButton} from 'streamdown';
import {LINKEDIN_PATH} from '../../kit/logos/linkedin.ts';
import {SLACK_PATHS, SLACK_VIEWBOX} from '../../kit/logos/slack.ts';
import {CopyButton} from '../view/CopyButton.tsx';
import {t} from '../../strings/t.ts';
import {draftFence, draftOf, isBlank, type Draft, type DraftFence, type DraftField, type DraftStat} from './draft.ts';
import {postLength} from './post-length.ts';

const label = (fence: DraftFence): string => ({
  'gmail-draft': t('Email draft'),
  'imessage-draft': t('iMessage draft'),
  'linkedin-draft': t('LinkedIn message draft'),
  'slack-draft': t('Slack message draft'),
  'calendar-event-draft': t('Event draft'),
  'tweet': t('Post on X'),
  'x-tweet-draft': t('X post draft'),
  'linkedin-post': t('LinkedIn post'),
  'linkedin-post-draft': t('LinkedIn post draft'),
})[fence];

const fieldName = (name: DraftField['name']): string => ({
  to: t('To'), cc: t('Cc'), bcc: t('Bcc'), subject: t('Subject'), channel: t('Channel'),
  time: t('When'), location: t('Where'), calendar: t('Calendar'), guests: t('Guests'), reminder: t('Reminder'),
})[name];

/** A post's counts as the service shows them: each its glyph and number, its name for the ear. */
const STATS: Readonly<Record<DraftStat['name'], {icon: LucideIcon; name: () => string}>> = {
  replies: {icon: MessageCircle, name: () => t('Replies')},
  reposts: {icon: Repeat2, name: () => t('Reposts')},
  likes: {icon: Heart, name: () => t('Likes')},
  views: {icon: ChartNoAxesColumn, name: () => t('Views')},
  reactions: {icon: ThumbsUp, name: () => t('Reactions')},
  comments: {icon: MessageSquare, name: () => t('Comments')},
};

function Stat({stat}: {stat: DraftStat}) {
  const {icon: Icon, name} = STATS[stat.name];
  return (
    <span className="chat-draft__stat" aria-label={`${name()}: ${stat.value}`} title={name()}>
      <Icon size={13} strokeWidth={1.75} aria-hidden />
      <span aria-hidden>{stat.value}</span>
    </span>
  );
}

/** The service's own mark, in the card's second ink. */
function ServiceMark({fence}: {fence: DraftFence}) {
  if (fence === 'calendar-event-draft') return <CalendarDays size={14} strokeWidth={1.75} aria-hidden />;
  if (fence === 'slack-draft')
    return (
      <svg width={13} height={13} viewBox={SLACK_VIEWBOX} aria-hidden>
        {SLACK_PATHS.map(path => <path key={path.d} d={path.d} fill="currentColor" />)}
      </svg>
    );
  const path = fence === 'gmail-draft' ? siGmail.path : fence === 'imessage-draft' ? siImessage.path : fence.startsWith('linkedin') ? LINKEDIN_PATH : siX.path;
  return (
    <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden>
      <path d={path} fill="currentColor" />
    </svg>
  );
}

/** A picture whose bytes are already here, else the name's initials: an avatar's web address is not fetched as the reply
 * renders (6.1, which images are drawn). */
function Avatar({name, url}: {name: string; url?: string | undefined}) {
  const initials = name.split(/\s+/).filter(Boolean).slice(0, 2).map(part => [...part][0]!.toUpperCase()).join('') || '?';
  if (url && /^(?:data:image\/|blob:)/i.test(url)) return <img className="chat-draft__avatar" src={url} alt="" width={32} height={32} />;
  return <span className="chat-draft__avatar" aria-hidden>{initials}</span>;
}

/** What Copy takes: the draft as the card shows it, each field under its name, never anything the card does not show.
 * A post or a message is its words alone: who wrote it and the thread it answers are context, not what is pasted. */
export function copyOf(draft: Draft): string {
  if (draft.kind === 'post' || draft.kind === 'message') return draft.body;
  const fields = draft.fields.map(field => `${fieldName(field.name)}: ${field.value}`);
  const head = [draft.title, ...fields].filter(Boolean).join('\n');
  return [head, draft.body, draft.message && `${t('Message')}:\n${draft.message}`].filter(Boolean).join('\n\n');
}

/** The block as the code it is: what a whole block the card cannot hold is drawn as, and what a card that failed falls
 * back to. */
function PlainBlock({code}: {code: string}) {
  return (
    <CodeBlock code={code} language="json" lineNumbers={code.trim().includes('\n')}>
      <CodeBlockDownloadButton code={code} language="json" />
      <CodeBlockCopyButton />
    </CodeBlock>
  );
}

/** A card that throws as it draws (whatever its JSON held) is its code block, never the chat page taken down with it. */
export class CardBoundary extends Component<{code: string; children: ReactNode}, {hasFailed: boolean}> {
  override state = {hasFailed: false};
  static getDerivedStateFromError = () => ({hasFailed: true});
  override componentDidCatch(error: unknown) {
    console.error('A draft card failed to draw', error);
  }
  override render() {
    return this.state.hasFailed ? <PlainBlock code={this.props.code} /> : this.props.children;
  }
}

/** The fence's code, its language, and whether the fence is still open (Streamdown's custom renderer). */
export const DraftBlock = memo(function DraftBlock(props: {code: string; language: string; isIncomplete: boolean}) {
  return (
    <CardBoundary code={props.code}>
      <DraftOrCode {...props} />
    </CardBoundary>
  );
});

function DraftOrCode({code, language, isIncomplete}: {code: string; language: string; isIncomplete: boolean}) {
  const fence = draftFence(language)!;
  const draft = useMemo(() => draftOf(fence, code), [fence, code]);
  if (!isIncomplete && (!draft || draft.isBroken || isBlank(draft))) return <PlainBlock code={code} />;
  if (isBlank(draft))
    return (
      <figure className="chat-draft" data-kind="pending" aria-busy={isIncomplete} aria-label={label(fence)}>
        <Header fence={fence} />
        <span className="chat-draft__skeleton" aria-hidden>
          <span />
          <span />
          <span />
        </span>
      </figure>
    );
  return <DraftCard draft={draft!} isIncomplete={isIncomplete} />;
}

function Header({fence, copy}: {fence: DraftFence; copy?: string | undefined}) {
  return (
    <figcaption className="chat-draft__header">
      <ServiceMark fence={fence} />
      <span className="chat-draft__label">{label(fence)}</span>
      {copy ? <span className="chat-draft__copy"><CopyButton value={copy} /></span> : null}
    </figcaption>
  );
}

/** Who wrote a post: a picture and a name line where there is a name or a handle, and the headline (else the handle,
 * under a name) as the line below. */
function Author({person}: {person: NonNullable<Draft['author']>}) {
  const name = person.name ?? (person.handle ? `@${person.handle}` : undefined);
  const detail = person.headline ?? (person.name && person.handle ? `@${person.handle}` : undefined);
  return (
    <div className="chat-draft__author">
      {name ? <Avatar name={person.name ?? person.handle!} url={person.avatarUrl} /> : null}
      <span className="chat-draft__who">
        {name ? <span className="chat-draft__name">{name}</span> : null}
        {detail ? <span className="chat-draft__detail">{detail}</span> : null}
      </span>
    </div>
  );
}

function DraftCard({draft, isIncomplete}: {draft: Draft; isIncomplete: boolean}) {
  const length = draft.limit === 280 ? postLength(draft.body) : [...draft.body].length;
  const isOver = draft.limit !== undefined && length > draft.limit;
  // A draft's length against what the service takes; a post that exists has its counts instead.
  const showsCount = !!draft.limit && !!draft.body && draft.isDraft;
  return (
    <figure className="chat-draft" data-kind={draft.kind} aria-busy={isIncomplete} aria-label={label(draft.fence)}>
      <Header fence={draft.fence} copy={isIncomplete ? undefined : copyOf(draft)} />
      {draft.author ? <Author person={draft.author} /> : null}
      {draft.title ? <div className="chat-draft__title">{draft.title}</div> : null}
      {draft.fields.length ? (
        <dl className="chat-draft__fields">
          {draft.fields.map(field => (
            <div key={field.name} className="chat-draft__field">
              <dt>{fieldName(field.name)}</dt>
              <dd>{field.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {draft.thread.length ? (
        <ol className="chat-draft__thread" aria-label={t('Earlier messages')}>
          {draft.thread.map((message, index) => (
            <li key={index} className="chat-draft__message" data-me={message.isMe || undefined}>
              {message.isMe || message.name || message.time ? (
                <span className="chat-draft__said-by">
                  {message.isMe ? <span>{t('You')}</span> : message.name ? <span>{message.name}</span> : null}
                  {message.time ? <span>{message.time}</span> : null}
                </span>
              ) : null}
              <span className="chat-draft__said">{message.text}</span>
            </li>
          ))}
        </ol>
      ) : null}
      {draft.body ? <div className="chat-draft__body">{draft.body}</div> : null}
      {draft.message ? (
        <div className="chat-draft__message-to-guests">
          <div className="chat-draft__section-name">{t('Message')}</div>
          <div className="chat-draft__body">{draft.message}</div>
        </div>
      ) : null}
      {draft.attachments.length ? (
        <ul className="chat-draft__attachments">
          {draft.attachments.map(path => (
            <li key={path} title={path}>
              <Paperclip size={12} strokeWidth={1.75} aria-hidden />
              <span>{path.split('/').at(-1)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {draft.timestamp || draft.stats.length || showsCount ? (
        <div className="chat-draft__footer">
          {draft.timestamp ? <span>{draft.timestamp}</span> : null}
          {draft.stats.map(stat => <Stat key={stat.name} stat={stat} />)}
          {showsCount ? (
            <span className="chat-draft__count" data-over={isOver || undefined} title={isOver ? t('Longer than {1} characters', draft.limit) : undefined}>
              {`${length} / ${draft.limit}`}
            </span>
          ) : null}
        </div>
      ) : null}
    </figure>
  );
}
