import { isDeepStrictEqual } from 'node:util';
import { parseHtml, htmlElements, htmlText } from './ineln-view.mjs';
import { renderTable } from './table-renderer.mjs';
import { allBlocks, prefix, sections, sectionLabels, validBlockId as validId } from './record-sections.mjs';

const escape = value => value.replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[char]);
const font = "font-family: 'Times New Roman', 'SimSun', serif;";
const span = s => '<span style="' + font + '">' + escape(s).replaceAll('\n', '<br>') + '</span>';
const text = (s, fallback = '') => {
  if (s == null) return fallback;
  if (typeof s === 'string' || typeof s === 'number' && Number.isFinite(s)) return String(s);
  throw new Error('区块内容必须为纯文本。');
};
const copyRows = rows => rows.map(row => row.map(s => text(s)));

function mapImageNodes(trees, media) {
  const paths = new Set(media.map(m=>m.mediaPath));
  const byData = new Map();
  for (const item of media) {
    if (!item.base64) continue;
    const uri='data:'+item.mimeType+';base64,'+item.base64;
    if (!byData.has(uri)) byData.set(uri,[]);
    byData.get(uri).push(item.mediaPath);
  }
  const byName = new Map(media.map(m=>[m.fileName,m.mediaPath]));
  const matches = new WeakMap(), uses=new Map(), ambiguous=[];
  function assign(img,path) {
    matches.set(img,path);
    uses.set(path,(uses.get(path) ?? 0)+1);
  }
  // Reserve unambiguous references across sections before allocating identical
  // inline bytes in document order. A remote image URL itself never enters the AI input.
  for (const tree of trees) for (const img of htmlElements(tree,n=>n.tag==='img')) {
    const {src,alt} = img.attrs;
    const candidates=byData.get(src), named=byName.get(alt || '');
    if (paths.has(src)) assign(img,src);
    else if (candidates?.length===1) assign(img,candidates[0]);
    else if (named && (!candidates || candidates.includes(named))) assign(img,named);
    else if (candidates) ambiguous.push([img,candidates]);
  }
  for (const [img,candidates] of ambiguous) {
    const path=candidates.reduce((best,candidate)=>(uses.get(candidate) ?? 0)<(uses.get(best) ?? 0) ? candidate : best);
    assign(img,path);
  }
  return matches;
}
function readSection(html, tree, imagesByNode, raw, section) {
  const blocks = [];
  const figure = img => {
    const mediaPath = imagesByNode.get(img);
    return mediaPath ? {kind:'figure',mediaPath,alt:img.attrs.alt || '',caption:''} : null;
  };
  function visit(node) {
    if (typeof node === 'string') {
      if (node.trim()) blocks.push({kind:'paragraph',text:node.trim()});
      return;
    }
    if (/^(script|style)$/.test(node.tag)) return;
    if (node.tag === 'img') { const f=figure(node); if (f) blocks.push(f); return; }
    const images = htmlElements(node, element => element.tag === 'img');
    if (node.tag === 'figure') {
      const caption = htmlElements(node, n => n.tag === 'figcaption').map(htmlText).join(' ');
      for (const img of images) { const f=figure(img); if (f) blocks.push({...f,caption}); }
      if (!images.length && caption) blocks.push({kind:'paragraph',text:caption});
      return;
    }
    if (node.tag === 'table') {
      const tableRows = htmlElements(node, n => n.tag === 'tr');
      const rows = tableRows.map(tr => tr.children.filter(n => n.tag === 'td' || n.tag === 'th'));
      if (!rows[0]?.length) return;
      const cellFigures = [];
      rows.forEach((cells, row) => cells.forEach((cell, column) => {
        for (const img of htmlElements(cell, n => n.tag === 'img')) {
          const f=figure(img);
          if (f) cellFigures.push({...f,row,column});
        }
      }));
      const [columns, ...body] = rows.map(cells => cells.map(htmlText));
      const block = {kind:'table',caption:htmlElements(node,n=>n.tag==='caption').map(htmlText).join(' '),columns,rows:body,
        ...(cellFigures.length ? {cellFigures} : {})};
      blocks.push(block);
      const formatted = (tableRows[0].attrs.class ?? '').split(/\s+/).includes('firstRow') ||
        htmlElements(node,n=>['a','sup','sub'].includes(n.tag)).length>0;
      if (raw && formatted &&
          images.every(img=>img.attrRanges.src && imagesByNode.has(img))) {
        // Preserve links in untouched cells. Inline image bytes still become manifest references.
        let start = node.start;
        const parts = [];
        for (const img of images) {
          if (img.attrs.src === imagesByNode.get(img)) continue;
          parts.push(html.slice(start,img.attrRanges.src.start),escape(imagesByNode.get(img)));
          start = img.attrRanges.src.end;
        }
        raw.set(block, parts.join('') + html.slice(start,node.end));
      }
      return;
    }
    if (/^h[1-6]$|^(p|li|blockquote|span)$/.test(node.tag) && !images.length) {
      const value = htmlText(node);
      if (!value.trim()) return;
      const block = node.tag.startsWith('h') ? {kind:'heading',level:Number(node.tag[1]),text:value} : {kind:'paragraph',text:value};
      blocks.push(block);
      // Reuse original links and inline typography when a different block is edited.
      if (/^(p|h[1-6])$/.test(node.tag)) raw?.set(block, html.slice(node.start,node.end));
      return;
    }
    for (const child of node.children) visit(child);
  }
  const children = tree.children.filter(node => typeof node !== 'string' || node.trim());
  if (section==='results') {
    for (const [heading,tags] of [['Record Cross-Check Notes',['ul','p']],['Purification Step Overview',['table']]]) {
      const label = children.at(-2);
      if (/^h[1-6]$/.test(label?.tag) && htmlText(label).trim()===heading && tags.includes(children.at(-1)?.tag)) {
        children.splice(-2);
      }
    }
  }
  for (const node of children) visit(node);
  return blocks;
}

function readBundle(bundle, raw) {
  const media = bundle.media ?? [];
  const doc = {metadata:{...bundle.metadata},materialsRows:copyRows(bundle.materialsRows ?? []),media,
    auditNotes:[...(bundle.auditNotes ?? [])]};
  const trees = Object.fromEntries(sections.map(section=>[section,parseHtml(bundle[section+'Html'] || '')]));
  const images = mapImageNodes(Object.values(trees),media);
  const reserved = new Set(sections.flatMap(s=>bundle.recordBlockIds?.[s] ?? []).filter(validId));
  const used = new Set();
  for (const section of sections) {
    const list = readSection(bundle[section+'Html'] || '',trees[section],images,raw,section);
    const stored = bundle.recordBlockIds?.[section];
    let next = 1;
    list.forEach((b,i) => {
      let id = stored?.[i];
      if (!validId(id) || used.has(id)) {
        do { id = prefix[section] + next++; } while (reserved.has(id) || used.has(id));
      }
      b.id = id;
      used.add(id);
    });
    doc[section+'Blocks'] = list;
  }
  return doc;
}
export function bundleToBlocks(bundle) { return readBundle(bundle); }

function canonical(block) {
  switch (block?.kind) {
    case 'paragraph': return {kind:block.kind,text:text(block.text)};
    case 'heading': return {kind:block.kind, level:[1,2,3,4,5,6].includes(block.level) ? block.level : 3, text:text(block.text)};
    case 'table': {
      if (!Array.isArray(block.columns) || !block.columns.length || !Array.isArray(block.rows) ||
          block.rows.some(row=>!Array.isArray(row)||!row.length||row.length>block.columns.length)) throw new Error('表格行列格式无效。');
      const columns=block.columns.map(s=>text(s));
      if (!columns[0].trim()) columns[0]='Components';
      return {kind:'table',caption:text(block.caption),columns,rows:copyRows(block.rows),
        ...(block.cellFigures?.length ? {cellFigures:block.cellFigures.map(f=>({...canonical({...f,kind:'figure'}),row:f.row,column:f.column}))} : {})};
    }
    case 'figure': return {kind:'figure',mediaPath:text(block.mediaPath),alt:text(block.alt),caption:text(block.caption)};
    default: throw new Error('不支持的记录区块类型。');
  }
}

function measurements(doc) {
  const numbers = new Map();
  function add(value, prose = false) {
    const s = prose ? value.replace(/^\s*(?:\d+[.)、](?!\d)|第\s*\d+\s*步|(?:步骤|Step\s+)\s*\d+\b)\s*/gim,'') : value;
    for (const n of s.match(/[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?/gi) || []) numbers.set(n,(numbers.get(n) || 0)+1);
  }
  for (const v of Object.values(doc.metadata)) if (typeof v === 'string') add(v);
  doc.materialsRows.flat().forEach(v=>add(v));
  for (const b of allBlocks(doc)) {
    if (b.kind === 'table') [b.caption,...b.columns,...b.rows.flat()].forEach(v=>add(v));
    else if (b.kind === 'figure') add(b.caption);
    else add(b.text,true);
  }
  return numbers;
}

// Preserve links, emphasis, superscripts and subscripts if one source
// paragraph is distributed across native editors. Only slice a verified run
// of the original text. Never accept markup proposed by the model.
function sliceParagraph(html, start, value) {
  const end=start+value.length;
  let cursor=0;
  function slice(node,depth) {
    if (depth>80 || cursor>=end) return '';
    if (typeof node==='string' || node.tag==='br') {
      const text=typeof node==='string'?node:'\n',from=cursor;
      cursor+=text.length;
      if (cursor<=start) return '';
      return typeof node==='string'?escape(text.slice(Math.max(0,start-from),end-from)):'<br>';
    }
    const inside=node.children.map(child=>slice(child,depth+1)).join('');
    if (!inside || node.tag==='#document') return inside;
    return html.slice(node.start,node.openEnd)+inside+html.slice(node.closeStart,node.end);
  }
  const fragment=slice(parseHtml(html),0);
  return fragment && htmlText(parseHtml(fragment))===value ? fragment : '';
}

export function blocksToBundle(doc, baseBundle) {
  const raw = new Map(), source = readBundle(baseBundle, raw);
  const original = new Map(allBlocks(source).map(b=>[b.id,b]));
  const used = new Set(), warnings = [], fragments=new WeakMap();
  const counts = Object.fromEntries(Object.values(prefix).map(p=>{
    const n = baseBundle.recordBlockCounters?.[p];
    return [p,Number.isSafeInteger(n) && n>=0 && n<999999999 ? n : 0];
  }));
  for (const id of original.keys()) counts[id[0]] = Math.max(counts[id[0]],Number(id.slice(1)));
  const media = source.media;
  const allowed = new Set(media.map(m=>m.mediaPath));
  const originals = new Map(media.map(m => [m.mediaPath,[]]));
  for (const section of sections) for (const block of source[section+'Blocks']) {
    const figures = block.kind==='figure' ? [block] : block.cellFigures ?? [];
    for (const f of figures) originals.get(f.mediaPath)?.push({...f,section});
  }
  const remaining = new Map([...originals].map(([path,figures])=>[path,[...figures]]));
  const seen = new Map();
  const rows = doc.materialsRows;
  if (!Array.isArray(rows) || rows.some(r=>!Array.isArray(r)||r.length!==6)) throw new Error('材料表必须包含六列。');
  const result = {...source,metadata:{...source.metadata,title:text(doc.metadata?.title),keywords:text(doc.metadata?.keywords)},
    materialsRows:copyRows(rows), auditNotes:[...new Set([...source.auditNotes,...(doc.auditNotes ?? []).map(s=>text(s))])]};
  function allowedFigure(f,id) {
    if (!allowed.has(f.mediaPath)) { warnings.push('已忽略不在原文档中的图片引用，请核对。'); return false; }
    const count = seen.get(f.mediaPath) ?? 0;
    if (count>=Math.max(1,originals.get(f.mediaPath).length)) {
      warnings.push('已忽略超出原文档引用次数的重复配图 '+f.mediaPath+'。');
      return false;
    }
    const unused = remaining.get(f.mediaPath);
    let index = id ? unused.findIndex(entry=>entry.id===id) : -1;
    if (index<0) index = unused.findIndex(entry=>entry.caption===f.caption && entry.alt===f.alt);
    if (unused.length) unused.splice(Math.max(0,index),1);
    seen.set(f.mediaPath,count+1);
    return true;
  }
  function assign(b, section, id) {
    if (!validId(id) || used.has(id) || !original.has(id)) id = prefix[section]+(++counts[prefix[section]]);
    used.add(id);
    return {...b,id};
  }
  for (const section of sections) {
    const list = doc[section+'Blocks'] ?? (['procedure','results'].includes(section) ? undefined : source[section+'Blocks']);
    if (!Array.isArray(list)) throw new Error('缺少有效的正文区块列表。');
    result[section+'Blocks'] = list.flatMap(input=>{
      const b = canonical(input);
      if (b.kind === 'figure' && !allowedFigure(b,input.id)) return [];
      if (b.cellFigures) {
        const grid = [b.columns,...b.rows];
        b.cellFigures = b.cellFigures.filter(f=>grid[f.row]?.[f.column] !== undefined && allowedFigure(f));
        if (!b.cellFigures.length) delete b.cellFigures;
      }
      const resultBlock=assign(b,section,input.id);
      const prior=original.get(input.id),offset=input.sourceStart;
      if (b.kind==='paragraph' && prior?.kind==='paragraph' && raw.has(prior) &&
          Number.isSafeInteger(offset) && offset>=0 && b.text!==prior.text &&
          prior.text.slice(offset,offset+b.text.length)===b.text) {
        const html=sliceParagraph(raw.get(prior),offset,b.text);
        if (html) fragments.set(resultBlock,html);
      }
      return [resultBlock];
    });
  }
  for (const m of media) {
    const missing = remaining.get(m.mediaPath);
    if (!originals.get(m.mediaPath).length && !seen.has(m.mediaPath)) missing.push({mediaPath:m.mediaPath,alt:m.fileName || '',caption:''});
    for (const f of missing) {
      const section = f.section && !['procedure','results'].includes(f.section) ? f.section : 'results';
      result[section+'Blocks'].push(assign(canonical({...f,kind:'figure'}),section,f.id));
      warnings.push('已自动保留原文档配图 '+m.mediaPath+'，请核对位置。');
    }
  }
  const before = new Map(baseBundle.recordSourceNumbers ?? measurements(source));
  const after = measurements(result);
  const numericCheck = {
    reduced:[...before.keys()].filter(n=>before.get(n)>(after.get(n)??0)),
    novel:[...after.keys()].filter(n=>!before.has(n)),
    repeated:[...after.keys()].filter(n=>before.has(n) && after.get(n)>before.get(n)),
  };
  if (numericCheck.reduced.length) warnings.push('原记录数值减少或遗漏：'+numericCheck.reduced.join('、')+'，请核对。');
  if (numericCheck.novel.length) warnings.push('出现原记录未记载或重复的数值：'+numericCheck.novel.join('、')+'，原稿未找到这些数值。');
  if (numericCheck.repeated.length) warnings.push('原有数字出现次数增加：'+numericCheck.repeated.join('、')+'，请核对标题、材料表和正文是否重复登记。');
  function img(f) { return '<img src="'+escape(f.mediaPath)+'" alt="'+escape(f.alt)+'" style="max-width:100%;height:auto" />'; }
  function render(b) {
    if (fragments.has(b)) return fragments.get(b);
    const prior = original.get(b.id);
    if (raw.has(prior) && isDeepStrictEqual(b,prior)) return raw.get(prior);
    if (b.kind === 'heading') return '<h'+b.level+'>'+span(b.text)+'</h'+b.level+'>';
    if (b.kind === 'paragraph') return '<p>'+span(b.text)+'</p>';
    if (b.kind === 'figure') return '<figure>'+img(b)+(b.caption?'<figcaption>'+span(b.caption)+'</figcaption>':'')+'</figure>';
    const rendered = renderTable({columns:b.columns, rows:b.rows, defaultEmptyHeader:'Components', shortRowMode:'colspan',allowEmptyHeaders:true});
    warnings.push(...rendered.warnings);
    let html = rendered.html;
    if (b.cellFigures?.length) {
      let row = -1;
      html = html.replace(/<tr\b[^>]*>[\s\S]*?<\/tr>/g, tr => {
        row++; let col=-1;
        return tr.replace(/<\/td>/g, () => { col++; return b.cellFigures.filter(f=>f.row===row&&f.column===col).map(img).join('')+'</td>'; });
      });
    }
    if (b.caption) html = html.replace(/^(<table\b[^>]*>)/, (_, opening) => opening+'<caption>'+span(b.caption)+'</caption>');
    return html;
  }
  const bundle = {...baseBundle,metadata:result.metadata,materialsRows:result.materialsRows,recordBlockIds:{},
    recordBlockCounters:counts,recordSourceNumbers:[...before]};
  // Once the user or the model has arranged the document, respect that order.
  delete bundle.recordReadingOrder;
  if (bundle.metadata.title!==bundle.titlePlaceholder) delete bundle.titlePlaceholder;
  for (const section of sections) {
    const list = result[section+'Blocks'];
    bundle[section+'Html'] = list.map(render).join('\n');
    bundle.recordBlockIds[section] = list.map(b=>b.id);
  }
  // Recompute actionable number differences for this revision. An edit that
  // restores a value should also clear the old alert.
  result.auditNotes = [...new Set([...result.auditNotes.filter(note=>
    !/^(?:原记录数值减少或遗漏|出现原记录未记载或重复的数值|原有数字出现次数增加)[：:]/.test(note)),...warnings])];
  bundle.auditNotes = result.auditNotes;
  return {bundle,blocks:result,warnings:[...new Set(warnings)],numericCheck};
}

const templateNotice = '仅作章节架构、风格与三线表排版参考，绝对禁止把本模板中的具体数值、蛋白名、批号或实验结论复制到当前记录';
// Extract structural vocabulary only. Free text, sample names, table values and file names are not template evidence.
const structureWords = /实验|材料|试剂|耗材|仪器|设备|准备|目的|操作|方法|步骤|阶段|样品|预处理|配制|制备|裂解|离心|过滤|纯化|亲和|凝胶过滤|离子交换|层析|上样|洗涤|洗脱|梯度|缓冲液|反应体系|结果|分析|讨论|验证|观察|检测|总结|记录|配方|名称|组分|浓度|体积|质量|时间|温度|流速|规格|货号|型号|厂家|批号|备注|\b(?:experimental|materials?|reagents?|instruments?|procedure|steps?|results?|discussion|analysis|purification|sample|preparation|buffer|reaction|components?|volume|concentration|stock|final|time|temperature|gradient|chromatography|elution|validation|notes?|method|description|amount|unit|remarks?)\b/gi;
const structural = s => s.match(/^(?:摘要|实验设计|设计|实验结论|参考文献|结论|原理|背景|abstract|experimental design|design|conclusion|purpose|objective|references)$/i)?.[0]
  || (s.match(structureWords) || []).join(' ').trim();
export function extractTemplateSummary(bundleOrText, fileName = '') {
  let lines;
  if (typeof bundleOrText === 'string') {
    lines = [];
    const source = bundleOrText.split(/\r?\n/);
    for (const [i,raw] of source.entries()) {
      const line = raw.trim();
      // Revalidate even a previously generated summary passed across an API boundary.
      if (line===templateNotice || !line) continue;
      const heading = /^(#{1,6})\s+(.+)$/.exec(line);
      if (heading) lines.push(heading[1]+' '+(structural(heading[2])||'自定义章节'));
      else if (/^(?:标题[:：]|(?:实验)?(?:步骤|结果|材料|方法)\s*[:：]?\s*$)/.test(line)) lines.push('标题：'+(structural(line)||'自定义章节'));
      else if (/^三线表列头[:：]/.test(line) || (line.includes('|') && /^\s*\|?\s*:?-{3,}/.test(source[i+1] || ''))) {
        const columns = line.replace(/^三线表列头[:：]/,'').replace(/^\||\|$/g,'').split('|');
        lines.push('三线表列头：'+columns.map(v=>structural(v)||'自定义列').join(' | '));
      } else if (/^六列材料登记/.test(line)) lines.push('六列材料登记；材料类别：'+(structural(line.split('：').at(-1))||'实验材料'));
      else if (['实验结果组织：','配图与图注','叙述段落',...Object.values(sectionLabels).map(label=>label+'组织：')].includes(line)) lines.push(line);
    }
  } else {
    const doc = bundleToBlocks(bundleOrText);
    lines = [];
    if (doc.materialsRows.length) lines.push('六列材料登记；材料类别：'+[...new Set(doc.materialsRows.map(r=>structural(r[0])||'实验材料'))].join('、'));
    for (const section of sections) {
      if (!doc[section+'Blocks'].length) continue;
      lines.push((section==='results'?'实验结果':sectionLabels[section])+'组织：');
      for (const b of doc[section+'Blocks']) {
        if (b.kind==='heading') lines.push('#'.repeat(b.level)+' '+(structural(b.text)||'自定义章节'));
        if (b.kind==='table') lines.push('三线表列头：'+b.columns.map(v=>structural(v)||'自定义列').join(' | '));
        if (b.kind==='figure') lines.push('配图与图注');
        if (b.kind==='paragraph' && lines.at(-1)!=='叙述段落') lines.push('叙述段落');
      }
    }
  }
  return [templateNotice,...lines].join('\n').slice(0,4500);
}
