import { readFile, open, mkdir, lstat, rename, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { attr, children, descend, openPackage, parseXml } from './docx-package.mjs';
import { inventoryNames, isInventoryTable, materialColumnIndices, renderTable } from './table-renderer.mjs';

const materialHeaders = ['Name', 'Batch No.', 'Specifications', 'Item / model', 'Manufacturer.', 'Remarks'];
const metadataLabels = {
  title: /^(?:title|experiment|(?:experiment|record|project) (?:title|name)|标题|实验|实验名称|项目名称)$/i,
  researcher: /^(?:researchers?|experimenter|operator|研究者|研究人员|实验人员|实验人)$/i,
  keywords: /^(?:key\s*words?|关键词|关键字)$/i,
  startDate: /^(?:(?:experiment )?start(?:ing)? date|开始日期|起始日期|开始时间)$/i,
  endDate: /^(?:(?:experiment )?(?:end|completion) date|结束日期|完成日期|结束时间)$/i,
};
const resultHeading = /^(?:(?:experimental?|purification|experimental purification)\s+)?results?(?:\s*(?:and|&|\/|与)\s*(?:discussion|analysis|observations?))?$|^(?:实验|纯化)?结果(?:分析|与讨论|与分析)?$/i;
const materialHeading = /^(?:(?:experimental?\s+)?(?:materials?|reagents?|instruments?|equipment|consumables?|chromatography columns?)(?:(?:\s*(?:and|&|\/|,)\s*)(?:materials?|reagents?|instruments?|equipment|consumables?))*)$|^(?:实验)?(?:材料|试剂|仪器|耗材|层析柱)(?:[、与和及\/](?:材料|试剂|仪器|耗材|设备))*$/i;
import { bySection, dailyBundle, lineRole, materialColumns, readingOrder, renderSections, sectionHeading } from './record-sections.mjs';
const procedureHeading = /^(?:experimental?\s+)?(?:procedures?|methods?|protocols?|workflow|schedule|buffer preparation)$|^(?:实验)?(?:步骤|方法|流程|日程|缓冲液配制)$/i;
const technique = /chromatograph|affinity|size.exclusion|gel filtration|ion.exchange|SDS[ -]?PAGE|\b(?:IMAC|IEX|SEC|HIC|FPLC|PAGE)\b|层析|凝胶过滤|电泳|亲和纯化|分子筛/i;
// Share the same product grammar between prose extraction and whole-line headings.
const mark = String.raw`(?:\s*(?:TM|™|®))?`;
const columnFamily = '(?:' + String.raw`His\s*Trap|Hi\s*Trap|HiLoad|Superdex|Superose|Sepharose|Sephacryl` +
  '|Heparin' + mark + '\\s*HP|(?:Mono|Resource)' + mark + '\\s*[QS])' + mark;
const columnGrade = String.raw`(?:HP|FF|Q|S|SP|DEAE|IMAC|Ni|crude|excel|increase|prep\s+grade|GL|HR|PG|CL|fast\s+flow|high\s+resolution)`;
const dimension = String.raw`(?:\d+(?:\s*[./×x-]\s*\d+)*(?:\s*(?:mL|µL|μL|pg)|B)?)`;
const columnModel = columnFamily + String.raw`(?:(?:[\s-]+|(?<=[™®])(?=\d)|(?<=TM)(?=\d))(?:` +
  [columnFamily, columnGrade, dimension].join('|') + String.raw`)(?!\w))*`;
const instrument = String.raw`(?:Micro[\s‐‑-]*fluidizer|Ultrasonic[\s‐‑-]+breaker|[ÄA]KTA(?:\s*(?:pure|avant|start|go|explorer|prime)(?:\s*\d+)?)?)`;
const productInText = new RegExp('(?<![a-z0-9_])(?:' + columnModel + '|' + instrument + ')(?!\\w)', 'giu');
const wholeColumn = new RegExp('^(?:' + columnModel + ')$', 'iu');
const plainGel = /^(?:SDS[ -]?PAGE|native[ -]PAGE|gel electrophoresis|凝胶电泳|电泳)(?:\s+(?:analysis|results?))?$/i;
const operationStart = /^(?:purification\s+by|use[ds]?|using|column|load(?:ed)?|the|fractions?|collect(?:ed)?|pool(?:ed)?)\b/i;
const stagePrefix = /^(?:(?:step|stage|phase|day)\s*[\dIVX一二三四五六七八九十]+(?:\b|\s|[:：.–—-])|(?:阶段|步骤|第)\s*[\d一二三四五六七八九十]+|\d+(?:\.\d+)*\s*[.)、：:]\s*)/i;
const imageTypes = { png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', gif:'image/gif', bmp:'image/bmp',
  tif:'image/tiff', tiff:'image/tiff', webp:'image/webp', svg:'image/svg+xml', emf:'image/emf', wmf:'image/wmf' };
const cleanLabel = value => value.trim().replace(/[.：:\s]+$/g, '').replace(/\s+/g, ' ');
const headingLabel = value => cleanLabel(value).replace(/^(?:\d+(?:\.\d+)*[.)、]?\s+|[一二三四五六七八九十]+[、.])/u, '');
const metadataKey = text => Object.keys(metadataLabels).find(key => metadataLabels[key].test(cleanLabel(text)));
const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
const sourceText = value => esc(value).replace(/\n/g, '<br>');
const fontSpan = (html, heading = false) => `<span style="font-family: 'Times New Roman', 'SimSun', serif;${heading ? ' font-weight: bold;' : ''}">${html}</span>`;
const paragraphStyle = 'font-family: Times New Roman, SimSun, serif; text-indent: 2em;';
const imageStyle = 'max-width: 100%; height: auto; display: block; margin: 8px 0;';

function* elements(node) {
  for (const child of children(node)) {
    if (['del', 'moveFrom', 'sectPr'].includes(child.name)) continue;
    if (child.name === 'AlternateContent') {
      yield* elements(children(child,'Choice')[0] ?? children(child,'Fallback')[0]);
    } else yield child;
  }
}

function paragraph(node, styles) {
  const parts = [];
  function appendText(text) {
    if (typeof parts.at(-1) === 'string') parts[parts.length - 1] += text;
    else if (text) parts.push(text);
  }
  function visit(parent) {
    for (const child of elements(parent)) {
      if (child.name === 't') appendText(child.children.filter(value => typeof value === 'string').join(''));
      else if (child.name === 'tab') appendText('\t');
      else if (['br','cr'].includes(child.name)) appendText('\n');
      else if (['blip','imagedata'].includes(child.name)) {
        const id = attr(child,'embed') || attr(child,'id') || attr(child,'link');
        if (id) parts.push({id,alt:''});
      }
      else if (['drawing','pict'].includes(child.name)) {
        const props = Array.from(descend(child, 'docPr'))[0];
        const alt = attr(props, 'descr') || attr(props, 'title') || attr(props, 'name');
        for (const image of [...descend(child, 'blip'), ...descend(child, 'imagedata')]) {
          const id = attr(image, 'embed') || attr(image, 'id') || attr(image, 'link');
          if (id) parts.push({ id, alt });
        }
      } else visit(child);
    }
  }
  visit(node);
  const properties = children(node, 'pPr')[0];
  const style = attr(children(properties, 'pStyle')[0], 'val');
  const outline = attr(children(properties, 'outlineLvl')[0], 'val');
  const name = style + ' ' + (styles.get(style) || '');
  const match = /(?:heading|标题)\s*([1-9])/i.exec(name);
  const level = match ? Number(match[1]) : /^[0-8]$/.test(outline) ? Number(outline) + 1 : 0;
  return { kind:'p', text: parts.filter(value => typeof value === 'string').join('').trim(), parts, level };
}

function readBlocks(body, styles) {
  const blocks = [];
  function visit(parent) {
    for (const node of elements(parent)) {
      if (node.name === 'p') {
        const block = paragraph(node, styles);
        if (block.text || block.parts.some(part => typeof part !== 'string')) blocks.push(block);
      }
      else if (node.name === 'tbl') {
        const photos = [];
        const cellParts = children(node, 'tr').map(row => children(row, 'tc').map(cell => {
          const paragraphs = [...descend(cell, 'p')].map(item => paragraph(item, styles));
          const parts = paragraphs.flatMap((item,index) => index ? ['\n',...item.parts] : item.parts);
          photos.push(...parts.filter(part => typeof part !== 'string'));
          return parts;
        }));
        const rows = cellParts.map(row => row.map(parts => parts.filter(part => typeof part === 'string').join('').trim()));
        if (rows.length && rows[0].length) blocks.push({ kind:'table', rows, cellParts, photos });
      } else visit(node);
    }
  }
  visit(body);
  return blocks;
}

function findMetadata(blocks, fileName, audit) {
  const metadata = { title:'', keywords:'', researcher:'', startDate:'', endDate:'' };
  const used = new Set();
  const usedRows = new Map();
  function set(key, value) {
    if (metadata[key] && value && value !== metadata[key]) audit.add('Metadata ' + key + ' has different source entries: ' + metadata[key] + ' / ' + value + '（待核对）');
    else if (value) metadata[key] = value;
  }
  for (const block of blocks) {
    if (block.kind === 'p') {
      const pair = /^([^:：\n]{1,40})[:：]\s*(.*)$/s.exec(block.text);
      const key = pair && metadataKey(pair[1]);
      if (key) { set(key, pair[2]); used.add(block); }
      if (materialHeading.test(headingLabel(block.text)) || resultHeading.test(headingLabel(block.text)) || procedureHeading.test(headingLabel(block.text))) break;
    } else {
      const consumed = new Set();
      for (let index = 0; index < block.rows.length; index++) {
        const row = block.rows[index];
        const keys = row.map(metadataKey);
        if (keys.length >= 2 && keys.every(Boolean) && block.rows[index + 1]) {
          consumed.add(index);
          const values = block.rows[++index];
          keys.forEach((key,i) => set(key, values[i] || ''));
          consumed.add(index);
        } else {
          for (let i = 0; i < row.length; i++) {
            if (!keys[i]) continue;
            set(keys[i], row[i + 1] || '');
            consumed.add(index);
            i++;
          }
        }
      }
      if (consumed.size) usedRows.set(block, consumed);
    }
  }
  if (!metadata.title && fileName) metadata.title = path.win32.basename(fileName).replace(/\.docx$/i, '');
  const names = { title:'Title', keywords:'Keywords', researcher:'Researcher', startDate:'Start Date', endDate:'End Date' };
  for (const [key,value] of Object.entries(metadata)) if (!value) audit.add(names[key] + ' 待补');
  const body = [];
  const keepPhotos = parts => {
    for (const part of parts) {
      if (typeof part !== 'string') body.push({kind:'p', level:0, text:'', parts:[part]});
    }
  };
  for (const block of blocks) {
    const consumed = usedRows.get(block);
    if (used.has(block)) keepPhotos(block.parts);
    else if (!consumed) body.push(block);
    else {
      let table;
      for (const [index, cells] of block.cellParts.entries()) {
        if (consumed.has(index)) {
          keepPhotos(cells.flat());
          table = undefined;
        } else {
          if (!table) {
            table = {kind:'table', rows:[], cellParts:[], photos:[]};
            body.push(table);
          }
          table.rows.push(block.rows[index]);
          table.cellParts.push(cells);
          table.photos.push(...cells.flat().filter(part => typeof part !== 'string'));
        }
      }
    }
  }
  return { metadata, blocks:body };
}

function relationPath(target) {
  let decoded;
  try { decoded = decodeURIComponent(target); } catch { return null; }
  if (!decoded || /[\\:\x00-\x1f?#]/.test(decoded)) return null;
  const part = path.posix.normalize(decoded.startsWith('/') ? decoded.slice(1) : 'word/' + decoded);
  return part.startsWith('word/media/') ? part : null;
}

function safeFile(part, assigned) {
  let name = path.posix.basename(part).normalize('NFC').replace(/[^\p{L}\p{N}._-]/gu, '_');
  const ext = path.extname(name).toLowerCase();
  let stem = name.slice(0, -ext.length).replace(/^\.+|[. ]+$/g,'').slice(0, 96) || 'image';
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem)) stem = '_' + stem;
  name = stem + ext;
  let n = 1;
  while (assigned.has(name.toLowerCase())) name = stem + '-' + (++n) + ext;
  assigned.add(name.toLowerCase());
  return name;
}

function loadMedia(blocks, relationships, readPart, audit) {
  const rels = new Map(children(relationships, 'Relationship').map(node => [attr(node,'Id'),node]));
  const media = [];
  const byId = new Map();
  const byPart = new Map();
  const names = new Set();
  for (const block of blocks) {
    const references = block.kind === 'table' ? block.photos : block.parts.filter(part => typeof part !== 'string');
    for (const { id } of references) {
      if (byId.has(id)) continue;
      byId.set(id, null);
      const rel = rels.get(id);
      const internal = rel && !/^external$/i.test(attr(rel,'TargetMode')) && /\/image$/i.test(attr(rel,'Type'));
      const part = internal ? relationPath(attr(rel,'Target')) : '';
      const extension = part && path.extname(part).slice(1).toLowerCase();
      const mimeType = Object.hasOwn(imageTypes,extension) && imageTypes[extension];
      if (!part || !mimeType) { audit.add('Image relationship ' + id + ' could not be included.'); continue; }
      let entry = byPart.get(part);
      if (!entry) {
        const data = readPart(part);
        if (!data) { audit.add('Referenced image ' + id + ' is missing.'); continue; }
        const fileName = safeFile(part, names);
        entry = { relId:id, mediaPath:'media/' + fileName, fileName, mimeType, bytes:data.length, base64:data.toString('base64') };
        byPart.set(part, entry);
        media.push(entry);
      }
      byId.set(id, { entry, part });
    }
  }
  return { media, byId };
}

function modelKey(text) {
  return text.replace(/(?:™|®|tm(?=\s|\d|$))/gi, '').normalize('NFKC').toLowerCase()
    .replace(/\s+/g, '').replace(/ä(?=kta)/g, 'a').replace(/micro[‐‑-]fluidizer/g, 'microfluidizer');
}

const columnTypeKey = model => modelKey(model).replace(/\d+(?:\.\d+)?[mµμu]l$/, '');

function materialKey(name) {
  // Chemical names may be case-sensitive. Fold spelling variants only for known equipment.
  const [product] = name.match(productInText) ?? [];
  return product === name ? modelKey(name) : name.trim().replace(/\s+/g, ' ');
}

function recipeLayout(rows) {
  const headerIndex = rows[0][0] && rows[0].slice(1).every(cell => !cell) && rows.length > 1 ? 1 : 0;
  const headers = rows[headerIndex].map(cleanLabel);
  const stock = headers.findIndex(cell => /stock\s*conc|母液浓度|储备液浓度/i.test(cell));
  const final = headers.some(cell => /final\s*conc|终浓度/i.test(cell));
  const quantity = /conc(?:entration)?|volume|浓度|体积|^[μµumn]?L$|^[μµumn]?M$/i;
  const unlabeledComponents = headers[0] === '' && headers.length > 1 && headers.slice(1).every(cell => quantity.test(cell));
  if (stock < 0 && !final && !unlabeledComponents) return null;
  const name = headers.findIndex(cell => /^(?:components?|reagents?|ingredients?|试剂|组分|成分)$/i.test(cell));
  return { headerIndex, name: Math.max(0, name), stock };
}

function createRecord(buffer, fileName) {
  const readPart = openPackage(buffer);
  const document = parseXml(readPart('word/document.xml'));
  const body = children(document, 'body')[0];
  if (!body || document.name !== 'document') throw new Error('DOCX main document body is missing.');
  const styles = new Map(children(parseXml(readPart('word/styles.xml')), 'style').map(node =>
    [attr(node,'styleId'), attr(children(node,'name')[0], 'val')]));
  const audit = new Set();
  const { metadata, blocks } = findMetadata(readBlocks(body, styles), fileName, audit);
  const { media, byId } = loadMedia(blocks, parseXml(readPart('word/_rels/document.xml.rels')), readPart, audit);
  const materialsRows = [];
  const materialsByName = new Map();
  function addMaterial(row) {
    if (!row[0]) return;
    const key = materialKey(row[0]);
    const existing = materialsByName.get(key) ?? [];
    // Merge a name-only mention, but preserve distinct documented batches and specifications.
    if (existing.length && (!row.slice(1).some(Boolean) ||
        existing.some(other => row.slice(1).every((value, i) => value === other[i + 1])))) return;
    const nameOnly = existing.find(other => !other.slice(1).some(Boolean));
    if (nameOnly) {
      Object.assign(nameOnly, row);
      return;
    }
    existing.push(row);
    materialsByName.set(key, existing);
    materialsRows.push(row);
  }
  const recipeReagents = new Map();
  const recipes = new Map();
  for (const block of blocks) {
    if (block.kind !== 'table') continue;
    const layout = recipeLayout(block.rows);
    if (layout) recipes.set(block, layout);
  }
  const output = bySection(()=>[]);
  const {procedure,results} = output;
  const bucket = role => output[role] ?? procedure;
  function consumeInventoryTitle(area) {
    const title=bucket(area).at(-1);
    if (title?.kind==='p' && title.parts.every(part=>typeof part==='string') &&
        materialHeading.test(headingLabel(title.text))) bucket(area).pop();
  }
  const stages = [];
  const observations = new Map();
  const hasResults = blocks.some(block => block.kind === 'p' && resultHeading.test(headingLabel(block.text)));
  let area = 'procedure';
  let stage = null;
  let phaseKey = '';

  function inspect(text, products = text.match(productInText) ?? []) {
    // Compare only values attached to the same named field in the same recognizable phase.
    const field = /^(?:(?:chromatography|purification)\s+)?(column(?: type| model| name)?|gel(?: type)?|instrument|equipment|flow rate|column volume|柱型|柱名|层析柱|流速|柱体积|胶型|仪器(?:型号)?|设备)\s*[:：]\s*(.+)$/i.exec(text);
    const key = field?.[1].toLowerCase();
    const value = field?.[2].trim();
    if (value && /column(?! volume)|instrument|equipment|柱型|柱名|层析柱|仪器|设备/i.test(key)) {
      addMaterial([value,'','','','','']);
    }
    // Unlabelled sentences may still identify catalogued column or instrument families.
    // Use only the matched source text, including a size or model when explicitly written.
    if (!value) {
      for (const name of products) addMaterial([name,'','','','','']);
    }
    const columnOrGel = /^(?:column(?! volume)|gel|柱型|柱名|层析柱|胶型)/i.test(key ?? '');
    if (stage) {
      if (columnOrGel) {
        stage.columns.add(value);
        if (stage.column && /column|柱/i.test(key)) {
          const observed = products.find(product => wholeColumn.test(product)) ?? value;
          if (columnTypeKey(stage.column) !== columnTypeKey(observed)) {
            audit.add('请核对本阶段的柱型：标题“' + stage.heading + '”与字段“' + text + '”。');
          }
        }
      } else if (products.some(product => wholeColumn.test(product)) || plainGel.test(text)) stage.columns.add(text);
      if (/\b(?:collect(?:ed|ion)?|pool(?:ed|ing)?|fractions?|tubes?|gradient|elut(?:e|ion)|buffer)\b|收集|合并|管号|梯度|洗脱|缓冲液/i.test(text)) stage.notes.add(text);
    }
    if (phaseKey && value && !/^(?:instrument|equipment|设备|仪器)/i.test(key)) {
      const factKey = phaseKey + ' / ' + key;
      const previous = observations.get(factKey);
      if (previous && (columnOrGel ? modelKey(previous) !== modelKey(value) : previous !== value)) {
        audit.add('请核对 ' + factKey + ' 的原文记录：“' + previous + '” / “' + value + '”。');
      }
      if (!previous) observations.set(factKey, value);
    }
  }
  for (const [index, block] of blocks.entries()) {
    if (block.kind === 'table') {
      const indices = materialColumnIndices(block.rows[0]);
      const recipe = recipes.get(block);
      let inGrid=false;
      if (recipe && area === 'materials') {
        for (const cells of block.rows.slice(recipe.headerIndex + 1)) {
          const name = cells[recipe.name];
          if (!name || /^(?:ddH[2₂]O|total|合计|总计)$/i.test(name)) continue;
          const key = materialKey(name);
          const reagent = recipeReagents.get(key) ?? { name, stocks: new Set() };
          if (cells[recipe.stock]) reagent.stocks.add(cells[recipe.stock]);
          recipeReagents.set(key, reagent);
        }
      } else if (indices.includes(0) && (area === 'materials' || indices.some(value => value > 0))) {
        inGrid=!block.photos.length && isInventoryTable(indices,block.rows.slice(1),area==='materials');
        for (const cells of block.rows.slice(1)) {
          const row = materialHeaders.map(() => '');
          cells.forEach((value,index) => { if (indices[index] >= 0) row[indices[index]] = value; });
          addMaterial(row);
        }
      } else if (area === 'materials') {
        // Preserve unlabelled source fields together without assigning an inferred model or batch.
        for (const row of block.rows) addMaterial([row[0],'','','','',row.slice(1).filter(Boolean).join(' | ')]);
      }
      for (const row of block.rows) {
        if (row.length === 2) inspect(row.join(': '));
        for (const cell of row) inspect(cell);
      }
      if (inGrid) consumeInventoryTitle(area);
      else bucket(area).push(block);
      continue;
    }
    const text = block.text;
    const heading = headingLabel(text);
    const label = sectionHeading(text);
    const directRole = lineRole(text);
    const isResults = resultHeading.test(heading);
    const isMaterials = materialHeading.test(heading);
    const isProcedure = procedureHeading.test(heading);
    const numbered = stagePrefix.test(text);
    const next = blocks[index + 1];
    const recipeCaption = recipes.has(next) && /buffer|solution|配方|缓冲液|溶液|体系/i.test(text);
    const products = text.match(productInText) ?? [];
    const column = products.find(product => wholeColumn.test(product));
    const shortStage = text.length < 80 && !/[.。]/.test(text) &&
      (column === text || plainGel.test(text));
    // A standalone model in a materials list can simply be an inventory item.
    const stageEvidence = next?.kind === 'p' && (next.parts.some(part => typeof part !== 'string') ||
      /^(?:column\s*[:：]|collect\b|层析柱\s*[:：]|收集)/i.test(next.text));
    const modelHeading = shortStage && (area !== 'materials' || stageEvidence);
    const likelyHeading = text && text.length < 160 && !recipeCaption && !operationStart.test(text) && !/[。;；]$/.test(text) &&
      !/^(?:column|gel type|buffer|collect|elut|pool|fig(?:ure)?\.?\s*\d|图\s*\d|层析柱|收集)\s*[:：\d]/i.test(text);
    const phaseTitle = modelHeading || likelyHeading && (block.level || numbered || !column) && (numbered || technique.test(text)) &&
      (block.level > 0 || numbered || (text.length < 90 && !/[.。:：]/.test(text) && !/\b(?:used|was|were|using|collect|loaded)\b/i.test(text))) &&
      !/^\S[^:：]{0,28}[:：]/.test(text.replace(stagePrefix, ''));
    if (label && !label.inline) {
      area = label.role; stage = null; phaseKey = '';
    } else if (isResults) {
      area = 'results'; stage = null; phaseKey = '';
    } else if (isMaterials) {
      area = 'materials'; stage = null; phaseKey = '';
    } else if (!recipeCaption && (isProcedure || (area === 'materials' && block.level))) {
      if (area !== 'results' || /^(?:experimental?\s+)?(?:procedure|method)|^(?:实验)?(?:步骤|方法)/i.test(heading)) {
        area = 'procedure'; stage = null; phaseKey = '';
      }
    }
    if (phaseTitle && !directRole && !isResults && !isProcedure && !isMaterials && ['procedure','results','materials'].includes(area)) {
      const number = /^(?:(?:step|phase|stage)\s*)?(\d+)(?=\s*[.:、)–—-]|\s|$)/i.exec(text)?.[1];
      const matchedTechnique = text.match(technique)?.[0]?.toLowerCase();
      const identifiable = modelHeading || matchedTechnique || /^(?:step|stage|phase)/i.test(text) && block.level;
      if (!hasResults && area !== 'results' && identifiable) {
        area = 'results';
        audit.add('未见独立的 Results 标题，按原文阶段标题组织结果，请核对章节归属。');
      }
      if (area === 'results' && (identifiable || block.level || numbered)) {
        const gelSubheading = stage && /^(?:SDS[ -]?PAGE|gel|电泳)(?:\s*(?:analysis|results?))?$/i.test(heading) && !number;
        if (!gelSubheading || (modelHeading && !hasResults && !block.level)) {
          stage = { heading:text, column, number:number || String(stages.length+1), columns:new Set(), notes:new Set() };
          stages.push(stage);
        }
        if (modelHeading && !block.level) block.level = 2; // render as h3
      }
      if (modelHeading && stage) phaseKey = 'Stage ' + stage.number + ' / ' + stage.heading;
      else if (number || matchedTechnique) phaseKey = number ? 'Step ' + number : heading.toLowerCase();
    }
    const list = inventoryNames(text,area==='materials');
    if (list) {
      for (const name of list) addMaterial([name,'','','','','']);
      if (block.parts.every(part=>typeof part==='string') &&
          list.every(name=>materialsByName.get(materialKey(name))?.some(row=>row[0]===name))) {
        consumeInventoryTitle(area);
        continue;
      }
    }
    if (area === 'materials' && !directRole && !recipeCaption && !isMaterials && !block.level && text && !list && !products.length && !/[。！？]/.test(text)) {
      const value = text.replace(/^[•·▪]\s*/, '');
      if (!/^(?:column|层析柱)\s*[:：]/i.test(value)) addMaterial([value,'','','','','']);
    }
    inspect(text, products);
    // In an unheaded narrative, keep the observation and its following image
    // together for the existing post-pass below.
    const deferObservation = !hasResults && !stages.length && area==='procedure' &&
      label?.inline && directRole==='results' && /^(?:实验)?结果(?:与讨论|分析)?[:：]/.test(text);
    bucket(deferObservation ? area : directRole || area).push(block);
  }
  for (const [key, reagent] of recipeReagents) {
    if (!materialsByName.has(key)) addMaterial([reagent.name,'',[...reagent.stocks].join(' / '),'','','']);
  }
  if (!hasResults && stages.length === 0) {
    const kept = [];
    let afterResult = false;
    for (const block of procedure) {
      const observed = block.kind === 'p' && (/^(?:实验)?结果(?:与讨论|分析)?[:：]/.test(block.text) ||
        /(?:洗脱峰|出峰|测得|测出|观察到|可见|检出)|(?:蛋白浓度|纯度|收率)\s*(?:为|约|[:：]|\d)|(?:SDS[ -]?PAGE|Western|电泳).*(?:显示|条带|阳性|阴性|单带|双带)/i.test(block.text) &&
        !/^(?:计划|拟|准备|待|预计|随后测定|下一步)/.test(block.text));
      const illustration = afterResult && block.kind === 'p' && block.parts.some(part => typeof part !== 'string') &&
        (!block.text.trim() || /^(?:图|fig\.?|figure)\s*\d/i.test(block.text));
      afterResult = observed || illustration;
      (afterResult ? results : kept).push(block);
    }
    if (kept.length !== procedure.length) {
      procedure.length = 0;
      for (const block of kept) procedure.push(block);
      audit.add('已按关键词将疑似实验结果归入结果区，请核对');
    }
  }
  const roles=new Map();
  for (const [role,entries] of Object.entries(output)) for (const entry of entries) roles.set(entry,role);
  const order=blocks.map(block=>roles.get(block)).filter(Boolean);
  return { metadata, materialsRows, media, byId, audit, ...output, stages,order };
}

function tableHtml(columns, rows, audit) {
  const { html, warnings } = renderTable({ columns, rows, defaultEmptyHeader:'Components', shortRowMode:'colspan', allowEmptyHeaders:true });
  for (const warning of warnings) audit.add(warning);
  return html;
}

function imageUrl(mapping, keys) {
  for (const key of keys) {
    const value = mapping instanceof Map ? mapping.get(key) : mapping && Object.hasOwn(mapping,key) ? mapping[key] : null;
    if (typeof value !== 'string' || !value || /[\x00-\x20\\]/.test(value)) continue;
    if (/^https?:\/\//i.test(value) || (!/^[a-z][a-z\d+.-]*:|^\/\//i.test(value))) return value;
  }
  return null;
}

function renderRecord(record, imageUrlMap, offlineFiles = false) {
  const { metadata, materialsRows, media, byId } = record;
  const audit = new Set(record.audit);
  function image(reference) {
    const found = byId.get(reference.id);
    if (!found) return '';
    const { entry, part } = found;
    const keys = offlineFiles ? [entry.mediaPath] : [part.slice(5), part, entry.mediaPath, reference.id, entry.fileName];
    const src = imageUrl(imageUrlMap,keys) || (offlineFiles ? entry.mediaPath : 'data:' + entry.mimeType + ';base64,' + entry.base64);
    return '<img src="' + esc(src) + '" style="' + imageStyle + '" alt="' + esc(reference.alt || entry.fileName) + '" />';
  }
  const renderParts = (parts, heading = false) => parts.map(part =>
    typeof part === 'string' ? fontSpan(sourceText(part), heading) : image(part)).join('');
  function blockHtml(block) {
    if (block.kind === 'table') {
      const width = block.rows.reduce((max,row) => Math.max(max,row.length),0);
      const hasCaption = block.rows[0].length === 1 && width > 1;
      const header = block.rows[hasCaption ? 1 : 0];
      const columns = Array.from({length:width},(_,i) => header[i] || '');
      if (columns.slice(1).some(value => !value.trim())) audit.add('原表存在空列表头，已保留空白，请核对列的含义。');
      const caption = hasCaption ? '<p>' + renderParts(block.cellParts[0][0]) + '</p>\n' : '';
      const rows = block.rows.slice(hasCaption ? 2 : 1).map(row => row.length ? row : ['']);
      const table = tableHtml(columns,rows,audit);
      if (!block.photos.length) return caption + table;
      // renderTable accepts escaped plain values. Enrich only the matched source cell
      // after rendering so an image never affects numerical validation or row spans.
      const headerIndex = hasCaption ? 1 : 0;
      let rowIndex = headerIndex;
      return caption + table.replace(/<tr\b[^>]*>[\s\S]*?<\/tr>/g, rowHtml => {
        const isHeading = rowIndex === headerIndex;
        const sourceRow = block.cellParts[rowIndex++];
        let col = 0;
        return rowHtml.replace(/(<td\b[^>]*>)[\s\S]*?<\/td>/g, (cell, start) => {
          const parts = sourceRow?.[col++];
          return parts?.some(part => typeof part !== 'string') ? start + renderParts(parts, isHeading) + '</td>' : cell;
        });
      });
    }
    const content = renderParts(block.parts);
    if (!content) return '';
    if (block.level) {
      const tag = 'h' + Math.min(6,block.level + 1);
      return '<' + tag + '>' + content + '</' + tag + '>';
    }
    return '<p style="' + paragraphStyle + '">' + content + '</p>';
  }
  const html = renderSections(record,blockHtml);
  // Import diagnostics are for the operator and must not become experimental observations.
  const auditNotes = [...audit];
  return { metadata, materialsRows, ...html, ...readingOrder(record.order), media, auditNotes };
}

export function compileDocxBuffer(buffer, { fileName = 'record.docx', imageUrlMap = {}, localMediaReferences = false } = {}) {
  return renderRecord(createRecord(buffer,fileName), imageUrlMap, localMediaReferences);
}

function preview(bundle) {
  const {metadata,materialsRows,abstractHtml,procedureHtml,resultsHtml}=dailyBundle(bundle);
  const values = [['关键词',metadata.keywords],['实验人',metadata.researcher],
    ['开始日期',metadata.startDate],['结束日期',metadata.endDate]];
  return '<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + esc(metadata.title) + '</title></head><body style="font-family: Times New Roman, SimSun, serif;">' +
    '<h1>' + fontSpan(esc(metadata.title)) + '</h1><dl>' + values.map(([key,value]) => '<dt>' + key + '</dt><dd>' + fontSpan(esc(value)) + '</dd>').join('') +
    '</dl>'+(abstractHtml?'<h2>摘要</h2>'+abstractHtml:'')+
    '<h2>材料与仪器</h2>' + tableHtml(materialColumns,materialsRows,new Set()) +
    '<h2>实验操作</h2>'+procedureHtml+'<h2>结果与讨论</h2>'+resultsHtml+'</body></html>\n';
}

async function checkOutput(target, directory) {
  const existing = await lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (existing && (existing.isSymbolicLink() || (directory ? !existing.isDirectory() : !existing.isFile()))) {
    throw new Error('Output path must be a regular local file or directory.');
  }
}

async function publishFile(target, data) {
  await checkOutput(target,false);
  const temporary = path.join(path.dirname(target),'.publish-' + randomUUID() + '.tmp');
  const handle = await open(temporary,'wx');
  try {
    try { await handle.writeFile(data); }
    finally { await handle.close(); }
    await rename(temporary,target);
  } catch (error) {
    // This invocation exclusively created this single temporary file.
    await unlink(temporary).catch(cleanupError => { if (cleanupError.code !== 'ENOENT') throw cleanupError; });
    throw error;
  }
}

export async function compileDocxFile(inputPath, outDir) {
  const record = createRecord(await readFile(inputPath),path.basename(inputPath));
  const dir = path.resolve(outDir);
  const mediaDir = path.join(dir,'media');
  const previewPath = path.join(dir,'preview.html');
  const bundlePath = path.join(dir,'bundle.json');
  await checkOutput(dir,true);
  await mkdir(dir,{recursive:true});
  await checkOutput(mediaDir,true);
  await mkdir(mediaDir,{recursive:true});
  const descriptors = [];
  const urls = new Map();
  const contentPaths = new Map();
  for (const {base64,...entry} of record.media) {
    const data = Buffer.from(base64,'base64');
    const digest = createHash('sha256').update(data).digest('hex');
    const ext = path.extname(entry.fileName);
    const key = digest + ext;
    let name = contentPaths.get(key);
    if (!name) {
      name = path.basename(entry.fileName,ext) + '-' + digest + ext;
      await publishFile(path.join(mediaDir,name),data);
      contentPaths.set(key,name);
      descriptors.push({...entry, fileName:name, mediaPath:'media/' + name});
    }
    const mediaPath = 'media/' + name;
    urls.set(entry.relId,mediaPath);
    urls.set(entry.mediaPath,mediaPath);
  }
  const offline = renderRecord(record,urls,true);
  const descriptor = { ...offline, media:descriptors };
  await publishFile(previewPath,preview(renderRecord(record)));
  await publishFile(bundlePath,JSON.stringify(descriptor,null,2) + '\n');
  return { previewPath,bundlePath,mediaCount:descriptors.length };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const input = args[0];
  const out = args[1] === '--out' ? args[2] : args[1];
  if (!input || !out || args.length !== (args[1] === '--out' ? 3 : 2)) {
    process.stderr.write('Usage: node docx-record-compiler.mjs <input.docx> <outDir>\n');
    process.exitCode = 1;
  } else {
    try {
      const { mediaCount } = await compileDocxFile(input,out);
      process.stdout.write('Created preview.html and bundle.json; exported media: ' + mediaCount + '\n');
    } catch {
      process.stderr.write('Could not compile the DOCX. Check the input package and local output directory.\n');
      process.exitCode = 1;
    }
  }
}
