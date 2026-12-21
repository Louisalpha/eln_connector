import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync, deflateSync, crc32 } from 'node:zlib';
import path from 'node:path';
import { mkdtemp, writeFile, readFile, unlink, rmdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { compilePdfBuffer, compileTextBuffer } from '../src/pdf-record-compiler.mjs';

import { bin, utf, stream, pdfWriter, ordinary } from './fixtures/make-pdf.mjs';

test('PDF simple font Differences remap successive character codes and flag unknown glyphs', () => {
  const w = pdfWriter();
  w.obj(1,'<< /Type /Catalog /Pages 2 0 R >>');
  w.obj(2,'<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  w.obj(3,'<< /Type /Page /Parent 2 0 R /Resources << /Font << /F 5 0 R >> >> /Contents 4 0 R >>');
  w.obj(4,stream('','BT /F 10 Tf (Grade A: BCD EF) Tj ET'));
  w.obj(5,'<< /Type /Font /Subtype /Type1 /Encoding 6 0 R >>');
  w.obj(6,'<< /BaseEncoding /WinAnsiEncoding /Differences [65 /B /alpha /plusminus /three 69 /uni7EB8 /UnknownPaperGlyph] >>');
  w.trailer();
  const b = compilePdfBuffer(w.bytes());
  assert.match(b.procedureHtml,/Grade B: α±3 纸�/);
  assert.ok(b.auditNotes.some(note => note.includes('缺少 Unicode 映射')));
});

test('PDF materials follow reordered column headers, retain repeated batches and leave absent cells empty', () => {
  const w = pdfWriter();
  w.obj(1,'<< /Type /Catalog /Pages 2 0 R >>');
  w.obj(2,'<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  w.obj(3,'<< /Type /Page /Parent 2 0 R /Resources << /Font << /F << /Encoding /WinAnsiEncoding >> >> >> /Contents 4 0 R >>');
  const rows = [['实验材料'],['批号','生产厂家','名称','备注','货号 / 型号','规格'],
    ['A7','虚构纸厂','蓝纸','裁边','P-2','37 mm'],['','','纸盒'],['B8','','蓝纸','','','39 mm']];
  const body = rows.flatMap((row,y) => row.flatMap((value,x) =>
    value ? ['1 0 0 1 '+(20+x*90)+' '+(600-y*24)+' Tm '+utf(value)+' Tj'] : []));
  w.obj(4,stream('', 'BT /F 10 Tf '+body.join(' ')+' ET'));
  w.trailer();
  const b = compilePdfBuffer(w.bytes());
  assert.deepEqual(b.materialsRows,[['蓝纸','A7','37 mm','P-2','虚构纸厂','裁边'],
    ['纸盒','','','','',''],['蓝纸','B8','39 mm','','','']]);
  assert.doesNotMatch(b.procedureHtml,/firstRow|蓝纸|实验材料/);
});

test('traditional xref reads page fonts/CMap, transformed form, coordinate table, RGB predictor PNG and manual annotation text', () => {
  const {w} = ordinary();
  const b = compilePdfBuffer(w.bytes(),{fileName:'折纸.pdf',localMediaReferences:true});
  assert.equal(b.metadata.title,'折纸');
  assert.match(b.procedureHtml,/<tr class="firstRow"/);
  assert.match(b.procedureHtml,/Card[\s\S]*Count[\s\S]*Fold[\s\S]*12/);
  assert.match(b.procedureHtml,/Fold one card[\s\S]*mark in ink[\s\S]*repeat/);
  assert.doesNotMatch(b.procedureHtml+b.resultsHtml,/虚构用户|3\/11/);
  assert.match(b.resultsHtml,/测得纸AB🧪[\s\S]*【PDF批注\/手动修改】：纸带修改为蓝色 \/ 已人工复核[\s\S]*表单手改值 \/ ink appearance/);
  assert.match(b.resultsHtml,/src="media\/pdf-image-1\.png"/);
  assert.equal(b.auditNotes.filter(s=>s.includes('纸带修改为蓝色')).length,1);
  assert.equal(b.media.length,1);
  const png = Buffer.from(b.media[0].base64,'base64');
  assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  let pixels;
  for (let i=8;i<png.length;) {
    const length = png.readUInt32BE(i);
    assert.equal(crc32(png.subarray(i+4,i+8+length)),png.readUInt32BE(i+8+length));
    if (png.toString('ascii',i+4,i+8) === 'IDAT') pixels = inflateSync(png.subarray(i+8,i+8+length));
    i += length+12;
  }
  assert.deepEqual([...pixels],[0,50,40,30,51,42,33,0,51,42,33,55,47,39]);
});
test('an incremental Prev chain resolves the newest body rather than retaining replaced template text', () => {
  const {w,xref} = ordinary();
  const offset = w.length;
  w.obj(4,stream('', 'BT /Latin 12 Tf '+utf('最新正文')+' Tj ET'));
  const next = w.length;
  w.append('xref\n4 1\n'+String(offset).padStart(10,'0')+' 00000 n \ntrailer\n<< /Size 17 /Prev '+xref+' >>\nstartxref\n'+next+'\n%%EOF\n');
  const b = compilePdfBuffer(w.bytes(),{imageUrlMap:{'media/pdf-image-1.png':'/pictures/mock.png'}});
  assert.match(b.procedureHtml,/最新正文/);
  assert.doesNotMatch(b.procedureHtml+b.resultsHtml,/Fold one card|测得纸AB/);
  assert.match(b.procedureHtml,/src="\/pictures\/mock.png"/);
});
function a85(data) {
  let result = '';
  for (let i=0;i<data.length;i+=4) {
    const bytes = Buffer.alloc(4);
    data.copy(bytes,0,i,i+4);
    let n = bytes.readUInt32BE(), digits = '';
    for (let j=0;j<5;j++) {digits=String.fromCharCode(n%85+33)+digits;n=Math.floor(n/85);}
    result += digits.slice(0, Math.min(4,data.length-i)+1);
  }
  return result+'~>';
}
test('xref predictor stream and ASCII85/Flate ObjStm resolve compressed Catalog and Pages', () => {
  const w = pdfWriter();
  const cat = '<< /Type /Catalog /Pages 2 0 R >>';
  const pages = '<< /Type /Pages /Count 1 /Kids [3 0 R] >>';
  const header = '1 0 2 '+(cat.length+1)+' ';
  w.obj(3,'<< /Type /Page /Parent 2 0 R /Resources << /Font << /F << /Encoding /PDFDocEncoding >> >> >> /Contents 4 0 R >>');
  w.obj(4,stream('/Filter /ASCII85Decode',a85(bin('BT /F 10 Tf ('+String.fromCharCode(128)+' Paper) Tj ET'))));
  w.obj(5,stream('/Type /ObjStm /N 2 /First '+header.length+' /Filter [/ASCII85Decode /FlateDecode]',
    a85(deflateSync(bin(header+cat+' '+pages)))));
  const start = w.length;
  const entries = [[0,0,65535],[2,5,0],[2,5,1],[1,w.offsets[3],0],[1,w.offsets[4],0],[1,w.offsets[5],0],[1,start,0]];
  const previous = Buffer.alloc(7), rows = [];
  for (const [type,a,b] of entries) {
    const row = Buffer.alloc(7);
    row[0]=type; row.writeUInt32BE(a,1); row.writeUInt16BE(b,5);
    rows.push(2,...row.map((byte,i)=>byte-previous[i])); row.copy(previous);
  }
  w.obj(6,stream('/Type /XRef /Root 1 0 R /Size 7 /W [1 4 2] /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 7 >>',deflateSync(Buffer.from(rows))));
  w.append('startxref\n'+start+'\n%%EOF\n');
  assert.match(compilePdfBuffer(w.bytes()).procedureHtml,/• Paper/);
  const hybrid = w.length;
  w.append('xref\n0 7\n');
  for (let id=0;id<7;id++) {
    w.append(String(w.offsets[id] ?? 0).padStart(10,'0')+(w.offsets[id] ? ' 00000 n \n' : ' 65535 f \n'));
  }
  w.append('trailer\n<< /Root 1 0 R /Size 7 /XRefStm '+start+' >>\nstartxref\n'+hybrid+'\n%%EOF\n');
  assert.match(compilePdfBuffer(w.bytes()).procedureHtml,/• Paper/);
});
test('image-only page keeps its grayscale image and warns about scans', () => {
  const w = pdfWriter();
  w.obj(1,'<< /Type /Catalog /Pages 2 0 R >>');
  w.obj(2,'<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  w.obj(3,'<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Scan 5 0 R >> >> /Contents 4 0 R >>');
  w.obj(4,stream('','q 240 0 0 240 20 30 cm /Scan Do Q'));
  w.obj(5,stream('/Subtype /Image /Width 2 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode',deflateSync(Buffer.from([1,240]))));
  w.trailer();
  const bundle = compilePdfBuffer(w.bytes());
  assert.match(bundle.procedureHtml,/src="data:image\/png;base64,/);
  assert.ok(bundle.auditNotes.some(n=>n.includes('纯扫描件')));
});
test('annotation subtypes, rich markup, alternate widget appearance and DCT JPEG survive on a WinAnsi page', () => {
  const w = pdfWriter();
  const annotations = ['Text','Highlight','StrikeOut','Replace','Caret','Stamp','Popup'];
  const refs = annotations.map((_,i)=>(10+i)+' 0 R').join(' ');
  w.obj(1,'<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [20 0 R] >> >>');
  w.obj(2,'<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  w.obj(3,'<< /Type /Page /Parent 2 0 R /Annots ['+refs+'] /Resources << /Font << /F << /Encoding /WinAnsiEncoding >> >> /XObject << /Photo 6 0 R >> >> /Contents 4 0 R >>');
  w.obj(4,stream('','BT /F 12 Tf 30 700 Td (Results) Tj 0 -20 TD (Card \\200 \\223\\226\\224 \\231\\237) Tj ET q 20 0 0 45 30 200 cm /Photo Do Q'));
  // A one-pixel grayscale JPEG with zero DC coefficient and EOB.
  const segment = (marker, data) => [255,marker,(data.length+2)>>8,(data.length+2)&255,...data];
  const huffman = kind => [kind,1,...Array(15).fill(0),0];
  const jpeg = Buffer.from([255,216,...segment(219,[0,...Array(64).fill(1)]),
    ...segment(192,[8,0,1,0,1,1,1,17,0]),...segment(196,[...huffman(0),...huffman(16)]),
    ...segment(218,[1,1,0,0,63,0]),63,255,217]);
  w.obj(6,stream('/Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray /Filter /DCTDecode',jpeg));
  annotations.forEach((type,i) => w.obj(10+i,'<< /Subtype /'+type+' /Contents (note-'+type+') /Rect [20 '+(500-i*15)+' 120 '+(510-i*15)+']'+(!i?' /RC 18 0 R':'')+' >>'));
  const rich = Buffer.from('feff'+Buffer.from('<p>&#x7eb8; &amp; ink</p>','utf16le').swap16().toString('hex'),'hex');
  w.obj(18,stream('',rich));
  w.obj(20,'<< /FT /Tx /P 3 0 R /Rect [20 300 120 320] /AS /View /AP << /N << /View 21 0 R >> >> >>');
  w.obj(21,stream('/Subtype /Form /BBox [0 0 100 20]','BT /F 10 Tf (Reviewed) Tj ET'));
  w.trailer();
  const b = compilePdfBuffer(w.bytes(),{localMediaReferences:true});
  assert.match(b.resultsHtml,/Card € “–” ™Ÿ/);
  assert.match(b.resultsHtml,/纸 &amp; ink/);
  assert.match(b.resultsHtml,/Reviewed/);
  for (const type of annotations) assert.ok(b.auditNotes.some(s=>s.includes('note-'+type)));
  assert.equal(b.media[0].mimeType,'image/jpeg');
  assert.deepEqual(Buffer.from(b.media[0].base64,'base64'),jpeg);
});
test('pasted and markdown records retain text, identify named materials, separate observations and render ruled tables', () => {
  const b = compileTextBuffer(Buffer.from('# 纸模型\n关键词：折纸\n材料：蓝纸、铅笔、蓝纸\n步骤：\n叠纸 <demo>。\n| 项目 | 次数 |\n| --- | --- |\n| 折叠 | 2 |\n结果：测得 3 条折线。'));
  assert.equal(b.metadata.title,'纸模型'); assert.equal(b.metadata.keywords,'折纸');
  assert.deepEqual(b.materialsRows,[['蓝纸','','','','',''],['铅笔','','','','','']]);
  assert.match(b.procedureHtml,/叠纸 &lt;demo&gt;/);
  assert.match(b.procedureHtml,/<tr class="firstRow"/);
  assert.match(b.resultsHtml,/测得 3 条折线/);
  assert.throws(()=>compileTextBuffer('\n'));
  const observed = compileTextBuffer('拟观察纸片是否有折痕。\n观察到虚构纸片有折痕。');
  assert.match(observed.procedureHtml,/拟观察纸片/);
  assert.match(observed.resultsHtml,/观察到虚构纸片/);
  assert.doesNotMatch(observed.resultsHtml,/拟观察/);
});
test('PDF CLI writes a reusable local-media bundle with the original image bytes', async t => {
  const dir = await mkdtemp(path.join(fileURLToPath(new URL('.',import.meta.url)),'.test-pdf-'));
  const input = path.join(dir,'虚构折纸.pdf'), output = path.join(dir,'bundle.json');
  t.after(async () => {
    for (const file of [input,output]) await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(dir);
  });
  await writeFile(input,ordinary().w.bytes());
  const worker = new Worker(new URL('../src/pdf-record-compiler.mjs',import.meta.url),{argv:[input,output]});
  assert.deepEqual(await once(worker,'exit'),[0]);
  const result = JSON.parse(await readFile(output,'utf8'));
  assert.match(result.resultsHtml,/src="media\/pdf-image-1\.png"/);
  const entry = result.media[0];
  assert.equal(entry.mediaPath,'media/pdf-image-1.png');
  assert.equal(Buffer.from(entry.base64,'base64').length,entry.bytes);
});
