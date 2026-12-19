import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime.js';
import {Globe, Unlink} from 'lucide-react';
import {useState} from 'react';
import {usePolled, type Env} from '../env.ts';
import {Confirm, Group, Page, Row, RowMenu, Section} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {recentMessages, REFRESH_MS, revoke, siteName, stateColour, stateLabel, type Grant, type Overview} from './inbox.ts';
import {t} from '../../strings/t.ts';

dayjs.extend(relativeTime);

function SiteIcon({env, origin}: {env: Env; origin: string}) {
  const [isMissing, setMissing] = useState(false);
  return isMissing ? <Globe className="settings-site__icon" size={20} strokeWidth={1.75} aria-hidden /> : <img className="settings-site__icon" src={env.favicon(origin, 32)} alt="" width={32} height={32} onError={() => setMissing(true)} />;
}

export function Inbox({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const [overview, askAgain] = usePolled(async () => (await daemon.query('inbox.overview', {accountId: (await daemon.binding()).accountId}).catch(() => undefined)) as Overview | undefined, () => REFRESH_MS);
  const [revoking, setRevoking] = useState<Grant>();
  const bridge = env.bridge;
  const confirmed = async (grant: Grant) => {
    try {
      const {accountId} = await daemon.binding();
      if (!bridge) throw new Error(t('Native notification permission was not revoked.'));
      await revoke(grant.origin, {native: origin => bridge('Aux.revokeNotificationPermission', {origin}) as Promise<{revoked?: boolean}>, daemon: origin => daemon.mutate('inbox.revokeNotificationGrant', {accountId, origin})});
      askAgain();
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || t('Failed to revoke notification permission.')});
    }
  };
  const messages = recentMessages(overview?.messages ?? [], env.extensionId);
  return (
    <Page
      title={t('Notification Use')}
      lead={
        <>
          {t('Notifications from approved sites can resume a task that’s waiting for email, messages, or replies.')} <strong>{t('Ask Aux to use notifications when a task needs an update.')}</strong>
        </>
      }
    >
      <Section title={t('Subscribed sites')}>
        <Group>
          {overview && !overview.notificationGrants.length ? <Row title={t('No sites with AI notification permission')} description={t('Click “Let AI Handle” to let AI receive notifications.')} /> : null}
          {overview?.notificationGrants.map(grant => (
            <div key={grant.origin} className="settings-row settings-site">
              <SiteIcon env={env} origin={grant.origin} />
              <div className="settings-row__label">
                <span className="settings-row__title">{siteName(grant.origin)}</span>
                <span className="settings-row__description">{dayjs(grant.grantedAt).fromNow()}</span>
              </div>
              <RowMenu label={t('{1} actions', siteName(grant.origin))} actions={[{label: t('Revoke'), icon: <Unlink size={16} strokeWidth={1.75} aria-hidden />, isDestructive: true, onPress: () => setRevoking(grant)}]} />
            </div>
          ))}
        </Group>
      </Section>
      {messages.length ? (
        <Section title={t('Recent notifications')}>
          <Group>
            {messages.map((message, index) => (
              <div key={index} className="settings-row settings-row--top">
                <div className="settings-row__label">
                  <span className="settings-row__title settings-message__text" title={message.content}>
                    {message.content}
                  </span>
                  <span className="settings-row__description">
                    {message.from?.name ? `${message.from.name} • ` : ''}
                    {dayjs(message.receivedAt).fromNow()}
                  </span>
                </div>
                <span className="kit-badge kit-badge--secondary settings-message__state">
                  <span style={{background: stateColour(message.deliveryState)}} aria-hidden />
                  {stateLabel(message.deliveryState)}
                </span>
              </div>
            ))}
          </Group>
        </Section>
      ) : null}
      <Confirm
        question={revoking && {title: t('Revoke notification grant for {1}?', siteName(revoking.origin)), description: t('The agent will stop receiving this site’s notifications.'), action: t('Revoke')}}
        onAnswer={isConfirmed => {
          if (isConfirmed && revoking) void confirmed(revoking);
          setRevoking(undefined);
        }}
      />
    </Page>
  );
}
