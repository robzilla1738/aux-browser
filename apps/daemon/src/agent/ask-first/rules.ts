
/** What Aux reads off the control a press, Enter or Space would act on; null when it could not be read. */
export interface ControlFacts {
  tag: string;
  type?: string;
  role?: string;
  inForm: boolean;
  formMethod?: string;
  editable: boolean;
  formHasPassword: boolean;
  formHasPayment: boolean;
  label: string;
  iframe?: {src?: string; title?: string};
}
export type Command =
  | {kind: 'press'}
  | {kind: 'key'; key: 'Enter' | ' '}
  /** A `submit` event sent to a form for the agent, no control pressed. */
  | {kind: 'submit'}
  /** Script the agent wrote that the browser could not show to be a read. Aux's own scripts never reach here (5.6). */
  | {kind: 'script'}
  | {kind: 'dialog'; message: string};

export const BANKING_HOSTS: readonly string[] = ['ally.com', 'americanexpress.com', 'bankofamerica.com', 'barclays.com', 'capitalone.com', 'chase.com', 'chime.com', 'citi.com', 'citibank.com',
  'citizensbank.com', 'coinbase.com', 'discover.com', 'etrade.com', 'fidelity.com', 'hsbc.com', 'keybank.com', 'kraken.com', 'lloydsbank.com', 'paypal.com', 'pnc.com',
  'rbcroyalbank.com', 'regions.com', 'revolut.com', 'robinhood.com', 'santander.com', 'schwab.com', 'scotiabank.com', 'sofi.com', 'synchronybank.com', 'tdbank.com', 'truist.com',
  'usbank.com', 'vanguard.com', 'venmo.com', 'wellsfargo.com', 'wise.com'];
export const SENDING_WORDS: readonly string[] = ['send', 'pay', 'pay now', 'purchase', 'buy', 'buy now', 'place order', 'confirm order', 'confirm purchase', 'confirm payment',
  'checkout', 'check out', 'transfer', 'delete', 'publish', 'post', 'enviar', 'pagar', 'comprar', 'confirmar compra', 'confirmar pedido', 'envoyer', 'payer', 'acheter',
  'confirmer la commande', 'senden', 'bezahlen', 'kaufen', 'bestellung bestätigen', 'invia', 'paga', 'acquista', 'conferma ordine', 'conferma acquisto'];
/** …or, anywhere in the label: the Japanese, Korean and Chinese words (5.6a 1). */
export const SENDING_SUBSTRINGS: readonly string[] = ['送信', '購入', '支払', '보내기', '전송', '결제', '구매', '发送', '發送', '支付', '付款', '购买', '購買'];
export const DIALOG_WORDS: readonly string[] = ['discard', 'erase', 'destroy', 'deactivate', 'revoke',
  'permanently', 'forever', 'irreversible', 'cannot be undone', 'overwrite', 'wipe', 'empty trash', 'uninstall', 'terminate',
  'withdraw', 'approve', 'authorize', 'authorise', 'grant', 'unpublish', 'close account', 'delete account', 'eliminar', 'borrar', 'supprimer',
  'löschen', 'eliminare'];
/** …or, anywhere in the message: the Japanese, Korean and Chinese words for deleting and removing. */
export const DIALOG_SUBSTRINGS: readonly string[] = ['削除', '消去', '삭제', '제거', '删除', '刪除', '移除'];
/** A message field's label matches one of these (whole words for ASCII, anywhere for CJK; 5.6a 2). */
export const MESSAGE_WORDS: readonly string[] = ['message', 'reply', 'comment', 'tweet', 'post', 'compose', 'mensaje', 'nachricht', 'メッセージ', '메시지', '消息', '訊息'];
const wordsOf = (words: readonly string[]) => new RegExp(`\\b(?:${words.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'i');
const SENDING = wordsOf(SENDING_WORDS), DIALOG = wordsOf([...SENDING_WORDS, ...DIALOG_WORDS]);
const MESSAGE_ASCII = wordsOf(MESSAGE_WORDS.filter(word => /^[a-z ]+$/i.test(word)));
const MESSAGE_SUBSTRINGS = MESSAGE_WORDS.filter(word => !/^[a-z ]+$/i.test(word));
const PAYMENT_HOSTS = ['stripe.com', 'stripe.network', 'paypal.com', 'paypalobjects.com', 'adyenpayments.com', 'checkout.com', 'afterpay.com', 'worldpay.com',
  'pay.google.com', 'apple-pay-gateway.apple.com', 'razorpay.com', 'payu.com'];
const PAYMENT_TITLE = /\b(?:payment|checkout|card number|credit card|debit card)\b/i;
const paymentFrame = (src: string, title: string) => {
  let host = '';
  try { host = new URL(src).hostname.toLowerCase(); } catch { /* no address */ }
  return PAYMENT_HOSTS.some(known => host === known || host.endsWith(`.${known}`)) || PAYMENT_TITLE.test(title);
};
const BUTTON_INPUTS = new Set(['submit', 'button', 'image', 'reset', 'checkbox', 'radio']);
/** Input types whose label never counts as a sending button's (5.6a 1). */
const TEXT_LIKE = new Set(['text', 'search', 'email', 'password', 'tel', 'url', 'number']);

export const REASONS = {
  banking: 'This acts on a banking site.',
  message: 'Enter sends this message.',
  payment: 'This submits a payment form.',
  signIn: 'This submits a sign-in form.',
  form: 'This submits a form.',
  paymentFrame: 'This acts inside a payment frame.',
  unreadable: 'Aux couldn’t read what this control does.',
  script: 'This runs a script that can change the page.',
} as const;
export const pressesLabel = (label: string) => `This presses “${label}”.`;
/** A dialog's question, cut to fit a card. */
export const answersYes = (message: string) => `This answers yes to the page’s question “${message.length > 300 ? `${message.slice(0, 299)}…` : message}”.`;

const lower = (value: string | undefined) => (value ?? '').toLowerCase();
const sends = (label: string) => SENDING.test(label) || SENDING_SUBSTRINGS.some(word => label.includes(word));
const commits = (message: string) => DIALOG.test(message) || [...SENDING_SUBSTRINGS, ...DIALOG_SUBSTRINGS].some(word => message.includes(word));
const messageField = (label: string) => MESSAGE_ASCII.test(label) || MESSAGE_SUBSTRINGS.some(word => label.includes(word));

/** A banking site (5.6a 3): one of the known hosts or its subdomain. */
export const isBankingHost = (host: string): boolean => {
  const name = host.toLowerCase().replace(/\.$/, '');
  return BANKING_HOSTS.some(bank => name === bank || name.endsWith(`.${bank}`));
};
const isButton = (facts: ControlFacts) => facts.tag === 'button' || lower(facts.role) === 'button' || (facts.tag === 'input' && BUTTON_INPUTS.has(lower(facts.type)));
const isSubmitControl = (facts: ControlFacts, via: 'press' | 'enter') => via === 'enter'
  ? facts.tag === 'input' || facts.tag === 'button'
  : (facts.tag === 'button' && (!facts.type || lower(facts.type) === 'submit')) || (facts.tag === 'input' && ['submit', 'image'].includes(lower(facts.type)));

/** A form that sends (5.1): its method is not GET, or it has a password or payment field; a GET form with no secret is a read. */
const sending = (form: ControlFacts) => lower(form.formMethod || 'get') === 'get' && !form.formHasPassword && !form.formHasPayment ? null
  : form.formHasPayment ? REASONS.payment : form.formHasPassword ? REASONS.signIn : REASONS.form;

/** The card's reason for a command, or null when it may go on (5.1, in the spec's order). */
export function askFirstReason(command: Command, facts: ControlFacts | null, host: string): string | null {
  // A script that may change the page can act on any control in it, so no one control's facts speak for it.
  if (command.kind === 'script') return REASONS.script;
  // A dialog is judged by what it asks: on a banking site always, elsewhere when it reads as committing something (DIALOG_WORDS).
  if (command.kind === 'dialog') return isBankingHost(host) || commits(command.message) ? answersYes(command.message) : null;
  if (command.kind === 'submit') return isBankingHost(host) ? REASONS.banking : facts ? sending(facts) : REASONS.unreadable;
  const via = command.kind === 'key' && command.key === 'Enter' ? 'enter' : command.kind === 'key' ? 'space' : 'press';
  if (via === 'space' && facts && !isButton(facts)) return null;
  if (isBankingHost(host)) return REASONS.banking;
  if (!facts) return REASONS.unreadable;
  if (via === 'enter' && facts.tag === 'textarea') return null;
  if (via === 'enter' && facts.editable && !(facts.tag === 'input' && facts.inForm)) return messageField(facts.label) ? REASONS.message : null;
  if (facts.inForm && isSubmitControl(facts, via === 'enter' ? 'enter' : 'press')) {
    const submitting = sending(facts);
    if (!submitting) return null;
    if (submitting !== REASONS.form || via === 'enter') return submitting;
  }
  const label = facts.label.trim();
  const buttonLike = facts.tag === 'button' || lower(facts.role) === 'button' || (facts.tag === 'input' && !TEXT_LIKE.has(lower(facts.type)));
  if (buttonLike && label.length <= 40 && sends(label)) return pressesLabel(label);
  if (facts.iframe && paymentFrame(facts.iframe.src ?? '', facts.iframe.title ?? '')) return REASONS.paymentFrame;
  return null;
}

export const CONFIRM_COVERS_MS = 1000, CANCEL_REFUSES_MS = 5000;
/** A command Ask first or a Read only chat stopped: an answer, never a failed page call to try again. */
export class Refusal extends Error {}
export const DID_NOT_CONFIRM = 'The user did not confirm. Do not perform this action.';
export const followInstead = (instruction: string) => `The user did not confirm. Follow this instruction instead: ${instruction}`;
export const PAGE_CHANGED = 'The page changed while Aux waited for the answer, so it did not act. Look at the page again before you retry.';
/** A Read only chat's input to a page, refused whatever sends it: a press, a key, typed text, one of Aux's page functions
 * that acts, or script the browser could not show to be a read. */
export const READ_ONLY = 'This chat is Read only: it can open and read pages, not click, type, press keys or submit. The user changes the chat’s access to let it act.';
export const READ_ONLY_SCRIPT = 'This chat is Read only: a script may only read the page, and this one can change it. Read with snapshot(), readPage() or a locator’s read methods.';

/** The card's message (5.6a 4): the reason, one space, the page's host; the reason alone with no address. */
export const cardMessage = (reason: string, host: string) => (host ? `${reason} ${host}` : reason);

/** Aux's own page reads by their text (5.6, 5.6a 5): the six fixed texts and the ones registered by exact text, 64 in
 * all. Nothing in a script's text makes it Aux's own: script that only names Aux's page helper is the agent's. */
export const BUILT_IN_OWN_SCRIPTS: readonly string[] = ['document.readyState', 'document.title', 'window.devicePixelRatio', 'globalThis', 'location.href',
  "document.visibilityState!=='visible'||!document.hasFocus()"];
export function ownScripts(max = 64) {
  const texts = new Set(BUILT_IN_OWN_SCRIPTS);
  return {
    register(text: string): void {
      if (!texts.has(text) && texts.size < max) texts.add(text);
    },
    isOwn: (source: string): boolean => texts.has(source),
  };
}

/** A control as an answer remembers it: enough to know it again (5.3). */
export const controlKey = (facts: ControlFacts | null, host: string) => JSON.stringify([host, facts?.tag, facts?.type, facts?.role, facts?.label, facts?.formMethod, facts?.iframe?.src]);

/**
 * What one answer covers (5.3), for one chat. A Confirm covers the same control reached again in the same tool call for
 * a second. A Cancel covers the gesture: the rest of that step is refused with no new card, and the same action again
 * within five seconds; the next step asks afresh. After a Confirm the control is read again, and a changed page stops it.
 */
export function answerCoverage(now: () => number = Date.now) {
  const confirmed = new Map<string, {toolCallId: string; at: number}>();
  let cancelledStep: string | undefined;
  const cancelled = new Map<string, number>();
  return {
    /** Whether the command may go on without a card, or is refused without one; undefined when it must ask. */
    covered(step: string, toolCallId: string, key: string): 'confirmed' | 'refused' | undefined {
      if (cancelledStep === step) return 'refused';
      const refusedAt = cancelled.get(key);
      if (refusedAt !== undefined && now() - refusedAt < CANCEL_REFUSES_MS) return 'refused';
      const yes = confirmed.get(key);
      if (yes && yes.toolCallId === toolCallId && now() - yes.at < CONFIRM_COVERS_MS) return 'confirmed';
      return undefined;
    },
    confirm(toolCallId: string, key: string) {
      confirmed.set(key, {toolCallId, at: now()});
    },
    cancel(step: string, key: string) {
      cancelledStep = step;
      cancelled.set(key, now());
    },
    /** After a Confirm: the control read again must be the one confirmed. */
    stillTheSame: (before: string, after: string) => before === after,
  };
}
