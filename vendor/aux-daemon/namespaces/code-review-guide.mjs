// Guides are recommendations over a revision-pinned GitHub diff, sized to the model that writes them. Paths, sides,
// coordinates and excerpts are always rebuilt from GitHub's diff.
const shortened = (value, max) => typeof value === 'string' ? value.replace(/\p{Cc}/gu, ' ').trim().slice(0, max) : '';

const changesOf = file => file.hunks.flatMap(({lines}) => lines.flatMap(line => {
  const side = line.text.startsWith('+') ? 'RIGHT' : line.text.startsWith('-') ? 'LEFT' : undefined;
  return side ? [{side, line: side === 'RIGHT' ? line.right : line.left, text: line.text.slice(0, 240)}] : [];
}));

/** The changed files as the guide reads them, within `maxBytes` of JSON: every file with as many of its changed lines as
 * fit, the same number from each (all of them when the whole diff fits); when even the paths alone do not fit, the files
 * that do. */
export function reviewGuideInput(files, maxBytes) {
  const changes = files.map(changesOf);
  const rows = cap => files.map((file, index) => ({path: file.path, status: file.status, changes: changes[index].slice(0, cap)}));
  const fits = cap => Buffer.byteLength(JSON.stringify(rows(cap))) <= maxBytes;
  let low = 0, high = Math.max(0, ...changes.map(each => each.length));
  while (low < high) {
    const cap = Math.ceil((low + high) / 2);
    if (fits(cap)) low = cap;
    else high = cap - 1;
  }
  if (fits(low)) return rows(low);
  const listed = [];
  let bytes = 2;
  for (const row of rows(0)) {
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > maxBytes) break;
    listed.push(row);
  }
  return listed;
}

function anchorOf(file, raw) {
  const {side, line, startLine = line} = raw;
  if (side !== 'LEFT' && side !== 'RIGHT' || !Number.isInteger(line) || !Number.isInteger(startLine) ||
      startLine < 1 || line < startLine || line - startLine > 12) return undefined;
  const key = side === 'LEFT' ? 'left' : 'right';
  for (const hunk of file.hunks) {
    const excerpt = hunk.lines.filter(each => each[key] >= startLine && each[key] <= line);
    if (excerpt.length === line - startLine + 1) return {side, line, startLine, excerpt: excerpt.map(each => each.text.slice(0, 380)).join('\n')};
  }
}

export function normalizeReviewGuide(text, files) {
  if (typeof text !== 'string') throw Error('The review guide did not return valid sections.');
  let found;
  try { found = JSON.parse(text.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, '')); }
  catch { throw Error('The review guide did not return valid sections.'); }
  if (!Array.isArray(found?.stops)) throw Error('The review guide did not return valid sections.');
  const remaining = new Map(files.map(file => [file.path, file])), stops = [];
  for (const stop of found.stops.slice(0, 28)) {
    const title = shortened(stop?.title, 100), reason = shortened(stop?.reason, 700), question = shortened(stop?.question, 350);
    if (!title || !Array.isArray(stop?.files)) continue;
    const assigned = [];
    for (const raw of stop.files) {
      const file = remaining.get(raw?.path);
      if (!file) continue;
      const anchor = anchorOf(file, raw);
      assigned.push({path: file.path, ...anchor ? {anchor} : {}});
      remaining.delete(file.path);
    }
    if (assigned.length) stops.push({title, reason, ...question ? {question} : {}, files: assigned});
  }
  if (!stops.length) throw Error('The review guide did not identify any changed files.');
  if (remaining.size) stops.push({files: [...remaining.keys()].map(path => ({path}))});
  return stops;
}
