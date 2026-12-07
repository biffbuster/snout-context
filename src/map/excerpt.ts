/** Bound an excerpt without silently changing the line numbers of omitted text. */
export function numberedExcerpt(lines: string[], from: number, end: number, maxLine = 640) {
  const rows: string[] = [];
  let chars = 0;
  for (let line = from; line <= end; line++) {
    const text = lines[line - 1]!;
    const prefix = String(line) + ": ";
    const room = Math.min(maxLine, 3_600 - chars - prefix.length - 1);
    if (room < 40) break;
    const row = prefix + (text.length > room ? text.slice(0, room - 1) + "…" : text);
    rows.push(row);
    chars += row.length + 1;
  }
  return { body: rows.join("\n"), last: from + rows.length - 1 };
}
