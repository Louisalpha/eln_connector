// In-memory OPC package with real ZIP offsets, checksums, and mixed compression.
import { crc32, deflateRawSync } from 'node:zlib';

function zip(entries) {
  const locals = [];
  const directory = [];
  let offset = 0;
  for (const [name, content, method] of entries) {
    const raw = Buffer.from(content);
    const path = Buffer.from(name);
    const data = method === 8 ? deflateRawSync(raw) : raw;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(path.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, path, data);
    directory.push(central, path);
    offset += local.length + path.length + data.length;
  }
  const end = Buffer.alloc(22);
  const catalog = Buffer.concat(directory);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(catalog.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, catalog, end]);
}

const office = 'http://schemas.openxmlformats.org/officeDocument/2006';
const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const drawing = 'http://schemas.openxmlformats.org/drawingml/2006';
const rel = 'http://schemas.openxmlformats.org/package/2006/relationships';
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMQSwn4DwADKAHKhkO9nAAAAABJRU5ErkJggg==', 'base64');

function p(text, style) {
  const properties = style ? '<w:pPr><w:pStyle w:val="' + style + '"/></w:pPr>' : '';
  return '<w:p>' + properties + '<w:r><w:t>' + text + '</w:t></w:r></w:p>';
}
function table(rows) {
  const width = Math.max(...rows.map(row => row.length));
  const grid = '<w:tblGrid>' + '<w:gridCol w:w="1400"/>'.repeat(width) + '</w:tblGrid>';
  return '<w:tbl>' + grid + rows.map(row => '<w:tr>' + row.map((cell, i) => {
    const span = i === row.length - 1 ? width - row.length + 1 : 1;
    const props = span > 1 ? '<w:tcPr><w:gridSpan w:val="' + span + '"/></w:tcPr>' : '';
    return '<w:tc>' + props + p(cell) + '</w:tc>';
  }).join('') + '</w:tr>').join('') + '</w:tbl>';
}
function picture(id) {
  return `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="9525" cy="9525"/><wp:docPr id="1" name="Synthetic square"/>
    <a:graphic><a:graphicData uri="${drawing}/picture"><pic:pic>
    <pic:nvPicPr><pic:cNvPr id="0" name="Square"/><pic:cNvPicPr/></pic:nvPicPr>
    <pic:blipFill><a:blip r:embed="${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
    <pic:spPr><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData>
    </a:graphic></wp:inline></w:drawing></w:r></w:p>`;
}
const ns = `xmlns:w="${word}" xmlns:r="${office}/relationships" xmlns:a="${drawing}/main" xmlns:pic="${drawing}/picture" xmlns:wp="${drawing}/wordprocessingDrawing"`;
function relationships(items) {
  return '<Relationships xmlns="' + rel + '">' + items.map(([id, type, target]) =>
    `<Relationship Id="${id}" Type="${office}/relationships/${type}" Target="${target}"/>`
  ).join('') + '</Relationships>';
}

export function colloquialDocx() {
  return packBody([p('按编号放好虚构纸片。'),p('下一步测定纸模型的收率。'),
    p('结果：测得折痕间距为 8 mm。'),picture('rBody'),p('记录操作日志。')]);
}
export function stationeryDocx() {
  return packBody([p('材料与仪器','Heading1'),p('• 彩纸'),p('• 直尺'),p('仪器：直尺'),
    p('实验操作','Heading1'),p('将彩纸裁成两块。'),p('材料：白纸未使用，改为彩纸。')]);
}

export function paperBridgeDocx() {
  return packBody([
    p('摘要','Heading1'),p('虚构纸桥练习。'),
    p('一、实验目的','Heading1'),p('比较两种纸桥。'),
    p('Experimental Design','Heading1'),p('分为平铺组和拱形组。'),
    table([['分组','预期'],['甲','平铺'],['乙','拱形']]),picture('rBody'),
    p('实验步骤','Heading1'),p('逐个放上纸片。'),
    p('Results & Discussion','Heading1'),p('观察到桥面下弯。'),
    p('结论','Heading1'),p('本次拱形组承重较高。'),
    p('References','Heading1'),p('虚构纸桥练习册。'),
  ]);
}

export function mixedMetadataDocx() {
  const ledger = table([['Title','Keywords'],['Fictional paper folds','paper'],['Mark','Observation'],
    ['Paper strip','37 mm fold'],['Researcher','Paper operator']]);
  return packBody([ledger.replace(p('Fictional paper folds'),p('Fictional paper folds') + picture('rBody'))]);
}

export function syntheticDocx({ pictureInTable = false, pictureInHeader = false } = {}) {
  const panels = table([['Panel', 'Figure'], ['Fraction A2', ''], ['Fraction A3', '']]);
  let resultFigure = picture('rBody');
  if (pictureInHeader) resultFigure = panels.replace(p('Figure'), p('Figure') + picture('rBody'));
  else if (pictureInTable) resultFigure = panels.replace(p(''), picture('rBody'));
  const blocks = [
    table([['Title', 'Synthetic layout study'], ['Keywords', 'mock; layout'], ['Researcher', ''], ['Start Date', ''], ['End Date', '']]),
    p('Materials and Instruments', 'Heading1'),
    table([['Name', 'Batch No.', 'Specifications', 'Item / model', 'Manufacturer.', 'Remarks'],
      ['Mock stand', '', '', 'Frame A', '', '']]),
    p('Experimental Procedure', 'Heading1'), p('Purpose: document layout only.'),
    p('Buffer preparation', 'Heading2'),
    table([['', 'Stock', 'Amount', 'Notes'], ['Mock buffer', '1×', '2 L', 'Synthetic'], ['ddH2O', 'Add ddH2O to 2L']]),
    p('Flow overview', 'Heading2'), picture('rBody'),
    p('Results &amp; Discussion', 'Heading1'), p('Step 1 – Affinity chromatography', 'Heading2'),
    p('Column: Demo A'), p('Collect tubes A2–A3.'),
    resultFigure,
    p('Column: Demo A2'),
    p('Step 2 – SEC', 'Heading2'), p('Column: Demo B'), p('Collect tubes B4–B5.'),
    '<w:sectPr><w:headerReference w:type="default" r:id="rHdr"/></w:sectPr>',
  ];
  return packBody(blocks);
}

// An unstyled training record. The two images identify the boundary independently
// of the body text. Recipe units and entries are invented layout markers.
export function nonstandardDocx() {
  const fragments = '<w:p><w:r><w:t>Lay</w:t></w:r><w:r><w:t>out</w:t></w:r>' +
    '<w:r><w:t xml:space="preserve"> check &amp; proof.</w:t></w:r></w:p>';
  const blank = '<w:p><w:r><w:t xml:space="preserve">   </w:t></w:r><w:r><w:tab/></w:r></w:p>';
  const blocks = [
    table([['Experiment:', 'Fictional index-card comparison'], ['Keywords', 'synthetic; typography'],
      ['Researcher', ''], ['Start Date', ''], ['End Date', '']]),
    p('Materials'), p('Instrument: ÄKTA pure 25'), p('Instrument: ÄKTA pure 25'),
    p('Mock ledger buffer'),
    table([['Components', 'Stock concentration', 'Final concentration'],
      ['Paper tracer', '8 proof units', '2 proof units'], ['Mock pigment', '4 tiles', '1 tile']]),
    p('Mock layout buffer'),
    table([['Components', 'Stock concentration', 'Final concentration'],
      ['Paper tracer', '8 proof units', '3 proof units'], ['Layout marker', '6 tiles', '2 tiles']]),
    p('Experimental Procedure'), fragments, blank, p(''),
    p('Use the Micro-fluidizer and the Ultrasonic breaker'),
    p('Load the synthetic card onto the HiTrap Q HP 5ml column.'),
    p('Purification by affinity chromatography using HiTrap Q HP 5ml'), picture('rBody'),
    p('His TrapTM HP 5ml'), p('Column: HisTrap HP 5 mL'), p('Collect mock cards A7–A8.'),
    picture('rStage'), blank,
    p('HiTrap Q HP 5ml'), p('Column: Mock Heparin 5ml'), p('Collect mock cards Q3–Q4.'),
    p('HiLoad™26/60 Superdex™ 200pg'), p('Column: HiLoad 26/60 Superdex 200 pg'),
    p('Collect mock cards S9–S10.'),
  ];
  return packBody(blocks, [['rStage', 'image', 'media/stage.png']], [['word/media/stage.png', pixel, 0]]);
}

function packBody(blocks, extraRelations = [], extraParts = []) {
  const document = `<w:document ${ns}><w:body>${blocks.join('')}</w:body></w:document>`;
  const types = `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/></Types>`;
  return zip([
    ['[Content_Types].xml', types, 8], ['_rels/.rels', relationships([['rDoc', 'officeDocument', 'word/document.xml']]), 8],
    ['word/document.xml', document, 8],
    ['word/_rels/document.xml.rels', relationships([['rBody', 'image', 'media/image1.png'], ['rHdr', 'header', 'header1.xml'], ...extraRelations]), 8],
    ['word/media/image1.png', pixel, 0], ['word/media/image2.png', pixel, 8],
    ['word/header1.xml', `<w:hdr ${ns}>${picture('rOnlyHeader')}</w:hdr>`, 8],
    ['word/_rels/header1.xml.rels', relationships([['rOnlyHeader', 'image', 'media/image2.png']]), 8],
    ...extraParts,
  ]);
}
