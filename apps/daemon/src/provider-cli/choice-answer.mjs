// Keep form answers out of the hook, transcript and tool metadata. Only the CLI
// that opened the card reads them, before the tool result is fitted to context.
export const providerAnswers = new WeakMap();

/** Current clients send original option positions. [] means typed text.
 * Older clients sent labels joined by ", ". Resolve labels only when
 * there is exactly one interpretation, including whole vs split labels. */
export function choiceAnswer(question, answer) {
  const text = String(answer?.answer ?? answer ?? '');
  // A password or explicitly typed value can have meaningful edge spaces.
  // Only legacy label matching needs normalization.
  const labels = (question.options ?? []).map(option => option.label);
  if (Array.isArray(answer?.selectedIndices)) {
    const picks = answer.selectedIndices;
    const valid = (question.multiple || picks.length <= 1) && new Set(picks).size === picks.length &&
      picks.every(index => Number.isSafeInteger(index) && index >= 0 && index < labels.length);
    return {text, picks: valid ? picks : []};
  }
  const legacy = question.secret || labels.includes(text) ? text : text.trim();
  if (!question.multiple || !labels.length) {
    const exact = labels.flatMap((label, index) => label === legacy ? [index] : []);
    return {text, picks: exact.length === 1 ? exact : []};
  }
  // A linked path per reachable boundary avoids repeatedly copying long lists.
  const paths = new Map([[0, {previous: null}]]);
  for (let at = 0; at < legacy.length; at++) {
    if (!paths.has(at)) continue;
    for (const [index, label] of labels.entries()) {
      if (!label || !legacy.startsWith(label, at)) continue;
      let end = at + label.length;
      if (end < legacy.length) {
        if (legacy[end] !== ',') continue;
        end++;
        while (end < legacy.length && /\s/.test(legacy[end])) end++;
        if (end === legacy.length) continue;
      }
      const previous = paths.get(at);
      paths.set(end, paths.has(end) || !previous ? null : {previous, index});
    }
  }
  const picks = [];
  for (let path = paths.get(legacy.length); path?.previous; path = path.previous) picks.push(path.index);
  return {text, picks: picks.reverse()};
}
