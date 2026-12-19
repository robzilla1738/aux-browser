// Settings → Computer Use: background browser tabs, Mac apps automation, macOS permissions, and Messages access.
import {useRef, type ReactNode} from 'react';
import {usePolled, useSlice, type Env} from '../env.ts';
import {Group, Page, Row, Section, Select, Switch} from '../kit/Kit.tsx';
import {DiskAccessButton, useDiskAccess} from '../DiskAccess.tsx';
import * as rules from './computer-use.ts';
import type {AllowedApp, MacAccess} from './computer-use.ts';
import {t} from '../../strings/t.ts';

const accountOf = async (env: Env) => ({accountId: (await env.daemon.binding()).accountId});

export function ComputerUse({env}: {env: Env}) {
  const {daemon} = env;
  const loaded = useSlice(env.settings.settings);
  const settings = loaded ?? {};
  const hasFailed = loaded === undefined;
  const pending = useSlice(env.settings.pending);
  const experimental = (settings.experimental as Record<string, unknown> | undefined) ?? {};
  const isSaving = pending.has('experimental');
  const tabs = (settings.agentTabs as {closeAfterIdleMinutes?: number} | undefined) ?? {};
  const grants = (experimental.computerUseAllowedApps as AllowedApp[] | undefined) ?? [];
  const apps = rules.groupAllowedApps(grants);
  const macSwitch = useRef<HTMLSpanElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [access, askAccess] = usePolled<MacAccess | undefined>(async () => (await daemon.query('chats.macAccess', await accountOf(env)).catch(() => undefined)) as MacAccess | undefined, () => 2_000, !env.isMac);
  const disk = useDiskAccess(env);
  const flag = (key: string, isOn: boolean) => void env.settings.patch('experimental', {[key]: isOn});
  const control = (label: string, key: string, defaultOn = false): ReactNode =>
    hasFailed ? (
      <button type="button" className="kit-button kit-button--outline kit-button--xs" onClick={() => void env.settings.load().catch(() => {})}>
        {t('Retry')}
      </button>
    ) : (
      <Switch label={label} isOn={defaultOn ? experimental[key] !== false : experimental[key] === true} isDisabled={isSaving} onChange={isOn => flag(key, isOn)} />
    );
  const describe = (description: string) => (hasFailed ? t('Could not load computer-use settings.') : description);
  const removeApp = async (at: number) => {
    // The daemon takes the app out of the grants as it holds them, so one a chat makes meanwhile stays.
    const {bundleId} = apps[at]!;
    await env.settings.change('experimental', accountId => daemon.mutate('settings.removeMacApp', {accountId, bundleId}));
    const next = rules.focusAfterRemoval(apps.length, at);
    (next === 'switch' ? macSwitch.current?.querySelector('input') : list.current?.querySelectorAll('button')[next])?.focus();
  };
  const macRow = rules.macAccessRow(access);

  return (
    <Page title={t('Computer Use')}>
      <Section title={t('Browser')}>
        <Group>
          <Row title={t('Background browsing')} description={describe(t('Let agents work in background browser tabs. Each chat’s access permissions still apply.'))}>
            {control(t('Background browsing'), 'computerUse', true)}
          </Row>
          <Row title={t('Clean up agent tabs')} description={t('Automatically close tabs Aux used for tasks')}>
            <Select label={t('Clean up agent tabs')} value={tabs.closeAfterIdleMinutes ?? rules.DEFAULT_IDLE_MINUTES} isDisabled={pending.has('agentTabs')} options={rules.IDLE_MINUTES} onChange={closeAfterIdleMinutes => void env.settings.patch('agentTabs', {closeAfterIdleMinutes})} />
          </Row>
        </Group>
      </Section>
      <Section title={t('Mac apps')}>
        <Group>
          <Row title={t('Work in Mac apps')} description={describe(t('Let agents open and use other Mac apps in the background. They ask before using each app unless the chat has Full access and acts without asking.'))}>
            <span ref={macSwitch}>{control(t('Work in Mac apps'), 'computerUseApps', true)}</span>
          </Row>
          {experimental.computerUseApps !== false && !hasFailed ? (
            <>
              {macRow ? (
                <Row title={t('macOS permissions')} description={macRow.description}>
                  {macRow.isAllowed ? (
                    <span className="settings-row__description">{t('Allowed')}</span>
                  ) : (
                    <button type="button" className="kit-button kit-button--default kit-button--sm" onClick={() => void accountOf(env).then(input => daemon.mutate('chats.macAllow', input)).then(askAccess, () => {})}>
                      {t('Allow')}
                    </button>
                  )}
                </Row>
              ) : null}
              <div className="settings-row settings-row--column">
                <div className="settings-row__label">
                  <span className="settings-row__title" data-settings-field={t('Allowed apps')}>{t('Allowed apps')}</span>
                  <span className="settings-row__description">{t('Agents ask before they first use an app in each chat, unless it has Full access and acts without asking. Apps they use show here, and you can remove them.')}</span>
                </div>
                <div ref={list} className="settings-roots">
                  {apps.map((app, at) => (
                    <div key={app.bundleId}>
                      <strong>{app.name}</strong>
                      <small>{rules.appLine(app.chats)}</small>
                      <button type="button" className="kit-button kit-button--outline kit-button--xs" aria-label={t('Remove {1}', app.name)} disabled={isSaving} onClick={() => void removeApp(at)}>
                        {t('Remove')}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
              <Row title={t('When an agent needs you')} description={t('For a sign-in, a code or anything only you can do, the agent stops and asks you. It never moves your pointer or takes your keyboard.')}>
                <Select label={t('When an agent needs you')} value={experimental.computerUseBringForward === true ? 'forward' : 'ask'} isDisabled={isSaving} options={[{value: 'ask', label: t('Ask each time')}, {value: 'forward', label: t('Bring the app forward')}] as const} onChange={value => flag('computerUseBringForward', value === 'forward')} />
              </Row>
              <Row title={t('Animate clicks')} description={t('Aux’s cursor glides to each control before it acts. Off, the cursor jumps there, and a run of clicks is several times faster.')}>
                {control(t('Animate clicks'), 'computerUseAnimate', true)}
              </Row>
            </>
          ) : null}
          {env.isMac ? (
            <Row title={t('Messages access')} description={t('Let Aux read your iMessages and send messages you approve.')}>
              <DiskAccessButton access={disk} label={t('Set up')} />
            </Row>
          ) : null}
        </Group>
      </Section>
    </Page>
  );
}
