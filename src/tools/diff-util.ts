/**
 * A compact, dependency-free line-based diff for previews (LCS).
 */
export function simpleDiff(before: string, after: string, label = 'file'): string {
  if (before === after) return `--- ${label}\n(no changes)`;
  const a = before.split('\n');
  const b = after.split('\n');
  const n = a.length;
  const m = b.length;

  // LCS table (kept small enough for typical files)
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }

  const lines: string[] = [`--- ${label} (before)`, `+++ ${label} (after)`];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      lines.push(`  ${a[i]}`);
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      lines.push(`- ${a[i]}`);
      i++;
    } else {
      lines.push(`+ ${b[j]}`);
      j++;
    }
  }
  while (i < n) lines.push(`- ${a[i++]}`);
  while (j < m) lines.push(`+ ${b[j++]}`);

  // Keep the leading preview unless it hides the first edit or splits its remove/add pair.
  const limit = 400;
  if (lines.length > limit) {
    const firstEdit = lines.findIndex((line, index) => index >= 2 && !line.startsWith('  '));
    let end = limit;
    let preview: string[];
    let start = firstEdit >= limit ? firstEdit - 3 : 2;
    let firstAdd = firstEdit;
    while (lines[firstAdd]?.startsWith('- ')) firstAdd++;
    let editEnd = firstAdd;
    while (lines[editEnd]?.startsWith('+ ')) editEnd++;
    if (firstAdd > firstEdit && editEnd > firstAdd && editEnd > limit) {
      const room = limit - 3; // two headers and the omitted-prefix marker
      if (editEnd - firstEdit <= room) {
        // Keep the entire replacement, dropping up to three context lines if needed.
        start = Math.max(firstEdit - 3, editEnd - room);
      } else if (firstAdd >= limit) {
        // Too large to fit: show both sides of the transition, not just a deletion.
        start = Math.max(firstEdit - 3, firstAdd - Math.floor(room / 2));
      }
    }
    if (start > 2) {
      preview = [...lines.slice(0, 2), `... (${start - 2} earlier lines omitted)`];
      end = Math.min(lines.length, start + limit - preview.length);
      preview.push(...lines.slice(start, end));
    } else {
      preview = lines.slice(0, end);
    }
    if (end < lines.length) preview.push(`... (${lines.length - end} more lines)`);
    return preview.join('\n');
  }
  return lines.join('\n');
}
