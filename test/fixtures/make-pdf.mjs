import { deflateSync } from 'node:zlib';

const bin = value => Buffer.isBuffer(value) ? value : Buffer.from(value,'latin1');
const utf = value => '<feff' + Buffer.from(value,'utf16le').swap16().toString('hex') + '>';
function stream(dict,data) {
  data = bin(data);
  return Buffer.concat([bin('<< '+dict+' /Length '+data.length+' >>\nstream\n'),data,bin('\nendstream')]);
}
function pdfWriter() {
  const chunks = [bin('%PDF-1.7\n')], offsets = [0];
  let length = chunks[0].length;
  function append(data) { data = bin(data); chunks.push(data); length += data.length; }
  function obj(id,data) {
    offsets[id] = length;
    append(id+' 0 obj\n'); append(data); append('\nendobj\n');
  }
  function trailer(first = 0, prev) {
    const start = length;
    append('xref\n'+first+' '+(offsets.length-first)+'\n');
    for (let i=first;i<offsets.length;i++) {
      append(String(offsets[i] ?? 0).padStart(10,'0') + (offsets[i] ? ' 00000 n \n' : ' 65535 f \n'));
    }
    append('trailer\n<< /Root 1 0 R /Size '+offsets.length+(prev == null ? '' : ' /Prev '+prev)+' >>\nstartxref\n'+start+'\n%%EOF\n');
    return start;
  }
  return {obj,trailer,append,get length(){return length;},offsets,bytes:()=>Buffer.concat(chunks)};
}
function ordinary() {
  const w = pdfWriter();
  w.obj(1,'<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [14 0 R] >> >>');
  w.obj(2,'<< /Type /Pages /Count 1 /Kids [3 0 R] /Resources << /Font << /Latin 5 0 R /Custom 6 0 R >> /XObject << /Img 8 0 R /Detail 11 0 R >> >> >>');
  w.obj(3,'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Annots [9 0 R 13 0 R 15 0 R] >>');
  w.obj(4,stream('/Filter /FlateDecode',deflateSync(bin([
    'BT /Latin 10 Tf 1 0 0 1 30 780 Tm '+utf('创建人：虚构用户')+' Tj ET',
    'BT /Latin 12 Tf 1 0 0 1 30 740 Tm (Procedure) Tj ET',
    'BT /Latin 10 Tf 1 0 0 1 240 700 Tm (Count) Tj 1 0 0 1 30 700 Tm (Card) Tj',
    '1 0 0 1 30 685 Tm (Fold) Tj 1 0 0 1 240 685 Tm (12) Tj ET',
    'q 1 0 0 1 30 660 cm /Detail Do Q',
    'BT /Latin 12 Tf 1 0 0 1 30 620 Tm (Results) Tj ET',
    'BT /Custom 12 Tf 1 0 0 1 30 590 Tm [<01> -10 <0203040506>] TJ ET',
    'q 70 0 0 70 30 450 cm /Img Do Q',
    'BT /Latin 10 Tf 1 0 0 1 20 30 Tm (3/11) Tj ET',
  ].join('\n')))));
  w.obj(5,'<< /Type /Font /Subtype /Type1 /Encoding /WinAnsiEncoding /BaseFont /Helvetica >>');
  w.obj(6,'<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 7 0 R >>');
  const map = '1 begincodespacerange <00> <ff> endcodespacerange\n2 beginbfchar <01> <6d4b> <06> <d83eddea> endbfchar\n2 beginbfrange <02> <03> [<5f97> <7eb8>] <04> <05> <0041> endbfrange';
  w.obj(7,stream('/Filter /ASCIIHexDecode',bin(map).toString('hex')+'>'));
  w.obj(8,stream('/Type /XObject /Subtype /Image /Width 2 /Height 2 /BitsPerComponent 8 /ColorSpace /DeviceRGB /Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors 3 /Columns 2 >>',
    deflateSync(Buffer.from([1,50,40,30,1,2,3,2,1,2,3,4,5,6]))));
  w.obj(9,'<< /Type /Annot /Subtype /FreeText /Rect [30 560 300 575] /Contents '+utf('纸带修改为蓝色')+' /RC '+utf('<p>已人工复核</p>')+' >>');
  w.obj(11,stream('/Type /XObject /Subtype /Form /BBox [0 0 200 50] /Matrix [1 0 0 1 5 0]',
    'BT /Latin 10 Tf 0 0 Td 12 TL (Fold one card) Tj (mark in ink) \' 12 5 (repeat) " ET'));
  w.obj(13,'<< /Type /Annot /Subtype /Popup /Parent 9 0 R >>');
  w.obj(14,'<< /FT /Tx /T (Review) /V '+utf('表单手改值')+' /Kids [15 0 R] >>');
  w.obj(15,'<< /Subtype /Widget /Parent 14 0 R /Rect [30 515 300 525] /AP << /N 16 0 R >> >>');
  w.obj(16,stream('/Subtype /Form /BBox [0 0 200 20]','BT /Latin 10 Tf (ink appearance) Tj ET'));
  const xref = w.trailer();
  return {w,xref};
}
export { bin, utf, stream, pdfWriter, ordinary };
export function syntheticAnnotatedPdf() { return ordinary().w.bytes(); }
