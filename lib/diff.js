// Parses the `patch` strings GitHub returns and answers "can a comment go here?".

export function parsePatch(patch) {
  const hunks = [];
  let hunk, oldNo, newNo;
  for (const line of (patch ?? '').split('\n')) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) {
      oldNo = Number(header[1]);
      newNo = Number(header[2]);
      hunk = { header: line, rows: [] };
      hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    const text = line.slice(1).replace(/\r$/, '');
    if (line[0] === '+') hunk.rows.push({ type: 'add', old: null, new: newNo++, text });
    else if (line[0] === '-') hunk.rows.push({ type: 'del', old: oldNo++, new: null, text });
    else if (line[0] === ' ') hunk.rows.push({ type: 'ctx', old: oldNo++, new: newNo++, text });
    // Anything else is "\ No newline at end of file".
  }
  return hunks;
}

const sideKey = (side) => (side === 'LEFT' ? 'old' : 'new');
const sideRows = (hunk, side) => hunk.rows.filter((r) => r[sideKey(side)] !== null);

/** Text of lines start..end, or null unless the whole range sits inside one hunk (GitHub's rule). */
export function rangeText(file, side, start, end) {
  const key = sideKey(side);
  for (const hunk of file.hunks) {
    const rows = sideRows(hunk, side);
    const from = rows.findIndex((r) => r[key] === start);
    const to = rows.findIndex((r) => r[key] === end);
    if (from !== -1 && to >= from) return rows.slice(from, to + 1).map((r) => r.text).join('\n');
  }
  return null;
}

/** Where `snippet` now lives, or null if it is gone or appears more than once. */
export function relocate(file, side, snippet) {
  const key = sideKey(side);
  const wanted = snippet.split('\n');
  const matches = [];
  for (const hunk of file.hunks) {
    const rows = sideRows(hunk, side);
    for (let i = 0; i + wanted.length <= rows.length; i++) {
      if (wanted.every((text, j) => rows[i + j].text === text)) {
        matches.push({ start: rows[i][key], end: rows[i + wanted.length - 1][key] });
      }
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

/** "10-24, 60-71": the commentable lines, used in error messages so agents can correct themselves. */
export function describeRanges(file, side) {
  const key = sideKey(side);
  return file.hunks
    .map((h) => sideRows(h, side))
    .filter((rows) => rows.length)
    .map((rows) => `${rows[0][key]}-${rows.at(-1)[key]}`)
    .join(', ');
}

/** Plain-text diff with explicit side and line number on every row, so agents don't have to count. */
export function annotate(files) {
  return files
    .map((file) => {
      const renamed = file.previousPath ? ` (was ${file.previousPath})` : '';
      const head = `=== ${file.path} [${file.status}]${renamed}`;
      if (!file.hunks.length) return `${head}\n(no text diff available, cannot be commented on)`;
      const body = file.hunks.flatMap((h) => [
        h.header,
        ...h.rows.map((r) => {
          const [side, no, mark] = r.type === 'del' ? ['LEFT ', r.old, '-'] : ['RIGHT', r.new, r.type === 'add' ? '+' : ' '];
          return `${side} ${String(no).padStart(5)} ${mark} ${r.text}`;
        }),
      ]);
      return [head, ...body].join('\n');
    })
    .join('\n\n');
}
