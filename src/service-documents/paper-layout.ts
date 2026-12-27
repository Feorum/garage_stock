import { advances } from './font-widths';

// The coordinate system throughout the viewer is the printed point (1/72 in).
// Neither the phone's viewport nor its installed fonts participate in layout.
export type Face = 'regular' | 'bold' | 'italic';
export interface Ink {
  x: number; y: number; text: string; size: number; face?: Face;
  field?: string; justify?: number; color?: string;
  weightChange?: { at: number; weight: 400 | 700 };
}
export interface Page {
  width: number; height: number;
  ink: Ink[];
  rules: { x: number; y: number; endX: number; endY: number; weight: number }[];
  targets: { x: number; y: number; width: number; height: number; field: string; label?: string }[];
}
export function page(letter = false): Page {
  return { width: letter ? 612 : 595.28, height: letter ? 792 : 841.89, ink: [], rules: [], targets: [] };
}

const widths = new Map<number, number[]>();
for (const [first, regular, bold, italic] of advances) {
  regular.forEach((value, i) => widths.set(first + i, [value, bold[i], italic[i]]));
}
export function measure(text: string, size: number, face: Face = 'regular') {
  const style = face === 'bold' ? 1 : face === 'italic' ? 2 : 0;
  let sum = 0;
  for (const glyph of text) sum += widths.get(glyph.codePointAt(0)!)?.[style] ?? 1024;
  return sum * size / 2048;
}

export function wrapped(value: string, width: number, size: number, face: Face = 'regular', indent = 0, justify = false) {
  const lines: { text: string; last: boolean }[] = [];
  for (const paragraph of value.split(/\r?\n/)) {
    let line = '';
    let used = 0;
    for (const word of paragraph.replaceAll('\t', '    ').match(/ +|[^ -]+-?|-+/g) ?? []) {
      const blank = word[0] === ' ';
      // Word can tighten spaces on justified lines before moving a word.
      const length = measure(word, size, face) * (blank && justify ? .8 : 1);
      if (!blank && used && used + length > width - (lines.length ? 0 : indent)) {
        lines.push({ text: line.trimEnd(), last: false });
        line = '';
        used = 0;
      }
      if (!blank && length > width - (lines.length ? 0 : indent)) {
        for (const glyph of word) {
          const advance = measure(glyph, size, face);
          if (used && used + advance > width - (lines.length ? 0 : indent)) {
            lines.push({ text: line, last: false });
            line = '';
            used = 0;
          }
          line += glyph;
          used += advance;
        }
      } else {
        line += word;
        used += length;
      }
    }
    lines.push({ text: line.trimEnd(), last: true });
  }
  return lines;
}
export function rule(p: Page, x: number, y: number, endX: number, endY: number, weight = .75) {
  p.rules.push({ x, y, endX, endY, weight });
}
export function write(p: Page, text: string, x: number, y: number, size: number, options: Partial<Ink> = {}) {
  const line = { text, x, y, size, ...options };
  if (text) p.ink.push(line);
  return line;
}

export interface PrintedField { field: string; value: string }

export function extraSpace({ text, justify, size, face }: Ink) {
  const count = text.split(' ').length - 1;
  return justify && count ? (justify - measure(text, size, face)) / count : 0;
}

// Locate each substituted value once in the already composed paragraph.
// Project its intersections onto the printed lines, without inserting buttons,
// extra whitespace, or any HTML into the text flow.
export function fieldTargets(value: string, parts: PrintedField[]) {
  const full = value.replaceAll('\t', '    ');
  let from = 0;
  const spans = parts.flatMap(({ field, value }) => {
    const literal = value.replaceAll('\t', '    ').trim();
    if (!literal) return [];
    const start = full.indexOf(literal, from);
    if (start < 0) return [];
    from = start + literal.length;
    return [{ start, end: from, field }];
  });
  let offset = 0;
  return (p: Page, line: Ink) => {
    const start = full.indexOf(line.text, offset);
    if (start < 0 || !line.text) return;
    offset = start + line.text.length;
    const extra = extraSpace(line);
    const position = (index: number) => {
      const prefix = line.text.slice(0, index - start);
      return line.x + measure(prefix, line.size, line.face) + extra * (prefix.split(' ').length - 1);
    };
    for (const span of spans) {
      const left = Math.max(start, span.start), right = Math.min(offset, span.end);
      if (right <= left) continue;
      const x = position(left);
      p.targets.push({ x, y: line.y - line.size * .9, width: position(right) - x, height: line.size * 1.12,
        field: span.field, label: line.text.slice(left - start, right - start) });
    }
  };
}
