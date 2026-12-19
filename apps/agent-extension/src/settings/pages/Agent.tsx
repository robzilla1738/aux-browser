import {useEffect, useState} from 'react';
import {call, has, useSlice, useStored, type Env} from '../env.ts';
import {Group, Page, Row, Section, Select, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import * as rules from './agent.ts';
import {isReference, keyPlaceholder} from './connect.ts';
import type {Agent as AgentRecord, TaskNotifications} from './agent.ts';
import {t} from '../../strings/t.ts';
import {announcementLevel, ANNOUNCEMENTS_KEY, type AnnouncementLevel} from '../../chat/view/announcements.ts';

const accountOf = async (env: Env) => ({accountId: (await env.daemon.binding()).accountId});

const SaveRow = ({isBusy, onDiscard, onSave}: {isBusy: boolean; onDiscard(): void; onSave(): void}) => (
  <div className="settings-row settings-row--end">
    <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={isBusy} onClick={onDiscard}>
      {t('Discard')}
    </button>
    <button type="button" className="kit-button kit-button--default kit-button--sm" disabled={isBusy} onClick={onSave}>
      {t('Save')}
    </button>
  </div>
);

// ---- Your agent

function Identity({env}: {env: Env}) {
  const {daemon} = env;
  const [agent, setAgent] = useState<AgentRecord>();
  const [isUnreachable, setUnreachable] = useState(false);
  const [instructions, setInstructions] = useState<{preamble: string; saved: string; text: string} | 'failed'>();
  const [isBusy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [asked, setAsked] = useState(0);
  const [search, setSearch] = useState<{isSaved: boolean; key: string; error?: string}>({isSaved: false, key: ''});
  useEffect(() => {
    void accountOf(env)
      .then(input => daemon.query('settings.agentGet', input))
      .then(
        found => (setAgent(found as AgentRecord), setUnreachable(false)),
        () => (setAgent(current => current ?? rules.DEFAULT_AGENT), setUnreachable(true)),
      );
    void accountOf(env)
      .then(input => daemon.query('settings.readContextFile', {...input, fileName: 'AGENTS.md'}))
      .then(
        file => {
          const {preamble, body} = rules.instructionsOf((file as {content: string}).content);
          setInstructions({preamble, saved: body, text: body});
        },
        () => setInstructions('failed'),
      );
  }, [asked]);
  const readSearchKey = () => void accountOf(env).then(input => daemon.query('models.getCredentialStatus', {...input, providerId: rules.SEARCH_KEY_PROVIDER})).then(status => setSearch({isSaved: (status as {exists?: boolean}).exists === true, key: ''}), () => {});
  useEffect(readSearchKey, []);
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    await work().catch(problem => setError(messageOf(problem) || t('Could not save.')));
    setBusy(false);
  };
  const update = (change: Partial<AgentRecord>, saved?: (agent: AgentRecord) => void) => run(async () => {
    const next = (await daemon.mutate('settings.agentUpdate', {...(await accountOf(env)), ...change})) as AgentRecord;
    setAgent(next);
    saved?.(next);
  });
  if (!agent) return null;
  const saveSearchKey = () => void accountOf(env).then(input => daemon.mutate('models.setCredential', {...input, providerId: rules.SEARCH_KEY_PROVIDER, credential: {type: 'api_key', key: search.key.trim()}})).then(readSearchKey, problem => setSearch({...search, error: messageOf(problem) || t('Could not save.')}));
  const shownName = rules.AUX;
  const written = typeof instructions === 'object' ? instructions : undefined;
  return (
    <Section title={t('Your agent')}>
      {isUnreachable ? (
        <Group>
          <Row title={t('{1} couldn’t start', shownName)} description={t('Changes here wait until it’s running again.')}>
            <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => (has(env.prefs, 'retryDaemon') ? void call(env.prefs, 'retryDaemon').catch(() => {}) : undefined, setAsked(asked + 1))}>
              {t('Try again')}
            </button>
          </Row>
        </Group>
      ) : null}
      <Group>
        <div className="settings-row settings-row--column">
          <div className="settings-row__label">
            <span className="settings-row__title">{t('Instructions')}</span>
            <span className="settings-row__description">{t('{1} reads these before every conversation.', shownName)}</span>
          </div>
          {instructions === 'failed' ? (
            <p className="settings-alert" role="alert">
              {t('Couldn’t load instructions.')}{' '}
              <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => setAsked(asked + 1)}>
                {t('Retry')}
              </button>
            </p>
          ) : (
            // Until a read succeeds nothing can be typed, so nothing is saved over the file.
            <textarea className="kit-input settings-textarea" aria-label={t('Instructions')} rows={4} placeholder={t('Anything {1} should always keep in mind. "Show prices in USD." "I prefer primary sources."', shownName)} value={written?.text ?? ''} disabled={!written || isBusy} onChange={event => setInstructions({...written!, text: event.target.value})} />
          )}
          {error ? <span className="settings-row__description settings-errors" role="alert">{error}</span> : null}
        </div>
        {written && written.text !== written.saved ? (
          <SaveRow
            isBusy={isBusy}
            onDiscard={() => setInstructions({...written, text: written.saved})}
            onSave={() =>
              void run(async () => {
                await daemon.mutate('settings.writeContextFile', {...(await accountOf(env)), fileName: 'AGENTS.md', content: rules.instructionsFile(written.preamble, written.text)});
                setInstructions({...written, saved: written.text});
              })
            }
          />
        ) : null}
      </Group>
      <Group>
        <Row title={t('Replies')} description={rules.REPLY_CHOICES.find(choice => choice.id === (agent.replyStyle ?? 'balanced'))?.detail ?? rules.REPLY_CHOICES[1].detail}>
          <Select label={t('Replies')} value={agent.replyStyle ?? 'balanced'} options={rules.REPLY_CHOICES.map(choice => ({value: choice.id, label: choice.label}))} isDisabled={isUnreachable || isBusy} onChange={replyStyle => void update({replyStyle})} />
        </Row>
        <Row title={t('Cookie banners')} description={t('What {1} picks on cookie banners while it browses.', shownName)}>
          <Select label={t('Cookie banners')} value={agent.cookieBanners ?? 'reject'} options={rules.COOKIE_CHOICES.map(choice => ({value: choice.id, label: choice.label}))} isDisabled={isUnreachable || isBusy} onChange={cookieBanners => void update({cookieBanners})} />
        </Row>
        <Row title={t('Web search key')} description={search.error ?? (search.isSaved ? t('Searches go to Brave Search with your key.') : t('Optional. With a Brave Search key, searches go to Brave instead of reading Google’s results.'))}>
          {search.isSaved ? (
            <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => void accountOf(env).then(input => daemon.mutate('models.removeCredential', {...input, providerId: rules.SEARCH_KEY_PROVIDER})).then(readSearchKey, problem => setSearch({...search, error: messageOf(problem) || t('Could not save.')}))}>
              {t('Remove')}
            </button>
          ) : (
            <span className="settings-buttons settings-search-key">
              <input dir="ltr" className="kit-input" type={isReference(search.key) ? 'text' : 'password'} aria-label={t('Brave Search key')} autoComplete="off" spellCheck={false} placeholder={keyPlaceholder()} value={search.key} onChange={event => setSearch({...search, key: event.target.value})} onKeyDown={event => (event.key === 'Enter' && !event.nativeEvent.isComposing && search.key.trim() ? saveSearchKey() : event.key === 'Escape' ? setSearch({...search, key: ''}) : undefined)} />
              {/* The kit's input is 32 high, so its button is too: one height per row. */}
              <button type="button" className="kit-button kit-button--outline" disabled={!search.key.trim()} onClick={saveSearchKey}>
                {t('Save')}
              </button>
            </span>
          )}
        </Row>
      </Group>
    </Section>
  );
}

// ---- Chat

function ScreenReaderRow({env}: {env: Env}) {
  const [stored, setLevel] = useStored(env, ANNOUNCEMENTS_KEY);
  const level = announcementLevel(stored);
  const options: {value: AnnouncementLevel; label: string}[] = [
    {value: 'status', label: t('Status only')},
    {value: 'messages', label: t('Status and messages')},
    {value: 'steps', label: t('Status, messages and steps')},
  ];
  const title = t('Screen reader announcements');
  return (
    <Row title={title} description={t('Choose what VoiceOver reads as Aux works. Questions and approvals always take priority.')}>
      <Select label={title} value={level} options={options} onChange={next => {
        try {
          setLevel(next);
        } catch {
          env.toaster.show({kind: 'error', title: t('Could not update this setting.')});
        }
      }} />
    </Row>
  );
}

function Chat({env, settings}: {env: Env; settings: Record<string, unknown>}) {
  const pending = useSlice(env.settings.pending);
  const notifications = {...rules.ALL_NOTIFICATIONS, ...(settings.agentTaskNotifications as Partial<TaskNotifications> | undefined)};
  const experimental = (settings.experimental as Record<string, unknown> | undefined) ?? {};
  return (
    <Section title={t('Chat')}>
      <Group>
        <Row title={t('Follow-up behavior')} description={t('Queue follow-ups while Aux runs or steer the current run.')}>
          <Select label={t('Follow-up behavior')} placeholder={t('Select…')} value={settings.followUpBehavior as string | undefined} isDisabled={pending.has('followUpBehavior')} options={[{value: 'queue', label: t('Queue')}, {value: 'steer', label: t('Steer')}]} onChange={value => void env.settings.set('followUpBehavior', value)} />
        </Row>
        <Row title={rules.AUTO_CHAT_TITLES.title} description={rules.AUTO_CHAT_TITLES.description}>
          <Switch label={rules.AUTO_CHAT_TITLES.title} isOn={settings.autoChatTitles !== false} isDisabled={pending.has('autoChatTitles')} onChange={isOn => void env.settings.set('autoChatTitles', isOn)} />
        </Row>
        <Row title={rules.KEEP_AWAKE.title} description={rules.KEEP_AWAKE.description}>
          <Switch label={rules.KEEP_AWAKE.title} isOn={experimental.keepAwakeWhileAgentsWork !== false} isDisabled={pending.has('experimental')} onChange={isOn => void env.settings.patch('experimental', {keepAwakeWhileAgentsWork: isOn})} />
        </Row>
        <Row title={t('Suggest next prompt')} description={t('After a Claude Code or Codex turn, show a likely next message in the empty composer. Tab uses it. Each one is a small extra request on your plan.')}>
          <Switch label={t('Suggest next prompt')} isOn={experimental.promptSuggestions === true} isDisabled={pending.has('experimental')} onChange={isOn => void env.settings.patch('experimental', {promptSuggestions: isOn})} />
        </Row>
        <Row title={t('Notifications')} description={rules.notificationDescription(notifications)}>
          <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => env.navigate('notifications')}>
            {t('Manage')}
          </button>
        </Row>
        <ScreenReaderRow env={env} />
      </Group>
    </Section>
  );
}

export function Agent({env}: {env: Env}) {
  const settings = useSlice(env.settings.settings);
  return (
    <Page title={t('Agent')}>
      <Identity env={env} />
      <Chat env={env} settings={settings ?? {}} />
    </Page>
  );
}
