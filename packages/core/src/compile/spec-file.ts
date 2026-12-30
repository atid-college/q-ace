import { inflateRawSync } from 'node:zlib';
import { child, parseXml, type XmlNode } from '../xml.js';

/**
 * Turns a specification file into the Markdown-like text that `splitSpec` reads. `.md` / `.txt` are decoded; `.docx` is read
 * with Node's zlib and the project's XML reader; `.pdf` needs the optional package `unpdf` and keeps what a PDF still knows
 * about its structure: position (reading order, paragraphs) and font size (headings). No LLM is involved.
 */
export interface SpecFile {
  text: string;
  /** True when the text was extracted (`.docx`, `.pdf`): line numbers then refer to this text, not to the file. */
  extracted: boolean;
}

export const MAX_SPEC_FILE_BYTES = 10_000_000;
const MAX_XML_BYTES = 30_000_000;
const MAX_PDF_PAGES = 200;

export async function readSpecDocument(bytes: Uint8Array, filename: string): Promise<SpecFile> {
  if (bytes.length > MAX_SPEC_FILE_BYTES) throw new Error(`The file is too large (the limit is ${MAX_SPEC_FILE_BYTES / 1_000_000} MB).`);
  const ext = /\.([^.\\/]+)$/.exec(filename)?.[1]?.toLowerCase() ?? '';
  if (ext === 'docx') return { text: docxToText(bytes), extracted: true };
  if (ext === 'pdf') return { text: await pdfToText(bytes), extracted: true };
  if (['doc', 'rtf', 'odt', 'pages'].includes(ext)) throw new Error(`.${ext} files are not supported. Save the document as .docx, .pdf, .md or .txt.`);
  // UTF-8, or UTF-16 with a byte order mark (what Windows PowerShell and Notepad may write).
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  return { text: new TextDecoder(encoding).decode(bytes), extracted: false };
}

// ---------- .docx ----------

/** The named files of a ZIP archive (stored or deflated; no ZIP64, which Word does not use for documents). */
function unzip(bytes: Uint8Array, names: string[]): Map<string, string> {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = buf.length - 22;
  while (end >= 0 && end > buf.length - 65_558 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0 || buf.readUInt32LE(end) !== 0x06054b50) throw new Error('not a ZIP file');
  const found = new Map<string, string>();
  let at = buf.readUInt32LE(end + 16);
  for (let i = buf.readUInt16LE(end + 10); i > 0; i--) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error('damaged ZIP directory');
    const method = buf.readUInt16LE(at + 10);
    const size = buf.readUInt32LE(at + 20);
    const nameLength = buf.readUInt16LE(at + 28);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLength);
    if (names.includes(name)) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + size);
      if (method !== 0 && method !== 8) throw new Error('unknown compression');
      found.set(name, (method === 0 ? data : inflateRawSync(data, { maxOutputLength: MAX_XML_BYTES })).toString('utf8'));
    }
    at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return found;
}

const val = (n: XmlNode | undefined) => n?.attrs['w:val'];

/**
 * styleId -> heading level (0 = the "Title" style), and the styles that number or bullet their paragraphs. Style ids are
 * localized, their names are not.
 */
function readStyles(xml: string | undefined): { levels: Map<string, number>; lists: Set<string> } {
  const levels = new Map<string, number>();
  const lists = new Set<string>();
  if (!xml) return { levels, lists };
  for (const style of parseXml(xml).children.filter((c) => c.name === 'w:style')) {
    const id = style.attrs['w:styleId'];
    const name = val(child(style, 'w:name')) ?? '';
    const pPr = child(style, 'w:pPr');
    const outline = val(pPr && child(pPr, 'w:outlineLvl'));
    const heading = /^heading (\d)$/i.exec(name)?.[1];
    if (!id) continue;
    if (pPr && child(pPr, 'w:numPr')) lists.add(id);
    if (/^title$/i.test(name)) levels.set(id, 0);
    else if (heading) levels.set(id, Number(heading));
    else if (outline !== undefined && Number(outline) < 6) levels.set(id, Number(outline) + 1);
  }
  return { levels, lists };
}

/** The visible text of a paragraph: tracked deletions, field codes and duplicated fallback content are left out. */
function runText(node: XmlNode): string {
  if (node.name === 'w:t') return node.text;
  if (node.name === 'w:tab') return ' ';
  if (node.name === 'w:br' || node.name === 'w:cr') return '\n';
  if (['w:del', 'w:moveFrom', 'w:pPr', 'w:rPr', 'w:instrText', 'mc:Fallback'].includes(node.name)) return '';
  return node.children.map(runText).join('');
}

function docxToText(bytes: Uint8Array): string {
  let files: Map<string, string>;
  try {
    files = unzip(bytes, ['word/document.xml', 'word/styles.xml']);
  } catch {
    throw new Error('This is not a readable .docx file (is it password protected, or an old .doc renamed?).');
  }
  const xml = files.get('word/document.xml');
  const body = xml ? child(parseXml(xml), 'w:body') : undefined;
  if (!body) throw new Error('This is not a Word document: word/document.xml is missing.');
  const styles = readStyles(files.get('word/styles.xml'));

  const blocks: Array<{ text: string; kind: 'heading' | 'list' | 'row' | 'text'; level: number }> = [];
  const paragraph = (p: XmlNode) => {
    const pPr = child(p, 'w:pPr');
    const text = runText(p).replace(/[^\S\n]+/g, ' ').trim();
    if (!text) return;
    const style = val(pPr && child(pPr, 'w:pStyle'));
    const outline = val(pPr && child(pPr, 'w:outlineLvl'));
    const level = (style !== undefined ? styles.levels.get(style) : undefined) ?? (outline !== undefined && Number(outline) < 6 ? Number(outline) + 1 : undefined);
    if (level !== undefined) blocks.push({ text: text.replace(/\n/g, ' '), kind: 'heading', level });
    else if ((pPr && child(pPr, 'w:numPr')) || (style !== undefined && styles.lists.has(style))) blocks.push({ text: `- ${text}`, kind: 'list', level: 0 });
    else blocks.push({ text: text.replace(/^#/gm, '\\#'), kind: 'text', level: 0 });
  };
  const walk = (node: XmlNode) => {
    for (const c of node.children) {
      if (c.name === 'w:p') paragraph(c);
      else if (c.name === 'w:tr') {
        const cells = c.children.filter((x) => x.name === 'w:tc').map((cell) => cellText(cell));
        if (cells.some(Boolean)) blocks.push({ text: `| ${cells.join(' | ')} |`, kind: 'row', level: 0 });
      } else if (c.name !== 'mc:Fallback') walk(c);
    }
  };
  const cellText = (node: XmlNode): string => (node.name === 'w:p' ? runText(node) : node.children.map(cellText).join(' ')).replace(/\s+/g, ' ').trim();
  walk(body);

  // With a "Title" paragraph, that is the title of the document and the headings go one level down.
  const shift = blocks.some((b) => b.kind === 'heading' && b.level === 0) ? 1 : 0;
  const out = blocks
    .map((b, i) => {
      const line = b.kind === 'heading' ? `${'#'.repeat(Math.min(Math.max(b.level + shift, 1), 6))} ${b.text}` : b.text;
      const together = (b.kind === 'list' || b.kind === 'row') && blocks[i - 1]?.kind === b.kind;
      return `${i === 0 ? '' : together ? '\n' : '\n\n'}${line}`;
    })
    .join('');
  if (!out.trim()) throw new Error('No text was found in the document.');
  return out;
}

// ---------- .pdf ----------

/** One piece of text as pdf.js reports it; `x`, `y` in page units, origin at the bottom. */
export interface PdfItem {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface PdfLine {
  text: string;
  y: number;
  size: number;
  page: number;
}

const HEBREW_ARABIC = /[֐-ࣿיִ-﷿ﹰ-﻿]/g;
const LATIN = /[A-Za-zÀ-ɏ]/g;
/** Starts something of its own: never glued to the line above. */
const STARTS_ITEM = /^\s*(?:[-*•▪◦‣]|\d{1,3}[.)]\s|\|?\s*(?:\[)?[A-Z]{1,8}-\d)/;

const count = (s: string, re: RegExp) => s.match(re)?.length ?? 0;
const isRtl = (s: string) => count(s, HEBREW_ARABIC) > 0;
const isLtr = (s: string) => /[A-Za-z0-9]/.test(s) && !isRtl(s);

/** Concatenates pieces that are already in reading order, adding a space where the page shows a gap. */
function glue(pieces: PdfItem[], rtl: boolean): PdfItem {
  let str = '';
  pieces.forEach((item, i) => {
    const prev = pieces[i - 1];
    if (prev) {
      const gap = rtl ? prev.x - (item.x + item.width) : item.x - (prev.x + prev.width);
      if (gap > Math.max(item.height, prev.height) * 0.25 && !/\s$/.test(str) && !/^\s/.test(item.str)) str += ' ';
    }
    str += item.str;
  });
  const x = Math.min(...pieces.map((i) => i.x));
  return { str, x, y: pieces[0]!.y, width: Math.max(...pieces.map((i) => i.x + i.width)) - x, height: Math.max(...pieces.map((i) => i.height)) };
}

/** In right-to-left text some producers report brackets as drawn (mirrored): turn ")word(" back into "(word)". */
function fixBrackets(text: string): string {
  const chars = [...text];
  for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']] as const) {
    let depth = 0;
    let stray = -1;
    chars.forEach((c, i) => {
      if (c === close) {
        if (depth > 0) depth--;
        else if (!/^\s*[\p{L}\p{N}]{1,3}$/u.test(chars.slice(0, i).join(''))) stray = i; // "1)" starts a list item
      } else if (c === open) {
        if (stray < 0) depth++;
        else {
          chars[stray] = open;
          chars[i] = close;
          stray = -1;
        }
      }
    });
  }
  return chars.join('');
}

/**
 * The pieces of one visual line in reading order. pdf.js gives the words of a piece in logical order but the pieces by
 * position, so a right-to-left line is read from the right: its runs of left-to-right words and numbers keep their own order,
 * and a piece of punctuation alone is as drawn, so it is reversed.
 */
function joinLine(items: PdfItem[], rtlDocument: boolean): string {
  const all = items.map((i) => i.str).join('');
  // In a mostly Hebrew (or Arabic) document, an id and an English word do not turn a line around.
  const rtl = isRtl(all) && (rtlDocument || count(all, HEBREW_ARABIC) > count(all, LATIN));
  const visual = [...items].sort((a, b) => a.x - b.x);
  if (!rtl) return glue(visual, false).str.replace(/\s+/g, ' ').trim();
  const segments: PdfItem[] = [];
  for (let start = 0; start < visual.length; start++) {
    const item = visual[start]!;
    if (!isLtr(item.str)) {
      segments.push(isRtl(item.str) ? item : { ...item, str: [...item.str].reverse().join('') });
      continue;
    }
    let end = start;
    for (let k = start + 1; k < visual.length && !isRtl(visual[k]!.str); k++) if (isLtr(visual[k]!.str)) end = k;
    segments.push(glue(visual.slice(start, end + 1), false));
    start = end;
  }
  return fixBrackets(glue(segments.reverse(), true).str.replace(/\s+/g, ' ').trim());
}

/** Rebuilds lines, paragraphs and headings from the positioned text of the pages. */
export function pdfPagesToText(pages: PdfItem[][]): string {
  const lines: PdfLine[] = [];
  const everything = pages.flat().map((i) => i.str).join('');
  const rtlDocument = count(everything, HEBREW_ARABIC) > count(everything, LATIN);
  pages.forEach((items, page) => {
    let current: PdfItem[] = [];
    const flush = () => {
      if (!current.length) return;
      const text = joinLine(current, rtlDocument);
      if (text) lines.push({ text, y: current[0]!.y, size: Math.max(...current.map((i) => i.height)), page });
      current = [];
    };
    for (const item of items) {
      if (!item.str) continue;
      const first = current[0];
      if (first && Math.abs(item.y - first.y) > Math.max(first.height, item.height, 4) * 0.5) flush();
      current.push(item);
    }
    flush();
  });

  // Page numbers, and headers or footers repeated on most pages, are not part of the specification.
  const edges = pages.map((_, p) => {
    const own = lines.filter((l) => l.page === p);
    return new Set([own[0], own[own.length - 1]].filter((l): l is PdfLine => l !== undefined));
  });
  const key = (s: string) => s.replace(/\d+/g, '#');
  const repeated = new Map<string, number>();
  for (const set of edges) for (const l of set) repeated.set(key(l.text), (repeated.get(key(l.text)) ?? 0) + 1);
  const body = lines.filter((l) => {
    if (!edges[l.page]!.has(l)) return true;
    if (/^(?:page |עמוד )?\d{1,4}(?:\s*(?:\/|of|מתוך)\s*\d{1,4})?$/i.test(l.text)) return false;
    return !(pages.length > 2 && repeated.get(key(l.text))! > pages.length / 2);
  });

  // The size most of the text is written in; clearly larger and short means a heading.
  const weight = new Map<number, number>();
  for (const l of body) weight.set(Math.round(l.size), (weight.get(Math.round(l.size)) ?? 0) + l.text.length);
  const normal = [...weight.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
  const isHeading = (l: PdfLine) => Math.round(l.size) >= normal * 1.15 && l.text.length <= 120;
  const sizes = [...new Set(body.filter(isHeading).map((l) => Math.round(l.size)))].sort((a, b) => b - a);

  let out = '';
  body.forEach((l, i) => {
    const prev = body[i - 1];
    const text = l.text.replace(/^[•▪◦‣]\s*/, '- ');
    if (isHeading(l)) {
      out += `\n\n${'#'.repeat(Math.min(sizes.indexOf(Math.round(l.size)) + 1, 6))} ${text}`;
      return;
    }
    const wrapped = prev && !isHeading(prev) && prev.page === l.page && prev.y - l.y > 0 && prev.y - l.y <= l.size * 1.6;
    if (wrapped && !STARTS_ITEM.test(text)) out += ` ${text}`;
    else out += `${wrapped || (/^- /.test(text) && prev && /^[-•▪◦‣]/.test(prev.text)) ? '\n' : '\n\n'}${text.replace(/^#/, '\\#')}`;
  });
  return out.trim();
}

async function pdfToText(bytes: Uint8Array): Promise<string> {
  interface Pdf {
    numPages: number;
    getPage(n: number): Promise<{ getTextContent(): Promise<{ items: Array<{ str?: string; transform: number[]; width: number; height: number }> }> }>;
  }
  let mod: { getDocumentProxy(data: Uint8Array, options?: { verbosity: number }): Promise<Pdf> };
  try {
    mod = (await import('unpdf')) as unknown as typeof mod;
  } catch {
    throw new Error('Reading .pdf needs the optional package "unpdf" (npm i unpdf), or save the document as .docx or text.');
  }
  let pdf: Pdf;
  try {
    pdf = await mod.getDocumentProxy(new Uint8Array(bytes), { verbosity: 0 }); // a copy: pdf.js takes over the buffer
  } catch (e) {
    throw new Error(`This PDF cannot be read: ${(e as Error).message}`);
  }
  if (pdf.numPages > MAX_PDF_PAGES) throw new Error(`The PDF has ${pdf.numPages} pages; the limit is ${MAX_PDF_PAGES}. Split it into parts.`);
  const pages: PdfItem[][] = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const { items } = await (await pdf.getPage(n)).getTextContent();
    pages.push(items.flatMap((i) => (typeof i.str === 'string' ? [{ str: i.str, x: i.transform[4]!, y: i.transform[5]!, width: i.width, height: i.height }] : [])));
  }
  const text = pdfPagesToText(pages);
  if (!text) throw new Error('No text was found in the PDF. A scanned document (pictures of pages) cannot be read.');
  return text;
}
