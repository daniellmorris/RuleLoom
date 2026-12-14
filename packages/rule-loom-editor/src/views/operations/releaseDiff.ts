export function releaseDiff(before: string, after: string): string {
  if (before === after) return '';
  const oldLines = before.split('\n');
  const newLines = after.split('\n');
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  return [
    ...oldLines.slice(Math.max(start - 3, 0), start).map((line) => `  ${line}`),
    ...oldLines.slice(start, oldEnd).map((line) => `- ${line}`),
    ...newLines.slice(start, newEnd).map((line) => `+ ${line}`),
    ...oldLines.slice(oldEnd, oldEnd + 3).map((line) => `  ${line}`),
  ].join('\n');
}
