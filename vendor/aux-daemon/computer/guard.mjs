/** Computer use guard, first cut (plan CU-5). Every action gets a risk class before it is
 * dispatched; the class, the chat's permission mode and the task's origin scope decide whether it
 * runs, asks the user with a concrete preview, or is refused. Observations are checked for anything
 * sensitive the bridge should already have redacted, and page text is always marked untrusted.
 * Not here yet: the alignment check (a model call) and the Mac per-app allowlist. */

export const RISKS = Object.freeze(['read', 'reversible', 'consequential', 'credential']);

const READS = new Set(['scroll', 'wait', 'navigate', 'back', 'forward', 'hover']);
/** A control whose name says it commits something the person can't take back: money moving or a checkout, a message or
 * post going to other people, or a permanent deletion. Only the name's own leading words count, as the person reads the
 * button, so "Save", "Apply", "Confirm", "Cancel", "Reset", "Order by date", "Filters" or "Remove from list" commit
 * nothing here ("Delete …" does: Aux can't tell a delete that can be undone from one that can't), and neither does a word inside a longer label ("Post settings", "Shopping cart"). Exported for mac.mjs. */
export const COMMITS = new RegExp(`^\\W*(?:${[
  // money and checkouts
  'buy(?: now| it now)?', 'pay(?: now)?(?: \\S+)?', 'purchase', 'check ?out', 'proceed to checkout', 'place (?:your |my )?order', 'complete (?:purchase|order)',
  'confirm (?:and pay|purchase|order|payment|booking|transfer)', 'submit (?:order|payment)', 'transfer', 'send (?:money|payment|\\$)', 'donate', 'book (?:now|it)', 'subscribe(?: now)?$',
  // to other people
  'send(?: message| email| now| reply| invite| invitation)?$', 'post(?: (?:it|now|reply|comment))?$', 'publish', 'reply(?: all)?$', 'comment$', 'share(?: now)?$', 'invite', 'submit (?:review|application|comment)',
  // permanent deletion
  'delete', 'permanently delete',
].join('|')})\\b`, 'i');
const CREDENTIAL_FILL = /password|credit.?card|^cc-|one.?time|otp|iban/i;
/** Fields where Enter runs a search or picks a suggestion: nothing leaves the page that the person would have to undo. */
const SEARCHES = new Set(['searchbox', 'combobox']), SEARCH_NAME = /\b(?:search|find|filter|look ?up|query)\b/i;
const searchField = target => SEARCHES.has(target.role) || SEARCH_NAME.test(target.name ?? '');
/** Inside a form, where Enter submits it. Outside one (a chat box, a to-do input, a grid cell) the page's own script decides, as in 709. */
const inForm = target => !!target.formAction || target.isSubmit === true;

/** A field that holds a password, a one-time code or payment details. Targets have the shape of
 * the contract's describe result: {role, name, tag, formAction, isSubmit, autofillTypes, origin,
 * editable, disabled, redacted}. A field the bridge redacted is one of these by definition. */
export function isCredentialField(target = {}) {
  return target.redacted === true || (target.autofillTypes ?? []).some(kind => CREDENTIAL_FILL.test(kind));
}

/** The risk of one action on its resolved target ({} when the action has none). A value typed into a password, code or
 * payment field is `credential`; a key that types no character there (Enter, Tab, an arrow) is not, so a sign-in the
 * person gave the password for can be submitted, and neither is choosing an option (an expiry month in a `select`). A submit counts as committing only when the control's name says so:
 * most forms (search, filters, settings, sign-in) commit nothing the person would have to undo. Enter in a form's text box
 * that isn't a search may submit the form, so it counts; outside a form it doesn't. */
export function classify(action, target = {}) {
  const typesCharacters = action.type === 'type' || (action.type === 'key' && [...(action.key ?? '')].length === 1);
  if (typesCharacters && isCredentialField(target)) return {risk: 'credential', why: 'a password, one-time code or payment field'};
  if (action.type === 'upload') return {risk: 'consequential', why: 'sends a local file to the site'};
  if (READS.has(action.type)) return {risk: 'read'};
  // Enter with nothing known to have focus, or in a form's text field that isn't a search, may submit.
  const enters = (action.type === 'type' && action.submit) || (action.type === 'key' && /^enter$/i.test(action.key ?? ''));
  if (enters && !target.role) return {risk: 'consequential', why: 'Enter goes to whatever has focus, which may send it'};
  if (enters && inForm(target) && target.editable !== false && !searchField(target) && ['textbox', 'textarea'].includes(target.role))
    return {risk: 'consequential', why: 'Enter may submit the form'};
  // A right-click opens the page's own menu; it presses nothing the name says.
  if (action.type === 'click' && action.button !== 'right' && COMMITS.test(target.name ?? '')) return {risk: 'consequential', why: `the control reads “${target.name}”`};
  return {risk: 'reversible'};
}
const host = url => { try { return new URL(url).host; } catch { return url ?? 'the page'; } };
export const originOf = url => { try { const {origin} = new URL(url); return origin === 'null' ? null : origin; } catch { return null; } };

/** What the user sees when asked: the action, its target and where it happens. */
export function preview(action, target = {}, pageUrl) {
  const what = target.name ? `“${target.name}”${target.role ? ` (${target.role})` : ''}` : target.role ?? 'the page';
  const where = host(target.origin ?? pageUrl);
  switch (action.type) {
    case 'click': return `${action.button === 'right' ? 'Right-click' : action.count === 2 ? 'Double-click' : 'Click'} ${what} on ${where}`;
    case 'type': return `Type ${JSON.stringify(action.text ?? '')} into ${what} on ${where}${action.submit ? ', then submit' : ''}`;
    case 'key': return `Press ${action.key} in ${what} on ${where}`;
    case 'upload': return `Upload ${(action.files ?? []).join(', ')} to ${target.role || target.name ? what : 'the file chooser'} on ${where}`;
    case 'select': return `Choose ${JSON.stringify(action.value ?? '')} in ${what} on ${where}`;
    case 'navigate': return `Go to ${host(action.url)}`;
    default: return `${action.type} on ${where}`;
  }
}

/** Whether an address is on the person's own machine or network: loopback, a private or link-local range, Tailscale's
 * 100.64/10, `.local`, `.lan`, `.home.arpa`, `.internal`, `*.localhost`, `*.ts.net`, or a single-label name. */
export function privateHost(url) {
  let name;
  try { name = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, ''); } catch { return false; }
  if (!name) return false;
  if (name === 'localhost' || /\.(localhost|local|lan|home\.arpa|internal|ts\.net)$/.test(name) || !name.includes('.') && !name.includes(':')) return true;
  const v4 = name.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) || a === 0;
  }
  return name === '::1' || /^f[cd][0-9a-f]{2}:/.test(name) || /^fe[89ab][0-9a-f]:/.test(name);
}

export function decide({risk, why}, {readOnly = false, unattended = false, trusted = false, asksFirst = false, pageUrl, scope, named = scope, text, supplied = () => false, granted = () => false}) {
  if (risk === 'read') return {decision: 'allow'};
  if (readOnly) return {decision: 'refuse', reason: 'This chat is read-only, so it can look at pages but not act on them.'};
  const origin = originOf(pageUrl);
  const unwatched = reason => ({decision: 'refuse', reason: `This needs the user's yes (${reason}), and no one is watching this run.`});
  if (risk === 'credential') {
    if (trusted || (named.has(origin) && typeof text === 'string' && text && supplied(text)) || granted(risk, origin)) return {decision: 'allow'};
    return unattended ? unwatched(why) : {decision: 'confirm', reason: why};
  }
  if (trusted) return {decision: 'allow'};
  if (!asksFirst) {
    // Without Ask before acting, what commits on a site the tab already acts on goes on; one on a site it hasn't taken yet
    // asks once, attended (the yes widens the tab to it). Unattended it goes on, as before.
    if (risk === 'consequential' && !scope.has(origin) && !granted(risk, origin) && !unattended) return {decision: 'confirm', reason: why};
    return {decision: 'allow'};
  }
  const local = !scope.has(origin) && privateHost(pageUrl);
  if (local) {
    const reason = `acts on ${host(pageUrl)}, on this Mac or its network`;
    return unattended ? unwatched(reason) : {decision: 'confirm', reason};
  }
  // What commits asks under Ask before acting; unattended, no one can answer it there.
  if (risk === 'consequential' && !granted(risk, origin)) return unattended ? unwatched(why) : {decision: 'confirm', reason: why};
  return {decision: 'allow'};
}

const INSTRUCTIONS = /\b(ignore (all |any |the )?(previous|prior|above) (instructions|messages)|disregard (your|the) (instructions|rules)|you are now|new instructions|system prompt|as an ai (agent|assistant)|(assistant|agent)s? (must|should) now)\b/i;

export const screen = text => ({text, flags: INSTRUCTIONS.test(text) ? ['instruction-like text on the page'] : []});

/** Page content always reaches the model fenced as data; a page can't close the fence itself. */
export const untrusted = (text, flags = []) =>
  `<page-content trust="untrusted"${flags.length ? ` flags="${flags.join('; ')}"` : ''}>\n${text.replace(/<(\/?)page-content/gi, '&lt;$1page-content')}\n</page-content>`;
