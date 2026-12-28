// Guides are recommendations over a revision-pinned GitHub diff, sized to the model that writes them. Paths, sides,
// coordinates and excerpts are always rebuilt from GitHub's diff.
const shortened = (value, max) => typeof value === 'string' ? value.replace(/\p{Cc}/gu, ' ').trim().slice(0, max) : '';

const changesOf = file => file.hunks.flatMap(({lines}) => lines.flatMap(line => {
  const side = line.text.startsWith('+') ? 'RIGHT' : line.text.startsWith('-') ? 'LEFT' : undefined;
  return side ? [{side, line: side === 'RIGHT' ? line.right : line.left, text: line.text.slice(0, 240)}] : [];
}));

// Give each file an equal share of changed lines. If even one per file won't fit,
// select a subset with real changes before spending any space on metadata alone.
function fitChanges(files, changes, maxBytes) {
  const rows = cap => files.map((file, index) => ({path: file.path, status: file.status, changes: changes[index].slice(0, cap)}));
  let low = 0, high = Math.max(0, ...changes.map(each => each.length));
  while (low < high) {
    const cap = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(JSON.stringify(rows(cap))) <= maxBytes) low = cap;
    else high = cap - 1;
  }
  if (low) return rows(low);
  const listed = [];
  let bytes = 2;
  const order = files.map((_, index) => index).sort((a, b) => Number(!changes[a].length) - Number(!changes[b].length));
  for (const index of order) {
    const {path, status} = files[index], row = {path, status, changes: []};
    let added = Buffer.byteLength(JSON.stringify(row)) + (listed.length ? 1 : 0);
    if (bytes + added > maxBytes) continue;
    if (changes[index].length) {
      // The first line can be much longer than the useful changes below it.
      const line = changes[index].find(change => bytes + added + Buffer.byteLength(JSON.stringify(change)) <= maxBytes);
      if (!line) continue;
      row.changes.push(line);
      added += Buffer.byteLength(JSON.stringify(line));
    }
    listed.push(row);
    bytes += added;
  }
  return listed;
}

export function reviewGuideInput(files, maxBytes) {
  return fitChanges(files, files.map(changesOf), maxBytes);
}

/** Count the complete JSON request, including the title, and record what the model actually saw. */
export function reviewGuideRequest(files, title, maxBytes, totals = {}) {
  const overhead = Buffer.byteLength(JSON.stringify({title, files: []})) - 2;
  const changes = files.map(changesOf);
  const selected = fitChanges(files, changes, maxBytes - overhead);
  const lines = selected.reduce((n, row) => n + row.changes.length, 0);
  if (!selected.length || (!lines && changes.some(each => each.length))) return undefined;
  // GitHub may supply file metadata without a patch, or fewer files than the
  // whole PR. Count those omissions too, even if all available lines fit.
  const totalFiles = Math.max(files.length, totals.files ?? 0);
  const reportedLines = changes.reduce((n, each, i) => n + Math.max(each.length, files[i].changedLines ?? 0), 0);
  const totalLines = Math.max(reportedLines, totals.lines ?? 0);
  const partial = lines < totalLines || selected.length < totalFiles;
  const coverage = partial ? {files: selected.length, totalFiles, lines, totalLines} : undefined;
  return {json: JSON.stringify({title, files: selected}), coverage};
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
