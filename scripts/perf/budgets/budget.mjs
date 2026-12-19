// The chat's speed budgets (budgets.json): each measure's baseline, as measured on a developer's Apple silicon Mac, and its margin. A
// measure's budget is its baseline plus the margin (a share of the baseline), and never less than the baseline plus its
// slack (the least headroom, in the measure's own unit, which keeps a small baseline from failing on noise alone).

/** The most a measure may be: the baseline with its margin, or with its slack where that is more. */
export const budgetOf = ({baseline, margin, slack = 0}) => Math.max(baseline * (1 + margin), baseline + slack);

/** Each budgeted measure against what was measured: over when above its budget, or when it was not measured at all. */
export function compare(budgets, measured) {
  return Object.entries(budgets).map(([key, entry]) => {
    const value = measured[key], budget = budgetOf(entry);
    return {key, label: entry.label, unit: entry.unit, baseline: entry.baseline, budget, measured: value ?? null, over: typeof value !== 'number' || value > budget};
  });
}

const shown = value => (value === null ? 'not measured' : Number.isInteger(value) ? String(value) : value.toFixed(1));

/** The rows as a Markdown table. */
export const table = rows => [
  '| measure | unit | baseline | budget | measured | |',
  '|---|---|---|---|---|---|',
  ...rows.map(row => `| ${row.label} | ${row.unit} | ${shown(row.baseline)} | ${shown(row.budget)} | ${shown(row.measured)} | ${row.over ? 'OVER' : 'ok'} |`),
].join('\n');
