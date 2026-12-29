/* Minimal, dependency-free .xlsx reader — the counterpart to xlsx.js.
 *
 * Returns every visible sheet as plain rows of cells: numbers, strings, and
 * Dates for cells Excel formats as dates. Formulas give their last calculated
 * value. exceljs could do this but is too heavy to send to the browser.
 */

const dec = new TextDecoder();

async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Map of path -> () => Promise<string>, read from the zip's central directory. */
function openZip(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error('this is not an .xlsx workbook');

  const files = new Map();
  let at = view.getUint32(end + 16, true);
  for (let n = view.getUint16(end + 10, true); n > 0; n--) {
    const method = view.getUint16(at + 10, true);
    const size = view.getUint32(at + 20, true);
    const nameLen = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    const name = dec.decode(bytes.subarray(at + 46, at + 46 + nameLen));
    files.set(name, async () => {
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      const data = bytes.subarray(start, start + size);
      return dec.decode(method === 0 ? data : await inflate(data));
    });
    at += 46 + nameLen + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return files;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (s) => s.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (whole, e) => {
  if (e[0] !== '#') return ENTITIES[e] ?? whole;
  return String.fromCodePoint(/^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
});

const attr = (attrs, name) => {
  const m = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs);
  return m ? unescapeXml(m[1]) : null;
};

/** Every `<tag>` in the XML as { attrs, body }, whatever its namespace prefix. */
function* elements(xml, tag) {
  const re = new RegExp(`<(?:\\w+:)?${tag}(?=[\\s/>])((?:"[^"]*"|[^>"])*?)(?:/>|>([\\s\\S]*?)</(?:\\w+:)?${tag}>)`, 'g');
  for (let m = re.exec(xml); m; m = re.exec(xml)) yield { attrs: m[1], body: m[2] || '' };
}
const first = (xml, tag) => elements(xml, tag).next().value || null;

/** Text of a string item: all its runs, minus phonetic guides. */
const textOf = (xml) => [...elements(xml.replace(/<(\w+:)?rPh[\s>][\s\S]*?<\/(\w+:)?rPh>/g, ''), 't')]
  .map(t => unescapeXml(t.body)).join('');

const BUILT_IN_DATES = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58]);

/** Which cell styles are dates: one boolean per style index. */
function dateStyles(xml) {
  if (!xml) return [];
  const custom = new Map();
  for (const f of elements(xml, 'numFmt')) {
    // Quoted text, escapes and [colour]/[locale] tags can hold any letter.
    const code = (attr(f.attrs, 'formatCode') || '').replace(/"[^"]*"|\\.|\[[^\]]*\]/g, '');
    custom.set(Number(attr(f.attrs, 'numFmtId')), /[dy]/i.test(code) || /mmm/i.test(code));
  }
  return [...elements(first(xml, 'cellXfs')?.body || '', 'xf')].map(x => {
    const id = Number(attr(x.attrs, 'numFmtId'));
    return custom.has(id) ? custom.get(id) : BUILT_IN_DATES.has(id);
  });
}

/** Excel's day number to that calendar day, as a local date. */
export const dateFromSerial = (serial, date1904 = false) =>
  new Date(1899, 11, 30 + Math.floor(serial) + (date1904 ? 1462 : 0));

const columnIndex = (ref) => {
  let n = 0;
  for (const c of ref) {
    const code = c.charCodeAt(0);
    if (code < 65 || code > 90) break;
    n = n * 26 + code - 64;
  }
  return n - 1;
};

function readSheet(xml, strings, isDate, date1904) {
  const rows = [];
  for (const r of elements(first(xml, 'sheetData')?.body || '', 'row')) {
    const rowIdx = Number(attr(r.attrs, 'r')) - 1;
    const cells = [];
    for (const c of elements(r.body, 'c')) {
      const ref = attr(c.attrs, 'r');
      const col = ref ? columnIndex(ref) : cells.length;
      const type = attr(c.attrs, 't');
      const raw = first(c.body, 'v')?.body;
      let value = null;
      if (type === 'inlineStr') value = textOf(c.body);
      else if (raw == null || raw === '' || type === 'e') value = null;
      else if (type === 's') value = strings[Number(raw)] ?? null;
      else if (type === 'str') value = unescapeXml(raw);
      else if (type === 'b') value = raw === '1' ? 'TRUE' : 'FALSE';
      else if (type === 'd') value = unescapeXml(raw);
      else value = isDate[Number(attr(c.attrs, 's'))] ? dateFromSerial(Number(raw), date1904) : Number(raw);
      cells[col] = value;
    }
    rows[Number.isInteger(rowIdx) && rowIdx >= 0 ? rowIdx : rows.length] = Array.from(cells, v => v ?? null);
  }
  return Array.from(rows, r => r || []);
}

/** @returns {Promise<Array<{ name: string, rows: Array<Array<string|number|Date|null>> }>>} */
export async function readXlsx(buffer) {
  const files = openZip(buffer);
  const read = async (path) => (files.has(path) ? files.get(path)() : '');

  const workbook = await read('xl/workbook.xml');
  if (!workbook) throw new Error('this is not an .xlsx workbook');
  const targets = new Map([...elements(await read('xl/_rels/workbook.xml.rels'), 'Relationship')]
    .map(r => [attr(r.attrs, 'Id'), attr(r.attrs, 'Target')]));
  const strings = [...elements(await read('xl/sharedStrings.xml'), 'si')].map(s => textOf(s.body));
  const isDate = dateStyles(await read('xl/styles.xml'));
  const date1904 = /^(1|true)$/.test(attr(first(workbook, 'workbookPr')?.attrs || '', 'date1904') || '');

  const sheets = [];
  for (const s of elements(workbook, 'sheet')) {
    const state = attr(s.attrs, 'state');
    if (state === 'hidden' || state === 'veryHidden') continue;
    const target = targets.get(attr(s.attrs, '\\w+:id')) || '';
    const xml = await read(target.startsWith('/') ? target.slice(1) : `xl/${target}`);
    if (xml) sheets.push({ name: attr(s.attrs, 'name') || 'Sheet', rows: readSheet(xml, strings, isDate, date1904) });
  }
  return sheets;
}
