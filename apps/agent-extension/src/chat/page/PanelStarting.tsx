import {useState, type KeyboardEvent} from 'react';
import {t} from '../../strings/t.ts';

/** What went wrong, what the person can do, and the one button that does it: the welcome block's place and look. */
export function ChatProblem({text, action, onAct}: {text: string; action: string; onAct(): void}) {
  return (
    <div className="chat-frame__welcome" role="alert">
      <h2>{t('Something went wrong')}</h2>
      <p>{text}</p>
      <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={onAct}>
        {action}
      </button>
    </div>
  );
}

export function PanelStarting({onSave, initial = '', onEdit}: {
  onSave(text: string): Promise<boolean>;
  initial?: string;
  onEdit?(text: string): void;
}) {
  const [text, setText] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [isSaved, setSaved] = useState(false);
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (saving || !text.trim()) return;
    setSaving(true);
    void onSave(text).then(setSaved, () => {}).finally(() => setSaving(false));
  };
  return (
    <div className="chat-starting">
      <p className="chat-starting__status" role="status">
        {t('Getting your agent ready…')}
      </p>
      {isSaved ? (
        <p className="chat-starting__saved">{t('Saved. It’ll send when Aux is ready.')}</p>
      ) : (
        <textarea className="chat-starting__field" rows={2} aria-label={t('Ask now, and it’ll send when Aux is ready')} placeholder={t('Ask now, and it’ll send when Aux is ready')} value={text} readOnly={saving} onChange={event => {
          setText(event.target.value);
          onEdit?.(event.target.value);
        }} onKeyDown={onKeyDown} />
      )}
    </div>
  );
}
