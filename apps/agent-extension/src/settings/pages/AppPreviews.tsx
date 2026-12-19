import {useEffect, useState} from 'react';
import {call, has, useSetting, type Api, type Env} from '../env.ts';
import {Dialog, Group, Row, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {calendarAddress, macCalendars, previewCalendars, ROWS, type MacCalendar, type MacCalendars, type PreviewCalendar} from './appearance.ts';
import {t} from '../../strings/t.ts';

export function AppPreviews({env}: {env: Env}) {
  const prefs = has(env.prefs, 'getAppPreviewsEnabled', 'setAppPreviewsEnabled') ? env.prefs : undefined;
  const [enabled, setEnabled] = useSetting<boolean>(prefs && {
    read: () => call(prefs, 'getAppPreviewsEnabled'),
    write: next => call(prefs, 'setAppPreviewsEnabled', next),
    toaster: env.toaster,
    failure: t('Could not update web app previews.'),
  });
  if (!prefs) return null;
  return (
    <Group>
      <Row {...ROWS.appPreviews}>
        <Switch label={ROWS.appPreviews.title} isOn={enabled.value ?? false} isDisabled={!enabled.isLoaded || enabled.isSaving} onChange={setEnabled} />
      </Row>
      {enabled.value ? (
        <>
          <MacCalendarRows env={env} />
          <Calendars env={env} />
        </>
      ) : null}
    </Group>
  );
}

// macOS Calendar: asked for only when the person chooses to, and each of its calendars on or off. What macOS answers can
// change in System Settings, so it is read again as the page comes back.
function MacCalendarRows({env}: {env: Env}) {
  const prefs = has(env.prefs, 'getAppPreviewMacCalendars', 'requestAppPreviewCalendarAccess', 'setAppPreviewMacCalendarOn', 'openAppPreviewCalendarPrivacy') ? env.prefs : undefined;
  const [mac, setMac] = useState<MacCalendars>();
  const [isAsking, setAsking] = useState(false);
  useEffect(() => {
    if (!prefs) return;
    const read = () => void call(prefs, 'getAppPreviewMacCalendars').then(reply => setMac(macCalendars(reply)), () => setMac(undefined));
    read();
    window.addEventListener('focus', read);
    return () => window.removeEventListener('focus', read);
  }, [prefs]);
  if (!prefs || !mac) return null;
  const ask = async () => {
    setAsking(true);
    try {
      setMac(macCalendars(await call(prefs, 'requestAppPreviewCalendarAccess')));
    } catch (error) {
      env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not ask for calendar access.')});
    }
    setAsking(false);
  };
  const turn = async (calendar: MacCalendar, on: boolean) => {
    const turned = (value: boolean) => (current: MacCalendars | undefined) => current && {...current, calendars: current.calendars.map(each => (each.id === calendar.id ? {...each, on: value} : each))};
    setMac(turned(on));
    try {
      await call(prefs, 'setAppPreviewMacCalendarOn', calendar.id, on);
    } catch (error) {
      setMac(turned(!on));
      env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not update the calendar.')});
    }
  };
  if (mac.access === 'granted') {
    return (
      <>
        <Row title={ROWS.macCalendars.title} description={t('Choose which of them a pinned calendar’s preview shows.')} />
        {mac.calendars.map(calendar => (
          <Row key={calendar.id} title={calendar.title} description={calendar.account || undefined}>
            <Switch label={calendar.title} isOn={calendar.on} onChange={on => void turn(calendar, on)} />
          </Row>
        ))}
      </>
    );
  }
  const isRefused = mac.access === 'denied' || mac.access === 'restricted';
  return (
    <Row title={ROWS.macCalendars.title} description={isRefused ? t('Aux can’t read your calendars. Allow it in System Settings › Privacy & Security › Calendars.') : ROWS.macCalendars.description}>
      {isRefused ? (
        <button type="button" className="kit-button kit-button--secondary" onClick={() => void call(prefs, 'openAppPreviewCalendarPrivacy')}>
          {t('Open System Settings')}
        </button>
      ) : (
        <button type="button" className="kit-button kit-button--secondary" disabled={isAsking} onClick={() => void ask()}>
          {t('Show My Meetings')}
        </button>
      )}
    </Row>
  );
}

function Calendars({env}: {env: Env}) {
  const prefs = has(env.prefs, 'getAppPreviewCalendars', 'addAppPreviewCalendar', 'removeAppPreviewCalendar') ? env.prefs : undefined;
  const [calendars, setCalendars] = useState<PreviewCalendar[]>([]);
  const [isAdding, setAdding] = useState(false);
  const [isRemoving, setRemoving] = useState(false);
  const read = () => (prefs ? call(prefs, 'getAppPreviewCalendars').then(list => setCalendars(previewCalendars(list)), () => setCalendars([])) : undefined);
  useEffect(() => {
    void read();
    // A calendar's name comes once the browser has read it: coming back to the page shows it.
    const again = () => void read();
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, [prefs]);
  if (!prefs) return null;
  const remove = async (calendar: PreviewCalendar) => {
    setRemoving(true);
    try {
      await call(prefs, 'removeAppPreviewCalendar', calendar.id);
    } catch (error) {
      env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not remove the calendar.')});
    }
    await read();
    setRemoving(false);
  };
  return (
    <>
      <Row {...ROWS.previewCalendars}>
        {/* The row already says what is added: the button's own word is short, so the row's title keeps one line. */}
        <button type="button" className="kit-button kit-button--secondary" aria-label={t('Add a Calendar by Address…')} onClick={() => setAdding(true)}>
          {t('Add…')}
        </button>
      </Row>
      {calendars.map(calendar => (
        <Row key={calendar.id} title={calendar.name || calendar.host} description={calendar.name ? calendar.host : undefined}>
          <button type="button" className="kit-button kit-button--ghost" aria-label={t('Remove {1}', calendar.name || calendar.host)} disabled={isRemoving} onClick={() => void remove(calendar)}>
            {t('Remove')}
          </button>
        </Row>
      ))}
      {isAdding ? <AddCalendar prefs={prefs} onClose={() => (setAdding(false), void read())} /> : null}
    </>
  );
}

function AddCalendar({prefs, onClose}: {prefs: Api; onClose(): void}) {
  const [address, setAddress] = useState('');
  const [failure, setFailure] = useState<string>();
  const [isSaving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    setFailure(undefined);
    try {
      await call(prefs, 'addAppPreviewCalendar', address.trim());
      onClose();
    } catch (error) {
      setFailure(messageOf(error) || t('This calendar could not be added.'));
      setSaving(false);
    }
  };
  return (
    <Dialog
      title={t('Add a Calendar by Address')}
      description={t('In your calendar’s settings, copy its private address in iCal format and paste it here. Aux reads it from this Mac to show your next meetings.')}
      isOpen
      canDismiss={!isSaving}
      onClose={onClose}
      width={448}
      error={failure}
      why={address.trim() && !calendarAddress(address) ? t('Use the address that starts with https:// or webcal://.') : undefined}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" disabled={isSaving} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="kit-button kit-button--default" disabled={!calendarAddress(address) || isSaving} onClick={() => void save()}>
            {t('Add')}
          </button>
        </>
      }
    >
      <div className="settings-form">
        <label className="settings-form__field">
          <span>{t('Calendar address')}</span>
          <input className="kit-input" type="url" placeholder="https://calendar.google.com/calendar/ical/…/basic.ics" spellCheck={false} autoComplete="off" value={address} onChange={event => (setAddress(event.target.value), setFailure(undefined))} />
        </label>
      </div>
    </Dialog>
  );
}
