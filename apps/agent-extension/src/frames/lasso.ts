import type {Lasso, Shortcut} from '../settings/pages/lasso.ts';
import {icon, ICONS, make, SHORTCUT_ICONS, type Fields, type Link} from './frame.ts';
import {canRun, codeRoom, instructionFor, isDisabled, linkFor, request, settingsAddress, shortcutsFor, shownText, usesCode, type Code, type Message, type Selection} from './lasso-rules.ts';
import {text} from './strings.ts';

type Port = {postMessage(message: object): void; disconnect(): void; onMessage: {addListener(listener: (message: {type: string; chunk?: string; error?: string}) => void): void}; onDisconnect: {addListener(listener: () => void): void}};
export type LassoDeps = {
  /** chrome.runtime.connect({name: 'lasso:transform'}), and the runtime's last error after a disconnect. */
  connect(): Port;
  lastError(): string | undefined;
  /** The account's Lasso settings: the cached ones at once if there are any, then the worker's. */
  cachedSettings(accountId: unknown): Promise<Lasso | undefined>;
  loadSettings(): Promise<Lasso | undefined>;
  copy(text: string): Promise<void>;
  openTop(address: string): void;
  /** Draws an answer as Markdown into an element. */
  renderAnswer(element: HTMLElement, markdown: string, isStreaming?: boolean): void | Promise<void>;
  /** Releases an answer's React root when its row is cleared or the popup closes. */
  unmountAnswer?(element: HTMLElement): void;
};

/** How long a copy shortcut's row says "Copied" before the popup goes on (closes, or shows the row again). */
const COPIED_MS = 1100;

export function lassoPopup(root: HTMLElement, link: Link, parameters: Fields, deps: LassoDeps) {
  let selection: Selection | undefined;
  let settings: Lasso | undefined;
  let messages: Message[] = [];
  let answer = '';
  let error = '';
  let isStreaming = false;
  let isCopying = false;
  /** The copy shortcut being run, and the one that has just copied, which says so in its row for a moment. */
  let copying: string | undefined;
  let copied: string | undefined;
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  /** The link shortcut whose address waits on the page's code: its row stays lit and takes no second press meanwhile. */
  let opening: string | undefined;
  let isApplying = false;
  let policy: string | undefined;
  let port: Port | undefined;
  let transcript: HTMLElement | undefined;
  let transcriptMessages = 0;
  let streamingAnswer: HTMLElement | undefined;
  let transcriptError: HTMLElement | undefined;
  const answerElements = new Set<HTMLElement>();
  let renderedStreamingAnswer = '';
  /** Code reads the page has yet to answer, by their id. */
  const reads = new Map<number, (reply: Fields) => void>();
  let lastRead = 0;

  const settingsLink = make('a', 'frame-button frame-button--icon', {href: settingsAddress(parameters.accountId), target: '_top', 'aria-label': text('lassoSettings')}, icon(ICONS.sliders, 16));
  const close = make('button', 'frame-button frame-button--icon', {type: 'button', 'aria-label': text('close')}, icon(ICONS.circleX, 16));
  const body = make('div', 'frame-lasso__body');
  const input = make('input', 'frame-lasso__input', {type: 'text', 'aria-label': text('instruction')});
  const apply = make('button', 'frame-button frame-button--secondary frame-lasso__apply', {type: 'button'}, text('apply'));
  const send = make('button', 'frame-button frame-button--primary frame-button--round', {type: 'button', 'aria-label': text('send')}, icon(ICONS.up, 16));
  const toast = make('p', 'frame-toast', {role: 'alert', hidden: ''});
  const said = make('p', 'frame-said', {role: 'status'});
  const card = make('div', 'frame-glass frame-lasso frame-enter', {}, make('header', 'frame-lasso__header', {}, settingsLink, close), body, make('form', 'frame-lasso__field', {}, input, apply, send), toast, said);
  const measure = make('div', 'frame-pad frame-pad--lasso', {}, card);
  root.append(measure);

  const state = () => ({selection, isStreaming, isCopying});
  const setPolicy = (next: 'popup-focused' | 'preserve-selection') => {
    if (next === policy) return;
    policy = next;
    link.send('SELECTION_POPUP_FOCUS_POLICY', {focusPolicy: next});
  };
  const fail = (message: string) => ((toast.textContent = message), void (toast.hidden = false));
  const showCopied = (id: string, after: () => void) => {
    isCopying = false;
    copying = undefined;
    copied = id;
    said.textContent = text('copied');
    clearTimeout(copiedTimer);
    draw();
    copiedTimer = setTimeout(() => ((copied = undefined), (said.textContent = ''), after(), draw()), COPIED_MS);
  };

  function stop() {
    const active = port;
    port = undefined;
    isStreaming = false;
    answer = '';
    active?.postMessage({type: 'lasso:transform:abort'});
    active?.disconnect();
  }
  function unmountAllAnswers() {
    for (const element of answerElements) deps.unmountAnswer?.(element);
    answerElements.clear();
  }
  function clearTranscript() {
    unmountAllAnswers();
    transcript = undefined;
    transcriptMessages = 0;
    streamingAnswer = undefined;
    transcriptError = undefined;
    renderedStreamingAnswer = '';
  }
  function reset() {
    clearTimeout(copiedTimer);
    input.value = '';
    isApplying = isCopying = false;
    copying = undefined;
    copied = undefined;
    opening = undefined;
    toast.hidden = true;
    said.textContent = '';
    stop();
    clearTranscript();
    messages = [];
    error = '';
  }

  /** The region's code, which the page builds when it is asked (content/selection.ts): with a `room`, as much markup as
   * fits a link, cut at an element's edge with the note there; else the agent's record. Reads left when another
   * selection comes end with {}. */
  const readCode = (ask: {room?: number; note?: string} = {}) =>
    new Promise<Fields>(resolve => {
      reads.set(++lastRead, resolve);
      link.send('SELECTION_POPUP_CODE_READ', {id: lastRead, ...ask});
    });
  const dropReads = () => {
    for (const resolve of reads.values()) resolve({});
    reads.clear();
  };

  /** Opens a link whose `{code}` the page fills: as much as the address has room for. */
  function openWithCode(id: string, href: string) {
    const asked = selection!;
    toast.hidden = true;
    opening = id;
    draw();
    void readCode({room: codeRoom(href, asked), note: text('codeCutForLink')}).then(reply => {
      if (opening !== id || selection?.requestKey !== asked.requestKey) return;
      opening = undefined;
      const address = typeof reply.markup === 'string' ? linkFor(href, asked, reply.markup) : undefined;
      if (!address) return (fail(text('actionFailed')), draw());
      deps.openTop(address);
      link.send('SELECTION_POPUP_CLOSE');
    });
  }

  /** Runs an instruction; `display` is what the chat shows in its place (a shortcut's name). */
  function run(instruction: string, display?: string) {
    if (!canRun(instruction, state())) return;
    stop();
    messages.push({role: 'user', content: instruction, ...(display === undefined ? {} : {display})});
    error = '';
    isStreaming = true;
    const mine = (port = deps.connect());
    mine.onMessage.addListener(message => {
      if (mine !== port) return;
      if (message.type === 'lasso:transform:chunk') answer += message.chunk ?? '';
      else if (message.type === 'lasso:transform:replace') answer = message.chunk ?? '';
      else if (message.type === 'lasso:transform:complete' || message.type === 'lasso:transform:error') {
        if (message.type === 'lasso:transform:complete' && answer.trim()) messages.push({role: 'assistant', content: answer});
        else error = message.error || text('lassoFailed');
        answer = '';
        port = undefined;
        isStreaming = false;
        mine.disconnect();
      }
      draw();
    });
    mine.onDisconnect.addListener(() => {
      if (mine !== port) return;
      answer = '';
      error = deps.lastError() || text('lassoDisconnected');
      port = undefined;
      isStreaming = false;
      draw();
    });
    // A region's code is read from the page first, once per selection: the agent is told about it in every prompt.
    const asked = selection!;
    const start = () => (mine === port ? mine.postMessage({type: 'lasso:transform:start', request: request(asked, messages)}) : undefined);
    if (asked.selectionKind === 'region' && asked.hasCode && !asked.code) void readCode().then(reply => ((asked.code = reply.code as Code | undefined), start()));
    else start();
    const wasMain = messages.length === 1;
    draw();
    // Entering the chat while the popup holds focus puts it in the field.
    if (wasMain && policy === 'popup-focused') input.focus();
  }

  function use(shortcut: Shortcut) {
    const action = shortcut.action;
    if (action.type === 'prompt') return run(action.prompt, shortcut.name);
    if (action.type !== 'copy') return;
    toast.hidden = true;
    isCopying = true;
    copying = shortcut.id;
    if (selection!.selectionKind === 'region') {
      draw();
      return link.send('SELECTION_POPUP_COPY_CODE');
    }
    // The selection's text is copied, then the popup closes once the row has said so.
    const key = selection!.requestKey;
    deps.copy(selection!.text).then(
      () => selection?.requestKey === key && showCopied(shortcut.id, () => link.send('SELECTION_POPUP_CLOSE')),
      () => {
        if (selection?.requestKey !== key) return;
        isCopying = false;
        copying = undefined;
        fail(text('copyTextFailed'));
        draw();
      },
    );
  }

  // Only a completed reply to the latest instruction can replace the selection. A failed
  // follow-up leaves the earlier exchange visible, but never silently applies its answer.
  const replacement = () => {
    const latest = messages.at(-1);
    return selection?.canApply && !isStreaming && !isApplying && !error && latest?.role === 'assistant' ? latest.content.trim() : '';
  };
  const updateControls = () => {
    const isChat = messages.length > 0;
    apply.hidden = !(isChat && selection?.canApply);
    apply.disabled = !replacement();
    apply.toggleAttribute('data-busy', isApplying);
    send.disabled = !canRun(input.value, state());
    send.toggleAttribute('data-busy', isStreaming);
  };
  const scrollTranscriptToBottom = () => {
    if (!transcript) return;
    transcript.scrollTop = transcript.scrollHeight;
  };

  function draw() {
    const isChat = messages.length > 0;
    card.dataset.mode = isChat ? 'chat' : 'main';
    input.placeholder = isChat ? text('askFollowUp') : text('whatToDo');
    if (isChat) {
      let transcriptChanged = false;
      let pendingRender: void | Promise<void> = undefined;
      if (!transcript || transcriptMessages > messages.length) {
        unmountAllAnswers();
        transcript = make('div', 'frame-lasso__transcript');
        transcriptMessages = 0;
        streamingAnswer = undefined;
        transcriptError = undefined;
        renderedStreamingAnswer = '';
        body.replaceChildren(transcript);
        transcriptChanged = true;
      } else if (transcript.parentElement !== body) body.replaceChildren(transcript);
      // The transcript is append-only until a reset or another selection. Keep each assistant row's element (and its
      // Markdown root) and update only the row being streamed rather than rebuilding the whole conversation per token.
      while (transcriptMessages < messages.length) {
        const message = messages[transcriptMessages++]!;
        transcriptChanged = true;
        if (message.role === 'user') transcript.append(make('p', 'frame-lasso__said', {}, shownText(message)));
        else {
          const element = streamingAnswer ?? make('div', 'frame-lasso__answer');
          streamingAnswer = undefined;
          renderedStreamingAnswer = '';
          answerElements.add(element);
          transcript.append(element);
          pendingRender = deps.renderAnswer(element, message.content, false);
        }
      }
      if (answer) {
        if (!streamingAnswer) {
          streamingAnswer = make('div', 'frame-lasso__answer');
          answerElements.add(streamingAnswer);
          transcript.append(streamingAnswer);
          transcriptChanged = true;
        }
        if (answer !== renderedStreamingAnswer) {
          renderedStreamingAnswer = answer;
          transcriptChanged = true;
          pendingRender = deps.renderAnswer(streamingAnswer, answer, true);
        }
      } else if (streamingAnswer) {
        deps.unmountAnswer?.(streamingAnswer);
        answerElements.delete(streamingAnswer);
        streamingAnswer.remove();
        streamingAnswer = undefined;
        renderedStreamingAnswer = '';
        transcriptChanged = true;
      }
      if (error) {
        if (!transcriptError) {
          transcriptError = make('p', 'frame-lasso__error', {role: 'alert'});
          transcript.append(transcriptError);
          transcriptChanged = true;
        }
        if (transcriptError.textContent !== error) {
          transcriptError.textContent = error;
          transcriptChanged = true;
        }
      } else if (transcriptError) {
        transcriptError.remove();
        transcriptError = undefined;
      }
      // To the end, without animation, only when transcript content actually changed, and again once async Markdown renders.
      if (transcriptChanged) {
        scrollTranscriptToBottom();
        if (pendingRender) void pendingRender.then(() => requestAnimationFrame(scrollTranscriptToBottom), () => {});
      }
    } else if (!selection || (parameters.accountId === undefined && !settings)) {
      body.replaceChildren(make('span', 'frame-spinner', {role: 'status', 'aria-label': text('loading')}));
    } else {
      body.replaceChildren(
        make(
          'div',
          'frame-lasso__shortcuts',
          {},
          ...shortcutsFor(settings, selection.selectionKind).map(shortcut => {
            const off = isDisabled(shortcut, state());
            const mark = icon(SHORTCUT_ICONS[shortcut.icon] ?? SHORTCUT_ICONS.sparkles!, 20);
            mark.classList.add('frame-lasso__mark');
            if (shortcut.color) mark.dataset.projectColor = shortcut.color;
            if (shortcut.action.type === 'open-url' && usesCode(shortcut.action.href)) {
              // Its address is made when it is used: the code is built then.
              const button = make('button', 'frame-lasso__shortcut', {type: 'button'}, mark, shortcut.name);
              const href = shortcut.action.href;
              // Its row keeps its look while the page builds the code, as a copy's does.
              if (shortcut.id === opening) button.dataset.pending = '';
              button.disabled = off || opening !== undefined;
              button.addEventListener('click', () => openWithCode(shortcut.id, href));
              return button;
            }
            if (shortcut.action.type === 'open-url') {
              const href = linkFor(shortcut.action.href, selection!);
              const anchor = make('a', 'frame-lasso__shortcut', {target: '_top', ...(href ? {href} : {'aria-disabled': 'true'})}, mark, shortcut.name);
              // The popup closes just after the click.
              anchor.addEventListener('click', () => (href ? setTimeout(() => link.send('SELECTION_POPUP_CLOSE'), 0) : undefined));
              return anchor;
            }
            const isCopied = shortcut.id === copied;
            const button = isCopied
              ? make('button', 'frame-lasso__shortcut', {type: 'button', 'data-copied': ''}, icon(ICONS.check, 20), text('copied'))
              : make('button', 'frame-lasso__shortcut', {type: 'button'}, mark, shortcut.name);
            if (isCopied) button.firstElementChild!.classList.add('frame-lasso__mark');
            // The row being copied keeps its look while the copy is under way, which is a moment.
            if (shortcut.id === copying) button.dataset.pending = '';
            button.disabled = off || isCopied;
            button.addEventListener('click', () => use(shortcut));
            return button;
          }),
        ),
      );
    }
    updateControls();
  }

  // Buttons act on the press, with the press cancelled, so the page keeps its selection and focus.
  card.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    const target = event.target as Element;
    if (target === input) return;
    const control = target.closest<HTMLElement>('button, a');
    if (control) {
      event.preventDefault();
      setPolicy('popup-focused');
      if (!(control as HTMLButtonElement).disabled) control.click();
      return;
    }
    // An answer's text is left alone, so it can be selected and copied.
    if (target.closest('.frame-lasso__answer')) return;
    if (document.activeElement === input) input.blur();
    event.preventDefault();
    setPolicy('preserve-selection');
  });
  // A press already acted: the click that follows it does nothing twice. A keyboard click has no press before it.
  let pressed: EventTarget | null = null;
  card.addEventListener('pointerdown', event => (pressed = event.button === 0 ? (event.target as Element).closest('button, a') : null), true);
  card.addEventListener(
    'click',
    event => {
      // The programmatic click above also passes through capture. Keep the press until the real click arrives.
      if (!event.isTrusted || event.detail === 0) return;
      const control = (event.target as Element).closest('button, a');
      if (control && control === pressed) event.stopPropagation(), event.preventDefault();
      pressed = null;
    },
    true,
  );
  input.addEventListener('focus', () => setPolicy('popup-focused'));
  input.addEventListener('blur', () => setPolicy('preserve-selection'));
  input.addEventListener('input', updateControls);
  (input.form as HTMLFormElement).addEventListener('submit', event => {
    event.preventDefault();
    const typed = input.value;
    if (!canRun(typed, state())) return;
    input.value = '';
    run(instructionFor(typed, selection!), typed);
  });
  send.addEventListener('click', () => (input.form as HTMLFormElement).requestSubmit());
  apply.addEventListener('click', () => {
    const value = replacement();
    if (!value) return;
    isApplying = true;
    draw();
    link.send('SELECTION_POPUP_APPLY', {replacement: value, requestKey: selection?.requestKey});
  });
  close.addEventListener('click', () => link.send('SELECTION_POPUP_CLOSE'));
  settingsLink.addEventListener('click', event => (event.preventDefault(), deps.openTop(settingsLink.href)));
  window.addEventListener('keydown', event => (event.key === 'Escape' ? link.send('SELECTION_POPUP_CLOSE') : undefined));
  window.addEventListener('pagehide', () => {
    clearTimeout(copiedTimer);
    stop();
    unmountAllAnswers();
  });

  link.onMessage(message => {
    if (message.type === 'SELECTION_POPUP_SYNC') {
      const next = message as unknown as Selection;
      // Another selection resets the popup first; the same one keeps the code already read.
      if (selection && next.requestKey !== selection.requestKey) (reset(), dropReads());
      else if (selection?.code) next.code ??= selection.code;
      selection = next;
      if (typeof next.focusPolicy === 'string') policy = next.focusPolicy;
      draw();
    } else if (message.type === 'SELECTION_POPUP_CODE') {
      const resolve = reads.get(Number(message.id));
      reads.delete(Number(message.id));
      resolve?.(message);
    } else if (message.type === 'SELECTION_POPUP_RESET') {
      reset();
      dropReads();
      draw();
    } else if (message.type === 'SELECTION_POPUP_SHOW_RESULT') {
      stop();
      clearTranscript();
      messages = [{role: 'user', content: String(message.displayContent ?? ''), display: String(message.displayContent ?? '')}, {role: 'assistant', content: String(message.response ?? '')}];
      answer = error = '';
      draw();
    } else if (message.type === 'SELECTION_POPUP_APPLY_RESULT' || message.type === 'SELECTION_POPUP_COPY_CODE_RESULT') {
      if (message.type === 'SELECTION_POPUP_APPLY_RESULT') {
        if (message.requestKey !== selection?.requestKey) return;
        isApplying = false;
      } else if (message.success !== false && copying) return showCopied(copying, () => {});
      else {
        isCopying = false;
        copying = undefined;
      }
      if (message.success === false) fail(typeof message.error === 'string' && message.error ? message.error : text('actionFailed'));
      draw();
    }
  });

  // The cached shortcuts show at once; the account's own replace them when they arrive.
  void deps.cachedSettings(parameters.accountId).then(cached => (settings ??= cached), () => {}).then(draw);
  void deps.loadSettings().then(loaded => ((settings = loaded ?? settings), draw()), () => {});
  draw();
  link.reportSize(measure, 'SELECTION_POPUP_READY');
}
