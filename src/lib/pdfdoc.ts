/**
 * A small PDF writer: one or more Letter pages of text, rules and JPEG images.
 *
 * Written here rather than adding a package, because a signed return is a
 * handful of lines and a signature, and every package installed on the server
 * is one more thing to audit (a0.8.17). Helvetica and Helvetica-Bold are the
 * standard PDF fonts, so nothing is embedded. Text is WinAnsi: characters
 * outside Latin-1 are replaced, never dropped silently into a broken file.
 */

export type Font = 'regular' | 'bold';

interface Img { name: string; jpeg: Buffer; w: number; h: number }

const W = 612, H = 792; // US Letter, points

/** Helvetica's average advance is about half the size; close enough to wrap on. */
export function textWidth(s: string, size: number, font: Font = 'regular'): number {
  let units = 0;
  for (const ch of s) {
    if (ch === ' ') units += 278;
    else if ('il.,:;|!\'`'.includes(ch)) units += 250;
    else if ('mwMW@'.includes(ch)) units += 850;
    else if (/[A-Z0-9]/.test(ch)) units += 667;
    else units += 540;
  }
  return units / 1000 * size * (font === 'bold' ? 1.05 : 1);
}

export function wrap(s: string, size: number, width: number, font: Font = 'regular'): string[] {
  const out: string[] = [];
  for (const para of String(s).split(/\r?\n/)) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? line + ' ' + word : word;
      if (textWidth(next, size, font) <= width || !line) line = next;
      else { out.push(line); line = word; }
    }
    out.push(line);
  }
  return out;
}

/** Latin-1 only, with the usual typographic characters mapped down. */
function latin1(s: string): string {
  return String(s)
    .replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-').replace(/\u2026/g, '...').replace(/\u00A0/g, ' ')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');
}

function pdfString(s: string): string {
  return '(' + latin1(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)') + ')';
}

const n = (v: number) => (Math.round(v * 100) / 100).toString();

export class PdfDoc {
  private pages: string[][] = [[]];
  private images: Img[] = [];
  /** Distance from the top of the page, in points. Pages run top-down. */
  y = 54;
  readonly left = 54;
  readonly right = W - 54;
  readonly bottom = H - 54;

  private get ops(): string[] { return this.pages[this.pages.length - 1]; }

  newPage(): void { this.pages.push([]); this.y = 54; }

  /** Start a new page when `need` points will not fit. */
  room(need: number): void { if (this.y + need > this.bottom) this.newPage(); }

  text(x: number, top: number, s: string, size = 11, font: Font = 'regular', grey = 0): void {
    const f = font === 'bold' ? 'F2' : 'F1';
    this.ops.push(`BT ${n(grey)} g /${f} ${n(size)} Tf ${n(x)} ${n(H - top - size)} Td ${pdfString(s)} Tj ET`);
  }

  rule(x1: number, top: number, x2: number, grey = 0.8, width = 0.75): void {
    this.ops.push(`${n(grey)} G ${n(width)} w ${n(x1)} ${n(H - top)} m ${n(x2)} ${n(H - top)} l S`);
  }

  /** A JPEG drawn into the box, keeping its shape. Returns the height used. */
  image(jpeg: Buffer, pxW: number, pxH: number, x: number, top: number, maxW: number, maxH: number): number {
    const name = 'Im' + (this.images.length + 1);
    this.images.push({ name, jpeg, w: pxW, h: pxH });
    const scale = Math.min(maxW / pxW, maxH / pxH);
    const w = pxW * scale, h = pxH * scale;
    this.ops.push(`q ${n(w)} 0 0 ${n(h)} ${n(x)} ${n(H - top - h)} cm /${name} Do Q`);
    return h;
  }

  /** Wrapped paragraph at the cursor; moves the cursor down. */
  para(s: string, size = 11, font: Font = 'regular', grey = 0, x = this.left, width = this.right - this.left): void {
    const lead = size * 1.4;
    for (const line of wrap(s, size, width, font)) {
      this.room(lead);
      this.text(x, this.y, line, size, font, grey);
      this.y += lead;
    }
  }

  /** One small grey line at the foot of every page. Call it last. Returns the page count. */
  footer(line: (page: number, of: number) => string, x = this.left): number {
    const of = this.pages.length;
    this.pages.forEach((ops, i) => {
      ops.push(`BT 0.35 g /F1 7.5 Tf ${n(x)} 30 Td ${pdfString(line(i + 1, of))} Tj ET`);
    });
    return of;
  }

  build(info: { title: string }): Buffer {
    const objs: Buffer[] = [];
    const add = (b: Buffer | string): number => { objs.push(Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1')); return objs.length; };

    const catalog = add(''); // filled below
    const pagesObj = add('');
    const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');

    const imgRefs: string[] = [];
    for (const im of this.images) {
      const head = Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${im.w} /Height ${im.h} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${im.jpeg.length} >>\nstream\n`, 'latin1');
      const id = add(Buffer.concat([head, im.jpeg, Buffer.from('\nendstream', 'latin1')]));
      imgRefs.push(`/${im.name} ${id} 0 R`);
    }
    const resources = `<< /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> /XObject << ${imgRefs.join(' ')} >> >>`;

    const kids: number[] = [];
    for (const ops of this.pages) {
      const content = Buffer.from(ops.join('\n'), 'latin1');
      const cid = add(Buffer.concat([Buffer.from(`<< /Length ${content.length} >>\nstream\n`, 'latin1'), content,
        Buffer.from('\nendstream', 'latin1')]));
      kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${W} ${H}] /Resources ${resources} /Contents ${cid} 0 R >>`));
    }
    objs[pagesObj - 1] = Buffer.from(`<< /Type /Pages /Kids [${kids.map(k => k + ' 0 R').join(' ')}] /Count ${kids.length} >>`, 'latin1');
    objs[catalog - 1] = Buffer.from(`<< /Type /Catalog /Pages ${pagesObj} 0 R >>`, 'latin1');
    const infoId = add(`<< /Title ${pdfString(info.title)} /Producer (Easy Shop) >>`);

    const parts: Buffer[] = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
    let offset = parts[0].length;
    const xref: number[] = [];
    objs.forEach((o, i) => {
      xref.push(offset);
      const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), o, Buffer.from('\nendobj\n', 'latin1')]);
      parts.push(b); offset += b.length;
    });
    const table = ['xref', `0 ${objs.length + 1}`, '0000000000 65535 f ']
      .concat(xref.map(x => String(x).padStart(10, '0') + ' 00000 n ')).join('\n');
    parts.push(Buffer.from(`${table}\ntrailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R /Info ${infoId} 0 R >>\nstartxref\n${offset}\n%%EOF\n`, 'latin1'));
    return Buffer.concat(parts);
  }
}
