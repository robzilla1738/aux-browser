// The preview exercises the chat frame and composer with synthetic conversations and a local daemon stand-in.
import '../../tokens/tokens.css';
import '../../kit/kit.css';
import '../view/chat.css';
import '../composer/view/composer.css';
import {createDraftStore} from '../composer/draft-store.ts';
import '../frame/frame.css';
import '../../minipopup/popup.css';
import './preview.css';
import {useEffect, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {loadRichEditor, RichEditorContext} from '../composer/rich/RichField.tsx';
import type {MenuItem} from '../composer/menus.ts';
import {chatItems} from '../composer/references.ts';
import {MiniPopup} from '../../minipopup/Popup.tsx';
import {ChatFrame} from '../frame/ChatFrame.tsx';
import {ChatQoLContext} from '../composer/qol-context.ts';
import type {Frame, Message} from '../messages.ts';
import {standInChat, type StandIn} from '../session/stand-in.ts';
import type {Session} from '../session/store.ts';
import {assistant, framesOf, messageEvents, runFrames, text} from '../testing.ts';
import {CARDS, CITED, EVERY_ROW, RESEARCH, FAILED, FILES, LONG, PICTURES, QUESTION_ANSWERED, QUESTION_OPEN, SIGNED_OUT, STOPPED, SUBAGENTS_DONE, SUBAGENTS_RUNNING, subagentPreviews} from './stand-ins.ts';
import {AGENT_TABS, STATES} from './states.ts';
import {CLAUDE_CODE, CODEX, MUSE_FAILURES, cliFrames} from './coding-chats.ts';
import {AgentTabView} from '../agent-tabs/AgentTabView.tsx';
import {AgentTitle, type AgentCalls} from '../agent/AgentSheet.tsx';
import {PanelStarting} from '../page/PanelStarting.tsx';
import type {Routine} from '../../settings/pages/routines.ts';
import {FolderMenu, RunningServers, type WorkspaceEnv} from '../../app/ChatFolder.tsx';
import {applyPreviewDirection} from '../../strings/dir.ts';

applyPreviewDirection();
import {previewLauncher} from './launcher.ts';
import type {Daemon} from '../../platform/daemon.ts';
import {codeStandIn} from '../code/stand-in.ts';
import {PanelChanges} from '../code/PanelChanges.tsx';

type Suspension = NonNullable<Session['suspension']>;
type Chat = {name: string; messages: Message[]; frames?: Frame[]; suspension?: Suspension};

const CHATS: Chat[] = [
  {name: 'every kind of row (stand-in)', messages: EVERY_ROW, suspension: {toolCallId: 'c6', kind: 'approval'}},
  {name: 'a failed run (stand-in)', messages: FAILED},
  {name: 'cited passages (stand-in)', messages: CITED},
  {name: 'a research run with a long cited answer (stand-in)', messages: RESEARCH},
  {name: 'a failed sign-in (stand-in)', messages: SIGNED_OUT},
  {name: 'a stopped run (stand-in)', messages: STOPPED},
  {name: '/feedback, a question answered (stand-in)', messages: QUESTION_ANSWERED},
  {name: '/feedback, a question open (stand-in)', messages: QUESTION_OPEN, suspension: {toolCallId: 'q1', kind: 'ask-user-question', request: {questions: [{header: 'Which logo?', question: 'Which logo don’t you like, and what would you want changed?', options: [{label: 'The Aux app logo', description: 'The icon in the Dock and the sidebar'}, {label: 'A logo in a project', description: 'Tell me which file, and I’ll take a look'}, {label: 'Just send it as is'}]}]}}},
  {name: 'long chat, 500 turns (stand-in)', messages: LONG},
  {name: 'no messages yet', messages: []},
  {name: 'a reply with pictures (stand-in)', messages: PICTURES},
  {name: 'sub-agents at work (stand-in)', messages: SUBAGENTS_RUNNING},
  {name: 'sub-agents done, then more steps (stand-in)', messages: SUBAGENTS_DONE},
  {name: 'coding through Claude Code (stand-in)', messages: CLAUDE_CODE, frames: cliFrames('preview-claude', CLAUDE_CODE)},
  {name: 'coding through Codex (stand-in)', messages: CODEX, frames: cliFrames('preview-codex', CODEX)},
  {name: 'Muse Code’s tools failing, started from the phone (stand-in)', messages: MUSE_FAILURES, frames: cliFrames('preview-muse', MUSE_FAILURES)},
  // A long answer replayed from the stream, so a reply can be watched (and captured) mid-stream.
  {name: 'a research run with a long cited answer, streamed (stand-in)', messages: RESEARCH, frames: runFrames('preview-research', RESEARCH)},
  // Finished turns as a page without their tool output brings them (sessions.transcriptPage withoutToolOutput), before an
  // opened step's output arrives: its place held.
  {name: 'long chat, 500 turns, output still being read (stand-in)', messages: LONG.map((message, at) => message.role === 'toolResult' && at < LONG.length - 3
    ? {...message, content: message.content.filter(block => block.type !== 'text'), outputOmitted: true} : message)},
  {name: 'forecast and trend cards (stand-in)', messages: CARDS},
];

const MENTIONABLE: MenuItem[] = [
  {id: 'tab-1', name: 'Train times: Lisbon to Porto', group: 'Tabs', detail: 'cp.pt'},
  {id: 'tab-2', name: 'Harbour restaurants', group: 'Tabs', detail: 'maps.example.com'},
  ...chatItems([{id: 'chat-1', title: 'Trip plan'}, {id: 'chat-2', title: 'Porto restaurants'}]),
];
const FRAME_MS = 120;
const drafts = createDraftStore({session: sessionStorage, local: localStorage}, {later: (run, ms) => setTimeout(run, ms), cancel: handle => clearTimeout(handle as number)});
// The panel's agent title and tab card over made-up answers.
const ROUTINES: Routine[] = [
  {id: 'r1', name: 'Morning brief', environment: 'device', status: 'active', rrule: 'FREQ=DAILY;BYHOUR=8;BYMINUTE=0'},
  {id: 'r2', name: 'Check the build and tell me if it failed', environment: 'device', status: 'paused', rrule: 'FREQ=HOURLY;INTERVAL=2'},
];
const AGENT_CALLS: AgentCalls = {readInstructions: async () => '# Agent Rules\n\nShow prices in euros.\n', writeInstructions: async () => {},
  setDefault: async () => {}, routines: async () => (new URLSearchParams(location.search).has('noroutines') ? [] : ROUTINES), setRoutineStatus: async () => {},
  startRoutineChat: async () => window.alert('Would open a new routine chat'),
  openSettings: path => window.alert(`Would open Settings: ${path}`)};
const SUBAGENTS = {previews: async (ids: readonly string[]) => subagentPreviews(ids), liveToolCalls: async () => [{type: 'toolCall', id: 'w1', name: 'websearch', arguments: {query: 'sub-agent best practices'}}], open: (id: string) => window.alert(`Would open sub-agent ${id}`)};

const WORKSPACE: WorkspaceEnv = {daemon: {query: async () => null, mutate: async () => null, binding: async () => ({accountId: 4})} as unknown as Daemon, account: async () => 4, bridge: undefined,
  fail: message => window.alert(message), openPage: address => window.alert(`Would open ${address}`)};
const FOLDER = {path: '/Users/someone/Aux/Chats/make-a-simple-next-js-website', shown: '~/Aux/Chats/make-a-simple-next-js-website', exists: true, shared: false};
const folderOf = (sessionId: string) => <FolderMenu env={WORKSPACE} sessionId={sessionId} title="Make a simple Next.js website" folder={FOLDER} look="icon" isBusy={false} onMoved={() => {}} />;
const serversOf = (sessionId: string) => <RunningServers env={WORKSPACE} sessionId={sessionId} servers={[{id: 'd1', command: 'npm run dev', ports: [3000]}]} onStopped={() => {}} />;
// The coding chat's changes over the composer, as the agent panel shows them (code/PanelChanges.tsx).
const code = codeStandIn();
const CODE_DAEMON = {query: async (path: string, input: Record<string, unknown>) => code(path.slice('code.'.length), input), mutate: async (path: string, input: Record<string, unknown>) => code(path.slice('code.'.length), input)} as unknown as Daemon;
const changesOf = (sessionId: string) => <PanelChanges daemon={CODE_DAEMON} accountId={4} sessionId={sessionId} isBusy={false} subscribe={() => () => {}} onOpen={action => window.alert(`Would open the full page at ${action}`)} />;

function Preview() {
  // The address chooses where the preview starts, so the index of pages can link to each state.
  const asked = new URLSearchParams(location.search);
  const [chatIndex, setChatIndex] = useState(() => Math.min(Number(asked.get('chat')) || 0, CHATS.length - 1));
  const [stateIndex, setStateIndex] = useState(() => Math.min(Number(asked.get('composer')) || 0, STATES.length - 1));
  const [frame, setFrame] = useState<'panel' | 'page' | 'popup' | 'starting'>(asked.get('frame') === 'page' ? 'page' : asked.get('frame') === 'popup' ? 'popup' : asked.get('frame') === 'starting' ? 'starting' : 'panel');
  const [popupSize, setPopupSize] = useState({width: 440, height: 92});
  // ?frame=popup&launcher opens Mini as the shortcut does, on its launcher.
  const [hasLauncher] = useState(() => asked.has('launcher'));
  const [replays, setReplays] = useState(0);
  const [standIn, setStandIn] = useState<StandIn>();
  const chat = CHATS[chatIndex]!;
  const state = STATES[stateIndex]!;
  const isReplaying = replays > 0;

  useEffect(() => {
    let isCurrent = true;
    const timers: ReturnType<typeof setTimeout>[] = [];
    let runs = 0;
    let opened: StandIn | undefined;
    const session = state.session === null ? null : {title: chat.name, ...(chat.suspension && !isReplaying ? {status: 'suspended' as const, suspension: chat.suspension} : {}), ...state.session};
    void standInChat({
      drafts,
      session,
      messages: isReplaying ? [] : chat.messages,
      ...(state.replies ? {replies: state.replies} : {}),
      // A sent message is answered, slowly, so sending, Stop and the queue can be tried by hand.
      onSent(command) {
        if (command.type !== 'prompt' && command.type !== 'steer') return;
        const now = Date.now();
        // As the daemon keeps them: the attachments entry's attachments on the message itself.
        const entries = Array.isArray(command.message) ? command.message : [command.message];
        const attachments = entries.find(entry => entry.role === 'user-message-metadata')?.attachments;
        const sent = entries.filter(entry => entry.role === 'user').map(entry => (attachments ? {...entry, attachments} : entry));
        const reply = assistant(now + 1, [text('This is the preview’s stand-in answering. Nothing was sent anywhere. Press Stop to see the button wait for the run to end.')]);
        const frames = framesOf(`preview-${++runs}`, [{type: 'agent_start'}, ...sent.map(message => ({type: 'message_end' as const, message})), ...messageEvents(reply), {type: 'agent_end'}]);
        frames.forEach((next, index) => timers.push(setTimeout(() => opened?.frames([next]), (index + 1) * FRAME_MS)));
      },
    }).then(async made => {
      if (!isCurrent) return;
      opened = made;
      await state.arrange?.(made);
      setStandIn(made);
      if (isReplaying) (chat.frames ?? []).forEach((next, index) => timers.push(setTimeout(() => made.frames([next]), (index + 1) * FRAME_MS)));
    });
    return () => {
      isCurrent = false;
      timers.forEach(clearTimeout);
    };
  }, [chat, state, replays, isReplaying]);

  const set = (name: 'auxScheme' | 'auxStyle', value: string) => (value ? (document.documentElement.dataset[name] = value) : delete document.documentElement.dataset[name]);
  const pick = (choose: (index: number) => void) => (event: {target: {value: string}}) => (choose(Number(event.target.value)), setReplays(0));

  return (
    <div className="preview">
      <header className="preview__bar">
        <select aria-label="Chat" value={chatIndex} onChange={pick(setChatIndex)}>
          {CHATS.map((option, index) => (
            <option key={option.name} value={index}>
              {option.name}
            </option>
          ))}
        </select>
        <select aria-label="Composer state" value={stateIndex} onChange={pick(setStateIndex)}>
          {STATES.map((option, index) => (
            <option key={option.name} value={index}>
              Composer: {option.name}
            </option>
          ))}
        </select>
        <select aria-label="Frame" value={frame} onChange={event => setFrame(event.target.value as 'panel' | 'page' | 'popup' | 'starting')}>
          <option value="panel">Panel</option>
          <option value="starting">Panel while Aux starts</option>
          <option value="page">Full page</option>
          <option value="popup">Mini popup</option>
        </select>
        <button type="button" disabled={!chat.frames?.length} onClick={() => setReplays(replays + 1)}>
          Replay from the stream
        </button>
        <button type="button" disabled={!isReplaying} onClick={() => setReplays(0)}>
          Show stored
        </button>
        <select aria-label="Scheme" defaultValue="" onChange={event => set('auxScheme', event.target.value)}>
          <option value="">System</option>
          <option value="light">Light</option>
          <option value="dark">Dark</option>
        </select>
        <select aria-label="Window style" defaultValue="" onChange={event => set('auxStyle', event.target.value)}>
          <option value="">Standard</option>
          <option value="standard-capsule">Standard + Capsule</option>
          <option value="glass-capsule">Glass + Capsule</option>
        </select>
      </header>
      <div className="preview__stage" data-frame={frame}>
        {frame === 'starting' ? (
          <div className="chat-frame" data-frame="panel">
            <PanelStarting onSave={async () => true} />
          </div>
        ) : !standIn ? null : frame === 'popup' ? (
          // The stage stands in for the popup's window: 440 wide, and as high as the page last asked for.
          <div className="preview__popup" style={popupSize}>
            <MiniPopup key={`${chatIndex}/${stateIndex}/${replays}`} chat={standIn.chat} placeholder="Ask Aux" mentionable={MENTIONABLE} host={{setSize: (width, height) => setPopupSize(size => (size.width === width && size.height === height ? size : {width, height})), hide() {}, newSession: () => setStateIndex(1), openInBrowser() {}, models: {href: '#settings/models', open: () => window.alert('Would open Settings: models')}, ...(hasLauncher ? {launcher: previewLauncher} : {})}} />
          </div>
        ) : (
          // A state with `qol` gives the page's services the stand-in daemon, as the side panel and the app do.
          <ChatQoLContext value={state.qol ? {daemon: standIn.daemon} : {}}>
            <ChatFrame key={`${chatIndex}/${stateIndex}/${replays}`} chat={standIn.chat} frame={frame} mentionable={MENTIONABLE} host={{...state.host, newChat: () => setStateIndex(1), files: FILES, openFullView: () => setFrame('page'), close() {}, openChat: chatId => window.alert(`Would open chat ${chatId}`), openSettings: path => window.alert(`Would open Settings: ${path}`), subagents: SUBAGENTS, headerStart: <AgentTitle chat={standIn.chat} calls={AGENT_CALLS} />, ...(CHATS[chatIndex]!.name.startsWith('coding') ? {headerAside: folderOf('preview'), composerTop: <>{changesOf('preview')}{serversOf('preview')}</>} : {}), tabView: <AgentTabView chat={standIn.chat} entries={state.name.startsWith('the agent at work') ? AGENT_TABS : []} tabs={undefined} />}} />
          </ChatQoLContext>
        )}
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <RichEditorContext value={loadRichEditor}>
    <Preview />
  </RichEditorContext>,
);
