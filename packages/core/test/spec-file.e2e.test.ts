import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { openBrowser, pdfPagesToText, readSpecDocument, splitSpec } from '../src/compile/index.js';

/** A minimal ZIP (deflated entries, no CRC check on our side), enough for a .docx. */
function zip(files: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = deflateRawSync(Buffer.from(content, 'utf8'));
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt16LE(n.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt16LE(n.length, 28);
    entry.writeUInt32LE(offset, 42);
    parts.push(local, n, data);
    directory.push(entry, n);
    offset += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}

const p = (text: string, props = '') => `<w:p>${props ? `<w:pPr>${props}</w:pPr>` : ''}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
const style = (id: string, name: string) => `<w:style w:styleId="${id}"><w:name w:val="${name}"/></w:style>`;
const cell = (text: string) => `<w:tc>${p(text)}</w:tc>`;

describe('readSpecDocument', () => {
  it('reads headings, lists and tables of a .docx, without tracked deletions', async () => {
    // Localized Word uses numeric style ids; the style names stay English.
    const styles = `<w:styles>${style('a3', 'Title')}${style('1', 'heading 1')}</w:styles>`;
    const body = [
      p('מערכת משימות', '<w:pStyle w:val="a3"/>'),
      p('הוספה', '<w:pStyle w:val="1"/>'),
      `<w:p><w:r><w:t xml:space="preserve">המשתמש </w:t></w:r><w:del><w:r><w:delText>לא</w:delText></w:r></w:del><w:ins><w:r><w:t>יכול להוסיף &amp; לשמור.</w:t></w:r></w:ins></w:p>`,
      p('כותרת ריקה אינה חובה', '<w:numPr/>'),
      p('טבלה', '<w:pStyle w:val="1"/>'),
      `<w:tbl><w:tr>${cell('Id')}${cell('Text')}</w:tr><w:tr>${cell('REQ-7')}${cell('מחיקת משימה')}</w:tr></w:tbl>`,
    ].join('');
    const docx = zip({ 'word/document.xml': `<?xml version="1.0"?><w:document><w:body>${body}</w:body></w:document>`, 'word/styles.xml': styles });
    const read = await readSpecDocument(docx, 'spec.docx');
    expect(read.extracted).toBe(true);
    expect(read.text).toBe('# מערכת משימות\n\n## הוספה\n\nהמשתמש יכול להוסיף & לשמור.\n\n- כותרת ריקה אינה חובה\n\n## טבלה\n\n| Id | Text |\n| REQ-7 | מחיקת משימה |');
    const doc = splitSpec(read.text);
    expect(doc.title).toBe('מערכת משימות');
    expect(doc.requirements.map((r) => r.id)).toEqual(['REQ-001', 'REQ-7']);
    await expect(readSpecDocument(Buffer.from('plain'), 'x.docx')).rejects.toThrow(/not a readable \.docx/);
    await expect(readSpecDocument(zip({ 'other.xml': '<a/>' }), 'x.docx')).rejects.toThrow(/not a Word document/);
    await expect(readSpecDocument(Buffer.from('x'), 'old.doc')).rejects.toThrow(/not supported/);
  });

  it('decodes text files, UTF-16 included', async () => {
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('# שלום', 'utf16le')]);
    expect(await readSpecDocument(utf16, 'a.md')).toEqual({ text: '# שלום', extracted: false });
  });

  it('reads a Hebrew and English PDF in reading order, with headings, and drops page numbers', async () => {
    const html = `<meta charset="utf-8"><body style="font:14px Arial">
      <h1 dir="rtl">מערכת משימות</h1><p dir="rtl">אפליקציה לניהול משימות של הצוות.</p>
      <h2 dir="rtl">REQ-1 הוספת משימה</h2>
      <p dir="rtl">המשתמש לוחץ על הכפתור "Add task" ומזין 3 תווים לפחות (חובה). המשימה מופיעה ברשימה.</p>
      <ul dir="rtl"><li>אפשר לסמן משימה כבוצעה.</li></ul>
      <h2>Search</h2><p>${'The user searches by title and sees the matching tasks in the list. '.repeat(4)}</p></body>`;
    const browser = await openBrowser();
    let pdf: Buffer;
    try {
      const page = await browser.newPage();
      await page.setContent(html);
      pdf = await page.pdf({ displayHeaderFooter: true, headerTemplate: '<span></span>', footerTemplate: '<span style="font-size:9px" class="pageNumber"></span>', margin: { top: '40px', bottom: '40px' } });
    } finally {
      await browser.close();
    }
    const { text } = await readSpecDocument(pdf, 'spec.pdf');
    const lines = text.split('\n').filter(Boolean);
    expect(lines.slice(0, 3)).toEqual(['# מערכת משימות', 'אפליקציה לניהול משימות של הצוות.', '## REQ-1 הוספת משימה']);
    expect(text).toContain('המשתמש לוחץ על הכפתור "Add task" ומזין 3 תווים לפחות (חובה). המשימה מופיעה ברשימה.');
    expect(text).toContain('## Search');
    expect(lines.at(-1)).toMatch(/^The user searches.*in the list\.$/); // wrapped lines joined, page number gone
    expect(splitSpec(text).requirements.map((r) => r.id)).toEqual(['REQ-1', 'REQ-001']);
    await expect(readSpecDocument(Buffer.from('not a pdf'), 'x.pdf')).rejects.toThrow(/cannot be read/);
  }, 60_000);

  it('orders the pieces of a right-to-left line as Word writes them', () => {
    // Positions as pdf.js reports them for a Word PDF: "REQ-2: אפשר לסמן (checkbox)."
    const item = (str: string, x: number, width: number) => ({ str, x, y: 500, width, height: 11 });
    const line = [item('•', 535.2, 5.1), item('REQ', 494.6, 18.6), item('-', 513.2, 3.4), item('2', 516.6, 5.6), item(': אפשר לסמן (', 364.8, 129.8), item('checkbox', 323.1, 41.7), item('.)', 316.2, 6.8)];
    const above = { ...item('אפליקציה לניהול משימות של כל חברי הצוות', 300, 235), y: 540 };
    expect(pdfPagesToText([[above, ...line]])).toBe('אפליקציה לניהול משימות של כל חברי הצוות\n\n- REQ-2: אפשר לסמן (checkbox).');
  });

  it('removes running headers and keeps requirement lines apart', () => {
    const item = (str: string, y: number, height = 10) => ({ str, x: 50, y, width: str.length * 5, height });
    const page = (n: number) => [item('ACME confidential', 800), item(`REQ-${n} first`, 700), item('REQ-9' + n + ' second', 688), item('continues here', 676), item(`Page ${n}`, 20)];
    const text = pdfPagesToText([page(1), page(2), page(3)]);
    expect(text).not.toMatch(/confidential|Page/);
    expect(text).toContain('REQ-1 first\nREQ-91 second continues here');
  });
});
