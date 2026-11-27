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
import { associationFields, extractReloadEditorHtml, htmlElements, htmlText, parseHtml } from './ineln-view.mjs';
import { emitLog } from './runtime-logger.mjs';

const targets = [
  { role: 'materials', componentId: 13, type: 'define_data', name: 'Materials & Instruments' },
  { role: 'procedure', componentId: 2, type: 'editor_data', name: 'Experimental Procedure' },
  { role: 'results', componentId: 3, type: 'editor_data', name: 'Results & Discussion' },
  { role: 'attachments', componentId: 7, type: 'upload_file_data', name: 'Upload File' },
];
const headers = ['Name', 'Batch No.', 'Specifications', 'Item / model', 'Manufacturer.', 'Remarks'];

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
        typeof bundle.procedureHtml !== 'string' || typeof bundle.resultsHtml !== 'string') throw new Error();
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
  const procedure = inspectImages(bundle.procedureHtml, manifest, inlineSources, referenced);
  const results = inspectImages(bundle.resultsHtml, manifest, inlineSources, referenced);
  if (manifest.size !== referenced.size) fail('The bundle contains media outside its editor content.');
  const urls = new Map();
  for (const key of manifest.keys()) {
    if (Object.hasOwn(overrides, key)) urls.set(key, safeImageUrl(overrides[key]));
  }
  return { procedure, results, urls, manifest };
}

async function readPendingImages(media, directory) {
  const pending = new Set([...media.procedure, ...media.results]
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

async function reuseEditorImages(media, roles, uploads, client) {
  const byKey = new Map(uploads.map(upload => [upload.key, upload]));
  const checked = new Map();
  for (const role of ['procedure', 'results']) {
    const existing = htmlElements(parseHtml(roles.get(role)?.editorHtml ?? ''), node => node.tag === 'img');
    if (existing.length !== media[role].length) continue;
    for (const [i, image] of existing.entries()) {
      const src = image.attrs.src;
      const local = media[role][i];
      const upload = byKey.get(local.src);
      if (!upload || !src || Object.hasOwn(image.attrs, 'srcset')) continue;
      const cacheKey = JSON.stringify([local.src, src]);
      if (!checked.has(cacheKey)) checked.set(cacheKey, await client.imageMatches(src, upload.bytes));
      if (checked.get(cacheKey)) local.reuseUrl = src;
    }
  }
  const needed = new Set([...media.procedure, ...media.results].filter(image => !image.reuseUrl).map(image => image.src));
  return uploads.filter(upload => needed.has(upload.key));
}

function identifyModules(modules) {
  const roles = new Map();
  const editors = [];
  const seen = new Set();
  for (const mod of modules) {
    const relay = String(mod.relayId);
    if (!/^[1-9]\d*$/.test(relay) || !Number.isSafeInteger(Number(relay)) || seen.has(relay)) fail('Invalid or duplicate module relay ID.');
    seen.add(relay);
    const id = Number(mod.componentId);
    let role;
    if (mod.dataType === 'define_data') role = 'materials';
    else if (mod.dataType === 'upload_file_data' && (!id || id === 7)) role = 'attachments';
    else if (mod.dataType === 'editor_data') {
      const named = /results?|discussion|结果|讨论/i.test(mod.name) ? 'results'
        : /procedure|实验操作|实验步骤|实验过程|实验方法/i.test(mod.name) ? 'procedure' : null;
      role = id === 2 ? 'procedure' : id === 3 ? 'results' : named;
      if (role && named && named !== role) fail('Conflicting editor role and component ID.');
      if (!role) { editors.push(mod); continue; }
    } else fail('Unrecognized module in whole-record save. Existing modules must be preserved.');
    if (roles.has(role)) fail('Ambiguous target modules. Check the draft layout.');
    roles.set(role, mod);
  }
  const open = ['procedure', 'results'].filter(role => !roles.has(role));
  if (editors.length > open.length) fail('Extra editor cannot be safely mapped into this draft.');
  editors.forEach((mod, i) => roles.set(open[i], mod));
  return roles;
}

export function materialFields(rows) {
  const config = JSON.stringify({ column_config: [
    ...headers.map((_, i) => ({ name: 'define_field' + (i + 1), show: true, width: '15.5%' })),
    { name: 'define_upload', show: false, width: '0%' },
    { name: 'define_add', show: true, width: '7%' },
  ] });
  const data = {
    field_key: { upload_file: '文件', ...Object.fromEntries(headers.map((label, i) => ['field' + (i + 1), label])) },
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
    name: mod.name || (target.role === 'attachments' ? '上传文件' : target.name), real_id: String(mod.relayId),
    exp_module_relay_id: Number(mod.relayId), class: position,
  };
  if (!Number.isSafeInteger(info.component_id) ||
      (target.role === 'materials' && !Number.isSafeInteger(info.component_type))) fail('Invalid module component number.');
  let data;
  if (target.role === 'materials') {
    const materials = materialFields(rows);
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

async function reloadEditors(client, roles) {
  const html = {};
  for (const role of ['procedure', 'results']) {
    const reply = await client.reloadModule(roles.get(role).relayId, 0);
    if (typeof reply.html !== 'string') fail('Incomplete editor readback.');
    html[role] = extractReloadEditorHtml(reply.html);
  }
  return html;
}

// Normalization supplies empty defaults for previews. A missing field must
// never count as evidence that the server still has the original empty value.
function readbackEvidence(response, parsed) {
  const sources = [response, response?.data].filter(isObject);
  const html = sources.find(v => typeof v.contentHtml === 'string')?.contentHtml;
  if (html !== undefined) {
    const nodes = htmlElements(parseHtml(html));
    const hasClass = (n,key) => (n.attrs.class || '').split(/\s+/).includes(key);
    if (!completeBaseControls(nodes)) return false;
    const lines = nodes.filter(n => hasClass(n,'modul_line'));
    const complete = lines.length === 4 && lines.every((line, i) => {
      const children = htmlElements(line), mod = parsed.modules[i];
      if (!mod || !children.some(n => n.attrs['data-type'] === mod.dataType)) return false;
      if (mod.dataType === 'editor_data') return children.some(n => n.tag === 'script' && hasClass(n,'tinymce_textarea'));
      if (mod.dataType === 'define_data') return mod.defineHeaders.length >= 6 && mod.defineRows.every(r => r.length === 6);
      return mod.dataType === 'upload_file_data';
    });
    return complete && html;
  }
  const wire = sources.find(v => isObject(v.base_data)) ??
    sources.filter(v => typeof v.tempData === 'string').map(v => decodeTempData(v.tempData))[0];
  if (!wire || !['title','keywords'].every(k => typeof wire.base_data[k] === 'string')) return false;
  const modules = Object.values(wire.module_data).flat(1);
  const complete = modules.length === 4 && modules.every((m,i) => {
    const type = parsed.modules[i]?.dataType;
    const data = m[type] ?? m.data;
    if (type === 'editor_data') return [m.editorHtml,data?.html,data].some(v => typeof v === 'string');
    if (type === 'upload_file_data') return [m.uploadedFiles,data?.file_data,data?.files,data].some(Array.isArray);
    return type === 'define_data' && parsed.modules[i].defineHeaders.length >= 6 &&
      [m.defineRows,data?.rows,data?.field_value,data].some(Array.isArray);
  });
  return complete && {base_data:wire.base_data, module_data:wire.module_data};
}

async function verifyDraft(client, read, before, payload, expectedHtml, rows, expectedFiles, reloaded) {
  const after = await read();
  const actualRoles = identifyModules(after.modules);
  const expectedRoles = identifyModules(before.modules);
  const ids = list => list.map(mod => String(mod.relayId));
  if (!isDeepStrictEqual(ids(before.modules), ids(after.modules)) ||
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
  const fields = materials.defineHeaders.filter(name => !/^(?:上传文件|文件|附件|upload[_\s-]?files?|files?|attachments?)$/i.test(name));
  if (!isDeepStrictEqual(fields, headers)) fail('Readback materials column headings differ.');
  if (!isDeepStrictEqual(materials.defineRows, rows)) fail('Readback materials rows or cell values differ.');
  const files = actualRoles.get('attachments').uploadedFiles;
  checkFiles(files, expectedFiles);
  const editors = {};
  const contents = reloaded ?? await reloadEditors(client, actualRoles);
  for (const role of ['procedure', 'results']) {
    const actual = inspectEditor(contents[role], client.baseUrl);
    if (!isDeepStrictEqual(inspectEditor(expectedHtml[role], client.baseUrl), actual)) fail('Readback editor text, table layout, typography, image URLs or links differ.');
    editors[role] = actual.metrics;
  }
  return {
    materialRows: rows.length, attachments: files.length, uploadedFiles: files, editors,
    tables: editors.procedure.tables + editors.results.tables, images: editors.procedure.images + editors.results.images,
  };
}

export async function publishDocxHeadless(options = {}) {
  const state = {writing:false};
  const started = Date.now();
  emitLog(options.onLog, 'info', 'publish.start');
  try {
    const report = await publish(options, state);
    emitLog(options.onLog, 'info', 'publish.done', {durationMs:Date.now()-started, verified:report.verified === true});
    return report;
  }
  catch (error) {
    if (error instanceof MfaRequiredError) {
      if (!state.writing) return error.challenge;
      emitLog(options.onLog, 'error', 'publish.failed', {durationMs:Date.now()-started});
      fail('写入过程中需要再次验证。请核对当前页和附件后继续。');
    }
    emitLog(options.onLog, 'error', 'publish.failed', {durationMs:Date.now()-started});
    throw error;
  }
}

async function publish(options, state) {
  const { bundle, directory } = await loadBundle(options);
  const media = prepareMedia(bundle, options.imageUrlMap ?? {});
  let uploads = await readPendingImages(media, directory);
  const attachments = await prepareAttachments(options);
  const rows = bundle.materialsRows.map(row => headers.map((_, i) => row[i] ?? ''));
  const overrides = {};
  for (const key of ['title', 'keywords']) {
    const value = options[key] ?? bundle.metadata?.[key];
    if (value != null && typeof value !== 'string') fail('Draft title and keywords must be strings.');
    if (options[key] != null || value) overrides[key] = value;
  }
  function editorContent(preflight = false) {
    return {
      procedure: replaceSources(bundle.procedureHtml, media.procedure, media.urls, preflight),
      results: replaceSources(bundle.resultsHtml, media.results, media.urls, preflight),
    };
  }
  function makePayload(baseData, modules, roles, html, pendingModules) {
    const base = { ...baseData, title: overrides.title ?? baseData.title ?? '', keywords: overrides.keywords ?? baseData.keywords ?? '' };
    if (!Object.hasOwn(base, 'company_id') && options.companyId != null) base.company_id = String(options.companyId);
    const ordered = modules.map(mod => [mod, targets.find(target => roles.get(target.role) === mod)]);
    for (const target of pendingModules) {
      ordered.push([{ relayId: ordered.length + 1 }, target]);
    }
    return { base_data: base, module_data: ordered.map(([mod, target], i) => makeModule(mod, target, i + 1, rows, html)) };
  }
  function checkSize(baseData, modules, roles, pendingModules) {
    const references = [...media.procedure, ...media.results].filter(ref => ref.local && !ref.reuseUrl && !media.urls.has(ref.src));
    // An ampersand can become five UTF-8 bytes in an HTML attribute. Reserve
    // the complete bound per occurrence, including repeated uses in both editors.
    const unknownBytes = references.length * 5 * MAX_UPLOADED_IMAGE_URL_BYTES + pendingModules.length * 1024;
    preflightTempData(makePayload(baseData, modules, roles, editorContent(true), pendingModules), unknownBytes);
  }
  // New records and damaged material modules may require a write before any
  // view exists. Size-check the complete local content before those writes too.
  if (options.createNewPage === true || options.repairMaterialsRelayId !== undefined) {
    checkSize({experiment_id: options.expId ?? '', book_id: options.bookId ?? ''}, [], new Map(), targets);
  }
  const authSession = options.authSession ?? ((options.credentials || options.account || options.password) && createAuthSession(options));
  const client = options.client ?? createInElnClient({...options, authSession});
  if (options.repairMaterialsRelayId !== undefined && options.expId == null) fail('Repair requires an explicit record ID.');
  if (authSession) {
    const login = await authSession.login();
    if (login.mfaRequired) {
      if (!options.onMfaChallenge) throw new MfaRequiredError(login);
      const code = await options.onMfaChallenge(login);
      const next = await authSession.login({mfaCodeInfo:{code}});
      if (next.mfaRequired) throw new MfaRequiredError(next);
    }
  }
  if (options.createNewPage === true) state.writing = true;
  const expId = await resolveExperiment(client, options);
  const evidence = new WeakMap();
  async function read() {
    const reply = await client.viewExperiment(expId);
    const parsed = parseExperimentViewResponse(reply);
    if (parsed.editable !== true || String(parsed.base_data.experiment_id) !== expId) fail('Expected the specified editable draft.');
    if (options.createNewPage === true && (!parsed.tabName || String(parsed.base_data.book_id) !== String(options.bookId))) fail('Could not confirm the new page and its book.');
    for (const key of ['title', 'keywords']) {
      if (typeof (overrides[key] ?? parsed.base_data[key] ?? '') !== 'string') fail('Draft title and keywords must be strings.');
    }
    const snapshot = readbackEvidence(reply, parsed);
    if (snapshot) evidence.set(parsed, snapshot);
    return parsed;
  }
  async function readComplete() {
    const draft = await read();
    if (!evidence.has(draft)) fail('Incomplete draft readback. Check the record before retrying.');
    return draft;
  }
  const repairRelay = options.repairMaterialsRelayId;
  if (repairRelay !== undefined) {
    const relayId = recordId(repairRelay);
    if (!/^[1-9]\d*$/.test(relayId) || !Number.isSafeInteger(Number(relayId))) fail('Invalid materials relay ID.');
    const moduleData = makeModule({ relayId }, targets[0], 1, rows);
    state.writing = true;
    await client.saveSingleModule({ expId, moduleData });
  }
  let draft = await read();
  let roles = identifyModules(draft.modules);
  if (repairRelay !== undefined && String(roles.get('materials')?.relayId) !== String(repairRelay)) {
    fail('The repaired relay does not match the materials module in the draft.');
  }
  if (options.reuseExistingImages === true) uploads = await reuseEditorImages(media, roles, uploads, client);
  const missing = targets.filter(target => !roles.has(target.role));
  checkSize(draft.base_data, draft.modules, roles, missing);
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
    for (const [role, original] of roles) {
      if (String(newRoles.get(role)?.relayId) !== String(original.relayId) ||
          !isDeepStrictEqual(original.uploadedFiles, newRoles.get(role)?.uploadedFiles)) fail('Existing module changed while adding draft modules.');
    }
    draft = updated;
    roles = newRoles;
    checkSize(draft.base_data, draft.modules, roles, []);
  }
  if (roles.size !== targets.length) fail('Draft modules were not mounted. Re-read the draft before retrying.');
  for (const upload of uploads) {
    state.writing = true;
    const { url } = await client.uploadEditorImage(upload);
    media.urls.set(upload.key, url);
  }
  const html = editorContent();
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
  const beforeEditors = authSession && await reloadEditors(client, roles);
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
  async function reconcile() {
    if (!beforeEditors) fail('Original draft contents are unavailable for comparison.');
    const current = await read();
    const actualRoles = identifyModules(current.modules);
    const reloaded = await reloadEditors(client, actualRoles);
    // Compare both the view and the independent editor reload. Any discrepancy
    // makes a retry unsafe, including concurrent changes outside the edited fields.
    const snapshot = d => d.modules.map(({editorHtml, defineRows, defineHeaders, ...identity}) => identity);
    if (!evidence.has(current) || !evidence.has(draft) ||
        !isDeepStrictEqual(snapshot(current), snapshot(draft)) || current.tabName !== draft.tabName ||
        !Object.hasOwn(current.base_data, 'title') || !Object.hasOwn(current.base_data, 'keywords') ||
        originalFiles.some(f => !f.fileId || !f.fileName)) fail('Incomplete or changed draft after login.');
    for (const role of ['procedure', 'results']) {
      if (actualRoles.get(role).editorHtml !== reloaded[role]) fail('Editor view and reload disagree.');
    }
    const comparable = { ...current, base_data: comparisonBase(current.base_data) };
    const hiddenMatch = hiddenControlsMatch(evidence.get(draft), evidence.get(current));
    emitLog(options.onLog, hiddenMatch ? 'info' : 'warn', 'eln.reconcile', {hiddenControlsMatch:hiddenMatch});
    if (isDeepStrictEqual(comparable.base_data, comparisonBase(payload.base_data)) && isDeepStrictEqual(reloaded, html) && hiddenMatch) {
      try {
        await verify(() => current, originalFiles, reloaded);
        return 'saved';
      } catch (error) { if (!(error instanceof PublicationError)) throw error; }
    }
    if (isDeepStrictEqual({ ...draft, base_data: comparisonBase(draft.base_data) }, comparable) && isDeepStrictEqual(beforeEditors, reloaded) &&
        isDeepStrictEqual(comparisonEvidence(evidence.get(current)), comparisonEvidence(evidence.get(draft)))) return 'unchanged';
    fail('Draft changed partially or concurrently after login. Inspect the page before retrying.');
  }
  let receiptConfirmed = true, receiptRecovered = false;
  try {
    state.writing = true;
    const receipt = checkDraftAcknowledgement(await client.saveExperimentDraft(payload, {reconcile}), expId);
    receiptRecovered = Boolean(receipt?.recovered);
    receiptConfirmed = !receiptRecovered;
  } catch (error) {
    if (!(error instanceof DraftSaveUnconfirmedError)) throw error;
    if (options.verify === false) fail(error.message);
    receiptConfirmed = false;
  }
  emitLog(options.onLog, receiptConfirmed ? 'info' : 'warn', 'publish.receipt', {receiptConfirmed,receiptRecovered});
  const summary = { saved: receiptConfirmed || receiptRecovered ? true : null, receiptConfirmed, receiptRecovered,
    verified: false, expId, tabName:draft.tabName, modulesAdded: missing.length, imagesUploaded: uploads.length,
    attachmentsUploaded: 0, attachmentsSkipped };
  let readback;
  if (!receiptConfirmed || toUpload.length) {
    try { readback = await verify(readComplete, originalFiles); }
    catch (error) {
      if (!receiptConfirmed) fail('Draft save unconfirmed. Check the record before retrying.');
      if (error instanceof PublicationError) throw error;
      fail('Draft save was accepted but readback could not be verified.');
    }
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
      'reuse-existing-images': { type: 'boolean' },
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
