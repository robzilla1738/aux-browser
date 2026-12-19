import {Activity, ChevronDown, ChevronRight, CircleHelp, Copy} from 'lucide-react';
import {useCallback, useEffect, useRef, useState, type ReactNode} from 'react';
import {call, has, useLoaded, usePolled, useSlice, type Env} from '../env.ts';
import {Confirm, Dialog, Group, Page, PressableRow, Row, RowMenu, Section, Select, Skeleton, Spinner, Switch, TilePicture, type MenuAction} from '../kit/Kit.tsx';
import {ProviderLogo} from '../../kit/ProviderLogo.tsx';
import {messageOf} from '../toasts.ts';
import {useCodeWrap, setCodeWrap} from '../../chat/code/hooks.ts';
import {TERMINAL_FONT_NAMES, setTerminalCursor, setTerminalCursorBlink, setTerminalFont, setTerminalFontSize, setTerminalLineHeight, terminalFontFamily, useTerminalLook} from '../../chat/code/terminal-settings.ts';
import {TERMINAL_FONT_SIZES, TERMINAL_FONTS, TERMINAL_LINE_HEIGHTS} from '../../../../shared/page-storage-keys.ts';
import {withCode} from './code-text.tsx';
import {PendingSignIns} from './Account.tsx';
import {DirectPairing, type PairedDevice} from './DirectPairing.tsx';
import {RemoteRouteControls} from './RemoteRouteControls.tsx';
import {ChatMessages} from './ChatMessages.tsx';
import {CliMcpSyncSection} from './CliMcpSync.tsx';
import {CliPoolSection} from './CliPoolSection.tsx';
import {CustomToolsSection} from './CustomToolsSection.tsx';
import {UserHooksSection} from './UserHooksSection.tsx';
import {AGENTS, cliAction, CONTINUE_ACTIONS, continueRow, continueToast, CURSORS, FAQS, foundAgents, IDLE_SETTLE_CHOICES, INSTALL_WORDS, isCliButtonOff, isSkillItemOff, MCP_MARKS, mcpAgents, mcpConfig, mcpLine, mcpSwitch, remoteBox, remotePollMs, remoteSwitch, ROWS, RUNTIME_POLL_MS, runtimeRow, shownRemote, skillToast, updateLine, type Cli, type ContinueResult, type ContinueTool, type McpState, type Numbered, type RemoteStatus, type RuntimeJob, type RuntimeStatus, type SkillToast} from './developers.ts';
import {formOf, type Account} from './account.ts';
import {t} from '../../strings/t.ts';


function HelpLink({children, onPress}: {children: string; onPress(): void}) {
  return (
    <button type="button" className="settings-help" aria-haspopup="dialog" onClick={onPress}>
      <CircleHelp size={12} strokeWidth={1.75} aria-hidden />
      <span className="settings-help__words">{children}</span>
    </button>
  );
}

/** `failure`: the CLI check could not answer, said in the tile with Retry (it is asked again on its own while the daemon is away). */
function CliTile({env, cli, failure, onRetry, onCli}: {env: Env; cli: Cli | undefined; failure: string | undefined; onRetry(): void; onCli(cli: Cli): void}) {
  const [isInstalling, setInstalling] = useState(false);
  const [isAsking, setAsking] = useState(false);
  const action = cliAction(cli);
  const install = async () => {
    setInstalling(true);
    try {
      onCli((await env.daemon.mutate('developers.installCli', {})) as Cli);
      env.toaster.show({kind: 'success', title: action.done});
    } catch (error) {
      env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not install Aux CLI.')});
    }
    setInstalling(false);
  };
  return (
    <Group>
      <div className="settings-tile">
        <div className="settings-tile__text">
          <p className="settings-tile__title" data-settings-field={ROWS.cli.title}>
            {ROWS.cli.title}
          </p>
          <p className="settings-tile__description">{ROWS.cli.description}</p>
          {failure ? <p className="settings-tile__note settings-tile__note--error" role="alert">{failure}</p> : updateLine(cli) ? <p className="settings-tile__note">{updateLine(cli)}</p> : null}
          <div className="settings-tile__actions">
            <button type="button" className="kit-button kit-button--default" disabled={isCliButtonOff(cli, isInstalling)} onClick={() => (action.confirm ? setAsking(true) : void install())}>
              {isInstalling ? <Spinner /> : null}
              {INSTALL_WORDS[action.label]}
            </button>
            {failure ? (
              <button type="button" className="kit-button kit-button--outline" onClick={onRetry}>
                {t('Retry')}
              </button>
            ) : null}
            {cli?.installCommand ? (
              <button type="button" className="kit-button kit-button--outline" onClick={() => void env.copy(cli.installCommand!).then(() => env.toaster.show({kind: 'success', title: t('Command copied.')}), () => env.toaster.show({kind: 'error', title: t('Could not copy')}))}>
                <Copy size={16} strokeWidth={1.75} aria-hidden />
                {t('Copy command')}
              </button>
            ) : null}
          </div>
        </div>
        <TilePicture url={env.host.cliPictureUrl} />
      </div>
      <Confirm
        question={isAsking ? action.confirm : undefined}
        isDestructive={false}
        onAnswer={isConfirmed => {
          setAsking(false);
          if (isConfirmed) void install();
        }}
      />
    </Group>
  );
}

function Skills({env, cli}: {env: Env; cli: Cli | undefined}) {
  const [found, setFound] = useState<string[]>();
  const [isInstalling, setInstalling] = useState(false);
  const [last, setLast] = useState<string>();
  // The agents are looked for only once the CLI is installed, and again after any install.
  const check = () => void env.daemon.query('developers.checkAgentInstallations').then(reply => setFound(foundAgents(reply)), () => setFound([]));
  useEffect(() => void (cli?.installed ? check() : undefined), [cli?.installed]);
  const state = {cli, isInstalling, found};
  const install = async (id: string) => {
    setInstalling(true);
    try {
      env.toaster.show(skillToast(id, (await env.daemon.mutate('developers.installAuxBrowserSkill', {id})) as {toast?: SkillToast}));
      setLast(id);
    } catch (error) {
      env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not install the skill.')});
    }
    check();
    setInstalling(false);
  };
  const download = async () => {
    try {
      const skill = (await env.daemon.query('developers.getAuxBrowserSkill')) as {filename: string; content: string};
      env.saveFile(skill.filename, skill.content);
      env.toaster.show({kind: 'success', title: t('Skill downloaded.')});
    } catch (error) {
      env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not download skill.')});
    }
  };
  const item = (id: string, label: string, hasDividerBefore = false): MenuAction => ({label, hasDividerBefore, isDisabled: isSkillItemOff(id, state), isChecked: last === id, onPress: () => void install(id)});
  return (
    <div className="settings-row">
      <div className="settings-row__label">
        <span className="settings-row__title" data-settings-field={ROWS.skills.title}>
          {ROWS.skills.title}
        </span>
        <span className="settings-row__description">{ROWS.skills.description}</span>
      </div>
      <RowMenu
        label={t('Add skill to...')}
        trigger={{
          className: 'kit-button kit-button--outline',
          icon: (
            <>
              {t('Add skill to...')}
              <ChevronDown className="settings-muted-icon" size={16} strokeWidth={1.75} aria-hidden />
            </>
          ),
        }}
        actions={[
          {label: t('Download'), onPress: () => void download()},
          item('general', t('Install to all agents')),
          ...AGENTS.map((agent, index) => item(agent.id, agent.name, index === 0)),
        ]}
      />
    </div>
  );
}

function ContinueInAux({env}: {env: Env}) {
  const checked = useLoaded(async () => ((await env.daemon.query('developers.checkContinueCommands')) as {tools: ContinueTool[]}).tools, [env]);
  const [changed, setChanged] = useState<ContinueTool[]>();
  const [busy, setBusy] = useState<string>();
  const tools = changed ?? checked.value;
  const act = async (id: string, action: 'add' | 'update' | 'remove') => {
    setBusy(id);
    try {
      if (action === 'remove') {
        const reply = (await env.daemon.mutate('developers.removeContinueCommand', {id})) as {tools: ContinueTool[]};
        setChanged(reply.tools);
        env.toaster.show({kind: 'success', title: t('/aux removed from {1}.', tools?.find(tool => tool.id === id)?.name ?? '')});
      } else {
        const reply = (await env.daemon.mutate('developers.installContinueCommand', {id})) as {tools: ContinueTool[]; results: ContinueResult[]};
        setChanged(reply.tools);
        env.toaster.show(continueToast(reply.results));
      }
    } catch (error) {
      env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not change /aux.')});
    }
    setBusy(undefined);
  };
  const button = (id: string, action: 'add' | 'update' | 'remove', label = CONTINUE_ACTIONS[action]) => (
    <button type="button" className={action === 'remove' ? 'kit-button kit-button--ghost kit-button--sm settings-continue__remove' : 'kit-button kit-button--outline kit-button--sm'} disabled={busy !== undefined || !tools} aria-busy={busy === id} onClick={() => void act(id, action)}>
      {busy === id ? <Spinner /> : null}
      {label}
    </button>
  );
  return (
    <Section title={t('Continue in Aux')}>
      <Group>
        <Row {...ROWS.continueAux}>{button('all', 'add', t('Add to all'))}</Row>
        {checked.failure && !tools ? (
          <Row title={t('Could not check your agent tools')} description={checked.failure}>
            <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={checked.retry}>
              {t('Retry')}
            </button>
          </Row>
        ) : null}
        {(tools ?? []).map(tool => {
          const row = continueRow(tool);
          return (
            <div key={tool.id} className="settings-row">
              <div className="settings-row__label">
                <span className="settings-row__title">{tool.name}</span>
                <span className="settings-row__description">{row.description}</span>
                {tool.error ? <span className="settings-row__description settings-row__description--error" role="alert">{t('Couldn’t add it: {1}.', tool.error)}</span> : null}
              </div>
              <div className="settings-row__control">{button(tool.id, tool.error ? 'add' : row.action, tool.error ? t('Try again') : undefined)}</div>
            </div>
          );
        })}
      </Group>
    </Section>
  );
}

/** Enable Aux MCP server: `aux mcp` in every installed agent tool's MCP config, the CLI installed first when it isn't. Under
 * the title, a line per tool says which file has Aux, or that it hasn't; while the switch works each says what is happening
 * to it, and what couldn't be done is said there in red with Retry beside the switch. */
function AuxMcp({env, onCli, onHelp}: {env: Env; onCli(cli: Cli): void; onHelp(): void}) {
  const [state, setState] = useState<McpState>();
  const [turning, setTurning] = useState<boolean>();
  const [failure, setFailure] = useState<string>();
  // What Retry does again: the last change, or the first read.
  const [last, setLast] = useState<boolean>();
  const read = () => void env.daemon.query('developers.auxMcpStatus').then(found => (setState(found as McpState), setFailure(undefined)), error => setFailure(messageOf(error) || t('Couldn’t check your coding agents.')));
  useEffect(read, [env]);
  const turn = async (enabled: boolean) => {
    setTurning(enabled);
    setLast(enabled);
    setFailure(undefined);
    try {
      const reply = (await env.daemon.mutate('developers.setAuxMcp', {enabled})) as McpState & {cli: Cli};
      onCli(reply.cli);
      setState(reply);
    } catch (error) {
      setFailure(messageOf(error) || (enabled ? t('Couldn’t add Aux to your coding agents.') : t('Couldn’t remove Aux from your coding agents.')));
    }
    setTurning(undefined);
  };
  const agents = mcpAgents(state), control = mcpSwitch(state, turning);
  const hasError = failure !== undefined || (turning === undefined && agents.some(agent => agent.error));
  // A tool's mark sits centred on the first line of its text, which may wrap.
  const line = (key: string, mark: ReactNode, text: ReactNode) => (
    <span key={key} className="settings-row__description settings-rule settings-aux-mcp__line">
      <span className="settings-aux-mcp__mark">{mark}</span>
      {text}
    </span>
  );
  return (
    <div className="settings-row">
      <div className="settings-row__label">
        <span className="settings-row__title" data-settings-field={ROWS.mcp.title}>
          {ROWS.mcp.title}
        </span>
        {state
          ? agents.length
            ? agents.map(agent => {
                const shown = mcpLine(agent, turning);
                // A failure turns only its own words red: the tool's mark and name stay as every other line's.
                return line(agent.id, <ProviderLogo provider={MCP_MARKS[agent.id] ?? agent.id} size={14} isPlain />, shown.isError
                  ? <span>{agent.label} · <span className="settings-row__description--failure">{agent.error}</span></span>
                  : <span>{shown.text}</span>);
              })
            : <span className="settings-row__description">{t('No coding agents with MCP found on this Mac.')}</span>
          : failure
            ? null
            : [168, 136, 152, 120].map(width => line(String(width), <Skeleton width={14} height={14} />, <span className="settings-aux-mcp__mark"><Skeleton width={width} height={10} /></span>))}
        {failure ? <span className="settings-row__description settings-row__description--failure" role="alert">{failure}</span> : null}
        <HelpLink onPress={onHelp}>{t('How to set up MCP server?')}</HelpLink>
      </div>
      <div className="settings-row__control">
        {hasError ? (
          <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => (last === undefined ? read() : void turn(last))}>
            {t('Retry')}
          </button>
        ) : null}
        {turning !== undefined ? <Spinner /> : null}
        <Switch label={ROWS.mcp.title} isOn={control.isOn} isDisabled={control.isDisabled} onChange={isOn => void turn(isOn)} />
      </div>
    </div>
  );
}

const byNumber = (values: readonly string[]) => values.map(Number).sort((a, b) => a - b);

type ThreadLifecyclePref = {autoSettleOnPrMerge: boolean; autoSettleIdleDays: number | null};

function GitAndWorkflow({env}: {env: Env}) {
  useEffect(() => {
    if (!env.settings.settings.get()) void env.settings.load().catch(() => {});
  }, [env.settings]);
  const settings = useSlice(env.settings.settings) ?? {};
  const pending = useSlice(env.settings.pending);
  const stripAi = settings.stripAiCoAuthoredBy !== false;
  const rawLifecycle = settings.threadLifecycle as Partial<ThreadLifecyclePref> | undefined;
  const lifecycle: ThreadLifecyclePref = {
    autoSettleOnPrMerge: rawLifecycle?.autoSettleOnPrMerge !== false,
    autoSettleIdleDays: typeof rawLifecycle?.autoSettleIdleDays === 'number' ? rawLifecycle.autoSettleIdleDays : null,
  };

  return (
    <Section title={t('Git & workflow')}>
      <Group>
        <Row {...ROWS.stripAiCoAuthoredBy}>
          <Switch
            label={ROWS.stripAiCoAuthoredBy.title}
            isOn={stripAi}
            isDisabled={pending.has('stripAiCoAuthoredBy')}
            onChange={next => void env.settings.set('stripAiCoAuthoredBy', next)}
          />
        </Row>
        <Row {...ROWS.autoSettleOnPrMerge}>
          <Switch
            label={ROWS.autoSettleOnPrMerge.title}
            isOn={lifecycle.autoSettleOnPrMerge}
            isDisabled={pending.has('threadLifecycle')}
            onChange={next => void env.settings.set('threadLifecycle', {...lifecycle, autoSettleOnPrMerge: next})}
          />
        </Row>
        <Row {...ROWS.autoSettleIdleDays}>
          <Select
            label={ROWS.autoSettleIdleDays.title}
            value={lifecycle.autoSettleIdleDays ? String(lifecycle.autoSettleIdleDays) : 'off'}
            isDisabled={pending.has('threadLifecycle')}
            options={IDLE_SETTLE_CHOICES}
            onChange={value => void env.settings.set('threadLifecycle', {
              ...lifecycle,
              autoSettleIdleDays: value === 'off' ? null : Number(value),
            })}
          />
        </Row>
      </Group>
    </Section>
  );
}

/** Settings › Developers › Terminal: the look of the terminal beside a chat, which open terminals take at once. The sample
 * shows the font, size, line height and cursor as they are chosen. */
function TerminalLook() {
  const look = useTerminalLook();
  return (
    <Section title={ROWS.terminal.title}>
      <Group>
        <div className="settings-terminal-sample" dir="ltr" aria-hidden style={{fontFamily: terminalFontFamily(look.font, 'var(--aux-font-mono)'), fontSize: look.fontSize, lineHeight: look.lineHeight}}>
          <span><span className="settings-terminal-sample__muted">~/project</span> main ❯ pnpm test</span>
          <span><span className="settings-terminal-sample__pass">✓</span> 128 passed <span className="settings-terminal-sample__muted">(1.4s)</span></span>
          <span>❯ <span className="settings-terminal-sample__cursor" data-cursor={look.cursor} data-blinks={look.cursorBlink || undefined}>&nbsp;</span></span>
        </div>
        <Row title={ROWS.terminalFont.title}>
          <Select label={ROWS.terminalFont.title} value={look.font} options={TERMINAL_FONTS.map(font => ({value: font, label: TERMINAL_FONT_NAMES[font]}))} onChange={setTerminalFont} />
        </Row>
        <Row title={ROWS.terminalFontSize.title}>
          <Select label={ROWS.terminalFontSize.title} value={look.fontSize} options={byNumber(TERMINAL_FONT_SIZES).map(size => ({value: size, label: String(size)}))} onChange={setTerminalFontSize} />
        </Row>
        <Row title={ROWS.terminalLineHeight.title}>
          <Select label={ROWS.terminalLineHeight.title} value={look.lineHeight} options={byNumber(TERMINAL_LINE_HEIGHTS).map(height => ({value: height, label: height.toFixed(1)}))} onChange={setTerminalLineHeight} />
        </Row>
        <Row title={ROWS.terminalCursor.title}>
          <Select label={ROWS.terminalCursor.title} value={look.cursor} options={CURSORS} onChange={setTerminalCursor} />
        </Row>
        <Row title={ROWS.terminalCursorBlink.title}>
          <Switch label={ROWS.terminalCursorBlink.title} isOn={look.cursorBlink} onChange={setTerminalCursorBlink} />
        </Row>
      </Group>
    </Section>
  );
}

function CodeBlock({env, code, filename}: {env: Env; code: string; filename?: string}) {
  return (
    <div className="settings-code">
      <pre>{code}</pre>
      <div>
        <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Copy')} onClick={() => void env.copy(code).then(() => env.toaster.show({kind: 'success', title: t('Command copied.')}))}>
          <Copy size={14} strokeWidth={1.75} aria-hidden />
        </button>
        {filename ? (
          <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => env.saveFile(filename, code)}>
            {t('Download')}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function RemoteControl({env, onRemoteOnChange}: {env: Env; onRemoteOnChange?(isOn: boolean): void}) {
  const {daemon, toaster} = env;
  const account = async () => ({accountId: (await daemon.binding()).accountId});
  const [isSignedIn, setSignedIn] = useState<boolean>();
  const [isChanging, setChanging] = useState(false);
  const [isExplaining, setExplaining] = useState(false);
  const [changed, setChanged] = useState<Numbered>();
  // Signed in is the account's own record: a cloud account whose session the service has not revoked. It is read again
  // when the window comes back, as signing in happens in setup's window. Signed out, Sign in sits beside the switch: the
  // switch still works, pairing devices with this Mac alone, and signing in lets them reach it from anywhere.
  useEffect(() => {
    let latest = 0;
    const read = () => {
      const at = ++latest;
      void account().then(input => daemon.query('accounts.get', input)).then(found => typeof found === 'object' && found !== null && formOf(found as Account) === 'signed-in', () => false).then(isIn => at === latest && setSignedIn(isIn));
    };
    read();
    window.addEventListener('focus', read);
    return () => {
      latest = -1;
      window.removeEventListener('focus', read);
    };
  }, [daemon]);
  // Each change is numbered; a poll is numbered with the last change before it was asked.
  const changes = useRef(0);
  const [polled] = usePolled<Numbered>(async () => {
    const at = changes.current;
    return {status: (await daemon.query('remoteControl.status', await account())) as RemoteStatus, at};
  }, answer => remotePollMs(answer?.status));
  const remote = shownRemote(polled, changed);
  const control = remoteSwitch(remote, isChanging);
  useEffect(() => { onRemoteOnChange?.(control.isOn); }, [control.isOn, onRemoteOnChange]);
  // A failed read keeps the last list so already-known devices can still be removed.
  const [devices, setDevices] = useState<PairedDevice[]>();
  const [deviceReadFailed, setDeviceReadFailed] = useState(false);
  const [isReadingDevices, setReadingDevices] = useState(false);
  const deviceRead = useRef<{latest: number} | null>(null);
  // Signed out it pairs devices with this Mac alone (`direct.local`); signed in, with the account too (`enrolled`).
  const canPair = control.isOn && remote?.direct?.available === true, isEnrolled = canPair && (remote?.direct?.enrolled === true || remote?.direct?.local === true);
  const refreshDevices = useCallback(async () => {
    const enrollment = deviceRead.current;
    if (!enrollment) return;
    const read = ++enrollment.latest;
    const isCurrent = () => deviceRead.current === enrollment && enrollment.latest === read;
    setReadingDevices(true);
    try {
      const {accountId} = await daemon.binding();
      const found = (await daemon.query('remoteControl.pairedDevices', {accountId})) as PairedDevice[];
      if (isCurrent()) {
        setDevices(found);
        setDeviceReadFailed(false);
      }
    } catch {
      if (isCurrent()) setDeviceReadFailed(true);
    } finally {
      if (isCurrent()) setReadingDevices(false);
    }
  }, [daemon]);
  useEffect(() => {
    if (isEnrolled) {
      deviceRead.current = {latest: 0};
      void refreshDevices();
    }
    else {
      setDevices(undefined);
      setDeviceReadFailed(false);
      setReadingDevices(false);
    }
    return () => void (deviceRead.current = null);
  }, [isEnrolled, refreshDevices]);
  const removeDevice = (id: string) => setDevices(current => current?.filter(device => device.id !== id));
  // The box tells about a switch that is on.
  const box = control.isOn ? remoteBox(remote, devices?.length) : undefined;
  const turn = async (isOn: boolean) => {
    setChanging(true);
    try {
      // The reply is the new status, which replaces the cached one.
      const status = (await daemon.mutate(isOn ? 'remoteControl.enable' : 'remoteControl.disable', await account())) as RemoteStatus;
      setChanged({status, at: ++changes.current});
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || (isOn ? t('Failed to enable Remote Control.') : t('Failed to disable Remote Control.'))});
    }
    setChanging(false);
  };
  return (
    <div className="settings-row settings-row--column settings-remote">
      <div className="settings-remote__top">
        <div className="settings-row__label">
          <span className="settings-row__title" data-settings-field={ROWS.remote.title}>
            {ROWS.remote.title}
          </span>
          <span className="settings-row__description">{ROWS.remote.description}</span>
          <HelpLink onPress={() => setExplaining(true)}>{t('How does Remote Control work?')}</HelpLink>
        </div>
        {isSignedIn === false ? (
          <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => env.open('aux-setup.html#/auth/sign-in')}>
            {t('Sign in')}
          </button>
        ) : null}
        <span title={control.tooltip}>
          <Switch label={ROWS.remote.title} isOn={control.isOn} isDisabled={control.isDisabled} onChange={isOn => void turn(isOn)} />
        </span>
      </div>
      {box ? (
        <div className="settings-remote__box">
          <div className="settings-remote__text">
            {(!deviceReadFailed || devices !== undefined) && <p role="status">{box.line}</p>}
            {box.command ? <code className="settings-remote__command">{box.command}</code> : null}
            {box.error ? <p className="settings-remote__error">{box.error}</p> : null}
            {deviceReadFailed && <p role="alert" className="settings-remote__error">{t('Could not load paired phones')}</p>}
          </div>
          {deviceReadFailed && (
            <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={isReadingDevices} aria-busy={isReadingDevices} onClick={() => void refreshDevices()}>
              {t('Retry')}
            </button>
          )}
          {box.command ? (
            <button type="button" className="kit-button kit-button--ghost kit-button--icon" aria-label={t('Copy')} onClick={() => void env.copy(box.command!).then(() => env.toaster.show({kind: 'success', title: t('Command copied.')}))}>
              <Copy size={16} strokeWidth={1.75} aria-hidden />
            </button>
          ) : null}
        </div>
      ) : null}
      {canPair && remote?.direct ? <DirectPairing env={env} direct={remote.direct} devices={devices ?? []} refreshDevices={refreshDevices} onDeviceRemoved={removeDevice} /> : null}
      <Dialog title={t('Run Aux tasks from another computer')} isOpen={isExplaining} onClose={() => setExplaining(false)} width={512} footer={<button type="button" className="kit-button kit-button--secondary" onClick={() => setExplaining(false)}>{t('Done')}</button>}>
        <ol className="settings-steps">
          <li>{t('Turn on “Allow remote sessions on this machine” here.')}</li>
          <li>{withCode(t('On the other Mac or Linux computer, install the portable Aux CLI with `curl -fsSL https://withaux.com/cli/install.sh | sh`.'))}</li>
          <li>{withCode(t('Run `aux login --email you@example.com` with the same Aux account. Under Sign-in requests, here or in Settings › Account on this Mac, choose Confirm and enter the code it shows. Approving it signs that computer in and pairs it with this Mac, on the same network or from anywhere through Aux’s relay.'))}</li>
          <li>{withCode(t('Find this Mac with `aux host list`. Run `aux exec --host "My Mac" "Your task"` using your Mac’s name or ID and the task you want to run.'))}</li>
        </ol>
        <p className="settings-steps__note">{t('Paired devices connect over your private network or through Aux’s relay. Messages are encrypted between your devices, and the relay cannot read them.')}</p>
      </Dialog>
    </div>
  );
}

type DeveloperSettings = {success?: boolean; error?: string; developerMode: boolean; canChange: boolean; managed: boolean};

/** Developer mode and Extensions, moved from General so extension tooling sits with developer tools. */
function ExtensionsSection({env}: {env: Env}) {
  const prefs = has(env.prefs, 'getDeveloperSettings', 'setDeveloperMode') ? env.prefs : undefined;
  const [settings, setSettings] = useState<DeveloperSettings>();
  const [isSaving, setSaving] = useState(false);
  const failed = (error: unknown) => env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not update Developer mode.')});
  useEffect(() => void (prefs ? call<DeveloperSettings>(prefs, 'getDeveloperSettings').then(setSettings, failed) : undefined), [prefs]);
  const change = async (enabled: boolean) => {
    setSaving(true);
    // The reply is the new state, which replaces the cached one.
    await call<DeveloperSettings>(prefs!, 'setDeveloperMode', {enabled}).then(reply => (reply.success === false ? failed(reply.error) : setSettings(reply)), failed);
    setSaving(false);
  };
  return (
    <Section title={t('Extensions')}>
      <Group>
        <Row title={ROWS.developerMode.title} description={settings?.managed ? t('Managed by your administrator') : ROWS.developerMode.description}>
          <Switch label={ROWS.developerMode.title} isOn={settings?.developerMode ?? false} isDisabled={!settings?.canChange || isSaving} onChange={enabled => void change(enabled)} />
        </Row>
        <Row {...ROWS.extensions}>
          <button type="button" className="kit-button kit-button--outline" disabled={!prefs || !has(env.prefs, 'openExtensionManager')} onClick={() => void call<{success?: boolean; error?: string}>(env.prefs!, 'openExtensionManager', {}).then(reply => (reply?.success === false ? failed(reply.error) : undefined), failed)}>
            {t('Manage extensions')}
          </button>
        </Row>
      </Group>
    </Section>
  );
}

/** Agent runtime toolchain (Node.js, Python, fast file search), moved from Agent so developer tooling lives together. */
function AgentRuntime({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const accountOf = async () => ({accountId: (await daemon.binding()).accountId});
  const [status, setStatus] = useState<RuntimeStatus>();
  const [started, setStarted] = useState<'Install' | 'Update' | 'Reinstall'>();
  const [job, askJob] = usePolled<RuntimeJob | undefined>(async () => (await daemon.query('agentRuntime.job', await accountOf()).catch(() => undefined)) as RuntimeJob | undefined, answer => (answer?.state === 'running' ? RUNTIME_POLL_MS : 60_000));
  useEffect(() => void accountOf().then(input => daemon.query('agentRuntime.status', input)).then(found => setStatus(found as RuntimeStatus), () => {}), []);
  useEffect(() => {
    if (!started || !job || job.state === 'running' || job.state === 'idle') return;
    if (job.state === 'succeeded') {
      if (job.status) setStatus(job.status);
      toaster.show({kind: 'success', title: started === 'Install' ? t('Agent runtime installed.') : t('Agent runtime reinstalled.')});
    } else toaster.show({kind: 'error', title: t('Could not install the agent runtime.'), ...(job.error ? {description: job.error} : {})});
    setStarted(undefined);
  }, [job?.state]);
  const row = runtimeRow(status, job);
  const install = (action: 'Install' | 'Update' | 'Reinstall') => void daemon.mutate('agentRuntime.install', {force: action !== 'Install'}).then(() => (setStarted(action), askJob()), () => toaster.show({kind: 'error', title: t('Could not install the agent runtime.')}));
  return (
    <Section title={t('Agent runtime')}>
      <Group>
        {row.kind === 'failed' ? (
          <Row title={t('Agent runtime couldn’t be set up')} description={row.error}>
            <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => install('Install')}>
              {t('Try again')}
            </button>
          </Row>
        ) : row.kind === 'unused' ? (
          <Row title={t('Not in use')} description={t('Used for shell tasks, which arrive with a local agent CLI.')} />
        ) : (
          <Row title={t('Current version')} description={t('{1} · Node.js, Python, fast file search and other tools.', row.line)}>
            {row.percent !== undefined ? (
              <progress className="settings-progress" aria-label={t('Installing the agent runtime')} value={row.percent} max={100} />
            ) : (
              <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => install(row.action)}>
                {INSTALL_WORDS[row.action]}
              </button>
            )}
          </Row>
        )}
      </Group>
    </Section>
  );
}

export function Developers({env}: {env: Env}) {
  const wrap = useCodeWrap();
  const checked = useLoaded(async () => (await env.daemon.query('developers.checkCliInstallation')) as Cli, [env]);
  const [installed, setInstalled] = useState<Cli>();
  const cli = installed ?? checked.value;
  const [isMcpOpen, setMcpOpen] = useState(false);
  const [isRemoteOn, setRemoteOn] = useState(false);
  return (
    <Page title={t('Developers')}>
      <Section title={t('Aux CLI')} hidesHeading>
        <CliTile env={env} cli={cli} failure={cli ? undefined : checked.failure} onRetry={checked.retry} onCli={setInstalled} />
      </Section>
      <ChatMessages />
      <Section title={t('Aux for other agents')}>
        <Group>
          <Skills env={env} cli={cli} />
          <AuxMcp env={env} onCli={setInstalled} onHelp={() => setMcpOpen(true)} />
          <CliMcpSyncSection env={env} asLink />
          <CustomToolsSection env={env} asLink />
        </Group>
      </Section>
      <CliPoolSection env={env} />
      <ContinueInAux env={env} />
      <Section title={t('Remote Control')}>
        <Group>
          <RemoteControl env={env} onRemoteOnChange={setRemoteOn} />
          <RemoteRouteControls env={env} isRemoteOn={isRemoteOn} />
        </Group>
      </Section>
      <PendingSignIns env={env} />
      <AgentRuntime env={env} />
      <ExtensionsSection env={env} />
      <Section title={t('Code display')}>
        <Group>
          <Row {...ROWS.codeWrap}>
            <Switch label={ROWS.codeWrap.title} isOn={wrap} onChange={setCodeWrap} />
          </Row>
        </Group>
      </Section>
      <TerminalLook />
      <GitAndWorkflow env={env} />
      <UserHooksSection env={env} />
      <Section title={t('Diagnostics')}>
        <Group>
          <PressableRow
            title={ROWS.diagnostics.title}
            description={ROWS.diagnostics.description}
            leading={<Activity size={16} strokeWidth={1.75} aria-hidden />}
            trailing={<ChevronRight size={16} strokeWidth={1.75} aria-hidden />}
            onPress={() => env.navigate('developers/diagnostics')}
          />
        </Group>
      </Section>
      <Section title={t('FAQs')}>
        <div className="settings-faqs">
          {FAQS.map(faq => (
            <details key={faq.question}>
              <summary>
                {faq.question}
                <ChevronDown className="settings-faqs__chevron" size={16} strokeWidth={1.75} aria-hidden />
              </summary>
              <div>{faq.answer.map((block, index) => (typeof block === 'string' ? <p key={index}>{withCode(block)}</p> : <ul key={index}>{block.map(line => <li key={line}>{withCode(line)}</li>)}</ul>))}</div>
            </details>
          ))}
        </div>
      </Section>
      <Dialog title={t('Set up Aux MCP server')} isOpen={isMcpOpen} onClose={() => setMcpOpen(false)} width={512} footer={<button type="button" className="kit-button kit-button--secondary" onClick={() => setMcpOpen(false)}>{t('Done')}</button>}>
        <p>{withCode(t('Add Aux to your agent’s `mcp.json`:'))}</p>
        <CodeBlock env={env} code={mcpConfig(cli)} filename="mcp.json" />
      </Dialog>
    </Page>
  );
}
