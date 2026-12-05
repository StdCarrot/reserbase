interface LineEdit {
  readonly prefix: "+" | "-";
  readonly line: string;
  readonly oldIndex: number;
  readonly newIndex: number;
}

function lines(content: string) {
  return content.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
}

function previousDiagonal(frontier: ReadonlyMap<number, number>, diagonal: number, depth: number) {
  const left = frontier.get(diagonal - 1) ?? -1;
  const down = frontier.get(diagonal + 1) ?? -1;
  return diagonal === -depth || (diagonal !== depth && left < down)
    ? diagonal + 1
    : diagonal - 1;
}

function traceEdits(
  oldLines: readonly string[],
  newLines: readonly string[],
  trace: readonly ReadonlyMap<number, number>[],
) {
  const edits: LineEdit[] = [];
  let oldIndex = oldLines.length;
  let newIndex = newLines.length;
  // Each frontier records the furthest reachable old line at its diagonal.
  // Backtracking skips every matched line and retains only insertions and deletions.
  for (let depth = trace.length - 1; depth > 0; depth -= 1) {
    const diagonal = oldIndex - newIndex;
    const previous = previousDiagonal(trace[depth], diagonal, depth);
    const oldStart = trace[depth].get(previous)!;
    const newStart = oldStart - previous;
    if (previous > diagonal) {
      edits.push({ prefix: "+", line: newLines[newStart], oldIndex: oldStart, newIndex: newStart });
    } else {
      edits.push({ prefix: "-", line: oldLines[oldStart], oldIndex: oldStart, newIndex: newStart });
    }
    oldIndex = oldStart;
    newIndex = newStart;
  }
  return edits.reverse();
}

function lineEdits(oldLines: readonly string[], newLines: readonly string[]): LineEdit[] {
  if (oldLines.length === 0) {
    return newLines.map((line, newIndex) => ({ prefix: "+", line, oldIndex: 0, newIndex }));
  }
  if (newLines.length === 0) {
    return oldLines.map((line, oldIndex) => ({ prefix: "-", line, oldIndex, newIndex: 0 }));
  }
  // Myers' shortest edit search uses a bounded number of frontiers. A composition
  // changes only its declarations and adds a small wrapper, regardless of file size.
  const trace: ReadonlyMap<number, number>[] = [];
  let frontier = new Map([[1, 0]]);
  for (let depth = 0; depth <= 256; depth += 1) {
    trace.push(frontier);
    const next = new Map<number, number>();
    for (let diagonal = -depth; diagonal <= depth; diagonal += 2) {
      const previous = previousDiagonal(frontier, diagonal, depth);
      let oldIndex = frontier.get(previous)! + (previous < diagonal ? 1 : 0);
      let newIndex = oldIndex - diagonal;
      while (oldIndex < oldLines.length && newIndex < newLines.length
        && oldLines[oldIndex] === newLines[newIndex]) {
        oldIndex += 1;
        newIndex += 1;
      }
      if (oldIndex >= oldLines.length && newIndex >= newLines.length) {
        return traceEdits(oldLines, newLines, trace);
      }
      next.set(diagonal, oldIndex);
    }
    frontier = next;
  }
  throw new Error("Installation changes are too extensive for a focused preview.");
}

export function zeroContextHunks(before: string | undefined, after: string) {
  const edits = lineEdits(lines(before ?? ""), lines(after));
  const chunks: string[] = [];
  for (let index = 0; index < edits.length;) {
    const start = edits[index];
    let oldCount = 0;
    let newCount = 0;
    const patch: string[] = [];
    while (index < edits.length) {
      const { oldIndex, newIndex, line, prefix } = edits[index];
      if (oldIndex !== start.oldIndex + oldCount || newIndex !== start.newIndex + newCount) break;
      if (prefix === "+") newCount += 1;
      else oldCount += 1;
      patch.push(before === undefined
        ? prefix + line + (line.endsWith("\n") ? "" : "\n\\ No newline at end of file\n")
        : prefix + "[Host source omitted]\n");
      index += 1;
    }
    const oldStart = start.oldIndex + Number(oldCount > 0);
    const newStart = start.newIndex + Number(newCount > 0);
    chunks.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n`, ...patch);
  }
  return chunks.join("");
}
