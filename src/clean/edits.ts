import ts from 'typescript';

export interface TextEdit {
  start: number;
  end: number;
  text: string;
}

/** Apply non-overlapping edits. Overlap is a bug in the caller, so it throws. */
export function applyEdits(text: string, edits: TextEdit[]): string {
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < sorted.length; i++) {
    const previous = sorted[i - 1]!;
    const current = sorted[i]!;
    if (current.start < previous.end) {
      throw new Error(`overlapping edits at ${previous.start}-${previous.end} and ${current.start}-${current.end}`);
    }
  }
  let out = text;
  for (const edit of sorted.reverse()) out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  return out;
}

/** Drop edits nested inside another edit's range; the outer one wins. */
export function outermost(edits: TextEdit[]): TextEdit[] {
  const sorted = [...edits].sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: TextEdit[] = [];
  for (const edit of sorted) {
    const last = kept[kept.length - 1];
    if (last && edit.start < last.end) continue;
    kept.push(edit);
  }
  return kept;
}

/**
 * Range that removes a whole statement. When it sits alone on its lines,
 * the lines go too, so no blank gap is left behind.
 */
export function statementRange(sourceFile: ts.SourceFile, node: ts.Node): { start: number; end: number } {
  const text = sourceFile.text;
  let start = node.getStart(sourceFile);
  let end = node.end;
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const before = text.slice(lineStart, start);
  let lineEnd = text.indexOf('\n', end);
  if (lineEnd === -1) lineEnd = text.length;
  const after = text.slice(end, lineEnd);
  if (/^[ \t]*$/.test(before) && /^[ \t]*(\r)?$/.test(after)) {
    start = lineStart;
    end = Math.min(lineEnd + 1, text.length);
    // Blank line above and below: removing the statement would leave two
    // in a row, so take one of them too.
    const blankAbove = start === 0 || /\n[ \t]*\r?\n$/.test(text.slice(0, start));
    const blankBelow = /^[ \t]*\r?\n/.exec(text.slice(end));
    if (blankAbove && blankBelow) end += blankBelow[0].length;
  }
  return { start, end };
}

/** Range removing one element of a comma-separated list, with its comma. */
export function listElementRange(sourceFile: ts.SourceFile, elements: readonly ts.Node[], index: number): { start: number; end: number } {
  const ranges = listRemovalRanges(sourceFile, elements, new Set([index]));
  return ranges ? ranges[0]! : { start: elements[index]!.getStart(sourceFile), end: elements[index]!.end };
}

/**
 * Ranges removing several elements of a comma-separated list with their
 * commas, or undefined when every element goes (the caller then removes the
 * whole construct). Adjacent removals are merged into runs so ranges never
 * overlap:
 * - a run followed by a kept element removes "a, b, " up to that element;
 * - a run at the end removes ", a, b" back to the last kept element.
 */
export function listRemovalRanges(sourceFile: ts.SourceFile, elements: readonly ts.Node[], remove: Set<number>): { start: number; end: number }[] | undefined {
  if (elements.every((_, i) => remove.has(i))) return undefined;
  const ranges: { start: number; end: number }[] = [];
  for (let i = 0; i < elements.length; i++) {
    if (!remove.has(i)) continue;
    let j = i;
    while (j + 1 < elements.length && remove.has(j + 1)) j++;
    if (j < elements.length - 1) {
      ranges.push({ start: elements[i]!.getStart(sourceFile), end: elements[j + 1]!.getStart(sourceFile) });
    } else {
      ranges.push({ start: elements[i - 1]!.end, end: elements[j]!.end });
    }
    i = j;
  }
  return ranges;
}

export function indentationAt(text: string, position: number): string {
  const lineStart = text.lastIndexOf('\n', position - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart))![0];
}

/** Quote style the file mostly uses, so inserted strings match it. */
export function preferredQuote(sourceFile: ts.SourceFile): "'" | '"' {
  let single = 0;
  let double = 0;
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node)) {
      const raw = sourceFile.text[node.getStart(sourceFile)];
      if (raw === "'") single++;
      else if (raw === '"') double++;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return double > single ? '"' : "'";
}
