import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { parseArgs, isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { compileDocxFile } from './docx-record-compiler.mjs';
import { createAuthSession, MfaRequiredError } from './ineln-auth.mjs';
import { prepareAttachments, resolveExperiment, uploadAttachment } from './ineln-targets-attachments.mjs';
import { checkDraftAcknowledgement, comparisonBase, comparisonEvidence, completeBaseControls, createInElnClient, decodeTempData, DraftSaveUnconfirmedError, hiddenControlsMatch, isObject, MAX_UPLOADED_IMAGE_URL_BYTES, parseExperimentViewResponse, preflightTempData, recordId, safeImageUrl } from './ineln-protocol.mjs';
import { associationFields, extractReloadEditorHtml, getInnerHtml, htmlElements, htmlText, parseHtml } from './ineln-view.mjs';
import { emitLog } from './runtime-logger.mjs';
import { bySection, compactBundle, dailyBundle, isEditorType, legacyTextRoles, materialColumns, optionalSections, sectionOfEditor, sections, sectionSpecs } from './record-sections.mjs';

const materialTarget = {role:'materials', componentId:13, type:'define_data', name:'材料与仪器'};
const targets = [
  ...sectionSpecs.flatMap(spec=>[...(spec.role==='procedure' ? [materialTarget] : []), {...spec,type:'editor_data'}]),
  { role: 'attachments', componentId: 7, type: 'upload_file_data', name: '上传文件' },
];
const editorRoles = roles => sections.filter(s=>roles.has(s));
const mediaReferences = media => sections.flatMap(s=>media[s]);
const hasContent = (bundle,role) => Boolean(bundle[role+'Html']?.trim());
const headers = materialColumns;
const originalHeaders = ['Name','Batch No.','Specifications','Item / model','Manufacturer.','Remarks'];
const defaultNames = /^(?:abstract|experimental (?:purpose|design|procedure)|results (?:&|and) discussion|materials (?:&|and) instruments|upload file|attachments|conclusion|references \(text\))$/i;
const moduleName=(mod,target)=>!mod.name || defaultNames.test(mod.name.trim()) ? target.name : mod.name;
const existingLabels=mod=>mod.defineHeaders?.filter(name => !/^(?:上传文件|文件|附件|upload[_\s-]?files?|files?|attachments?)$/i.test(name)) ?? [];
function columnLabels(mod) {
  const names=existingLabels(mod);
  // Never replace a working template's custom six column names with our defaults.
  return names.length===6 && names.every(s=>typeof s==='string' && s.trim()) && !isDeepStrictEqual(names,originalHeaders)
    ? names : headers;
}

// Only fixed, local diagnostics reach the CLI. Transport bodies, credentials and paths stay out.
export class PublicationError extends Error {}
function fail(message) { throw new PublicationError(message); }

async function loadBundle(options) {
  if ([options.docxPath, options.bundlePath, options.bundle].filter(v => v != null).length !== 1) fail('Supply exactly one DOCX or bundle.');
  let bundlePath;
  try {
    let bundle = options.bundle;
    if (options.docxPath != null) {
      const input = path.resolve(options.docxPath);
      const outDir = options.outDir ?? path.join(path.dirname(input), path.parse(input).name + '-compiled');
      ({ bundlePath } = await compileDocxFile(input, outDir));
    } else if (options.bundlePath != null) {
      const input = path.resolve(options.bundlePath);
      bundlePath = (await stat(input)).isDirectory() ? path.join(input, 'bundle.json') : input;
    }
    if (bundlePath) {
      bundlePath = await realpath(bundlePath);
      bundle = JSON.parse((await readFile(bundlePath, 'utf8')).replace(/^\uFEFF/, ''));
    }
    if (!isObject(bundle) || !Array.isArray(bundle.materialsRows) || !Array.isArray(bundle.media) ||
        !bundle.materialsRows.every(row => Array.isArray(row) && row.length <= 6 && row.every(cell => typeof cell === 'string' || cell === null)) ||
        typeof bundle.procedureHtml !== 'string' || typeof bundle.resultsHtml !== 'string' ||
        optionalSections.some(s=>bundle[s+'Html']!==undefined && typeof bundle[s+'Html']!=='string')) throw new Error();
    if (options.compactSections === true) bundle = compactBundle(bundle);
    return { bundle, directory: bundlePath ? path.dirname(bundlePath) : options.bundleDir && await realpath(options.bundleDir) };
  } catch {
    fail('Could not compile or read the local draft bundle.');
  }
}

function inspectImages(html, manifest, inlineSources, referenced) {
  const images = [];
  for (const image of htmlElements(parseHtml(html), node => node.tag === 'img')) {
    let src = image.attrs.src;
    if (!src || Object.hasOwn(image.attrs, 'srcset')) fail('Unsupported image source in bundle.');
    const candidates = inlineSources.get(src);
    if (candidates) src = candidates.find(key => !referenced.has(key)) ?? candidates[0];
    if (!manifest.has(src)) {
      if (src.startsWith('media/')) fail('An image is missing from the media manifest.');
      safeImageUrl(src);
    } else referenced.add(src);
    images.push({ ...image.attrRanges.src, src, local: manifest.has(src) });
  }
  return images;
}

function replaceSources(html, replacements, urls, preflight) {
  let offset = 0;
  const fragments = [];
  for (const { start, end, quote, src, reuseUrl, local } of replacements) {
    if (!local) continue;
    const url = (reuseUrl ?? urls.get(src) ?? (preflight ? src : undefined)).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
    fragments.push(html.slice(offset, start), quote ? url : '"' + url + '"');
    offset = end;
  }
  return fragments.join('') + html.slice(offset);
}

function prepareMedia(bundle, overrides) {
  if (!isObject(overrides)) fail('Invalid image URL mapping.');
  const manifest = new Map();
  const inlineSources = new Map();
  for (const item of bundle.media) {
    const key = item?.mediaPath;
    if (typeof key !== 'string' || !key.startsWith('media/') || /[\\:?#\x00-\x1f]/.test(key)
        || key.split('/').some(part => !part || part === '..' || part === '.')) fail('Invalid bundle media path.');
    if (manifest.has(key)) fail('Duplicate image in the media manifest.');
    manifest.set(key, item);
    if (typeof item.base64 === 'string') {
      const dataUrl = 'data:' + item.mimeType + ';base64,' + item.base64;
      if (!inlineSources.has(dataUrl)) inlineSources.set(dataUrl, []);
      inlineSources.get(dataUrl).push(key);
    }
  }
  const referenced = new Set();
  const sectionsMedia = bySection(s=>inspectImages(bundle[s+'Html'] ?? '', manifest, inlineSources, referenced));
  if (manifest.size !== referenced.size) fail('The bundle contains media outside its editor content.');
  const urls = new Map();
  for (const key of manifest.keys()) {
    if (Object.hasOwn(overrides, key)) urls.set(key, safeImageUrl(overrides[key]));
  }
  return { ...sectionsMedia, urls, manifest };
}

async function readPendingImages(media, directory) {
  const pending = new Set(mediaReferences(media)
    .filter(image => image.local && image.reuseUrl === undefined && !media.urls.has(image.src))
    .map(image => image.src));
  const uploads = [];
  for (const [key, item] of media.manifest) {
    if (!pending.has(key)) continue;
    try {
      let bytes;
      if (typeof item.base64 === 'string') {
        bytes = Buffer.from(item.base64, 'base64');
        if (!bytes.length || bytes.toString('base64') !== item.base64) throw new Error();
      } else {
        const candidate = await realpath(path.join(directory, key));
        const relative = path.relative(path.join(directory, 'media'), candidate);
        if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) throw new Error();
        bytes = await readFile(candidate);
      }
      const mimeType = item.mimeType ?? 'image/png';
      if (!/^image\/[\w.+-]+$/i.test(mimeType)) throw new Error();
      uploads.push({ key, bytes, mimeType, fileName: path.basename(key) });
    } catch {
      fail('Could not read a referenced image inside the bundle media directory.');
    }
  }
  return uploads;
}

async function reuseEditorImages(media, roles, uploads, client, onRead) {
  if (client.matchEditorImage) {
    const pending = new Set(uploads);
    const seen = new Set();
    for (const role of editorRoles(roles)) {
      if (!pending.size) break;
      const nodes = htmlElements(parseHtml(roles.get(role).editorHtml ?? ''), node=>node.tag==='img');
      for (const {attrs} of nodes) {
        if (!pending.size) break;
        if (!attrs.src || Object.hasOwn(attrs,'srcset') || seen.has(attrs.src)) continue;
        seen.add(attrs.src);
        onRead?.();
        for (const match of await client.matchEditorImage(attrs.src,[...pending])) {
          if (!pending.delete(match)) continue;
          media.urls.set(match.key,attrs.src);
        }
      }
    }
    return [...pending];
  }
  // Compatibility for custom clients that only support pairwise checks.
  const byKey = new Map(uploads.map(upload => [upload.key, upload]));
  const checked = new Map();
  for (const role of editorRoles(roles)) {
    const existing = htmlElements(parseHtml(roles.get(role)?.editorHtml ?? ''), node => node.tag === 'img');
    if (existing.length !== media[role].length) continue;
    for (const [i, image] of existing.entries()) {
      const src = image.attrs.src;
      const local = media[role][i];
      const upload = byKey.get(local.src);
      if (!upload || !src || Object.hasOwn(image.attrs, 'srcset')) continue;
      const cacheKey = JSON.stringify([local.src, src]);
      if (!checked.has(cacheKey)) {
        onRead?.();
        checked.set(cacheKey, await client.imageMatches(src, upload.bytes));
      }
      if (checked.get(cacheKey)) local.reuseUrl = src;
    }
  }
  const needed = new Set(mediaReferences(media).filter(image => !image.reuseUrl).map(image => image.src));
  return uploads.filter(upload => needed.has(upload.key));
}

function identifyModules(modules) {
  const roles = new Map();
  const unnamed = [];
  const seen = new Set();
  for (const mod of modules) {
    const relay = String(mod.relayId);
    if (!/^[1-9]\d*$/.test(relay) || !Number.isSafeInteger(Number(relay)) || seen.has(relay)) fail('Invalid or duplicate module relay ID.');
    seen.add(relay);
    const id = Number(mod.componentId);
    if (!Number.isSafeInteger(id) || id < 0) fail('Invalid module component number.');
    let role;
    if (mod.dataType === 'define_data') {
      // The same component ID also represents references (3) and arbitrary tables (1).
      if (id !== 13 || (mod.componentType && Number(mod.componentType)!==2) ||
          !mod.componentType && /参考文献|自定义表格|references?|custom table/i.test(mod.name)) {
        fail('Unrecognized table module. The materials table cannot replace a different component.');
      }
      role = 'materials';
    }
    else if (mod.dataType === 'upload_file_data' && (!id || id === 7)) role = 'attachments';
    else if (isEditorType(mod.dataType)) {
      const named = sectionOfEditor(mod.name);
      const fixed = {2:'procedure',3:'results',12:'abstract'}[id];
      const typed = {operation_data:'procedure',discuss_data:'results',abstract_data:'abstract'}[mod.dataType];
      role = fixed || typed || named;
      if (!role && !id && mod.dataType==='editor_data') { unnamed.push(mod); continue; }
      if (!role || (id && ![2,3,11,12].includes(id))) fail('Extra editor cannot be safely mapped into this draft.');
      if (named && named!==role || typed && typed!==role || mod.dataType==='lite_data' && id && id!==11) {
        fail('Conflicting editor role and component ID.');
      }
    } else fail('Unrecognized module in whole-record save. Existing modules must be preserved.');
    if (roles.has(role)) fail('Ambiguous target modules. Check the draft layout.');
    roles.set(role, mod);
  }
  // Some older two-editor views omit both component numbers. Infer only the
  // single remaining role after one editor was positively identified.
  if (unnamed.length) {
    const open = ['procedure','results'].filter(s=>!roles.has(s));
    if (unnamed.length!==1 || open.length!==1 || optionalSections.some(s=>roles.has(s))) {
      fail('Extra editor cannot be safely mapped into this draft.');
    }
    roles.set(open[0],unnamed[0]);
  }
  return roles;
}

export function materialFields(rows, labels=headers) {
  const config = JSON.stringify({ column_config: [
    ...headers.map((_, i) => ({ name: 'define_field' + (i + 1), show: true, width: '15.5%' })),
    { name: 'define_upload', show: false, width: '0%' },
    { name: 'define_add', show: true, width: '7%' },
  ] });
  const data = {
    field_key: { upload_file: '文件', ...Object.fromEntries(labels.map((label, i) => ['field' + (i + 1), label])) },
    field_value: rows.map(row => ({
      ...Object.fromEntries(headers.map((_, i) => ['data' + (i + 1), row[i] ?? ''])),
      upload_file_data: [], wms_product_id: '0', wms_batch_id: '0', wms_sync_status: '0', wms_inventory_id: '0',
      instrument_running_id: '', instrument_data_info: '{}',
    })),
  };
  return { config, data };
}

function makeModule(mod, target, position, rows, html) {
  const info = {
    component_id: target.role === 'materials' ? 13 : Number(mod.componentId || target.componentId),
    component_type: target.role === 'materials' ? Number(mod.componentType || 2) : '',
    name: moduleName(mod,target), real_id: String(mod.relayId),
    exp_module_relay_id: Number(mod.relayId), class: position,
  };
  if (!Number.isSafeInteger(info.component_id) ||
      (target.role === 'materials' && !Number.isSafeInteger(info.component_type))) fail('Invalid module component number.');
  let data;
  if (target.role === 'materials') {
    const materials = materialFields(rows,columnLabels(mod));
    info.config = materials.config;
    data = materials.data;
  } else if (target.role === 'attachments') {
    data = { file_data: [] }; // Existing attachments remain bound to this relay.
  } else {
    info.height = '250';
    info.config = JSON.stringify({ is_home_page_dir: false });
    data = { html: html[target.role], links: mod.links ?? [] };
  }
  return { info, data };
}

function inspectEditor(html, baseUrl) {
  const root = parseHtml(html);
  const metrics = { tables: 0, thickBorders: 0, thinBorders: 0, fontSpans: 0, mergedCells: 0, images: 0 };
  const structure = [];
  for (const node of htmlElements(root)) {
    const { tag, attrs } = node;
    if (/^h[1-6]$/.test(tag)) structure.push([tag, htmlText(node).replace(/\s+/g, ' ').trim()]);
    if (tag === 'a') {
      let destination = attrs.href ?? null;
      if (destination !== null) {
        try { destination = new URL(destination, baseUrl).href; } catch { /* compare malformed addresses literally */ }
      }
      structure.push(['a', destination, htmlText(node).replace(/\s+/g, ' ').trim()]);
    }
    if (tag === 'img') {
      structure.push(['img', attrs.src]);
      metrics.images++;
    }
    if (tag === 'table') metrics.tables++;
    if (tag === 'thead') structure.push([tag]); // A header group changes pagination in wkhtmltopdf.
    if (!['table', 'tr', 'th', 'td', 'span'].includes(tag)) continue;
    const css = Object.fromEntries((attrs.style ?? '').split(';').flatMap(part => {
      const split = part.indexOf(':');
      return split < 0 ? [] : [[part.slice(0, split).trim().toLowerCase(), part.slice(split + 1).trim().toLowerCase()]];
    }));
    const family = (css['font-family'] ?? '').replace(/['"]/g, '').split(',').map(face => face.trim());
    const font = family[0] === 'times new roman';
    if (tag === 'span' && !font) continue;
    if (tag === 'span') metrics.fontSpans++;
    const border = key => {
      const value = css[key] ?? '';
      if (/\b1\.5pt\b/.test(value)) metrics.thickBorders++;
      if (/\b0?\.75pt\b/.test(value)) metrics.thinBorders++;
      return value.replace(/\s+/g, ' ');
    };
    if (Number(attrs.colspan) > 1) metrics.mergedCells++;
    const cellText = tag === 'th' || tag === 'td' ? htmlText(node).replace(/\s+/g, ' ').trim() : '';
    structure.push([tag, attrs.colspan ?? '1', family, border('border-top'), border('border-bottom'),
      css['border-left'] ?? '', css['border-right'] ?? '', cellText,
      tag === 'tr' && (attrs.class ?? '').split(/\s+/).includes('firstRow'),
      css['page-break-inside'] ?? '', css['break-inside'] ?? '', css['background-color'] ?? '', css['font-weight'] ?? '']);
  }
  return { structure, metrics, text: htmlText(root).replace(/\s+/g, ' ').trim() };
}

function checkFiles(files, expected) {
  const pairs = list => list.map(f => JSON.stringify([f.fileId, f.fileName])).sort();
  if (!isDeepStrictEqual(pairs(files), pairs(expected))) fail('Readback attachments differ.');
}

async function reloadEditors(client, roles, proof) {
  const html = {};
  for (const role of editorRoles(roles)) {
    const reply = await client.reloadModule(roles.get(role).relayId, 0);
    if (typeof reply.html !== 'string') fail('Incomplete editor readback.');
    proof?.reload(reply.html, roles.get(role).relayId);
    html[role] = extractReloadEditorHtml(reply.html);
  }
  return html;
}

// Normalization supplies empty defaults for previews. A missing field must
// never count as evidence that the server still has the original empty value.
function readbackEvidence(response, parsed, allowEmpty = false, reviewing = false) {
  const sources = [response, response?.data].filter(isObject);
  const html = sources.find(v => typeof v.contentHtml === 'string')?.contentHtml;
  if (html !== undefined) {
    const nodes = htmlElements(parseHtml(html));
    const hasClass = (n,key) => (n.attrs.class || '').split(/\s+/).includes(key);
    if (!completeBaseControls(nodes)) return false;
    const lines = nodes.filter(n => hasClass(n,'modul_line'));
    const complete = lines.length === parsed.modules.length && (reviewing || lines.length>=4 || (allowEmpty && !lines.length)) && lines.every((line, i) => {
      const children = htmlElements(line), mod = parsed.modules[i];
      if (!mod || !children.some(n => n.attrs['data-type'] === mod.dataType)) return false;
      if (isEditorType(mod.dataType)) return children.some(n => n.tag === 'script' && hasClass(n,'tinymce_textarea'));
      if (mod.dataType === 'define_data') return mod.defineHeaders.length >= 6 && mod.defineRows.every(r => r.length === 6);
      return mod.dataType === 'upload_file_data';
    });
    return complete && html;
  }
  const wire = sources.find(v => isObject(v.base_data)) ??
    sources.filter(v => typeof v.tempData === 'string').map(v => decodeTempData(v.tempData))[0];
  if (!wire || !['title','keywords'].every(k => typeof wire.base_data[k] === 'string')) return false;
  const modules = Object.values(wire.module_data).flat(1);
  const complete = modules.length === parsed.modules.length && (reviewing || modules.length>=4) && modules.every((m,i) => {
    const type = parsed.modules[i]?.dataType;
    const data = m[type] ?? m.data;
    if (isEditorType(type)) return [m.editorHtml,data?.html,data].some(v => typeof v === 'string');
    if (type === 'upload_file_data') return [m.uploadedFiles,data?.file_data,data?.files,data].some(Array.isArray);
    return type === 'define_data' && parsed.modules[i].defineHeaders.length >= 6 &&
      [m.defineRows,data?.rows,data?.field_value,data].some(Array.isArray);
  });
  return complete && (reviewing ? wire : {base_data:wire.base_data, module_data:wire.module_data});
}

// An existing draft can legitimately lack sections which this save will add.
// Pin every section that IS present, including unparsed controls, editor HTML
// and file metadata. Never include a response envelope or a session header.
function reviewTarget(response, draft, snapshot, pin) {
  if (pin && !snapshot) fail('无法完整核对目标草稿，请重新读取。');
  const volatile = /^(?:last_tab_open_time|_?nonce|(?:csrf|csp)[_-]?nonce)$/i;
  const base = draft.base_data;
  const sources = [...new Set([response, response?.data, snapshot])].filter(isObject)
    .flatMap(source => [source, source.base_data].filter(isObject));
  if (!clearId(base.experiment_id) || sources.some(source =>
      ['edit','editable'].some(k=>Object.hasOwn(source,k) && ![true,1,'1'].includes(source[k])) ||
      ['expId','exp_id','experiment_id','experimentId'].some(k=>Object.hasOwn(source,k) && String(source[k])!==base.experiment_id)))
    fail('Expected the specified editable draft.');
  let evidence = snapshot?.module_data;
  if (typeof snapshot === 'string') {
    const nodes = htmlElements(parseHtml(snapshot));
    const lines = nodes.filter(node=>hasClass(node,'modul_line'));
    const controls = nodes.filter(node=>['input','textarea','select'].includes(node.tag) &&
      !lines.some(line=>node.start>=line.start && node.end<=line.end));
    // ID-only controls must also survive keepTargetMetadata and readback.
    for (const key of ['title','keywords']) {
      const fields = controls.filter(n=>n.attrs.id===key || n.attrs.name?.toLowerCase()===key);
      if (fields.length !== 1) fail('无法唯一确定目标草稿的标题或关键词，请重新读取。');
      base[key] = fields[0].attrs.value ?? htmlText(fields[0]);
    }
    if (!pin) return;
    // Ignore only known per-read fields. Identical words inside the editor
    // or an attachment caption are part of the reviewed content.
    const ignore = nodes.filter(n=>['script','style'].includes(n.tag)).map(n=>n.attrRanges.nonce);
    for (const n of controls) {
      if (n.tag==='input' && (hasClass(n,'last_tab_open_time') || volatile.test(n.attrs.name) || volatile.test(n.attrs.id)))
        ignore.push(n.attrRanges.value);
    }
    let offset = 0;
    const parts = [];
    for (const {start,end} of ignore.filter(Boolean).sort((a,b)=>a.start-b.start)) {
      parts.push(snapshot.slice(offset,start));
      offset=end;
    }
    evidence=parts.join('')+snapshot.slice(offset);
  }
  if (!pin) return;
  const versions = sources.map(fields => Object.fromEntries(Object.entries(fields)
    .filter(([k])=>/version|revision|etag|^(?:updated_at|modified_at|update_time|lastModified)$/i.test(k))))
    .filter(fields=>Object.keys(fields).length);
  const value = {...draft,versions,evidence};
  const stable = JSON.stringify(value,(_,v)=>isObject(v)
    ? Object.fromEntries(Object.keys(v).filter(k=>!volatile.test(k)).sort().map(key=>[key,v[key]])) : v);
  return {expId:base.experiment_id,fingerprint:createHash('sha256').update(stable).digest('hex'),title:base.title};
}

// This additional proof is local to a single, explicitly requested new page.
// No account renewal, second save, previous-page lookup or cross-run recovery.
const clearId = id => typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,95}$/i.test(id) && !/^0+$/.test(id);
const hasClass = (node, name) => (node.attrs.class ?? '').split(/\s+/).includes(name);
const plainStyle = /^(?:font-family|font-weight|text-align|text-indent)\s*:\s*[-'"a-z0-9., %]+$/i;
const plainEditor = html => !/<!|<\?/i.test(html) && htmlElements(parseHtml(html)).every(node =>
  /^(p|br|span|h[1-6]|em|strong|b|i|u|sub|sup|li|ol|ul|blockquote)$/.test(node.tag) &&
  Object.keys(node.attrs).every(k => k === 'style' && node.attrs[k].split(';').every(s => !s.trim() || plainStyle.test(s.trim()))));

function identifiedModule(line, relay, editor) {
  if (line.attrs.id !== 'modul_line_' + relay) return false;
  const nodes = htmlElements(line);
  const ids = nodes.filter(node => hasClass(node,'modul_part_id'));
  return ids.length === 1 && ids[0].attrs['data-id'] === relay &&
    nodes.filter(node => node.tag === 'script' && hasClass(node,'tinymce_textarea')).length === Number(editor);
}

// A template label and an empty rich-text shell are harmless for a normal
// acknowledged save. Neither counts as strict evidence of an empty new page.
const meaningful = value => String(value ?? '').replace(/[\u200b-\u200f\u2060\ufeff]/g, '').trim();
function occupiedEditor(html, role) {
  if (!html) return false;
  const root = parseHtml(html);
  if (htmlElements(root, node => /^(img|svg|video|audio|iframe|object|embed|canvas)$/.test(node.tag) ||
      node.attrs.src || node.attrs.href || /url\s*\(/i.test(node.attrs.style ?? '')).length) return true;
  const text = meaningful(htmlText(root));
  return Boolean(text && (!role || sectionOfEditor(text) !== role));
}

function requireVacantPage(roles, reloaded) {
  for (const [role, mod] of roles) {
    if (mod.defineRows.some(row => row.some(meaningful)) ||
        mod.uploadedFiles.some(file => meaningful(file.fileId) || meaningful(file.fileName)) ||
        mod.links?.length || occupiedEditor(reloaded?.[role] ?? mod.editorHtml, role)) {
      fail('新建的目标页已有正文、材料或附件，已停止保存。请核对该页。');
    }
  }
}

function readbackProof(options, bundle, media, attachments) {
  const session = options.authSession;
  if (options.recoverOnReadback !== true || options.createNewPage !== true || options.verify !== true ||
      !options.bundle || !session || options.client || options.onMfaChallenge || !session.baseUrl ||
      typeof options.onTargetResolved !== 'function' || !clearId(options.bookId) ||
      bundle.materialsRows.length || mediaReferences(media).length || attachments.length ||
      options.attachSource || options.attachDocx || options.extraAttachmentPaths?.length ||
      !sections.every(role => plainEditor(bundle[role+'Html'] ?? '')) ||
      !['procedureHtml','resultsHtml'].every(key => /[\p{L}\p{N}]/u.test(htmlText(parseHtml(bundle[key]))))) return;
  let stable = true, signature, sent = false, lost = false, createdId, responseStatus;
  const authSession = {
    baseUrl: session.baseUrl,
    headerFor(url) {
      const route = url.searchParams.get('r');
      if (sent && route !== 'experiment/view-exp' && route !== 'experiment/reload-module') {
        fail('Draft save already attempted. Only readback is allowed.');
      }
      const header = session.headerFor(url);
      const fingerprint = createHash('sha256').update(header ?? '').digest('hex');
      signature ??= fingerprint;
      if (!header || fingerprint !== signature) stable = false;
      if (route === 'experiment/save-experiment') sent = lost = true;
      return header;
    },
    ingest(url, response) {
      if (url.searchParams.get('r') === 'experiment/save-experiment') {
        // The protocol has already classified transport failures. If a
        // response arrived, any nonempty business/error body is ambiguous.
        responseStatus = response?.status;
        lost = Boolean(response && !response.redirected && (!response.url || response.url === url.href) &&
          (response.body === null || (response.ok && response.headers?.get('content-length') === '0' && !response.headers?.has('transfer-encoding'))) &&
          (response.ok || [408, 500, 502, 503, 504].includes(response.status)));
      }
      return session.ingest(url, response);
    },
    assertSafeResult: value => session.assertSafeResult(value),
  };
  return {
    authSession,
    lost: status => sent && lost && stable && responseStatus === status,
    creation(reply) {
      const id = recordId(reply.data?.id);
      if (!clearId(id) || [reply, reply.data].some(part =>
          Object.hasOwn(part, 'created') && ![true, 1, '1', 'true'].includes(part.created) ||
          Object.hasOwn(part, 'existing') && ![false, 0, '0', 'false'].includes(part.existing) ||
          ['book_id','bookId'].some(k => part[k] != null && String(part[k]) !== options.bookId))) {
        fail('Could not confirm the new page and its book.');
      }
      checkDraftAcknowledgement(reply, id);
      createdId = id;
      return reply;
    },
    reload(html, relay) {
      const lines = htmlElements(parseHtml(html), node => hasClass(node, 'modul_line'));
      if (lines.length !== 1 || !identifiedModule(lines[0], relay, true)) stable = false;
    },
    view(html, draft) {
      if (typeof html !== 'string' || !draft.tabName?.trim() || !draft.base_data.exp_page?.trim() ||
          draft.base_data.experiment_id !== createdId || draft.base_data.book_id !== options.bookId) { stable = false; return; }
      const nodes = htmlElements(parseHtml(html));
      const controls = nodes.filter(node => ['input','textarea','select'].includes(node.tag));
      for (const key of ['title','keywords','exp_page','book_id']) {
        const fields = controls.filter(node => node.attrs.id === key || node.attrs.name === key);
        if (fields.length !== 1 || ['title','keywords'].includes(key) && fields[0].attrs.name !== key) stable = false;
      }
      const lines = nodes.filter(node => hasClass(node, 'modul_line'));
      if (lines.length !== draft.modules.length || draft.modules.some((mod, i) =>
        !identifiedModule(lines[i], mod.relayId, isEditorType(mod.dataType)))) stable = false;
      if (!sent) for (const line of lines) {
        const editors = htmlElements(line, node => node.tag === 'script' && hasClass(node, 'tinymce_textarea'));
        if (editors.slice(1).some(node => occupiedEditor(getInnerHtml(node)))) {
          fail('新建的目标页包含额外正文，已停止保存。请核对该页。');
        }
      }
      if (!sent && (draft.base_data.title !== '' || draft.base_data.keywords !== '' || draft.base_data.define_item !== '[]' ||
          draft.modules.some(mod => mod.editorHtml || mod.uploadedFiles.length || mod.defineRows.length || mod.links?.length))) stable = false;
    },
  };
}

async function verifyDraft(client, read, before, payload, expectedHtml, rows, expectedFiles, reloaded) {
  const after = await read();
  const actualRoles = identifyModules(after.modules);
  const expectedRoles = identifyModules(before.modules);
  const ids = list => list.map(mod => String(mod.relayId));
  if (!isDeepStrictEqual(payload.module_data.map(m=>String(m.info.real_id)), ids(after.modules)) ||
      targets.some(({ role }) => String(actualRoles.get(role)?.relayId) !== String(expectedRoles.get(role)?.relayId))) {
    fail('Readback module order or identity differs from the saved draft.');
  }
  const { title, keywords } = payload.base_data;
  if (after.base_data.title !== title || after.base_data.keywords !== keywords) fail('Readback title or keywords differ.');
  for (const key of associationFields) {
    if ((Object.hasOwn(before.base_data, key) || Object.hasOwn(after.base_data, key)) &&
        !isDeepStrictEqual(payload.base_data[key], after.base_data[key])) fail('Readback record associations differ.');
  }
  const materials = actualRoles.get('materials');
  const fields = existingLabels(materials);
  const expectedFields=payload.module_data.find(m=>m.info.component_id===13).data.field_key;
  if (!isDeepStrictEqual(fields, headers.map((_,i)=>expectedFields['field'+(i+1)]))) fail('Readback materials column headings differ.');
  if (!isDeepStrictEqual(materials.defineRows, rows)) fail('Readback materials rows or cell values differ.');
  const files = actualRoles.get('attachments').uploadedFiles;
  checkFiles(files, expectedFiles);
  const editors = {};
  const contents = reloaded ?? await reloadEditors(client, actualRoles);
  for (const role of editorRoles(actualRoles)) {
    const actual = inspectEditor(contents[role], client.baseUrl);
    if (!isDeepStrictEqual(inspectEditor(expectedHtml[role], client.baseUrl), actual)) fail('Readback editor text, table layout, typography, image URLs or links differ.');
    editors[role] = actual.metrics;
  }
  return {
    materialRows: rows.length, attachments: files.length, uploadedFiles: files, editors,
    tables: Object.values(editors).reduce((n,m)=>n+m.tables,0), images: Object.values(editors).reduce((n,m)=>n+m.images,0),
  };
}

export async function publishDocxHeadless(options = {}) {
  const state = {writing:false};
  const started = Date.now();
  const action = options.previewOnly === true ? 'preview' : 'publish';
  emitLog(options.onLog, 'info', action+'.start');
  try {
    const report = await publish(options, state);
    emitLog(options.onLog, 'info', action+'.done', {durationMs:Date.now()-started, verified:report.verified === true});
    return report;
  }
  catch (error) {
    if (!state.writing) options.onNoWrite?.();
    if (error instanceof MfaRequiredError) {
      if (!state.writing) return error.challenge;
      emitLog(options.onLog, 'error', 'publish.failed', {durationMs:Date.now()-started});
      fail('写入过程中需要再次验证。请核对当前页和附件后继续。');
    }
    emitLog(options.onLog, 'error', action+'.failed', {durationMs:Date.now()-started});
    throw error;
  }
}

async function publish(options, state) {
  if (options.recoverOnReadback === true) options = {...options};
  const reviewing = options.createNewPage !== true && options.onReviewTarget !== undefined;
  if (reviewing && (typeof options.onReviewTarget !== 'function' || options.repairMaterialsRelayId !== undefined))
    fail('目标草稿核对必须在首次写入前完成。');
  if (options.previewOnly !== undefined && typeof options.previewOnly !== 'boolean') fail('Invalid preview mode.');
  if (options.recoverOnReadback !== undefined && typeof options.recoverOnReadback !== 'boolean') fail('Invalid readback recovery option.');
  if (options.skipUnchanged !== undefined && typeof options.skipUnchanged !== 'boolean') fail('Invalid duplicate-save setting.');
  if (options.previewOnly && (options.createNewPage || options.repairMaterialsRelayId !== undefined)) {
    fail('Read-only preview requires an existing draft and cannot repair modules.');
  }
  const { bundle:source, directory } = await loadBundle(options);
  const bundle = options.compactSections ? source : dailyBundle(source);
  const requested = targets.filter(t=>!optionalSections.includes(t.role) || hasContent(bundle,t.role));
  const inserted = new Set();
  const media = prepareMedia(bundle, options.imageUrlMap ?? {});
  let uploads = await readPendingImages(media, directory);
  const attachments = await prepareAttachments(options);
  const rows = bundle.materialsRows.map(row => headers.map((_, i) => row[i] ?? ''));
  const overrides = {};
  for (const key of ['title', 'keywords']) {
    const value = options[key] ?? bundle.metadata?.[key];
    if (value != null && typeof value !== 'string') fail('Draft title and keywords must be strings.');
    if (!options.keepTargetMetadata && (options[key] != null || value)) overrides[key] = value;
  }
  function editorContent(preflight = false) {
    return bySection(role=>replaceSources(bundle[role+'Html'] ?? '', media[role], media.urls, preflight));
  }
  function makePayload(baseData, modules, roles, html, pendingModules) {
    const base = { ...baseData, title: overrides.title ?? baseData.title ?? '', keywords: overrides.keywords ?? baseData.keywords ?? '' };
    if (!Object.hasOwn(base, 'company_id') && options.companyId != null) base.company_id = String(options.companyId);
    const ordered = modules.map(mod => [mod, targets.find(target => roles.get(target.role) === mod)]);
    if (ordered.some(([,target])=>!target)) fail('Unrecognized module in whole-record save.');
    for (const target of pendingModules) {
      ordered.push([{ relayId: ordered.length + 1 }, target]);
    }
    // Position newly added sections next to their peers without changing the
    // relative order of any modules that were already in the draft.
    for (const target of targets.filter(t=>inserted.has(t.role))) {
      const index = ordered.findIndex(([,item])=>item===target);
      if (index<0) fail('Draft modules were not mounted. Re-read the draft before retrying.');
      const [added] = ordered.splice(index,1);
      const next = ordered.findIndex(([,item])=>targets.indexOf(item)>targets.indexOf(target));
      ordered.splice(next<0 ? ordered.length : next,0,added);
    }
    return { base_data: base, module_data: ordered.map(([mod, target], i) => makeModule(mod, target, i + 1, rows, html)) };
  }
  function checkSize(baseData, modules, roles, pendingModules) {
    const references = mediaReferences(media).filter(ref => ref.local && !ref.reuseUrl && !media.urls.has(ref.src));
    // An ampersand can become five UTF-8 bytes in an HTML attribute. Reserve
    // the complete bound per occurrence, including repeated uses in both editors.
    const unknownBytes = references.length * 5 * MAX_UPLOADED_IMAGE_URL_BYTES + pendingModules.length * 1024;
    preflightTempData(makePayload(baseData, modules, roles, editorContent(true), pendingModules), unknownBytes);
  }
  // New records and damaged material modules may require a write before any
  // view exists. Size-check the complete local content before those writes too.
  if (options.createNewPage === true || options.repairMaterialsRelayId !== undefined) {
    checkSize({experiment_id: options.expId ?? '', book_id: options.bookId ?? ''}, [], new Map(), requested);
  }
  const authSession = options.authSession ?? ((options.credentials || options.account || options.password) && createAuthSession(options));
  const guardNew = options.recoverOnReadback === true && options.createNewPage === true;
  const proof = readbackProof(options, bundle, media, attachments);
  const client = options.client ?? createInElnClient({...options, authSession: proof?.authSession ?? authSession});
  if (options.repairMaterialsRelayId !== undefined && options.expId == null) fail('Repair requires an explicit record ID.');
  if (authSession) {
    const login = await authSession.login();
    if (login.mfaRequired) {
      if (!options.onMfaChallenge) throw new MfaRequiredError(login);
      const code = await options.onMfaChallenge(login);
      const next = await authSession.login({mfaCodeInfo:{code}});
      if (next.mfaRequired) throw new MfaRequiredError(next);
    }
    if (proof && login.authenticated !== true) fail('Expected an authenticated session.');
  }
  if (options.createNewPage === true) state.writing = true;
  const resolver = proof ? {requestDraftRoute: async (...args) => proof.creation(await client.requestDraftRoute(...args))} : client;
  const expId = await resolveExperiment(resolver, options);
  // Let the local caller journal only the page ID before any further write.
  const journaled = await options.onTargetResolved?.({expId});
  if (proof && journaled === false) fail('Could not record the new page identity.');
  const evidence = new WeakMap();
  let review, checkedImages = false;
  const changedTarget = '目标草稿已变化或确认已失效，请重新核对。';
  async function read(initial = false, recheck = false) {
    const reply = await client.viewExperiment(expId);
    const parsed = parseExperimentViewResponse(reply);
    if (parsed.editable !== true || String(parsed.base_data.experiment_id) !== expId) fail('Expected the specified editable draft.');
    if (options.createNewPage === true && (!parsed.tabName || String(parsed.base_data.book_id) !== String(options.bookId))) fail('Could not confirm the new page and its book.');
    for (const key of ['title', 'keywords']) {
      if (typeof (overrides[key] ?? parsed.base_data[key] ?? '') !== 'string') fail('Draft title and keywords must be strings.');
    }
    const pin = reviewing && (initial || recheck);
    const snapshot = readbackEvidence(reply, parsed, initial && Boolean(proof), pin);
    if (reviewing) {
      const observed = reviewTarget(reply, parsed, snapshot, pin);
      if (initial) review = observed;
      else if (recheck && !isDeepStrictEqual(observed, review)) fail(changedTarget);
    }
    proof?.view(snapshot, parsed);
    if (snapshot) evidence.set(parsed, pin && isObject(snapshot)
      ? {base_data:snapshot.base_data, module_data:snapshot.module_data} : snapshot);
    return parsed;
  }
  async function readComplete() {
    const draft = await read();
    if (!evidence.has(draft)) fail('Incomplete draft readback. Check the record before retrying.');
    return draft;
  }
  // Image comparison or independent editor reads can take time. Revalidate
  // the approved page exactly once after such reads and before the first
  // mutation. A second read cannot issue another confirmation.
  async function recheckReview(editors) {
    if (editors && Object.entries(editors).some(([role,html])=>roles.get(role)?.editorHtml!==html)) fail(changedTarget);
    if (options.expNum!=null && await resolveExperiment(client,{expNum:options.expNum})!==expId) fail(changedTarget);
    await read(false,true);
  }
  const repairRelay = options.repairMaterialsRelayId;
  if (repairRelay !== undefined) {
    const relayId = recordId(repairRelay);
    if (!/^[1-9]\d*$/.test(relayId) || !Number.isSafeInteger(Number(relayId))) fail('Invalid materials relay ID.');
    const moduleData = makeModule({ relayId }, materialTarget, 1, rows);
    state.writing = true;
    await client.saveSingleModule({ expId, moduleData });
  }
  const initial = await read(true);
  let draft = initial;
  let roles = identifyModules(draft.modules);
  if (reviewing) {
    let accepted;
    try {
      client.assertSafeResult?.(review);
      accepted = await options.onReviewTarget({...review}) !== false;
    } catch { /* No callback diagnostics or authentication challenges escape. */ }
    if (!accepted) fail(changedTarget);
  }
  if (guardNew) requireVacantPage(roles);
  const existingTextSections=legacyTextRoles.filter(s=>roles.has(s));
  if (repairRelay !== undefined && String(roles.get('materials')?.relayId) !== String(repairRelay)) {
    fail('The repaired relay does not match the materials module in the draft.');
  }
  if (options.reuseExistingImages === true) uploads = await reuseEditorImages(media, roles, uploads, client,
    reviewing ? ()=>{checkedImages=true;} : undefined);
  const missing = requested.filter(target => !roles.has(target.role));
  const renamed=targets.filter(t=>{
    const mod=roles.get(t.role);
    return mod && (moduleName(mod,t)!==mod.name ||
      t.role==='materials' && !isDeepStrictEqual(existingLabels(mod),columnLabels(mod)));
  }).map(t=>t.role);
  if (missing.some(t=>t.componentId===11)) fail('Cannot create a legacy text module.');
  // An interrupted run can leave our empty, named editors appended below
  // Attachments. Reuse those slots in reading order. Never move populated
  // editors, custom names or a blank module with no local replacement.
  const attachmentIndex=draft.modules.indexOf(roles.get('attachments'));
  for (const spec of requested) {
    const mod=roles.get(spec.role);
    if (attachmentIndex>=0 && mod && optionalSections.includes(spec.role) &&
        draft.modules.indexOf(mod)>attachmentIndex && moduleName(mod,spec)===spec.name &&
        Number(mod.componentId)===spec.componentId && !mod.editorHtml?.trim()) inserted.add(spec.role);
  }
  // Whole-page updates replace the managed editors. Old named text slots
  // stay bound to their relay IDs but receive no duplicate body content.
  const unused=optionalSections.filter(s=>roles.has(s) && !hasContent(bundle,s));
  checkSize(draft.base_data, draft.modules, roles, missing);
  if (options.previewOnly) {
    // End the read-only path before the first add, image upload or save.
    // Report just the planned changes, without copying any draft text.
    const html=editorContent(true);
    const changed=editorRoles(roles).filter(role=>
      !isDeepStrictEqual(inspectEditor(roles.get(role).editorHtml ?? '',client.baseUrl),inspectEditor(html[role],client.baseUrl)));
    if (roles.has('materials') && !isDeepStrictEqual(roles.get('materials').defineRows,rows)) changed.push('materials');
    const names=new Set((roles.get('attachments')?.uploadedFiles ?? []).map(f=>f.fileName));
    const planned=attachments.filter(file=>{
      if (!options.allowDuplicateAttachmentNames && names.has(file.fileName)) return false;
      names.add(file.fileName);
      return true;
    });
    const metadata=['title','keywords'].filter(k=>k in overrides && draft.base_data[k]!==overrides[k]);
    const clear=changed.filter(s=>s==='materials' ? rows.length===0 : !html[s].trim());
    return client.assertSafeResult({
      previewOnly:true, saved:false, verified:false, expId,tabName:draft.tabName,
      add:missing.map(m=>m.role),changed,clear,metadata,renamed,existingTextSections,
      imagesToUpload:uploads.length,attachmentsToUpload:planned.length,attachmentsSkipped:attachments.length-planned.length,
    });
  }
  if (reviewing && checkedImages && (missing.length || uploads.length)) await recheckReview();
  for (const [i, target] of missing.entries()) {
    state.writing = true;
    await client.addModule({ expId, name: target.name, componentId: target.componentId,
      componentType: target.role === 'materials' ? 2 : '', position: draft.modules.length + i + 1 });
  }
  if (missing.length) {
    const updated = await read();
    if (associationFields.some(key => !isDeepStrictEqual(draft.base_data[key], updated.base_data[key]))) {
      fail('Record associations changed while preparing modules. Re-read the draft.');
    }
    const newRoles = identifyModules(updated.modules);
    if (guardNew) requireVacantPage(newRoles);
    for (const [role, original] of roles) {
      if (!isDeepStrictEqual(original,newRoles.get(role))) fail('Existing module changed while adding draft modules.');
    }
    if (newRoles.size!==roles.size+missing.length || missing.some(t=>!newRoles.has(t.role))) fail('Draft modules were not mounted. Re-read the draft before retrying.');
    for (const target of missing) if (optionalSections.includes(target.role)) inserted.add(target.role);
    draft = updated;
    roles = newRoles;
    checkSize(draft.base_data, draft.modules, roles, []);
  }
  if (roles.size !== requested.length + unused.length || requested.some(t=>!roles.has(t.role))) fail('Draft modules were not mounted. Re-read the draft before retrying.');
  const preflightEditors = guardNew && authSession && await reloadEditors(client, roles, proof);
  if (preflightEditors) requireVacantPage(roles, preflightEditors);
  for (const upload of uploads) {
    state.writing = true;
    const { url } = await client.uploadEditorImage(upload);
    media.urls.set(upload.key, url);
  }
  const html = editorContent();
  for (const role of optionalSections) if (!roles.has(role)) delete html[role];
  const payload = makePayload(draft.base_data, draft.modules, roles, html, []);
  const originalFiles = roles.get('attachments').uploadedFiles;
  const boundNames = new Set(originalFiles.map(file => file.fileName));
  const attachmentsSkipped = [];
  const toUpload = attachments.filter(file => {
    if (!options.allowDuplicateAttachmentNames && boundNames.has(file.fileName)) {
      attachmentsSkipped.push(file.fileName);
      return false;
    }
    boundNames.add(file.fileName);
    return true;
  });
  const beforeEditors = preflightEditors || (authSession && await reloadEditors(client, roles, proof));
  if (attachmentsSkipped.length) emitLog(options.onLog, 'warn', 'publish.skipped', {count:attachmentsSkipped.length});
  async function verify(readDraft, files, reloaded) {
    const started = Date.now();
    let verified = false;
    try {
      const result = await verifyDraft(client, readDraft, draft, payload, html, rows, files, reloaded);
      verified = true;
      return result;
    } finally {
      emitLog(options.onLog, verified ? 'info' : 'error', 'publish.readback', {verified,durationMs:Date.now()-started});
    }
  }
  const details = {expId,tabName:draft.tabName, modulesAdded:missing.length, imagesUploaded:uploads.length,
    sections:editorRoles(roles), replacedTextSections:existingTextSections, attachmentsUploaded:0, attachmentsSkipped};
  // An identical save can still create an audit entry. Use exact HTML here,
  // since the more permissive display comparison ignores some formatting.
  if (options.skipUnchanged && !state.writing && !toUpload.length && !renamed.length &&
      isDeepStrictEqual(payload.base_data,draft.base_data) &&
      isDeepStrictEqual(roles.get('materials').defineRows,rows) &&
      details.sections.every(role=>roles.get(role).editorHtml===html[role])) {
    const independent = beforeEditors ?? await reloadEditors(client,roles);
    const fresh = await readComplete();
    const latest = identifyModules(fresh.modules);
    if (!evidence.has(draft) || details.sections.some(role=>independent[role]!==html[role] ||
        latest.get(role)?.editorHtml!==html[role])) {
      fail('Editor view and reload disagree. Check the record before retrying.');
    }
    const readback = await verify(()=>fresh,originalFiles,independent);
    return client.assertSafeResult({...details, unchanged:true, saved:false, verified:true,
      receiptConfirmed:false, receiptRecovered:false, readback});
  }
  async function reconcile(first) {
    if (!beforeEditors) fail('Original draft contents are unavailable for comparison.');
    const current = await read();
    const actualRoles = identifyModules(current.modules);
    const reloaded = await reloadEditors(client, actualRoles, proof);
    // Compare both the view and the independent editor reload. Any discrepancy
    // makes a retry unsafe, including concurrent changes outside the edited fields.
    const snapshot = (d,expected=false) => d.modules.map(({editorHtml, defineRows, defineHeaders, ...identity},i) =>
      expected ? {...identity,name:payload.module_data[i].info.name} : identity);
    const sameOriginal=isDeepStrictEqual(snapshot(current),snapshot(draft));
    const sameSent=isDeepStrictEqual(snapshot(current),snapshot(draft,true));
    if (!evidence.has(current) || !evidence.has(draft) ||
        !sameOriginal && !sameSent || current.tabName !== draft.tabName ||
        !Object.hasOwn(current.base_data, 'title') || !Object.hasOwn(current.base_data, 'keywords') ||
        originalFiles.some(f => !f.fileId || !f.fileName)) fail('Incomplete or changed draft after login.');
    for (const role of editorRoles(roles)) {
      if (actualRoles.get(role).editorHtml !== reloaded[role]) fail('Editor view and reload disagree.');
    }
    const comparable = { ...current, base_data: comparisonBase(current.base_data) };
    if (first && (!isDeepStrictEqual(first.editors, reloaded) ||
        !isDeepStrictEqual({...first.page, base_data: comparisonBase(first.page.base_data)}, comparable) ||
        !isDeepStrictEqual(comparisonEvidence(evidence.get(first.page)), comparisonEvidence(evidence.get(current))))) return 'partial';
    const hiddenMatch = hiddenControlsMatch(evidence.get(draft), evidence.get(current));
    emitLog(options.onLog, hiddenMatch ? 'info' : 'warn', 'eln.reconcile', {hiddenControlsMatch:hiddenMatch});
    if (sameSent && isDeepStrictEqual(comparable.base_data, comparisonBase(payload.base_data)) && isDeepStrictEqual(reloaded, html) && hiddenMatch) {
      try {
        await verify(() => current, originalFiles, reloaded);
        return 'saved';
      } catch (error) { if (!(error instanceof PublicationError)) throw error; }
    }
    if (isDeepStrictEqual({ ...draft, base_data: comparisonBase(draft.base_data) }, comparable) && isDeepStrictEqual(beforeEditors, reloaded) &&
        isDeepStrictEqual(comparisonEvidence(evidence.get(current)), comparisonEvidence(evidence.get(draft)))) return 'unchanged';
    fail('Draft changed partially or concurrently after login. Inspect the page before retrying.');
  }
  let receiptConfirmed = true, receiptRecovered = false, receiptHttpStatus;
  if (reviewing && !state.writing && (checkedImages || beforeEditors && Object.keys(beforeEditors).length))
    await recheckReview(beforeEditors);
  try {
    state.writing = true;
    // The protocol normally retries an expired save if its reconciliation
    // finds the original unchanged. An opt-in new page never authorizes that
    // retry, including pages outside the plain-text recovery subset.
    const afterExpiry = () => guardNew ? 'partial' : reconcile();
    const receipt = checkDraftAcknowledgement(await client.saveExperimentDraft(payload, {reconcile: afterExpiry}), expId);
    // The single-session client cannot manufacture the login renewal marker.
    receiptRecovered = !proof && Boolean(receipt?.recovered);
    receiptConfirmed = !receiptRecovered;
  } catch (error) {
    if (!(error instanceof DraftSaveUnconfirmedError)) throw error;
    if (options.verify === false) fail(error.message);
    receiptConfirmed = false;
    receiptHttpStatus=error.httpStatus;
  }
  const summary = { ...details, saved: receiptConfirmed || receiptRecovered ? true : null, receiptConfirmed, receiptRecovered,
    ...(receiptHttpStatus ? {receiptHttpStatus} : {}), verified: false };
  const logReceipt = () => emitLog(options.onLog, summary.saved ? 'info' : 'warn', 'publish.receipt',
    {receiptConfirmed,receiptRecovered:summary.receiptRecovered,httpStatus:receiptHttpStatus});
  const proveLoss = !receiptConfirmed && !receiptRecovered && proof?.lost(receiptHttpStatus);
  if (!proveLoss) logReceipt();
  let readback;
  if (!receiptConfirmed || toUpload.length) {
    let first;
    try {
      if (proveLoss && evidence.has(initial) && evidence.has(draft) &&
          initial.tabName === draft.tabName && isDeepStrictEqual(comparisonBase(initial.base_data),comparisonBase(draft.base_data)) &&
          hiddenControlsMatch(evidence.get(initial),evidence.get(draft)) && !originalFiles.length &&
          !roles.get('materials').defineRows.length && Object.values(beforeEditors).every(value => value === '')) {
        const page = await readComplete();
        const editors = await reloadEditors(client, identifyModules(page.modules), proof);
        readback = await verify(() => page, originalFiles, editors);
        first = {page, editors};
      } else readback = await verify(readComplete, originalFiles);
    }
    catch (error) {
      if (proveLoss) logReceipt();
      if (!receiptConfirmed) fail('Draft save unconfirmed. Check the record before retrying.');
      if (error instanceof PublicationError) throw error;
      fail('Draft save was accepted but readback could not be verified.');
    }
    // A regular visual comparison alone cannot establish a new successful
    // write. Require a second stable view and exact, independently reloaded
    // HTML. Neither a mismatch nor an unavailable second read triggers a save.
    if (first && proof.lost(receiptHttpStatus)) {
      try {
        if (await reconcile(first) === 'saved' && proof.lost(receiptHttpStatus)) {
          Object.assign(summary, {saved: true, receiptRecovered: true, readbackRecovered: true});
        }
      } catch { /* The first read remains verified, but the receipt is uncertain. */ }
    }
    if (proveLoss) logReceipt();
  }
  if (!readback && options.verify === false && !toUpload.length) return client.assertSafeResult(summary);
  const added = [];
  const boundFileIds = new Set(originalFiles.map(file => file.fileId));
  for (const attachment of toUpload) {
    const file = await uploadAttachment(client, roles.get('attachments').relayId, attachment, {boundFileIds,onLog:options.onLog});
    added.push(file);
    boundFileIds.add(file.fileId);
  }
  async function readWithAttachments() {
    let latest = await readComplete();
    for (let retry = 0; retry < 2; retry++) {
      const files = identifyModules(latest.modules).get('attachments')?.uploadedFiles;
      if (!files || added.every(item => files.some(file => file.fileId === item.fileId))) break;
      emitLog(options.onLog, 'warn', 'publish.retry', {count:retry+1});
      await new Promise(resolve => setTimeout(resolve, 200));
      latest = await readComplete();
    }
    return latest;
  }
  if (!readback || added.length) {
    try {
      readback = await verify(added.length ? readWithAttachments : readComplete, [...originalFiles, ...added]);
    } catch (error) {
      if (error instanceof PublicationError) throw error;
      fail('Draft save was accepted but readback could not be verified.');
    }
  }
  return client.assertSafeResult({ ...summary, attachmentsUploaded: added.length, verified: true, readback });
}

async function cliOptions(args) {
  const strings = ['docx', 'bundle', 'exp-id', 'base-url', 'cookie-file', 'cookie', 'out-dir', 'title', 'keywords',
    'company-id', 'repair-materials-relay', 'exp-num', 'book-id', 'auth-base', 'original-docx', 'credential-store'];
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      ...Object.fromEntries(strings.map(name => [name, { type: 'string' }])), verify: { type: 'boolean' },
      'reuse-existing-images': { type: 'boolean' }, 'skip-unchanged': { type: 'boolean' },
      'compact-sections': { type: 'boolean' },
      'preview-only': { type: 'boolean' }, 'keep-target-metadata': { type: 'boolean' },
      'create-new-page':{type:'boolean'}, 'attach-docx':{type:'boolean'}, 'attachment':{type:'string', multiple:true},
      'mfa-stdin':{type:'boolean'},
    } }));
  } catch { fail('Invalid publisher arguments.'); }
  if ([values.cookie, values['cookie-file'], values['credential-store']].filter(v => v !== undefined).length > 1) fail('Specify only one local connection source.');
  const options = {
    docxPath: values.docx, bundlePath: values.bundle, expId: values['exp-id'], baseUrl: values['base-url'],
    cookieFilePath: values['cookie-file'], cookieHeader: values.cookie, outDir: values['out-dir'],
    title: values.title, keywords: values.keywords, companyId: values['company-id'], verify: values.verify ?? true,
    repairMaterialsRelayId: values['repair-materials-relay'], reuseExistingImages: values['reuse-existing-images'],
    compactSections:values['compact-sections'], skipUnchanged:values['skip-unchanged'],
    previewOnly:values['preview-only'], keepTargetMetadata:values['keep-target-metadata'],
    expNum:values['exp-num'], bookId:values['book-id'], createNewPage:values['create-new-page'], attachDocx:values['attach-docx'],
    extraAttachmentPaths:values.attachment, originalDocxPath:values['original-docx'], authBase:values['auth-base'],
  };
  if (values['credential-store']) {
    const {createCredentialStore} = await import('./credential-store.mjs');
    const store = createCredentialStore({filePath:values['credential-store']});
    const saved = await store.load();
    if (!saved) fail('No credentials found in the specified local store.');
    options.credentials = saved;
    options.onMfaKey = mfaKey => store.save({...saved, mfaKey});
    if (values['mfa-stdin'] || process.stdin.isTTY) options.onMfaChallenge = async () => {
      process.stderr.write('请输入邮件中的四位验证码并按回车。\n');
      const quiet = new Writable({write(_chunk, _enc, done) { done(); }});
      const reader = createInterface({input:process.stdin, output:quiet, terminal:Boolean(process.stdin.isTTY)});
      try {
        for await (const line of reader) return line.trim();
        fail('未收到邮箱验证码。');
      } finally { reader.close(); }
    };
  }
  return options;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const summary = await publishDocxHeadless(await cliOptions(process.argv.slice(2)));
    process.stdout.write(JSON.stringify(summary) + '\n');
  } catch (error) {
    process.stderr.write((error instanceof PublicationError ? error.message :
      'Headless publication failed. Check local settings and re-read the draft before retrying.') + '\n');
    process.exitCode = 1;
  }
}
