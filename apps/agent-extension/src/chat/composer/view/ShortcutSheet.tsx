// The keyboard shortcuts sheet (⌘/), in Aux's Dialog and Keycaps. The chat's and coding shortcuts come from the keymap
// (chat/keys/keymap.ts), so keys changed in Settings › Shortcuts show here as they are now.
import {Keycaps} from '../../../kit/Keycaps.tsx';
import {chordKeys} from '../../../kit/shortcut.ts';
import {Dialog} from '../../../settings/kit/Kit.tsx';
import {t} from '../../../strings/t.ts';
import {CODING_KEYS, keymapOf, SECTION_TITLES, type Keymap} from '../../keys/keymap.ts';
import {useKeymap} from '../../keys/use-keymap.ts';
import {useChatQoL} from '../qol-context.ts';

type ShortcutEntry = {label: string; chords: readonly string[]; note?: string};
type ShortcutGroup = {title: string; items: readonly ShortcutEntry[]};

const isMac = () => typeof navigator === 'undefined' || /Mac/.test(navigator.platform);

export function shortcutGroups(keymap: Keymap = keymapOf({})): readonly ShortcutGroup[] {
  const keyed = (section: 'chat' | 'coding') => CODING_KEYS.filter(key => key.section === section && keymap.get(key.action))
    .map(key => ({label: key.title, chords: [keymap.get(key.action)!]}));
  return [
    {
      title: t('Composer'),
      items: [
        {label: t('Send message'), chords: ['Enter']},
        {label: t('Insert new line'), chords: ['Shift+Enter']},
        {label: t('Send & jump to next / background'), chords: ['Command+Enter']},
        {label: t('Take back a message not yet answered'), chords: ['Escape']},
        {label: t('Paste large text inline'), chords: ['Command+Shift+V']},
        {label: t('Recall previous sent prompt & mentions'), chords: ['ArrowUp', 'ArrowDown']},
        {label: t('Save prompt to stash'), chords: ['Command+S']},
        {label: t('Ask in a side chat'), chords: [], note: '/btw <question>'},
        {label: t('Compare multiple models in parallel'), chords: ['Shift'], note: t('Shift-click in model picker')},
      ],
    },
    {title: SECTION_TITLES.chat, items: keyed('chat')},
    {title: SECTION_TITLES.coding, items: keyed('coding')},
    {
      title: t('Conversation & View'),
      items: [
        {label: t('Find in chat (reveals hidden steps)'), chords: ['Command+F']},
        {label: t('Cycle tool visibility mode'), chords: ['Command+Shift+H']},
        {label: t('Toggle Zen mode'), chords: ['Command+Shift+Z']},
        {label: t('Jump to previous / next turn'), chords: ['Alt+ArrowUp', 'Alt+ArrowDown']},
        {label: t('Show keyboard shortcuts'), chords: ['Command+/']},
      ],
    },
    {
      title: t('Voice'),
      items: [
        {label: t('Keep dictated text'), chords: ['Enter']},
        {label: t('Send immediately while dictating'), chords: ['Command+Enter']},
        {label: t('Cancel dictation or close overlays'), chords: ['Escape']},
      ],
    },
    {
      title: t('Chats triage'),
      items: [
        {label: t('Jump to waiting thread 1–9'), chords: [], note: '1–9'},
        {label: t('Move between threads'), chords: ['J', 'K']},
        {label: t('Dismiss focused thread from Needs you'), chords: ['L']},
      ],
    },
  ].filter(group => group.items.length > 0);
}

export function ShortcutSheet({isOpen, onClose}: {isOpen: boolean; onClose(): void}) {
  const groups = shortcutGroups(useKeymap(useChatQoL().daemon));
  return (
    <Dialog
      title={t('Keyboard shortcuts')}
      isOpen={isOpen}
      onClose={onClose}
      width={520}
      footer={
        <button type="button" className="kit-button kit-button--secondary kit-button--sm" onClick={onClose}>
          {t('Done')}
        </button>
      }
    >
      <div className="shortcut-sheet" role="region" aria-label={t('Keyboard shortcuts')}>
        {groups.map(group => (
          <section key={group.title} className="shortcut-sheet__group">
            <h3 className="shortcut-sheet__heading">{group.title}</h3>
            <ul className="shortcut-sheet__list">
              {group.items.map(item => (
                <li key={item.label} className="shortcut-sheet__row">
                  <span className="shortcut-sheet__label">{item.label}</span>
                  <span className="shortcut-sheet__keys">
                    {item.chords.map((chord, index) => (
                      <span key={chord} className="shortcut-sheet__chord">
                        {index > 0 ? <span className="shortcut-sheet__sep">/</span> : null}
                        <Keycaps keys={chordKeys(chord, isMac())} hasTip={false} />
                      </span>
                    ))}
                    {item.note ? <code className="shortcut-sheet__code">{item.note}</code> : null}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </Dialog>
  );
}
