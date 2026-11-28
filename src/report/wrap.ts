// Word-wrap terminal output to the window, so a long explanation breaks between
// words with its indent kept, instead of mid-word at the window's edge.

const ANSI = /\x1b\[[0-9;]*m/g;
const visible = (s: string) => s.replace(ANSI, '').length;

/** One line wrapped to `width` columns. Continuations line up under the text after a leading ✗ / ✓ / ! / - marker. */
export function wrapLine(line: string, width: number): string {
  if (width < 40 || visible(line) <= width) return line;
  const plain = line.replace(ANSI, '');
  // Tables and code don't survive wrapping.
  if (/^\s*\|/.test(plain)) return line;
  const lead = /^(\s*(?:[✗✓!+\-•?]\s+)?)/.exec(plain)![1]!.length;
  const indent = ' '.repeat(Math.min(lead, 12));
  const out: string[] = [];
  let current = '';
  let currentWidth = 0;
  for (const word of line.split(/(?<=\S) (?=\S)/)) {
    const w = visible(word);
    if (currentWidth > 0 && currentWidth + 1 + w > width) {
      out.push(current);
      current = indent + word.trimStart();
      currentWidth = indent.length + visible(word.trimStart());
    } else {
      current += (currentWidth > 0 ? ' ' : '') + word;
      currentWidth += (currentWidth > 0 ? 1 : 0) + w;
    }
  }
  out.push(current);
  return out.join('\n');
}

export function wrapText(text: string, width: number): string {
  return text.split('\n').map((l) => wrapLine(l, width)).join('\n');
}

/** Wrap everything console.log prints, when it goes to a terminal. */
export function wrapConsole(): void {
  if (!process.stdout.isTTY) return;
  const log = console.log.bind(console);
  console.log = (...args: unknown[]) => {
    const width = process.stdout.columns ?? 0;
    if (args.length !== 1 || typeof args[0] !== 'string' || width < 40) return log(...args);
    log(wrapText(args[0], width - 1));
  };
}
