import {Globe} from 'lucide-react';
import {useEffect, useState} from 'react';
import type {AuxChrome} from '../platform/chrome.ts';
import {Select} from '../settings/kit/Kit.tsx';
import {t} from '../strings/t.ts';
import {AudioBrainView} from './AudioBrainView.tsx';
import type {AudioBrainClient} from './api.ts';
import {recordingChoices, recordingTabs, type RecordingChoices} from './recording-source.ts';
import type {AudioBrainSession, AudioBrainTabContext} from './types.ts';

declare const chrome: AuxChrome;

export function RecordingStart({client, refreshSignal, onSelect, onOpenLibrary, onOpenUrl}: {
  client: AudioBrainClient;
  refreshSignal: number;
  onSelect(id: string, micDenied?: boolean): void;
  onOpenLibrary(): void;
  onOpenUrl(url: string): void;
}) {
  const [choices, setChoices] = useState<RecordingChoices>();
  const selected = choices?.selected;
  const [context, setContext] = useState<AudioBrainTabContext | null>(null);
  const [active, setActive] = useState<AudioBrainSession[]>([]);

  useEffect(() => {
    const tabs = chrome.tabs;
    let request = 0;
    const refresh = async () => {
      const current = ++request;
      const page = await tabs.getCurrent?.().catch(() => undefined);
      const list = page ? await recordingTabs(chrome, page).catch(() => []) : [];
      if (current === request) setChoices(previous => page ? recordingChoices(page, list, previous) : {tabs: [], selected: null});
    };
    const onChange = (change: Record<string, unknown>) => {
      if (change.kind === 'chatSpace') void refresh();
    };
    const space = chrome.auxBrowserPreferences.onOrganizationSyncChanged;
    space?.addListener(onChange);
    void refresh();
    const events = [tabs.onCreated, tabs.onRemoved, tabs.onReplaced, tabs.onUpdated, tabs.onAttached, tabs.onDetached];
    for (const event of events) event?.addListener(refresh);
    window.addEventListener('focus', refresh);
    return () => {
      request++;
      space?.removeListener(onChange);
      for (const event of events) event?.removeListener(refresh);
      window.removeEventListener('focus', refresh);
    };
  }, []);

  useEffect(() => {
    let stale = false;
    void client.active().then(({sessions}) => {
      if (!stale) setActive(sessions.filter(s => s.status === 'recording' || s.status === 'paused'));
    }).catch(() => {});
    if (selected) {
      void client.getTabContext(selected.id).catch(() => null).then(next => {
        if (!stale) setContext(next);
      });
    } else setContext(null);
    return () => { stale = true; };
  }, [client, selected?.id, selected?.url, refreshSignal]);

  const tabContext = context?.tabId === selected?.id ? context : null;
  const live = active.find(s => s.tabId === selected?.id);
  return (
    <AudioBrainView
      surface="page"
      client={client}
      detail={null}
      tabContext={tabContext}
      otherActiveSession={active.find(s => s.tabId !== selected?.id) ?? null}
      onSelectActiveSession={id => onSelect(id)}
      onOpenLibrary={onOpenLibrary}
      onOpenUrl={onOpenUrl}
      sourcePicker={{
        tabId: selected?.id,
        activeSessionId: tabContext?.activeSessionId ?? live?.id ?? null,
        render: starting => (
          <div className="ab-source">
            <Select
              label={t('Choose a tab')}
              placeholder={choices?.tabs.length === 0 ? t('No open web pages') : t('Choose a tab')}
              isDisabled={starting || !choices?.tabs.length}
              value={selected?.id}
              options={choices?.tabs.map(tab => ({value: tab.id, label: tab.label, icon: Globe})) ?? []}
              onChange={id => setChoices(current => current && {...current, selected: current.tabs.find(tab => tab.id === id) ?? null})}
            />
          </div>
        ),
      }}
      onStartRequested={async includeMic => {
        const page = selected ? await chrome.tabs.getCurrent?.().catch(() => undefined) : undefined;
        const list = page ? await recordingTabs(chrome, page).catch(() => []) : [];
        const latest = page ? recordingChoices(page, list, choices) : {tabs: [], selected: null};
        if (!selected || !latest.selected) {
          setChoices(latest);
          return {ok: false, error: t('Choose a tab')};
        }
        const result = await client.startTab({tabId: selected.id, sourceUrl: selected.url, includeMic, openPanel: false});
        if (result.ok && result.sessionId) onSelect(result.sessionId, result.micDenied);
        return result;
      }}
    />
  );
}
