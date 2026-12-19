// Plain mode: the chat as plain lines, for screen readers and pipes. Nothing is redrawn: each finished
// message is printed once, whole, with no colour or cursor movement; a card's choices are numbered and answered by a
// line. Read from a pipe, each line is a message, and it ends once Aux has answered the last.
import readline from 'node:readline';
import {PLAIN_THEME} from './ansi.mjs';
import {openChat} from './chat.mjs';
import {helpNote, parseCommand, runCommand} from './commands.mjs';
import {entriesOf, renderEntry} from './transcript.mjs';
import {describeWaiting} from './waiting.mjs';

export async function runPlain({transport, chatId, input, output, interactive}) {
  const width = () => Math.max(40, output.columns ? output.columns - 1 : 100);
  const print = lines => output.write(`${lines.join('\n')}\n`);
  let chat, started = false, printed = 0, wasRunning = false, shownCard, progress, writing, finished, closedInput = false, reader;
  const say = text => print([text]);
  const session = () => chat.state.session ?? {};
  const isRunning = () => chat.state.running || session().status === 'running';
  const waiting = () => session().status === 'suspended' ? session().suspension : undefined;

  function update() {
    // Until the chat has loaded, its folder (for paths) and its header line aren't there yet.
    if (!started) return;
    const entries = entriesOf(chat.state.messages, {running: isRunning()});
    while (printed < entries.length && entries[printed].settled) {
      print(['', ...renderEntry(entries[printed], {width: width(), theme: PLAIN_THEME, cwd: session().cwd})]);
      printed++;
    }
    const running = isRunning(), card = waiting();
    if (running && !wasRunning && !card) say('Aux is working.');
    if (card) showCard(card);
    else shownCard = undefined;
    if (chat.state.error) { say(`Error: ${chat.state.error}`); chat.state.error = undefined; }
    if (!running && wasRunning && !card) say('Aux is done.');
    wasRunning = running && !card;
    if (closedInput && !running && !card && !(session().queuedMessages ?? []).length) end();
    if (closedInput && card) {
      say(`Aux is waiting for an answer. It’s in Aux: aux://chat/${chat.state.chatId}`);
      end();
    }
  }
  function showCard(card) {
    const id = card.suspensionId ?? card.id ?? card.toolCallId;
    if (shownCard === id && !progress?.changed) return;
    if (shownCard !== id) { progress = {step: 0, answers: [], picked: []}; writing = undefined; }
    progress.changed = false;
    shownCard = id;
    const view = describeWaiting(card, progress);
    print(['', `Aux needs you: ${view.title}`, ...view.body.map(spans => spans.map(([text]) => text).join(''))]);
    view.choices.forEach((choice, index) => say(`${index + 1}. ${choice.label}`));
    say(view.choices.length ? `Answer with a number${view.field ? ', or write your answer' : ''}${view.multiple ? ' (numbers separated by spaces)' : ''}.` : 'Write your answer.');
  }
  async function answer(line) {
    const card = waiting(), view = describeWaiting(card, progress);
    let outcome;
    if (writing) { outcome = {answer: writing.send(line.trim())}; writing = undefined; }
    else if (view.multiple && /^[\d\s,]+$/.test(line.trim())) outcome = view.finishPicked(line.trim().split(/[\s,]+/).map(Number).map(number => number - 1).filter(index => view.choices[index]));
    else if (/^\d+$/.test(line.trim()) && view.choices[Number(line.trim()) - 1]) {
      const choice = view.choices[Number(line.trim()) - 1];
      if (choice.write) { writing = choice.write; return say(`${choice.write.placeholder}:`); }
      outcome = choice.pick ? choice.pick() : {answer: choice.answer};
    } else if (view.field) outcome = view.field.send(line);
    if (!outcome) return say('That isn’t one of the answers.');
    if (outcome.next) { progress = {...outcome.next, changed: true}; return showCard(card); }
    await chat.answer(card, outcome.answer);
  }

  async function line(text) {
    try {
      if (waiting()) return await answer(text);
      if (!text.trim()) return;
      const parsed = parseCommand(text);
      if (!parsed) return void await chat.send(text);
      await runCommand(parsed, {transport, chat, ui: {
        note: render => print(['', ...render(width(), PLAIN_THEME)]), busy: label => say(`${label}…`),
        pickModel: () => say('Choose the model in Aux, or with aux in a full terminal.'),
        pickAccess: () => say('Access is read-only, auto or full: /access auto.'),
        togglePlan: async () => { const on = session().toolState?.plan !== true; await chat.setPlan(on); say(on ? 'Plan mode is on.' : 'Plan mode is off.'); },
        toggleDetails: () => {}, clear: () => {}, help: () => print(['', ...helpNote(width(), PLAIN_THEME)]), exit: () => end(),
        switchTo: async id => { chat.close(); await open(id); },
      }});
    } catch (error) {
      say(`Error: ${error.message}`);
    }
  }

  async function open(id) {
    printed = 0;
    started = false;
    chat = openChat(transport, id, {onChange: update});
    await chat.start();
    started = true;
    say(`Aux: ${session().title || 'New chat'}${session().cwd ? `, in ${session().cwd}` : ''}`);
    // Only what is new is read out; the chat's history is in Aux.
    if (interactive) printed = entriesOf(chat.state.messages, {running: isRunning()}).filter(entry => entry.settled).length;
    update();
  }

  const done = new Promise(resolve => { finished = resolve; });
  function end() {
    if (!finished) return;
    const resolve = finished;
    finished = undefined;
    reader?.close();
    chat?.close();
    resolve(chat?.state.chatId);
  }

  await open(chatId);
  reader = readline.createInterface({input, output: interactive ? output : undefined, terminal: interactive});
  let queue = Promise.resolve();
  reader.on('line', text => { queue = queue.then(() => line(text)); });
  reader.on('SIGINT', () => { if (isRunning()) void chat.interrupt(); else end(); });
  // Ctrl-D leaves at once; a pipe's end waits for Aux to answer what it sent.
  reader.on('close', () => { void queue.then(() => { if (interactive) return end(); closedInput = true; update(); }); });
  return done;
}
