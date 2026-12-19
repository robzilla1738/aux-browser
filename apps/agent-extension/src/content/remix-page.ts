import {createMark} from './mark.ts';

export const MARKER = 'data-aux-handle-with-aux';
export const TOOLTIP_MS = 150;
const SLACK_FONT = '700 13px Slack-Lato, Slack-Fractions, appleLogo, sans-serif';
const THREAD_LABELS = ['reply to thread', 'reply in thread', 'view thread'];
const HOVER_BARS = '[data-qa="message-actions"], .c-message-actions--hover-actions, [data-qa="hover_button_menu"]';
const MESSAGE = '[data-qa="message_container"]';
const LIST_ITEM = '[data-qa="virtual-list-item"]';

type Box = {left: number; top: number; right: number; bottom: number; width: number; height: number};
type Style = Pick<CSSStyleDeclaration, 'display' | 'visibility' | 'height' | 'margin' | 'border' | 'borderRadius' | 'borderTopLeftRadius' | 'borderTopWidth' | 'borderTopStyle' | 'backgroundColor' | 'backgroundImage' | 'color' | 'font' | 'letterSpacing'>;

export type RemixPageDeps = {
  document: Document;
  href(): string;
  isTopFrame: boolean;
  /** chrome.runtime.sendMessage. */
  send(message: object): Promise<unknown>;
  local: {get(key: string): Promise<Record<string, unknown>>; onChanged(listener: (changes: Record<string, {newValue?: unknown}>, area: string) => void): void};
  /** The next animation frame; returns its cancel. */
  frame(fire: () => void): () => void;
  timer(fire: () => void, ms: number): () => void;
  /** Watches `target`'s descendants for any change; returns the disconnect. */
  observe(target: Node, onChange: () => void): () => void;
  boxOf(element: Element): Box;
  styleOf(element: Element, pseudo?: string): Style;
  /** "Handle with Aux" in the browser's language. */
  label: string;
  /** Reading direction for injected UI chrome (`ltr` | `rtl`); defaults to `'ltr'`. */
  direction?: 'ltr' | 'rtl';
};

const ownOf = (element: Element | null | undefined) => element?.hasAttribute(MARKER) === true;

// ---- Gmail

/** The thread's action row (Reply, Forward) under the last message, and its first action button; 8a's rule. */
export function findGmailRow({document, boxOf, styleOf}: Pick<RemixPageDeps, 'document' | 'boxOf' | 'styleOf'>): {row: Element; first: Element} | undefined {
  const isVisible = (element: Element) => {
    const box = boxOf(element);
    const style = styleOf(element);
    return box.width > 0 && box.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
  };
  const main = document.querySelector('main, [role="main"]');
  if (!main) return undefined;
  const list = [...main.querySelectorAll('[role="list"]')].filter(element => isVisible(element) && [...element.children].some(child => child.getAttribute('role') === 'listitem')).at(-1);
  if (!list) return undefined;
  const isAction = (element: Element) => element.matches('span[role="link"][tabindex="0"]') && !element.hasAttribute('href') && isVisible(element);
  const rows = new Set([...document.querySelectorAll('span[role="link"][tabindex="0"]')].filter(isAction).map(button => button.parentElement).filter(row => row !== null));
  const px = (value: string) => Number.parseFloat(value) || 0;
  const isPill = (button: Element) => {
    const box = boxOf(button);
    const style = styleOf(button);
    return box.height >= 30 && box.height <= 48 && box.width >= 32 && px(style.borderTopLeftRadius) >= 12 && px(style.borderTopWidth) > 0 && style.borderTopStyle !== 'none';
  };
  const hasIcon = (button: Element) => (styleOf(button, '::before').backgroundImage ?? 'none') !== 'none';
  const qualifying = [...rows].filter(row => {
    const children = [...row.children].filter(child => !ownOf(child));
    const buttons = children.filter(isAction);
    const height = boxOf(row).height;
    return (
      children.length <= 7 &&
      buttons.length >= 2 &&
      buttons.slice(0, 2).every(isPill) &&
      buttons.filter(hasIcon).length >= 2 &&
      height >= 30 &&
      height <= 90 &&
      // After the list in the document, not inside it (Node.DOCUMENT_POSITION_FOLLOWING without CONTAINED_BY).
      (list.compareDocumentPosition(row) & 20) === 4
    );
  });
  const row = qualifying.sort((a, b) => boxOf(b).bottom - boxOf(a).bottom)[0];
  return row && {row, first: [...row.children].find(child => !ownOf(child) && isAction(child))!};
}

/** The page's address, its fragment pointing at the thread when `main` shows a hexadecimal legacy thread id. */
export function gmailAddress(href: string, document: Document, isVisible: (element: Element) => boolean): string {
  const heading = [...(document.querySelector('main, [role="main"]')?.querySelectorAll('h2[data-legacy-thread-id]') ?? [])].find(isVisible);
  const id = heading?.getAttribute('data-legacy-thread-id') ?? '';
  if (!/^[0-9a-f]+$/i.test(id)) return href;
  const address = new URL(href);
  address.hash = `all/${id}`;
  return address.href;
}

export const gmailPrompt = (address: string) => ['Handle the Gmail thread at this URL.', 'Check who is on the thread and read its most recent message before acting.', `URL: ${address}`].join('\n');

// ---- Slack

/** The controls a button goes after: thread buttons, and a hover bar's reaction button when it has no thread button. */
export function slackAnchors(document: Document): Element[] {
  const found = new Set<Element>(document.querySelectorAll('[data-qa="start_thread"], [data-qa="reply_in_thread"]'));
  const labelled = (element: Element, words: string[]) => words.some(word => (element.getAttribute('aria-label') ?? '').toLowerCase().includes(word));
  for (const bar of document.querySelectorAll(HOVER_BARS)) {
    const threads = [...bar.querySelectorAll('[aria-label]')].filter(element => labelled(element, THREAD_LABELS));
    const anchors = threads.length ? threads : [...bar.querySelectorAll('button[data-qa="add_reaction"], [aria-label]')].filter(element => element.matches('button[data-qa="add_reaction"]') || labelled(element, ['find another reaction']));
    for (const anchor of anchors) found.add(anchor);
  }
  return [...found];
}

export const slackMessageOf = (element: Element) => element.closest(MESSAGE) ?? element.closest(LIST_ITEM);

export function slackPrompt(message: Element, href: string): string {
  const sender = (message.querySelector('[data-qa="message_sender_name"]') ?? message.querySelector('.c-message__sender'))?.textContent?.trim();
  const stamp = message.querySelector<HTMLAnchorElement>('a[data-qa="message_ts"]') ?? message.querySelector<HTMLAnchorElement>('a.c-timestamp');
  const time = stamp?.textContent?.trim();
  return ['Handle this Slack message.', sender && `From: ${sender}`, time && `When: ${time}`, stamp?.href || href].filter(Boolean).join('\n');
}

// ---- The page

type Site = {look(): void; stop(): void};

export function createRemixPage(deps: RemixPageDeps) {
  const {document} = deps;
  let isSending = false;
  const removeOwn = () => document.querySelectorAll(`[${MARKER}]`).forEach(element => element.remove());
  const stopEvent = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
  };

  /** One prompt at a time per page; the button busy until the worker answers, whatever the answer. */
  async function send(button: HTMLButtonElement, prompt: string) {
    if (isSending) return;
    isSending = true;
    button.setAttribute('aria-busy', 'true');
    button.disabled = true;
    try {
      await deps.send({type: 'remix:prompt', args: {prompt}});
    } catch {
      // The worker's answer, an error included, only re-enables the button.
    } finally {
      isSending = false;
      button.removeAttribute('aria-busy');
      button.disabled = false;
    }
  }

  const ownButton = (kind: 'gmail' | 'slack') => {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute(MARKER, kind);
    button.setAttribute('aria-label', deps.label);
    button.append(createMark(document));
    return button;
  };

  function gmail(): Site {
    let current: HTMLButtonElement | undefined;
    const isVisible = (element: Element) => deps.boxOf(element).width > 0 && deps.boxOf(element).height > 0 && deps.styleOf(element).display !== 'none' && deps.styleOf(element).visibility !== 'hidden';
    const make = (first: Element) => {
      const button = ownButton('gmail');
      const from = deps.styleOf(first);
      Object.assign(button.style, {height: from.height, margin: from.margin, border: from.border, borderRadius: from.borderRadius, backgroundColor: from.backgroundColor, color: from.color, font: from.font, letterSpacing: from.letterSpacing});
      Object.assign(button.style, {display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '8px', padding: '0 16px', whiteSpace: 'nowrap', cursor: 'pointer'});
      button.append(document.createTextNode(deps.label));
      button.addEventListener('click', event => {
        stopEvent(event);
        void send(button, gmailPrompt(gmailAddress(deps.href(), document, isVisible)));
      });
      return button;
    };
    return {
      look() {
        const found = findGmailRow(deps);
        const others = () => [...document.querySelectorAll(`[${MARKER}]`)].filter(element => element !== current);
        if (!found) {
          removeOwn();
          current = undefined;
        } else if (current && current.parentElement === found.row) {
          others().forEach(element => element.remove());
        } else {
          removeOwn();
          current = make(found.first);
          found.row.append(current);
        }
      },
      stop: () => void (current = undefined),
    };
  }

  function slack(): Site {
    let hideTip = () => {};
    const tooltipFor = (button: HTMLButtonElement) => {
      let cancel = () => {};
      let tip: HTMLElement | undefined;
      const hide = () => {
        cancel();
        tip?.remove();
        tip = undefined;
      };
      button.addEventListener('pointerenter', () => {
        hideTip();
        hideTip = hide;
        cancel = deps.timer(() => {
          tip = document.createElement('div');
          tip.setAttribute(MARKER, 'slack');
          tip.setAttribute('role', 'tooltip');
          tip.dir = deps.direction ?? 'ltr';
          tip.className = 'c-tooltip__tip c-tooltip__tip--top';
          tip.textContent = deps.label;
          Object.assign(tip.style, {position: 'fixed', zIndex: '2147483647', padding: '8px 12px', borderRadius: '8px', maxWidth: '240px', whiteSpace: 'nowrap', pointerEvents: 'none', background: 'var(--sk_inverted_raised, #1d1c1d)', color: 'var(--sk_inverted_foreground, #fff)', font: SLACK_FONT, lineHeight: '1.38463'});
          const arrow = document.createElement('div');
          Object.assign(arrow.style, {position: 'absolute', top: '100%', left: '50%', transform: 'translateX(-50%)', width: '0', height: '0', border: '6px solid transparent', borderTopColor: 'var(--sk_inverted_raised, #1d1c1d)'});
          tip.append(arrow);
          document.body.append(tip);
          const at = deps.boxOf(button);
          const size = deps.boxOf(tip);
          const viewportWidth = document.documentElement?.clientWidth || document.defaultView?.innerWidth || 0;
          const rawLeft = at.left + at.width / 2 - size.width / 2;
          const clampedLeft = viewportWidth > 0 ? Math.min(rawLeft, viewportWidth - size.width - 8) : rawLeft;
          tip.style.left = `${Math.max(8, clampedLeft)}px`;
          tip.style.top = `${Math.max(8, at.top - 8 - size.height)}px`;
        }, TOOLTIP_MS);
      });
      for (const type of ['pointerleave', 'blur', 'click']) button.addEventListener(type, hide);
    };
    const make = (anchor: Element) => {
      const button = ownButton('slack');
      button.className = anchor.className;
      // Slack closes its hover bar on a press outside its own buttons.
      button.addEventListener('pointerdown', event => event.stopPropagation());
      button.addEventListener('click', event => {
        stopEvent(event);
        const message = slackMessageOf(button);
        if (message) void send(button, slackPrompt(message, deps.href()));
      });
      tooltipFor(button);
      return button;
    };
    return {
      look() {
        for (const anchor of slackAnchors(document)) {
          const message = slackMessageOf(anchor);
          if (!message || message.querySelector(`[${MARKER}]`) || ownOf(anchor.nextElementSibling)) continue;
          anchor.after(make(anchor));
        }
      },
      stop: () => hideTip(),
    };
  }

  /** The site's part running: a look at start and after changes, at most once a frame. */
  function run(site: Site, target: Node, replacePending: boolean) {
    let cancelFrame: (() => void) | undefined;
    const schedule = () => {
      if (cancelFrame && !replacePending) return;
      cancelFrame?.();
      cancelFrame = deps.frame(() => {
        cancelFrame = undefined;
        site.look();
      });
    };
    site.look();
    const disconnect = deps.observe(target, schedule);
    return () => {
      disconnect();
      cancelFrame?.();
      site.stop();
      removeOwn();
    };
  }

  const host = new URL(deps.href()).hostname;
  const part = (): (() => void) | undefined => {
    if (host === 'mail.google.com') return run(gmail(), document.documentElement, false);
    if (host === 'app.slack.com' && deps.isTopFrame) return run(slack(), document.body, true);
    return undefined;
  };

  return {
    /** Starting, 8a steps 1 to 5. False when there is no account, so a later injection may start again. */
    async start(): Promise<boolean> {
      if (deps.href().startsWith('chrome-extension:')) return true;
      const answer = (await deps.send({type: 'lasso:get-account-id'}).catch(() => undefined)) as {ok?: boolean; accountId?: unknown} | undefined;
      const accountId = answer?.ok ? answer.accountId : undefined;
      if (typeof accountId !== 'number' || !Number.isInteger(accountId) || accountId < 0) return false;
      const key = `aux.remix.v2:${accountId}`;
      let stop: (() => void) | undefined;
      const turn = (isOn: boolean) => {
        if (isOn && !stop) stop = part();
        if (!isOn && stop) {
          stop();
          stop = undefined;
        }
      };
      deps.local.onChanged((changes, area) => {
        if (area === 'local' && key in changes) turn((changes[key]!.newValue as {enabled?: unknown} | undefined)?.enabled === true);
      });
      const stored = (await deps.local.get(key))[key] as {enabled?: unknown} | undefined;
      if (typeof stored?.enabled === 'boolean') turn(stored.enabled);
      else {
        const reply = (await deps.send({type: 'remix:get-enabled'}).catch(() => undefined)) as {ok?: boolean; enabled?: unknown} | undefined;
        turn(reply?.ok === true && reply.enabled === true);
      }
      return true;
    },
  };
}
