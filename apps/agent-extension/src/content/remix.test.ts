import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import {MARK_PATHS} from './mark.ts';
import {createRemixPage, findGmailRow, gmailPrompt, MARKER, slackAnchors, slackPrompt, TOOLTIP_MS, type RemixPageDeps} from './remix-page.ts';

type Box = {left: number; top: number; right: number; bottom: number; width: number; height: number};
const box = (left: number, top: number, width: number, height: number): Box => ({left, top, right: left + width, bottom: top + height, width, height});
const PILL = {height: '36px', margin: '0px 8px 0px 0px', border: '1px solid rgb(116, 119, 117)', borderRadius: '18px', borderTopLeftRadius: '18px', borderTopWidth: '1px', borderTopStyle: 'solid', backgroundColor: 'rgb(255, 255, 255)', color: 'rgb(68, 71, 70)', font: '500 14px "Google Sans"', letterSpacing: '0.25px'};

/** A page at `url` with `html`, boxes and styles given by selector, and the extension's side stood in. */
function page(url: string, html: string, options: {boxes?: Record<string, Box>; styles?: Record<string, object>; icons?: string[]; stored?: unknown; enabledReply?: unknown; account?: unknown; isTopFrame?: boolean} = {}) {
  const window = new Window({url});
  const document = window.document as unknown as Document;
  document.body.innerHTML = html;
  const sent: object[] = [];
  const answers: ((value: unknown) => void)[] = [];
  const frames: (() => void)[] = [];
  const timers: {fire(): void; ms: number}[] = [];
  const observers: (() => void)[] = [];
  let changed: ((changes: Record<string, {newValue?: unknown}>, area: string) => void) | undefined;
  const matching = (element: Element, table: Record<string, unknown>) => Object.entries(table).find(([selector]) => element.matches(selector))?.[1];
  const deps: RemixPageDeps = {
    document,
    href: () => window.location.href,
    isTopFrame: options.isTopFrame ?? true,
    async send(message) {
      sent.push(message);
      const type = (message as {type: string}).type;
      if (type === 'lasso:get-account-id') return options.account === undefined ? {ok: true, accountId: 3} : options.account;
      if (type === 'remix:get-enabled') return options.enabledReply ?? {ok: true, enabled: true};
      return new Promise(resolve => answers.push(resolve));
    },
    local: {get: async key => (options.stored === undefined ? {} : {[key]: options.stored}), onChanged: listener => void (changed = listener)},
    frame: fire => (frames.push(fire), () => void frames.splice(frames.indexOf(fire), 1)),
    timer: (fire, ms) => {
      const entry = {fire, ms};
      timers.push(entry);
      return () => void timers.splice(timers.indexOf(entry), 1);
    },
    observe: (_, onChange) => (observers.push(onChange), () => void observers.splice(observers.indexOf(onChange), 1)),
    boxOf: element => (matching(element, options.boxes ?? {}) as Box | undefined) ?? (element.hasAttribute('role') && element.getAttribute('role') === 'tooltip' ? box(0, 0, 120, 30) : box(0, 0, 0, 0)),
    styleOf: (element, pseudo) =>
      ({display: 'block', visibility: 'visible', backgroundImage: pseudo === '::before' && (options.icons ?? []).some(selector => element.matches(selector)) ? 'url(icon.svg)' : 'none', ...(matching(element, options.styles ?? {}) as object)}) as ReturnType<RemixPageDeps['styleOf']>,
    label: 'Handle with Aux',
  };
  const remix = createRemixPage(deps);
  return {
    document,
    remix,
    sent,
    answer: (value: unknown) => answers.shift()?.(value),
    /** Runs the pending frame, as the browser would after a change. */
    change: () => (observers.forEach(onChange => onChange()), frames.splice(0).forEach(fire => fire())),
    pendingFrames: () => frames.length,
    fireTimers: () => timers.splice(0).forEach(timer => timer.fire()),
    timers,
    observers,
    store: (value: unknown) => changed?.({'aux.remix.v2:3': {newValue: value}}, 'local'),
    own: () => [...document.querySelectorAll(`[${MARKER}]`)],
  };
}

// An open Gmail thread: the message list, then the row with Reply and Forward (and one more row that is not it).
const GMAIL = `<div role="main">
  <h2 data-legacy-thread-id="18c2f0a9b1">Lunch</h2>
  <div role="list" class="messages"><div role="listitem"><span role="link" tabindex="0" class="in-message">Reply</span><span role="link" tabindex="0" class="in-message">More</span></div></div>
  <div class="row"><span role="link" tabindex="0" class="reply">Reply</span><span role="link" tabindex="0" class="forward">Forward</span></div>
</div>`;
const GMAIL_BOXES = {'h2': box(0, -40, 400, 30), '.messages': box(0, 0, 800, 400), '.row': box(0, 420, 800, 52), '.reply, .forward, .in-message': box(0, 428, 100, 36)};
const GMAIL_OPTIONS = {boxes: GMAIL_BOXES, styles: {'.reply, .forward, .in-message': PILL}, icons: ['.reply', '.forward', '.in-message']};

test("Gmail's action row: after the message list, two pill buttons with icons, 30 to 90 high; the lowest of those that qualify", () => {
  const {document} = page('https://mail.google.com/mail/u/0/#inbox', GMAIL, GMAIL_OPTIONS);
  const deps = {document, boxOf: (element: Element) => (Object.entries(GMAIL_BOXES).find(([selector]) => element.matches(selector))?.[1] ?? box(0, 0, 0, 0)), styleOf: (element: Element, pseudo?: string) => ({display: 'block', visibility: 'visible', ...(element.matches('span') ? PILL : {}), backgroundImage: pseudo ? 'url(i)' : 'none'}) as never};
  assert.equal(findGmailRow(deps)?.row.className, 'row', "not the row inside a message, which is in the list");
  assert.equal(findGmailRow(deps)?.first.className, 'reply');
  const square = {...deps, styleOf: (element: Element, pseudo?: string) => ({...(deps.styleOf(element, pseudo) as object), borderTopLeftRadius: '4px'}) as never};
  assert.equal(findGmailRow(square), undefined, 'not pill buttons');
  const noIcons = {...deps, styleOf: (element: Element) => deps.styleOf(element)};
  assert.equal(findGmailRow(noIcons), undefined, 'no icons');
  document.querySelector('.row')!.append(...Array.from({length: 6}, () => document.createElement('span')));
  assert.equal(findGmailRow(deps), undefined, 'more than seven children');
});

test('Gmail: the button joins the row looking like Reply; a click sends the three-line prompt with the thread address, once, and the button is busy until the answer', async () => {
  const gmail = page('https://mail.google.com/mail/u/0/#inbox', GMAIL, GMAIL_OPTIONS);
  assert.equal(await gmail.remix.start(), true);
  const [button] = gmail.own() as HTMLButtonElement[];
  assert.equal(button!.parentElement!.className, 'row');
  assert.deepEqual([button!.getAttribute(MARKER), button!.getAttribute('aria-label'), button!.textContent, button!.querySelector('svg path')?.getAttribute('d')], ['gmail', 'Handle with Aux', 'Handle with Aux', MARK_PATHS[0]]);
  assert.deepEqual([button!.style.height, button!.style.borderRadius, button!.style.display, button!.style.gap, button!.style.padding], ['36px', '18px', 'inline-flex', '8px', '0px 16px']);
  // A change that leaves the row as it is changes nothing.
  gmail.change();
  assert.deepEqual(gmail.own(), [button]);
  button!.click();
  button!.click();
  await new Promise(setImmediate);
  const prompts = gmail.sent.filter(message => (message as {type: string}).type === 'remix:prompt');
  assert.deepEqual(prompts, [{type: 'remix:prompt', args: {prompt: gmailPrompt('https://mail.google.com/mail/u/0/#all/18c2f0a9b1')}}], 'one prompt, the thread itself');
  assert.match(gmailPrompt('x'), /^Handle the Gmail thread at this URL\.\nCheck who is on the thread and read its most recent message before acting\.\nURL: x$/);
  assert.deepEqual([button!.getAttribute('aria-busy'), button!.disabled], ['true', true]);
  gmail.answer({ok: false, error: 'no'});
  await new Promise(setImmediate);
  assert.deepEqual([button!.getAttribute('aria-busy'), button!.disabled], [null, false], 're-enabled whatever the answer');
});

test('Remix turned off removes every button at once and stops looking; turned on, it starts again; with no record the worker is asked', async () => {
  const gmail = page('https://mail.google.com/mail/u/0/#inbox', GMAIL, {...GMAIL_OPTIONS, stored: {enabled: true}});
  await gmail.remix.start();
  assert.equal(gmail.own().length, 1);
  assert.equal(gmail.sent.some(message => (message as {type: string}).type === 'remix:get-enabled'), false, 'the stored flag decides');
  gmail.store({enabled: false});
  assert.deepEqual([gmail.own().length, gmail.observers.length], [0, 0]);
  gmail.store({enabled: true});
  assert.deepEqual([gmail.own().length, gmail.observers.length], [1, 1]);
  const off = page('https://mail.google.com/mail/u/0/', GMAIL, {...GMAIL_OPTIONS, enabledReply: {ok: true, enabled: 'yes'}});
  await off.remix.start();
  assert.equal(off.own().length, 0, 'anything but true is off');
  assert.equal(await page('https://mail.google.com/', GMAIL, {account: {ok: true, accountId: -1}}).remix.start(), false, 'no account: may start again later');
  const extension = page('chrome-extension://abc/main.html', GMAIL);
  await extension.remix.start();
  assert.deepEqual(extension.sent, [], 'nothing on an extension page');
});

// Slack: a message with a thread button in its hover bar, one with only a reaction button, one outside any message.
const SLACK = `<div data-qa="message_container" class="one">
    <span data-qa="message_sender_name">Ada</span><a data-qa="message_ts" href="https://team.slack.com/archives/C1/p1">10:41 AM</a>
    <div data-qa="message-actions"><button class="c-button-unstyled hover-btn" aria-label="Reply in thread">t</button><button data-qa="add_reaction" class="c-button-unstyled">r</button></div>
  </div>
  <div data-qa="virtual-list-item" class="two"><span class="c-message__sender">Grace</span>
    <div class="c-message-actions--hover-actions"><button class="react" aria-label="Find another reaction">r</button></div>
  </div>
  <div data-qa="hover_button_menu"><button aria-label="View thread">v</button></div>`;

test('Slack: one mark-only button per message, after the thread button (else the reaction button), in its class; the prompt names sender, time and link', async () => {
  const slack = page('https://app.slack.com/client/T1/C1', SLACK, {boxes: {'.hover-btn': box(500, 100, 32, 32)}});
  assert.deepEqual(slackAnchors(slack.document).map(anchor => anchor.getAttribute('aria-label') ?? anchor.getAttribute('data-qa')), ['Reply in thread', 'Find another reaction', 'View thread']);
  await slack.remix.start();
  const buttons = slack.own() as HTMLButtonElement[];
  assert.deepEqual(buttons.map(button => [button.previousElementSibling?.getAttribute('aria-label'), button.className, button.textContent, button.getAttribute(MARKER)]), [
    ['Reply in thread', 'c-button-unstyled hover-btn', '', 'slack'],
    ['Find another reaction', 'react', '', 'slack'],
  ], 'the button outside any message is skipped');
  slack.change();
  assert.equal(slack.own().length, 2, 'a message that has one gets no other');
  assert.equal(slackPrompt(slack.document.querySelector('.one')!, 'https://app.slack.com/client/T1/C1'), 'Handle this Slack message.\nFrom: Ada\nWhen: 10:41 AM\nhttps://team.slack.com/archives/C1/p1');
  assert.equal(slackPrompt(slack.document.querySelector('.two')!, 'https://app.slack.com/client/T1/C1'), 'Handle this Slack message.\nFrom: Grace\nhttps://app.slack.com/client/T1/C1', 'a missing line is left out; the page address stands in for the link');

  // A press does not reach Slack, which would close its hover bar.
  let reachedSlack = false;
  buttons[0]!.parentElement!.addEventListener('pointerdown', () => (reachedSlack = true));
  buttons[0]!.dispatchEvent(new slack.document.defaultView!.PointerEvent('pointerdown', {bubbles: true}) as unknown as Event);
  assert.equal(reachedSlack, false);
});

test("Slack's tooltip: after 150 ms of hover, in Slack's classes, above the button and 8 from the window's edges; gone on leave", async () => {
  const slack = page('https://app.slack.com/client/T1/C1', SLACK, {boxes: {'.hover-btn': box(500, 100, 32, 32), '[data-aux-handle-with-aux]:not([role])': box(500, 100, 32, 32)}});
  await slack.remix.start();
  const [button] = slack.own() as HTMLButtonElement[];
  button!.dispatchEvent(new slack.document.defaultView!.PointerEvent('pointerenter') as unknown as Event);
  assert.deepEqual(slack.timers.map(timer => timer.ms), [TOOLTIP_MS]);
  slack.fireTimers();
  const tip = slack.document.querySelector<HTMLElement>('[role="tooltip"]')!;
  assert.deepEqual([tip.className, tip.textContent, tip.getAttribute(MARKER), tip.style.position, tip.style.left, tip.style.top], ['c-tooltip__tip c-tooltip__tip--top', 'Handle with Aux', 'slack', 'fixed', '456px', '62px']);
  button!.dispatchEvent(new slack.document.defaultView!.PointerEvent('pointerleave') as unknown as Event);
  assert.equal(slack.document.querySelector('[role="tooltip"]'), null);
  const framed = page('https://app.slack.com/client/T1/C1', SLACK, {isTopFrame: false});
  await framed.remix.start();
  assert.equal(framed.own().length, 0, 'Slack: the top frame only');
});

test("the mark is Aux's own, the paths of assets/brand/aux-mark-current.svg", t => {
  const asset = path.join(import.meta.dirname, '../../../../assets/brand/aux-mark-current.svg');
  if (!existsSync(asset)) return t.skip('the repository is not here');
  assert.deepEqual([...readFileSync(asset, 'utf8').matchAll(/ d="([^"]+)"/g)].map(([, d]) => d), MARK_PATHS);
});
