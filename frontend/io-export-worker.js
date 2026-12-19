// 出入库整本导出：逐批写入标准 XLSX，压缩过程在 Worker 中执行。
// 仅存放已压缩的分表数据，避免在内存中创建数百万个 Excel 单元格对象。
'use strict';
const enc = new TextEncoder();
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';
const crcTable = Uint32Array.from({length:256}, (_, i) => {
  for (let k = 0; k < 8; k++) i = i & 1 ? 0xedb88320 ^ (i >>> 1) : i >>> 1;
  return i >>> 0;
});
function updateCrc(crc, bytes) {
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
  return crc >>> 0;
}
function xml(value) {
  // Preserve literal Excel escape sequences and encode XML-forbidden controls.
  return String(value ?? '').replace(/_x[0-9a-fA-F]{4}_/g, s => '_x005F_' + s.slice(1))
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, s => '_x' + s.charCodeAt(0).toString(16).padStart(4,'0').toUpperCase() + '_')
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/\r/g,'&#13;');
}
function columnName(i) {
  let s = '';
  for (let n = i + 1; n; n = Math.floor((n-1)/26)) s = String.fromCharCode(65+(n-1)%26) + s;
  return s;
}
function width(value) {
  let n = 0;
  for (const c of String(value ?? '')) { n += c.charCodeAt(0) > 255 ? 2 : 1; if (n >= 42) return 42; }
  return n;
}
function zipNumber(n) { if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff) throw Error('导出文件超过 XLSX 压缩包大小上限'); return n; }
class ZipWriter {
  constructor() { this.parts = []; this.entries = []; this.offset = 0; }
  async begin(name) {
    const data = [], id = enc.encode(name);
    let size = 0, compressed = 0, crc = 0xffffffff, stream, writer, pump;
    // 现代浏览器使用原生 Deflate 压缩；旧浏览器使用合法的 ZIP Store 格式。
    try { stream = new CompressionStream('deflate-raw'); } catch (_) { stream = null; }
    if (stream) {
      writer = stream.writable.getWriter();
      const reader = stream.readable.getReader();
      pump = (async () => {
        for (;;) {
          const {value, done} = await reader.read();
          if (done) return;
          data.push(value); compressed = zipNumber(compressed + value.byteLength);
        }
      })();
      // close() 会再次检查压缩错误，避免提前产生未处理的拒绝。
      pump.catch(() => {});
    }
    return {
      write: async text => {
        const b = enc.encode(text);
        size = zipNumber(size + b.byteLength); crc = updateCrc(crc, b);
        if (writer) await writer.write(b);
        else { data.push(b); compressed = zipNumber(compressed + b.byteLength); }
      },
      close: async () => {
        if (writer) { await writer.close(); await pump; }
        const method = stream ? 8 : 0, checksum = (crc ^ 0xffffffff) >>> 0;
        const head = new Uint8Array(30 + id.length), v = new DataView(head.buffer);
        v.setUint32(0,0x04034b50,true); v.setUint16(4,20,true); v.setUint16(6,0x800,true);
        v.setUint16(8,method,true); v.setUint16(12,33,true); v.setUint32(14,checksum,true);
        v.setUint32(18,compressed,true); v.setUint32(22,size,true); v.setUint16(26,id.length,true); head.set(id,30);
        this.entries.push({id,method,checksum,compressed,size,offset:this.offset});
        this.offset = zipNumber(this.offset + head.length + compressed);
        this.parts.push(head, ...data);
      }
    };
  }
  async add(name, xmlText) { const e = await this.begin(name); await e.write(xmlText); await e.close(); }
  finish() {
    const start = this.offset; let centralSize = 0;
    for (const e of this.entries) {
      const b = new Uint8Array(46 + e.id.length), v = new DataView(b.buffer);
      v.setUint32(0,0x02014b50,true); v.setUint16(4,20,true); v.setUint16(6,20,true);
      v.setUint16(8,0x800,true); v.setUint16(10,e.method,true); v.setUint16(14,33,true);
      v.setUint32(16,e.checksum,true); v.setUint32(20,e.compressed,true); v.setUint32(24,e.size,true);
      v.setUint16(28,e.id.length,true); v.setUint32(42,e.offset,true); b.set(e.id,46);
      centralSize = zipNumber(centralSize + b.length); this.parts.push(b);
    }
    zipNumber(start + centralSize + 22);
    const end = new Uint8Array(22), v = new DataView(end.buffer);
    v.setUint32(0,0x06054b50,true); v.setUint16(8,this.entries.length,true); v.setUint16(10,this.entries.length,true);
    v.setUint32(12,centralSize,true); v.setUint32(16,start,true); this.parts.push(end);
    return new Blob(this.parts,{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
  }
}
const zip = new ZipWriter();
const names = [];
let sheet = null;
function safeName(name) {
  const base = String(name || '分表').replace(/[\\/:*?\[\]\u0000-\u001F]/g,'_').replace(/^'+|'+$/g,'').slice(0,31) || '分表';
  let out = base;
  for (let n = 2; names.some(x => x.toLowerCase() === out.toLowerCase()); n++) {
    const suffix = '_' + n; out = base.slice(0,31-suffix.length) + suffix;
  }
  return out;
}
function rowXml(values, index, cols, moneyColumns) {
  let out = '<row r="'+index+'">';
  for (let c = 0; c < cols.length; c++) {
    const val = values[c];
    if (val == null || val === '') continue;
    if (typeof val === 'number' && Number.isFinite(val)) {
      out += '<c r="'+cols[c]+index+'" s="'+(moneyColumns.has(c)?2:1)+'"><v>'+val+'</v></c>';
      continue;
    }
    // inlineStr preserves identifiers, leading zeros, date text and formula-like text.
    out += '<c r="'+cols[c]+index+'" s="1" t="inlineStr"><is><t xml:space="preserve">'+xml(val)+'</t></is></c>';
  }
  return out + '</row>';
}
async function startSheet(msg) {
  if (sheet) throw Error('上一分表尚未结束');
  const name = safeName(msg.name); names.push(name);
  const columns = msg.columns.map(v => String(v ?? ''));
  const widths = columns.map(width);
  for (const vals of msg.sample || []) for (let c=0;c<columns.length;c++) if(widths[c]<42) widths[c]=Math.max(widths[c],width(vals[c]));
  const cols = columns.map((_,i)=>columnName(i));
  const entry = await zip.begin('xl/worksheets/sheet'+names.length+'.xml');
  const colXml = widths.map((w,i)=>'<col min="'+(i+1)+'" max="'+(i+1)+'" width="'+Math.min(42,Math.max(8,w+2))+'" customWidth="1"/>').join('');
  const moneyColumns=new Set(msg.moneyColumns || []);
  await entry.write(XML+'<worksheet xmlns="'+MAIN+'"><sheetFormatPr defaultRowHeight="15"/>'+(colXml?'<cols>'+colXml+'</cols>':'')+'<sheetData>'+rowXml(columns,1,cols,moneyColumns));
  sheet={entry,cols,moneyColumns,index:1};
}
async function addRows(rows) {
  if (!sheet) throw Error('分表尚未开始');
  let pieces=[];
  for (const values of rows) {
    if (++sheet.index > 1048576) throw Error('分表超过 Excel 行数上限');
    pieces.push(rowXml(values,sheet.index,sheet.cols,sheet.moneyColumns));
    if (pieces.length >= 256) { await sheet.entry.write(pieces.join('')); pieces=[]; }
  }
  if (pieces.length) await sheet.entry.write(pieces.join(''));
}
async function finishWorkbook() {
  if (sheet || !names.length) throw Error('工作簿尚未完成');
  const overrides=names.map((_,i)=>'<Override PartName="/xl/worksheets/sheet'+(i+1)+'.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('');
  await zip.add('[Content_Types].xml',XML+'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'+overrides+'</Types>');
  await zip.add('_rels/.rels',XML+'<Relationships xmlns="'+PKG+'"><Relationship Id="rId1" Type="'+REL+'/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  const sheets=names.map((name,i)=>'<sheet name="'+xml(name)+'" sheetId="'+(i+1)+'" r:id="rId'+(i+1)+'"/>').join('');
  await zip.add('xl/workbook.xml',XML+'<workbook xmlns="'+MAIN+'" xmlns:r="'+REL+'"><sheets>'+sheets+'</sheets></workbook>');
  const rels=names.map((_,i)=>'<Relationship Id="rId'+(i+1)+'" Type="'+REL+'/worksheet" Target="worksheets/sheet'+(i+1)+'.xml"/>').join('');
  await zip.add('xl/_rels/workbook.xml.rels',XML+'<Relationships xmlns="'+PKG+'">'+rels+'<Relationship Id="rId'+(names.length+1)+'" Type="'+REL+'/styles" Target="styles.xml"/></Relationships>');
  await zip.add('xl/styles.xml',XML+'<styleSheet xmlns="'+MAIN+'"><numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00##"/></numFmts><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>');
  return zip.finish();
}
self.onmessage = async ({data:msg}) => {
  try {
    let blob;
    if (msg.type === 'start') await startSheet(msg);
    else if (msg.type === 'rows') await addRows(msg.rows);
    else if (msg.type === 'end') { if (!sheet) throw Error('分表尚未开始'); await sheet.entry.write('</sheetData></worksheet>'); await sheet.entry.close(); sheet=null; }
    else if (msg.type === 'finish') blob=await finishWorkbook();
    else throw Error('未知导出操作');
    self.postMessage({ok:true,blob});
  } catch (e) { self.postMessage({ok:false,error:e.message || String(e)}); }
};
