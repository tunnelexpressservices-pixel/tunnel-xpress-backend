/**
 * A very small PDF writer: text and straight lines on A4 pages, in Helvetica. It is all the
 * earnings report needs, and it adds no library to the server.
 *
 * Only the plain characters of the built-in font can be drawn. The naira sign is not one of them,
 * so amounts are written "NGN 12,000"; any other character outside the font is replaced by "?".
 */

const A4 = { width: 595.28, height: 841.89 };

type Font = 'regular' | 'bold';

/** Text as a PDF string: backslash and brackets escaped, characters the font lacks replaced. */
function pdfText(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (ch === '\\' || ch === '(' || ch === ')') out += `\\${ch}`;
    else if (code >= 32 && code <= 126) out += ch;
    else out += '?';
  }
  return out;
}

// Helvetica's character widths (thousandths of the font size) for the characters from space to "~".
const REGULAR = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];

/** Width of text in points, so a column of figures can be lined up on its right edge. */
function widthOf(text: string, size: number, font: Font): number {
  const table = font === 'bold' ? BOLD : REGULAR;
  let units = 0;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    units += code >= 32 && code <= 126 ? table[code - 32] : 556; // drawn as "?"
  }
  return (units / 1000) * size;
}

export class SimplePdf {
  private pages: string[][] = [[]];
  /** Distance from the top of the current page, in points. */
  y = 56;
  readonly left = 56;
  readonly right = A4.width - 56;

  private get page(): string[] {
    return this.pages[this.pages.length - 1];
  }

  /** Start a new page when fewer than `needed` points are left on this one. */
  room(needed: number): void {
    if (this.y + needed <= A4.height - 56) return;
    this.pages.push([]);
    this.y = 56;
  }

  text(text: string, x: number, opts: { size?: number; font?: Font; align?: 'left' | 'right'; grey?: boolean } = {}): void {
    const size = opts.size ?? 10;
    const font = opts.font ?? 'regular';
    const at = opts.align === 'right' ? x - widthOf(text, size, font) : x;
    const shade = opts.grey ? '0.42 g' : '0 g';
    this.page.push(`BT ${shade} /${font === 'bold' ? 'F2' : 'F1'} ${size} Tf ${at.toFixed(2)} ${(A4.height - this.y).toFixed(2)} Td (${pdfText(text)}) Tj ET`);
  }

  /** A horizontal rule across the text area at the current height. */
  rule(weight = 0.5): void {
    const y = (A4.height - this.y).toFixed(2);
    this.page.push(`${weight} w 0.75 G ${this.left} ${y} m ${this.right} ${y} l S`);
  }

  down(points: number): void {
    this.y += points;
  }

  toBuffer(): Buffer {
    const objects: string[] = [];
    const add = (body: string) => objects.push(body) - 1; // index; the object number is index + 1
    const catalog = add('');
    const pagesNode = add('');
    const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    const kids: number[] = [];
    for (const lines of this.pages) {
      const stream = lines.join('\n');
      const content = add(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
      kids.push(
        add(
          `<< /Type /Page /Parent ${pagesNode + 1} 0 R /MediaBox [0 0 ${A4.width} ${A4.height}] /Resources << /Font << /F1 ${f1 + 1} 0 R /F2 ${f2 + 1} 0 R >> >> /Contents ${content + 1} 0 R >>`,
        ),
      );
    }
    objects[catalog] = `<< /Type /Catalog /Pages ${pagesNode + 1} 0 R >>`;
    objects[pagesNode] = `<< /Type /Pages /Kids [${kids.map((k) => `${k + 1} 0 R`).join(' ')}] /Count ${kids.length} >>`;

    let out = '%PDF-1.4\n';
    const offsets: number[] = [];
    objects.forEach((body, i) => {
      offsets.push(Buffer.byteLength(out, 'latin1'));
      out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    });
    const xref = Buffer.byteLength(out, 'latin1');
    out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
    out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog + 1} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(out, 'latin1');
  }
}
