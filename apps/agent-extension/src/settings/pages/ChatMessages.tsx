import {useState} from 'react';
import {MESSAGE_DETAILS, type MessageDetail} from '../../../../shared/page-storage-keys.ts';
import {setMessageDetail, useMessageDetails} from '../../chat/view/message-details.ts';
import {t} from '../../strings/t.ts';
import {Dialog, Group, Row, Section} from '../kit/Kit.tsx';
import {ROWS} from './developers.ts';
import {ToolVisibilitySetting} from './ToolVisibilitySetting.tsx';
import './chat-messages.css';

const labels: Record<MessageDetail, string> = {
  work: t('Work summary'), time: t('Timestamp'), ttft: t('Time to first token'), speed: t('Tokens per second'), tokens: t('Tokens'), cost: t('Cost'),
  copy: t('Copy'), readAloud: t('Read aloud'), widget: t('Turn into a widget'), pin: t('Pin across compaction'), exclude: t('Exclude from context'), memory: t('Memory updated'),
};
const groups = [
  {title: t('Actions'), keys: ['copy', 'readAloud', 'widget', 'pin', 'exclude', 'memory']},
  {title: t('Details'), keys: ['work', 'time', 'ttft', 'speed', 'tokens', 'cost']},
] as const;

export function ChatMessages() {
  const [open, setOpen] = useState(false);
  const visible = useMessageDetails();
  const close = () => setOpen(false);
  const all = visible.size === MESSAGE_DETAILS.length;
  return (
    <Section title={t('Chat messages')}>
      <Group>
        <ToolVisibilitySetting />
        <Row {...ROWS.messageDetails}>
          <button type="button" className="kit-button kit-button--secondary" aria-haspopup="dialog" onClick={() => setOpen(true)}>{t('Customize')}</button>
        </Row>
      </Group>
      <Dialog title={ROWS.messageDetails.title} description={ROWS.messageDetails.description} isOpen={open} onClose={close} width={496} className="settings-chat-details"
        footer={<>
          <button type="button" className="kit-button kit-button--ghost" onClick={() => MESSAGE_DETAILS.forEach(key => setMessageDetail(key, !all))}>{all ? t('Clear all') : t('Select all')}</button>
          <button type="button" className="kit-button kit-button--default" onClick={close}>{t('Done')}</button>
        </>}>
        <div className="settings-chat-details__choices">
          {groups.map(group => (
            <fieldset key={group.title}>
              <legend>{group.title}</legend>
              {group.keys.map(key => (
                <label key={key}>
                  <input type="checkbox" className="kit-checkbox" data-autofocus={key === 'copy' || undefined} checked={visible.has(key)} onChange={event => setMessageDetail(key, event.currentTarget.checked)} />
                  {labels[key]}
                </label>
              ))}
            </fieldset>
          ))}
        </div>
      </Dialog>
    </Section>
  );
}
