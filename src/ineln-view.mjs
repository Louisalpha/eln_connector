import { decodeTempData } from './ineln-protocol.mjs';
import { isEditorType } from './record-sections.mjs';

const voidTags = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
const impliedEnds = {
  td:[['td','th'],['tr','table']], th:[['td','th'],['tr','table']],
  tr:[['tr'],['tbody','thead','tfoot','table']],
  tbody:[['tbody','thead','tfoot'],['table']], tfoot:[['tbody','thead','tfoot'],['table']],
  li:[['li'],['ol','ul']], option:[['option'],['select','datalist']],
  p:[['p'],['div','article','section','td','li','table']],
};
const sourceKey = Symbol('source');
const entities = {
  amp:'&', AMP:'&', lt:'<', LT:'<', gt:'>', GT:'>', quot:'"', QUOT:'"', apos:"'", nbsp:'\u00a0',
  ensp:'\u2002', emsp:'\u2003', thinsp:'\u2009', ndash:'–', mdash:'—', lsquo:'‘', rsquo:'’',
  ldquo:'“', rdquo:'”', hellip:'…', laquo:'«', raquo:'»', copy:'©', reg:'®', trade:'™',
  micro:'µ', mu:'μ', alpha:'α', beta:'β', gamma:'γ', delta:'δ', Delta:'Δ', pi:'π', Omega:'Ω',
  times:'×', divide:'÷', plusmn:'±', deg:'°', middot:'·', bull:'•', le:'≤', ge:'≥', ne:'≠',
  sup1:'¹', sup2:'²', sup3:'³', euro:'€', pound:'£', cent:'¢', yen:'¥', sol:'/', colon:':',
};
// Named Latin-1 entities follow the same order as their Unicode code points.
const latinNames = ('nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr ' +
  'deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest ' +
  'Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ' +
  'ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig ' +
  'agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml ' +
  'eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml').split(' ');
latinNames.forEach((name,index) => { entities[name] = String.fromCharCode(0xa0 + index); });
const windows1252 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ';
function decodeText(value, attribute = false) {
  return value.replace(/&(#(?:[xX][0-9a-fA-F]+|\d+)|[A-Za-z][A-Za-z0-9]*)(;?)/g, (raw, name, semi, index) => {
    if (name[0] === '#') {
      const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2),16) : Number(name.slice(1));
      if (!code || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '\ufffd';
      return code >= 0x80 && code <= 0x9f ? windows1252[code - 0x80] : String.fromCodePoint(code);
    }
    if (!semi && (!/^(amp|lt|gt|quot|nbsp)$/i.test(name) || (attribute && value[index + raw.length] === '='))) return raw;
    return Object.hasOwn(entities,name) ? entities[name] : raw;
  });
}

// Offsets are UTF-16 indices in the original JS string. Attribute value ranges
// exclude the enclosing quotes. Raw-text elements keep their inner source intact.
export function parseHtml(source) {
  if (typeof source !== 'string') throw new TypeError('Expected an HTML string.');
  const root = { tag:'#document', attrs:Object.create(null), attrRanges:Object.create(null), children:[],
    start:0, openEnd:0, closeStart:source.length, end:source.length, [sourceKey]:source };
  const stack = [root];
  const nameAt = /[A-Za-z][^\t\n\f\r />\x00<]*/y;
  const attrAt = /[^\t\n\f\r />=\x00<]+/y;
  const space = ch => ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f';
  function closeTo(index, start, end) {
    while (stack.length > index) {
      const item = stack.pop();
      item.closeStart = start;
      item.end = stack.length === index ? end : start;
    }
  }
  function impliedClose(tag, pos) {
    if (!Object.hasOwn(impliedEnds,tag)) return;
    const [ends, stops] = impliedEnds[tag];
    for (let i = stack.length-1; i > 0; i--) {
      if (ends.includes(stack[i].tag)) { closeTo(i,pos,pos); return; }
      if (stops.includes(stack[i].tag)) return;
    }
  }
  let pos = 0;
  while (pos < source.length) {
    const parent = stack.at(-1);
    const start = source.indexOf('<',pos);
    if (start < 0) { parent.children.push(decodeText(source.slice(pos))); break; }
    if (start > pos) parent.children.push(decodeText(source.slice(pos,start)));
    if (source.startsWith('<!--',start)) {
      const end = source.indexOf('-->',start + 4);
      pos = end < 0 ? source.length : end + 3;
      continue;
    }
    if (source[start+1] === '!' || source[start+1] === '?') {
      const end = source.indexOf('>',start+2);
      pos = end < 0 ? source.length : end + 1;
      continue;
    }
    const closing = source[start+1] === '/';
    nameAt.lastIndex = start + (closing ? 2 : 1);
    const name = nameAt.exec(source);
    if (!name) { parent.children.push('<'); pos = start + 1; continue; }
    const tag = name[0].toLowerCase();
    let cursor = nameAt.lastIndex;
    if (closing) {
      const last = source.indexOf('>',cursor);
      pos = last < 0 ? source.length : last+1;
      for (let i = stack.length-1; i > 0; i--) {
        if (stack[i].tag === tag) { closeTo(i,start,pos); break; }
      }
      continue;
    }
    const attrs = Object.create(null);
    const attrRanges = Object.create(null);
    let selfClosing = false;
    while (cursor < source.length) {
      while (space(source[cursor])) cursor++;
      if (source[cursor] === '>') { cursor++; break; }
      if (source.startsWith('/>',cursor)) { cursor += 2; selfClosing = true; break; }
      if (cursor >= source.length) break;
      attrAt.lastIndex = cursor;
      const match = attrAt.exec(source);
      if (!match) { cursor++; continue; }
      const key = match[0].toLowerCase();
      cursor = attrAt.lastIndex;
      while (space(source[cursor])) cursor++;
      let valueStart = cursor, valueEnd = cursor, quote = '';
      if (source[cursor] === '=') {
        cursor++;
        while (space(source[cursor])) cursor++;
        if (source[cursor] === '"' || source[cursor] === "'") {
          quote = source[cursor++];
          valueStart = cursor;
          valueEnd = source.indexOf(quote,cursor);
          if (valueEnd < 0) valueEnd = source.length;
          cursor = Math.min(valueEnd + 1,source.length);
        } else {
          valueStart = cursor;
          while (cursor < source.length && !space(source[cursor]) && source[cursor] !== '>') cursor++;
          valueEnd = cursor;
        }
      }
      if (!Object.hasOwn(attrs,key)) {
        attrs[key] = decodeText(source.slice(valueStart,valueEnd),true);
        attrRanges[key] = { start:valueStart, end:valueEnd, quote };
      }
    }
    impliedClose(tag,start);
    const node = { tag, attrs, attrRanges, children:[], start, openEnd:cursor, closeStart:cursor, end:cursor, [sourceKey]:source };
    stack.at(-1).children.push(node);
    pos = cursor;
    if (voidTags.has(tag) || selfClosing) continue;
    if (['script','style','textarea','title'].includes(tag)) {
      const terminator = new RegExp('</'+tag+'(?=[\\s/>])[^>]*>','ig');
      terminator.lastIndex = cursor;
      const end = terminator.exec(source);
      node.closeStart = end ? end.index : source.length;
      node.end = end ? terminator.lastIndex : source.length;
      const raw = source.slice(cursor,node.closeStart);
      node.children.push(tag === 'script' || tag === 'style' ? raw : decodeText(raw));
      pos = node.end;
    } else stack.push(node);
  }
  closeTo(1,source.length,source.length);
  return root;
}

export function getInnerHtml(node) {
  return node[sourceKey].slice(node.openEnd,node.closeStart);
}

export function htmlElements(root, predicate = () => true) {
  const elements = [];
  const pending = [...root.children].reverse();
  while (pending.length) {
    const node = pending.pop();
    if (typeof node === 'string') continue;
    if (predicate(node)) elements.push(node);
    for (let i=node.children.length-1; i>=0; i--) pending.push(node.children[i]);
  }
  return elements;
}

export function htmlText(node) {
  const text = [];
  const pending = [node];
  while (pending.length) {
    const child = pending.pop();
    if (typeof child === 'string') text.push(child);
    else if (child.tag === 'br') text.push('\n');
    else for (let i=child.children.length-1; i>=0; i--) pending.push(child.children[i]);
  }
  return text.join('');
}

const classes = node => (node.attrs.class || '').split(/\s+/);
const hasClass = (node,value) => classes(node).includes(value);
const isEditor = node => node.tag === 'script' && hasClass(node,'tinymce_textarea');

export function extractReloadEditorHtml(html) {
  const root = parseHtml(html);
  const editors = htmlElements(root,isEditor);
  if (editors.length > 1) throw new Error('Ambiguous editor HTML.');
  if (editors.length) return getInnerHtml(editors[0]);
  let container = root;
  while (true) {
    const content = container.children.filter(node => typeof node !== 'string' || node.trim());
    if (content.length !== 1) return html;
    const child = content[0];
    if (child.tag === 'script') return getInnerHtml(child);
    if (!['div','section','span'].includes(child.tag)) return html;
    container = child;
  }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const textValue = value => value == null ? '' : String(value);
const controlValue = node => node ? node.attrs.value ?? htmlText(node) : '';
const byName = (node,name) => (node.attrs.name || '').toLowerCase() === name;
const isControl = node => ['input','textarea','select'].includes(node.tag);
const enabled = value => value === true || value === 1 || value === '1';

function customItems(nodes) {
  const items = [];
  for (const part of nodes.filter(node => hasClass(node,'added_define_item_part'))) {
    const controls = isControl(part) ? [part] : htmlElements(part,isControl);
    const own = [part.attrs['data-json'],part.attrs['data-value'],part.attrs.value].find(value => value?.trimStart().startsWith('['));
    const fields = controls.map(controlValue).filter(value => value.trim());
    const contents = htmlText(part).trim();
    const serialized = own ? [own] : fields.length ? fields : [contents];
    if (serialized.some(value => value.trimStart().startsWith('['))) {
      for (const value of serialized) {
        let array;
        try { array = JSON.parse(value); } catch { throw new Error('Invalid define_item array.'); }
        if (!Array.isArray(array)) throw new Error('Invalid define_item array.');
        for (const item of array) items.push(item);
      }
      continue;
    }
    const named = controls.filter(node => node.attrs.name);
    if (named.length && named.length === controls.length) {
      const values = Object.fromEntries(named.map(node => [node.attrs.name,controlValue(node)]));
      if (Object.keys(values).length !== named.length) throw new Error('Ambiguous define_item fields.');
      items.push(values);
      continue;
    }
    if (part.attrs['data-name'] && Object.hasOwn(part.attrs,'data-value')) {
      items.push({name:part.attrs['data-name'],value:part.attrs['data-value']});
    } else if (fields.length || contents || htmlElements(part).length ||
        Object.entries(part.attrs).some(([key,value]) => (key.startsWith('data-') || key === 'value') && value)) {
      throw new Error('Unrecognized nonempty define_item.');
    }
  }
  return JSON.stringify(items);
}

function readUpload(box) {
  const nodes = [box,...htmlElements(box)];
  let fileId = '';
  for (const node of nodes) {
    const a = node.attrs;
    fileId = a.fileid || a.file_id || a['file-id'] || a['data-file-id'] || a['data-fileid'] || a['data-file_id'] ||
      (/^file_up_box_(.+)$/.exec(a.id || '')?.[1]) ||
      (node.tag === 'input' && [a.name,a.id,...classes(node)].some(value => /^(?:file_?id|file-id)(?:\[\])?$/i.test(value || '')) ? controlValue(node) : '');
    if (fileId) break;
  }
  const name = nodes.find(node => node.tag === 'input' && /^file_name(?:\[\])?$/i.test(node.attrs.name || ''));
  return { fileId:fileId || box.attrs['data-id'] || '', fileName:controlValue(name) || controlValue(nodes.find(node => node.tag === 'textarea')).trim() };
}

function defineRows(nodes) {
  const rows = nodes.filter(node => node.tag === 'tr' && !node.children.some(cell => cell.tag === 'th') &&
    (hasClass(node,'biologyData') || hasClass(node,'defineData')));
  return rows.map(row => {
    const values = [];
    for (const cell of row.children.filter(node => node.tag === 'td')) {
      const descendants = [cell,...htmlElements(cell)];
      const excluded = descendants.filter(node => classes(node).some(cls => /^(?:detail_upload_file|wms_.*)$/i.test(cls)));
      const input = descendants.find(node => node.tag === 'input' && hasClass(node,'form-control') &&
        !/^(?:hidden|file|checkbox|radio|button|submit|image|reset)$/i.test(node.attrs.type || '') &&
        !/^(?:detail_upload_file|wms_)/i.test(node.attrs.name || '') &&
        !excluded.some(skip => node.start >= skip.start && node.end <= skip.end));
      if (input) values.push(controlValue(input));
      if (values.length === 6) break;
    }
    return values;
  });
}

function readModule(line) {
  const nodes = [line,...htmlElements(line)];
  const relay = nodes.find(node => hasClass(node,'modul_part_id'));
  const part = nodes.find(node => Object.hasOwn(node.attrs,'modul_part') && node.attrs['data-type']) ??
    nodes.find(node => hasClass(node,'modul_part') && node.attrs['data-type']);
  const dataType = part?.attrs['data-type'] || '';
  let componentId = '';
  for (const node of (dataType === 'define_data' ? [relay] : [relay,part,...nodes])) {
    if (!node) continue;
    const a = node.attrs;
    const identifiers = dataType === 'define_data' ? [a.value] : [node === relay ? a.value : '',a.modul_part,a.class,a.id,a.name];
    const model = /(?:^|\s)module_(\d+)(?=\s|$)/.exec(identifiers.filter(Boolean).join(' '));
    if (model) { componentId = model[1]; break; }
  }
  const componentType = relay?.attrs.component_type ?? part?.attrs.component_type ?? nodes.find(node => Object.hasOwn(node.attrs,'component_type'))?.attrs.component_type ??
    controlValue(nodes.find(node => byName(node,'component_type') || hasClass(node,'component_type')));
  const title = nodes.find(node => hasClass(node,'title_input'));
  const defTitle = nodes.find(node => hasClass(node,'def_title'));
  const editor = nodes.find(isEditor);
  const defineHeaders = nodes.filter(node => node.tag === 'th').flatMap(th =>
    htmlElements(th,node => node.tag === 'input' && /^field(?:\[\])?$/i.test(node.attrs.name || '')).map(controlValue));
  return {
    relayId:relay?.attrs['data-id'] || /^modul_line_(\d+)$/.exec(line.attrs.id || '')?.[1] || '',
    dataType, componentId:componentId || line.attrs.component_id || (/^define(?:_data)?$/.test(dataType) ? '13' : ''), componentType,
    name:controlValue(title) || (defTitle ? htmlText(defTitle).trim() : ''), editorHtml:editor ? getInnerHtml(editor) : '',
    defineHeaders, defineRows:defineRows(nodes), uploadedFiles:nodes.filter(node => hasClass(node,'file_up_box')).map(readUpload),
  };
}

export const associationFields = ['project_id', 'project_progress', 'task_id', 'company_id'];

function recordAssociations(data, outer, defaultCompanyId) {
  const associations = {};
  for (const key of associationFields) {
    const values = [];
    for (const source of [data, data.base_data]) {
      if (isObject(source) && Object.hasOwn(source, key)) values.push(source[key]);
    }
    for (const node of outer) {
      if (!isControl(node) || !(byName(node, key) || node.attrs.id === key)) continue;
      if (['radio', 'checkbox'].includes(node.attrs.type) && !Object.hasOwn(node.attrs, 'checked')) continue;
      if (node.tag === 'select') {
        const options = htmlElements(node, item => item.tag === 'option');
        const selected = options.filter(item => Object.hasOwn(item.attrs, 'selected'));
        if (selected.length > 1 || Object.hasOwn(node.attrs, 'multiple')) throw new Error('Ambiguous record association.');
        if (options.length) values.push(controlValue(selected[0] ?? options[0]));
      } else values.push(controlValue(node));
    }
    if (!values.length) continue;
    if (values.some(value => value != null && typeof value !== 'string' && !Number.isFinite(value))) {
      throw new Error('Invalid record association.');
    }
    const normalized = values.map(value => value == null || value === '' ? null : String(value));
    if (new Set(normalized).size !== 1) throw new Error('Inconsistent record association.');
    associations[key] = normalized[0];
  }
  if (!Object.hasOwn(associations, 'company_id') && defaultCompanyId != null) associations.company_id = String(defaultCompanyId);
  return associations;
}

function htmlView(data, defaultCompanyId) {
  const all = htmlElements(parseHtml(data.contentHtml));
  const lines = all.filter(node => hasClass(node,'modul_line'));
  const outer = all.filter(node => !lines.some(line => node.start >= line.start && node.end <= line.end));
  const byId = id => outer.find(node => node.attrs.id === id);
  const field = name => outer.find(node => isControl(node) && byName(node,name));
  if (data.expId == null || data.expId === '') throw new Error('Missing experiment identity.');
  const expIds = [data.expId,...outer.filter(node => /^(?:experiment_id|exp_id)$/.test(node.attrs.id || ''))
    .map(node => node.attrs.value ?? node.attrs['data-id'] ?? htmlText(node).trim()),
    ...outer.filter(node => isControl(node) && /^(?:experiment_id|exp_id)$/.test(node.attrs.name || '')).map(controlValue)]
    .filter(value => value != null && value !== '').map(String);
  if (!expIds.length || new Set(expIds).size !== 1) throw new Error('Missing or inconsistent experiment identity.');
  const weather = Object.fromEntries(['weather','temperature','humidity'].map(key =>
    ['create_'+key,controlValue(byId('new-input-'+key))]));
  const base_data = {
    experiment_id:expIds[0], book_id:controlValue(byId('book_id') ?? field('book_id')),
    exp_page:controlValue(byId('exp_page') ?? field('exp_page')),
    template_id:controlValue(byId('template_id') ?? field('template_id')) || '0',
    title:controlValue(field('title')), keywords:controlValue(field('keywords')),
    ...recordAssociations(data, outer, defaultCompanyId),
    weather_json:JSON.stringify(weather), define_item:customItems(outer),
    last_tab_open_time:controlValue(outer.find(node => hasClass(node,'last_tab_open_time'))),
  };
  const editFlags = ['edit', 'editable'].filter(key => Object.hasOwn(data, key)).map(key => data[key]);
  for (const node of outer.filter(node => node.attrs.id === 'exp_edit' || isControl(node) && byName(node, 'exp_edit'))) {
    editFlags.push(controlValue(node));
  }
  return { editable:editFlags.length > 0 && editFlags.every(enabled),
    tabName:textValue(data.tabName), base_data, modules:lines.map(readModule) };
}

const moduleTypes = ['define_data','editor_data','upload_file_data','abstract_data','operation_data','discuss_data','lite_data'];
export function moduleTypeFromComponentId(id) {
  switch (id) {
    case 13: case '13': return 'define_data';
    case 2: case '2': case 3: case '3': case 11: case '11': case 12: case '12': return 'editor_data';
    case 7: case '7': return 'upload_file_data';
    default: return undefined;
  }
}

function wireModules(collection) {
  const output = [];
  for (const [key,value] of Object.entries(collection)) {
    const grouped = moduleTypes.includes(key);
    const records = grouped && Array.isArray(value) ? value : [value];
    for (const record of records) {
      if (!isObject(record)) throw new Error('Invalid wire module.');
      const info = isObject(record.info) ? record.info : {};
      const dataType = record.dataType ?? record.data_type ?? record.type ?? record.module_type ??
        (grouped ? key : moduleTypes.find(type => Object.hasOwn(record,type))) ??
        moduleTypeFromComponentId(info.component_id) ?? '';
      const data = record[dataType] ?? record.data ?? {};
      const content = isObject(data) ? data : {};
      const files = record.uploadedFiles ?? content.file_data ?? content.files ?? (dataType === 'upload_file_data' && Array.isArray(data) ? data : []);
      const fieldNumbers = [1,2,3,4,5,6];
      const defineHeaders = record.defineHeaders ?? content.headers ?? record.headers ??
        (isObject(content.field_key) ? fieldNumbers.map(n => textValue(content.field_key['field'+n])) : []);
      const defineRows = record.defineRows ?? content.rows ?? (Array.isArray(content.field_value) ?
        content.field_value.map(row => fieldNumbers.map(n => textValue(row['data'+n]))) :
        dataType === 'define_data' && Array.isArray(data) ? data : []);
      output.push({
        relayId:textValue(info.real_id ?? info.exp_module_relay_id ?? record.relayId ?? record.relay_id ?? record.id ?? record.module_id ?? content.relay_id),
        dataType:textValue(dataType), componentId:textValue(info.component_id ?? record.componentId ?? record.component_id ?? (dataType === 'define_data' ? '13' : '')),
        componentType:textValue(info.component_type ?? record.componentType ?? record.component_type),
        name:textValue(info.name ?? record.name ?? record.module_name ?? record.title ?? content.name ?? content.title),
        editorHtml:textValue(record.editorHtml ?? content.html ?? (isEditorType(dataType) && typeof data === 'string' ? data : '')),
        ...(isEditorType(dataType) ? { links:structuredClone(record.links ?? content.links ?? []) } : {}),
        defineHeaders:structuredClone(defineHeaders), defineRows:structuredClone(defineRows),
        uploadedFiles:files.map(file => ({ fileId:textValue(file.fileId ?? file.file_id ?? file.id),
          fileName:textValue(file.fileName ?? file.file_name ?? file.name) })),
      });
    }
  }
  return output;
}

function isWire(value) {
  return isObject(value?.base_data) && (Array.isArray(value.module_data) || isObject(value.module_data));
}

export function parseExperimentViewResponse(response, {defaultCompanyId} = {}) {
  if (isObject(response) && response.status !== undefined && ![1,'1',true,200,'200','success','ok'].includes(response.status)) {
    throw new Error('inELN declined the experiment view.');
  }
  const sources = [response,response?.data].filter(isObject);
  const candidates = [];
  for (const source of sources) {
    if (typeof source.contentHtml === 'string') candidates.push({ html:source });
    if (isWire(source)) candidates.push({ wire:source });
    if (typeof source.tempData === 'string') {
      const decoded = decodeTempData(source.tempData);
      if (!isWire(decoded)) throw new Error('Invalid view tempData fields.');
      candidates.push({ wire:decoded });
    }
  }
  if (candidates.length !== 1) throw new Error('Unknown or ambiguous experiment view.');
  const {html,wire} = candidates[0];
  if (html) return htmlView(html,defaultCompanyId);
  const base_data = structuredClone(wire.base_data);
  const ids = [base_data.experiment_id,base_data.exp_id,base_data.expId,base_data.id,...sources.map(source => source.expId)]
    .filter(value => value != null && value !== '').map(String);
  if (!ids.length || new Set(ids).size !== 1) throw new Error('Missing or inconsistent experiment identity.');
  base_data.experiment_id = ids[0];
  const flags = [wire,wire.base_data,...sources].flatMap(source =>
    ['editable','edit'].filter(key => Object.hasOwn(source,key)).map(key => source[key]));
  const tabName = [wire,...sources].find(source => source.tabName != null)?.tabName;
  return { editable:flags.length > 0 && flags.every(enabled), tabName:textValue(tabName), base_data, modules:wireModules(wire.module_data) };
}
