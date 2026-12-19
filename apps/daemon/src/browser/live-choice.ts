/// <reference lib="dom" />

export type Comparison = {
  group: string;
  rank: 'duration' | 'price';
  maxMinutes?: number;
  maxCents?: number;
  exclusive?: boolean;
};

const counts = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
const priceOrders = new Set(['cheapest', 'least expensive', 'lowest priced', 'lowest cost', 'lowest fare', 'lowest']);
const exclusiveOps = new Set(['under', 'below', 'less than', 'cheaper than']);

const COMPARISON = new RegExp(
  '^(?:on this (?:page|screen|list),? )?(?:choose|pick|select) (?:the )?'
  + '(?:(?<order>cheapest|least expensive|lowest priced|lowest cost|lowest fare|fastest|quickest|shortest) (?<group>[a-z]+(?: [a-z]+)??)|(?<bareOrder>lowest) (?<bareGroup>fare))'
  + '(?: (?:regardless of cost'
  + '|(?:that (?:delivers|arrives|takes) )?(?:(?<timeOp>within)|(?:in )?(?<boundTimeOp>at most|under|below|less than)) (?<number>\\d+|[a-z]+) (?<unit>day|hour|minute)s?'
  + '|(?:(?:for )?(?<priceOp>up to|at most|at or below|under|below|less than)|(?<cheaperOp>cheaper than)) (?:\\$(?<currency>\\d+(?:\\.\\d\\d)?)|(?<spoken>\\d+(?:\\.\\d\\d)?) dollars?)'
  + '))?$',
);

/** Parse only complete, explicit selection requests. Qualifiers we cannot account for
 * stay with the model. Price limits are in the same dollar currency as the list. */
export function comparison(command: string): Comparison | undefined {
  const lower = command.toLowerCase();
  const groups = COMPARISON.exec(lower)?.groups;
  if (!groups) return;
  const order = groups.order ?? groups.bareOrder;
  const group = groups.group ?? groups.bareGroup;
  if (!group || !order) return;
  const rank = priceOrders.has(order) ? 'price' : 'duration';
  if (rank === 'price' && lower.endsWith('regardless of cost')) return;
  const {number, unit, currency, spoken} = groups;
  if (number) {
    const count = /^\d+$/.test(number) ? Number(number) : counts.indexOf(number);
    const maxMinutes = count * (unit === 'day' ? 1440 : unit === 'hour' ? 60 : 1);
    if (count <= 0 || !Number.isSafeInteger(maxMinutes)) return;
    const exclusive = exclusiveOps.has(groups.boundTimeOp ?? '');
    return {rank, group, maxMinutes, ...(exclusive ? {exclusive: true} : {})};
  }
  const amount = currency ?? spoken;
  if (amount) {
    const [whole, fraction] = amount.split('.');
    const maxCents = Number(whole) * 100 + Number(fraction ?? 0);
    if (!Number.isSafeInteger(maxCents)) return;
    const exclusive = exclusiveOps.has(groups.priceOp ?? groups.cheaperOp ?? '');
    return {rank, group, maxCents, ...(exclusive ? {exclusive: true} : {})};
  }
  return {rank, group};
}

type State = {selection?: {id: string; node: WeakRef<Element>; data: string}};
type Query = {choice: Comparison; id: string; verify?: boolean};

/** Runs entirely in the isolated page world. Read visible rows from one labeled
 * collection. Never run the site's JS or use its text as a command or a selector.
 * The normal locator and approval path perform the actual input. */
export function readChoice(state: State, {choice, id, verify}: Query) {
  const clean = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase();
  const visible = (el: HTMLElement) => el.checkVisibility({opacityProperty: true, visibilityProperty: true}) && !!el.getClientRects().length;
  const names = [choice.group, choice.group + 's'].flatMap(name => [name, 'compare ' + name]);
  const headings = [...document.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6,legend,caption')]
    .filter(h => visible(h) && names.includes(clean(h.innerText)));
  if (headings.length !== 1) return;
  const heading = headings[0]!;
  const section = heading.parentElement;
  if (!section || section.querySelector('iframe,[aria-busy="true"]')) return;
  const rows = [...section.querySelectorAll<HTMLElement>(':scope > p,:scope > article,:scope > li,:scope > ul > li,:scope > ol > li,:scope > tbody > tr')];
  if (rows.length < 2 || section.querySelectorAll('button').length !== rows.length) return;
  const ranked = [];
  for (const row of rows) {
    const buttons = row.querySelectorAll('button');
    const button = buttons[0];
    if (!visible(row) || buttons.length !== 1 || !button || !visible(button) || button.disabled || button.form ||
        button.hasAttribute('aria-label') || button.hasAttribute('aria-labelledby') || button.hasAttribute('role')) return;
    const label = button.innerText.trim();
    const name = /^(?:choose|select|pick) (.+)$/i.exec(label)?.[1];
    const text = row.innerText.trim();
    if (!name || !text.endsWith(label)) return;
    const fields = text.slice(0, -label.length).trim().split(/\s*[·|\t\n]\s*/);
    if (clean(fields.shift() ?? '') !== clean(name)) return;
    let price: number | undefined, duration: number | undefined;
    for (const field of fields) {
      const dollars = /^\$(\d+)(?:\.(\d{2}))?$/.exec(field);
      const time = /^(\d+) (minute|hour|day)s?$/i.exec(field);
      if (dollars && price === undefined) price = Number(dollars[1]) * 100 + Number(dollars[2] ?? 0);
      else if (time && duration === undefined) {
        const unit = time[2]!.toLowerCase();
        duration = Number(time[1]) * (unit === 'day' ? 1440 : unit === 'hour' ? 60 : 1);
      } else if (!/^[a-z]+$/i.test(field)) return;
    }
    if (price === undefined || duration === undefined || !Number.isSafeInteger(price) || !Number.isSafeInteger(duration)) return;
    const withinPrice = choice.maxCents === undefined || (choice.exclusive ? price < choice.maxCents : price <= choice.maxCents);
    const withinDuration = choice.maxMinutes === undefined || (choice.exclusive ? duration < choice.maxMinutes : duration <= choice.maxMinutes);
    if (withinPrice && withinDuration) {
      ranked.push({label, button, score: choice.rank === 'duration' ? duration : price});
    }
  }
  ranked.sort((a, b) => a.score - b.score);
  const winner = ranked[0];
  if (!winner || winner.score === ranked[1]?.score) return;
  const data = section.innerText;
  if (verify) {
    if (state.selection?.id !== id || state.selection.node.deref() !== winner.button || state.selection.data !== data) return;
  } else state.selection = {id, node: new WeakRef(winner.button), data};
  return winner.label;
}
