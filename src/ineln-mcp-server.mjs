import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { checkDraftAcknowledgement, createInElnClient, decodeTempData, isObject, receiptMatchesRecord, recordId } from './ineln-protocol.mjs';
import { renderTable } from './table-renderer.mjs';
import { materialFields, publishDocxHeadless, PublicationError } from './ineln-headless-publisher.mjs';
import { moduleTypeFromComponentId } from './ineln-view.mjs';
import { dailyBundle, optionalSections, sectionOfEditor, sections, isEditorType } from './record-sections.mjs';
import { listTargets } from './ineln-targets-attachments.mjs';
import { AuthError, createAuthSession, DEFAULT_AUTH_BASE, DEFAULT_ELN_BASE } from './ineln-auth.mjs';
import { createCredentialStore } from './credential-store.mjs';
import { appVersion } from './app-version.mjs';
import { recordTools, skillFile } from './record-tools.mjs';

class ToolError extends Error {}
function fail(message) { throw new ToolError(message); }
const has = (object, key) => Object.hasOwn(object, key);
const roles = {
  ...Object.fromEntries(optionalSections.map(role=>[role,[role]])),
  materials: ['materials', 'materials table', 'materials & instruments', 'materials and instruments', '实验材料', '材料', '实验材料表', '材料与仪器', '实验材料与仪器'],
  procedure: ['procedure', 'experimental procedure', '实验步骤', '实验操作', '实验过程', '实验方法'],
  results: ['results', 'experimental results', 'results & discussion', 'results and discussion', '实验结果', '结果', '结果与分析', '结果与讨论'],
};
const editable = new Set(['editor_data', 'define_data']);
const knownTypes = new Set([...editable, 'upload_file_data','abstract_data','lite_data','operation_data','discuss_data']);
const identityFields = ['exp_id', 'id', 'experiment_id', 'expId', 'experimentId'];
const supportedVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

function schema(properties, required) {
  return { type: 'object', properties, required, additionalProperties: false };
}

const idSchema = { anyOf: [{ type: 'string', minLength: 1 }, { type: 'integer' }] };
const string = { type: 'string' };
const boolean = { type: 'boolean' };
const organizerTools = [
  {name:'record_guide',description:'查看内置通用规则和整理技能。',inputSchema:schema({},[])},
  {name:'open_record',description:'载入本次纯文本或 Markdown，返回第一批编号。只在内存中暂存，打开新稿会替换上一稿。',
    inputSchema:schema({text:{type:'string',minLength:1,maxLength:262144}},['text'])},
  ...recordTools.map(({function:fn})=>({name:fn.name,description:fn.description+' 使用当前批次的 batchId。',
    inputSchema:schema({batchId:{type:'integer',minimum:1},...fn.parameters.properties},['batchId',...fn.parameters.required])})),
];
const connectionSchema = {
  base_url:string, eln_base:string, auth_base:string, cookie_file:string, credential_store_path:string, use_saved_credentials:boolean, mfa_code_info:{type:'object'},
  credentials:schema({account:string, password:string, mfaKey:string, mfaCodeInfo:{type:'object'}}, ['account','password']),
};
const targetSchema = {exp_id:idSchema, exp_num:string, create_new_page:boolean, book_id:idSchema};
const toolList = [
  {
    name: 'eln_render_table', description: 'Render a Markdown or JSON table locally.',
    inputSchema: schema({ input: { anyOf: [{ type: 'string' }, { type: 'object' }] } }, ['input']),
  },
  {
    name: 'eln_compile_docx', description: 'Compile a local DOCX and return artifact paths and media count.',
    inputSchema: schema({ input_path: { type: 'string' }, out_dir: { type: 'string' } }, ['input_path', 'out_dir']),
  },
  {
    name: 'eln_publish_docx_headless',
    description: 'Preview changes to an existing draft with preview_only, or publish a DOCX or bundle to a draft. New pages require explicit create_new_page and book_id.',
    inputSchema: {
      ...schema({
        ...connectionSchema, ...targetSchema, docx_path:string, bundle_path:string, bundle:{type:'object'}, bundle_dir:string,
        out_dir:string, title:string, keywords:string, verify:boolean, attach_docx:boolean, original_docx_path:string,
        extra_attachment_paths:{type:'array', items:string}, image_url_map:{type:'object', additionalProperties:string},
        company_id:idSchema, repair_materials_relay_id:idSchema, reuse_existing_images:boolean, compact_sections:boolean,
        preview_only:boolean, keep_target_metadata:boolean, skip_unchanged:boolean,
      }, []),
      allOf:[
        {oneOf:['docx_path','bundle_path','bundle'].map(k => ({required:[k]}))},
        {oneOf:[{required:['exp_id']}, {required:['exp_num']}, {required:['book_id','create_new_page'], properties:{create_new_page:{const:true}}}]},
      ],
    },
  },
  {
    name:'eln_list_targets', description:'Read notebook templates and candidate experiments for the current account or one book.',
    annotations:{readOnlyHint:true}, inputSchema:schema({...connectionSchema, book_id:idSchema, page:{type:'integer',minimum:1}, limit:{type:'integer',minimum:1}}, []),
  },
  {
    name: 'eln_save_draft', description: 'Read the specified record and save only its draft. Supply a wire payload or a local bundle.',
    inputSchema: {
      ...schema({
        exp_id: idSchema, payload: { type: 'object' }, bundle_path: { type: 'string' },
        template: { type: 'object', description: 'Locally verified base_data/module_data template for the same record.' },
        module_map: { type: 'object', description: 'Map materials, abstract, procedure and results to module IDs, dictionary keys, or {index:N}. Purpose and design share the native abstract.' },
        image_url_map: { type: 'object', additionalProperties: { type: 'string' },
          description: 'Map local media paths to already verified, browser-accessible image URLs.' },
      }, ['exp_id']),
      oneOf: [{ required: ['payload'] }, { required: ['bundle_path'] }],
    },
  },
];

function wire(value) {
  return isObject(value) && isObject(value.base_data) &&
    (Array.isArray(value.module_data) || isObject(value.module_data));
}

function readDraft(response) {
  const candidates = [];
  for (const container of [response, response?.data]) {
    if (wire(container)) candidates.push(container);
    if (typeof container?.tempData === 'string') {
      let decoded;
      try { decoded = decodeTempData(container.tempData); } catch { fail('Unrecognized view tempData.'); }
      if (wire(decoded)) candidates.push(decoded);
    }
  }
  if (candidates.length !== 1) fail('Unrecognized or ambiguous view schema. Verify the wire layout locally.');
  for (const source of [response, response?.data, candidates[0], candidates[0].base_data]) {
    if (['edit','editable'].some(key => [false,0,'0','false'].includes(source?.[key]))) {
      fail('The record is read-only. Draft save was refused.');
    }
  }
  return { base_data: candidates[0].base_data, module_data: candidates[0].module_data };
}

function checkId(draft, expected) {
  if (!wire(draft)) fail('Expected a base_data/module_data wire object.');
  const ids = identityFields.filter(key => has(draft.base_data, key));
  if (!ids.length || ids.some(key => recordId(draft.base_data[key]) !== expected)) {
    fail('Record identity is missing, ambiguous, or different from exp_id.');
  }
}

function mergeObject(old, patch, key = '') {
  if (isObject(old) && isObject(patch)) {
    return { ...old, ...Object.fromEntries(Object.entries(patch).map(([k, v]) =>
      [k, has(old, k) ? mergeObject(old[k], v, k) : v])) };
  }
  if (Array.isArray(old) && ['links', 'attachments', 'files'].includes(key)) {
    if (!Array.isArray(patch)) fail('An attachment reference list cannot be replaced by a different type.');
    return [...old, ...patch.filter(item => !old.some(original => isDeepStrictEqual(original, item)))];
  }
  return patch;
}

function fillMissingFields(current, defaults) {
  if (!isObject(current) || !isObject(defaults)) return structuredClone(current);
  return { ...structuredClone(defaults), ...Object.fromEntries(Object.entries(current).map(([key, value]) =>
    [key, has(defaults, key) ? fillMissingFields(value, defaults[key]) : structuredClone(value)])) };
}

function describe(module, key, index) {
  const info = isObject(module?.info) ? module.info : {};
  const names = isObject(module) ? [module.name, module.module_name, module.moduleName, module.title, module.role, info.name] : [];
  const types = isObject(module) ? [module.type, module.module_type, module.moduleType].filter(v => typeof v === 'string') : [];
  if (knownTypes.has(key)) types.push(key);
  if (new Set(types).size > 1) fail('Conflicting module type descriptors.');
  const ids = isObject(module) ? [module.id, module.module_id, module.moduleId, info.real_id, info.exp_module_relay_id].filter(v =>
    typeof v === 'string' || Number.isSafeInteger(v)).map(String) : [];
  const type = types[0] ?? moduleTypeFromComponentId(info.component_id);
  return { module, key, index, type: isEditorType(type) ? 'editor_data' : type, ids, names: names.filter(v => typeof v === 'string') };
}

function descriptors(collection) {
  return Array.isArray(collection)
    ? collection.map((mod, index) => describe(mod, null, index))
    : Object.entries(collection).map(([key, mod]) => describe(mod, key, null));
}

function onlyOne(list) {
  if (list.length !== 1) fail('Module mapping is missing or ambiguous. Supply a verified template or module_map.');
  return list[0];
}

function mergeModule(current, incoming, template) {
  if (current.type !== incoming.type) fail('Module types do not match.');
  if (isObject(current.module) && isObject(incoming.module) &&
      ['id', 'module_id', 'moduleId'].some(key => has(current.module, key) && has(incoming.module, key)
        && String(current.module[key]) !== String(incoming.module[key]))) fail('Module identities do not match.');
  if (current.ids.length && incoming.ids.length && !current.ids.some(v => incoming.ids.includes(v))) {
    fail('Module identities do not match.');
  }
  if (template) return editable.has(current.type) ? fillMissingFields(current.module, incoming.module) : current.module;
  if (!editable.has(current.type)) {
    if (!isDeepStrictEqual(current.module, mergeObject(current.module, incoming.module))) {
      fail('An existing attachment or unknown module would change.');
    }
    return current.module;
  }
  return mergeObject(current.module, incoming.module);
}

function mergeModules(original, incoming, template) {
  if (isDeepStrictEqual(original, incoming)) return structuredClone(original);
  if (Array.isArray(original) !== Array.isArray(incoming)) {
    fail('Template and current module containers have different layouts.');
  }
  const existing = descriptors(original);
  if (!existing.length) return structuredClone(incoming);
  const result = structuredClone(original);
  const changed = new Set();
  for (const patch of descriptors(incoming)) {
    let matches;
    if (patch.key !== null) matches = existing.filter(item => item.key === patch.key);
    else if (patch.ids.length) matches = existing.filter(item => item.ids.some(id => patch.ids.includes(id)));
    else {
      matches = existing.filter(item => patch.type && item.type === patch.type);
      if (patch.names.length) matches = matches.filter(item => item.names.some(n => patch.names.includes(n)));
      if (!patch.type && !patch.names.length) {
        matches = existing.filter(item => isDeepStrictEqual(item.module, patch.module));
        if (!matches.length) fail('An unidentifiable module cannot be merged.');
      }
    }
    if (!matches.length) {
      if (patch.key === null) result.push(structuredClone(patch.module));
      else Object.defineProperty(result, patch.key, { enumerable: true, configurable: true, writable: true, value: structuredClone(patch.module) });
      continue;
    }
    const match = onlyOne(matches);
    const slot = match.key ?? match.index;
    if (changed.has(slot)) fail('Multiple incoming modules target the same slot.');
    changed.add(slot);
    result[slot] = mergeModule(match, patch, template);
  }
  return result;
}

function mergeWire(current, incoming, expId, template = false) {
  checkId(incoming, expId);
  if (Object.keys(incoming).some(key => !['base_data', 'module_data'].includes(key))) {
    fail('Wire payload must contain only base_data and module_data.');
  }
  for (const key of ['revision', 'version', 'revision_id', 'revisionId', 'etag', 'updatedAt', 'updated_at']) {
    if (has(current.base_data, key) && has(incoming.base_data, key)
        && !isDeepStrictEqual(current.base_data[key], incoming.base_data[key])) {
      fail('The supplied revision is stale. Re-read the record and regenerate the payload.');
    }
  }
  return {
    base_data: template ? { ...incoming.base_data, ...current.base_data } : mergeObject(current.base_data, incoming.base_data),
    module_data: mergeModules(current.module_data, incoming.module_data, template),
  };
}

function selectRole(modules, role, selector, optional=false) {
  const expected = role === 'materials' ? 'define_data' : 'editor_data';
  const choices = modules.filter(entry => entry.type === expected && (role!=='materials' ||
    !entry.module.info?.component_type || String(entry.module.info.component_type)==='2'));
  if (isObject(selector) && Number.isInteger(selector.index) && selector.index >= 0) {
    return onlyOne(choices.filter(item => item.index === selector.index));
  }
  if (typeof selector === 'string' || Number.isSafeInteger(selector)) {
    return onlyOne(choices.filter(item => item.key === String(selector) || item.ids.includes(String(selector))));
  }
  if (selector !== undefined) fail('Invalid module selector.');
  const matches=choices.filter(item => [item.key, ...item.names].some(name =>
    typeof name === 'string' && (roles[role].includes(name.trim().replace(/\s+/g, ' ').toLowerCase()) ||
      sectionOfEditor(name)===role)));
  return optional && matches.length===0 ? null : onlyOne(matches);
}

function verifiedUrl(value) {
  if (typeof value !== 'string' || /[\s\x00-\x1f<>"'\\]/.test(value) ||
      (!/^https?:\/\//i.test(value) && !/^\/(?!\/)/.test(value))) {
    fail('An image requires a verified HTTP(S) URL or site-root path.');
  }
  let url;
  try { url = new URL(value, 'https://ineln.invalid'); } catch { fail('Invalid image URL.'); }
  if (url.username || url.password) fail('Embedded image credentials are unsupported.');
  return value.replaceAll('&', '&amp;');
}

function replaceImages(html, imageMap, manifest, referenced) {
  return html.replace(/<img\b[^<>]*>/gi, tag => {
    const sources = [...tag.matchAll(/\s+src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi)];
    if (sources.length !== 1 || /\s+srcset\s*=/i.test(tag)) fail('Unsupported image markup in draft.');
    const match = sources[0];
    const src = match[1] ?? match[2] ?? match[3];
    if (!manifest && (/^https?:\/\//i.test(src) || /^\/(?!\/)/.test(src))) {
      verifiedUrl(src);
      return tag;
    }
    if ((manifest && !manifest.has(src)) || !has(imageMap, src)) {
      fail('A local image requires an explicitly verified image_url_map entry.');
    }
    const replacement = ' src="' + verifiedUrl(imageMap[src]) + '"';
    referenced?.add(src);
    return tag.slice(0, match.index) + replacement + tag.slice(match.index + match[0].length);
  });
}

function wireImages(current, draft, imageMap) {
  const prior = descriptors(current.module_data);
  for (const entry of descriptors(draft.module_data)) {
    const data = entry.module?.data;
    if (entry.type !== 'editor_data' || !isObject(data) || typeof data.html !== 'string') continue;
    const previous = prior.find(item => entry.key === null ? item.index === entry.index : item.key === entry.key);
    if (previous?.module?.data?.html === data.html) continue;
    data.html = replaceImages(data.html, imageMap);
  }
}

function applyBundle(draft, bundle, mapping, imageMap) {
  if (!isObject(bundle) || !Array.isArray(bundle.materialsRows) || !Array.isArray(bundle.media) ||
      typeof bundle.procedureHtml !== 'string' || typeof bundle.resultsHtml !== 'string' ||
      optionalSections.some(s=>bundle[s+'Html']!==undefined && typeof bundle[s+'Html']!=='string') ||
      !bundle.materialsRows.every(row => Array.isArray(row) && row.length === 6 && row.every(v => typeof v === 'string'))) {
    fail('Unsupported DOCX bundle layout.');
  }
  bundle=dailyBundle(bundle);
  const manifest = new Set();
  for (const item of bundle.media) {
    const path = item?.mediaPath;
    if (typeof path !== 'string' || !path.startsWith('media/') || /[\\?#\x00-\x1f]/.test(path)
        || path.split('/').some(part => !part || part === '.' || part === '..')) fail('Unsupported media manifest.');
    manifest.add(path);
  }
  const modules = descriptors(draft.module_data);
  const chosen = new Set();
  const referenced = new Set();
  for (const role of sections) {
    const html = bundle[role + 'Html'] ?? '';
    const selected = selectRole(modules, role, mapping[role], !html);
    if (!selected) continue;
    if (chosen.has(selected)) fail('Editor sections require different target modules.');
    chosen.add(selected);
    const data = selected.module?.data;
    if (!isObject(data) || typeof data.html !== 'string' || !Array.isArray(data.links)) {
      fail('Unsupported editor_data layout. Verify html and links fields locally.');
    }
    data.html = replaceImages(html, imageMap, manifest, referenced);
  }
  const selected = selectRole(modules, 'materials', mapping.materials, !bundle.materialsRows.length);
  if (selected) {
    const data = selected.module?.data;
    if (isObject(selected.module.info) && isObject(data?.field_key) && Array.isArray(data.field_value)) {
      const material = materialFields(bundle.materialsRows);
      selected.module.info.config = material.config;
      selected.module.data = material.data;
    } else {
      const rows = Array.isArray(data) ? data : data?.rows;
      if (!Array.isArray(rows) || !rows.every(row => Array.isArray(row) && row.length === 6)) {
        fail('Unsupported define_data layout. Supply a wire payload with the verified row mapping.');
      }
      if (Array.isArray(data)) selected.module.data = bundle.materialsRows;
      else data.rows = bundle.materialsRows;
    }
  }
  if (referenced.size !== manifest.size) fail('Bundle contains unmapped media. Verify attachment placement locally.');
  if (bundle.metadata !== undefined && !isObject(bundle.metadata)) fail('Unsupported bundle metadata.');
  for (const key of ['title', 'keywords', 'researcher', 'startDate', 'endDate']) {
    if (!has(draft.base_data, key) || !bundle.metadata || !has(bundle.metadata, key)) continue;
    const value = bundle.metadata[key];
    const nonempty = typeof value === 'string' ? value.trim().length > 0
      : Array.isArray(value) && value.length > 0 && value.every(v => typeof v === 'string' && v.trim());
    if (!nonempty) continue;
    const previous = draft.base_data[key];
    if (previous !== null && (typeof previous !== typeof value || Array.isArray(previous) !== Array.isArray(value))) {
      fail('Metadata field types do not match. Verify a wire payload locally.');
    }
    draft.base_data[key] = value;
  }
}

async function save(args, client) {
  const expId = recordId(args.exp_id);
  if (has(args, 'payload') === has(args, 'bundle_path')) fail('Supply exactly one of payload and bundle_path.');
  if (has(args, 'payload') && (has(args, 'template') || has(args, 'module_map'))) {
    fail('Template and module_map apply only to a DOCX bundle.');
  }
  const mapping = args.module_map ?? {};
  const imageMap = args.image_url_map ?? {};
  if (!isObject(mapping) || !isObject(imageMap) || Object.keys(mapping).some(role => !has(roles, role))) fail('Invalid mapping.');
  let bundle;
  if (has(args, 'bundle_path')) {
    if (typeof args.bundle_path !== 'string' || !args.bundle_path) fail('Supply a local bundle path.');
    try { bundle = JSON.parse((await readFile(args.bundle_path, 'utf8')).replace(/^\uFEFF/, '')); }
    catch { fail('Could not read a local JSON bundle.'); }
  }
  let response;
  try { response = await client.viewExperiment(expId); }
  catch { fail('Could not read the specified record.'); }
  const current = readDraft(response);
  checkId(current, expId);
  let draft;
  if (has(args, 'payload')) draft = mergeWire(current, args.payload, expId);
  else {
    draft = has(args, 'template') ? mergeWire(current, args.template, expId, true) : structuredClone(current);
    applyBundle(draft, bundle, mapping, imageMap);
  }
  wireImages(current, draft, imageMap);
  checkId(draft, expId);
  let receipt;
  try { receipt = checkDraftAcknowledgement(await client.saveExperimentDraft(draft)); }
  catch { fail('Draft save unconfirmed. Re-read the record before retrying.'); }
  if (!receiptMatchesRecord(receipt, expId)) fail('Unexpected record in save receipt. Check the draft before retrying.');
  return { saved: true, verified: false };
}

const textResult = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

const optionNames = {base_url:'baseUrl', eln_base:'elnBase', auth_base:'authBase', cookie_file:'cookieFilePath',
  exp_id:'expId', exp_num:'expNum', create_new_page:'createNewPage', book_id:'bookId', docx_path:'docxPath',
  bundle_path:'bundlePath', bundle_dir:'bundleDir', out_dir:'outDir', attach_docx:'attachDocx',
  original_docx_path:'originalDocxPath', extra_attachment_paths:'extraAttachmentPaths', image_url_map:'imageUrlMap',
  company_id:'companyId', repair_materials_relay_id:'repairMaterialsRelayId', reuse_existing_images:'reuseExistingImages', compact_sections:'compactSections',
  preview_only:'previewOnly', keep_target_metadata:'keepTargetMetadata', skip_unchanged:'skipUnchanged'};

function validInput(value, rule) {
  if (rule.anyOf) return rule.anyOf.some(r => validInput(value, r));
  if (rule.type === 'array') return Array.isArray(value) && value.length>=(rule.minItems ?? 0) &&
    value.length<=(rule.maxItems ?? Infinity) && value.every(v => validInput(v, rule.items));
  if (rule.type === 'object') {
    if (!isObject(value)) return false;
    if (rule.required?.some(k => !has(value, k))) return false;
    return Object.entries(value).every(([key,v]) => rule.properties && has(rule.properties,key)
      ? validInput(v, rule.properties[key]) : rule.additionalProperties === false ? false
        : typeof rule.additionalProperties === 'object' ? validInput(v, rule.additionalProperties) : true);
  }
  if (rule.type === 'integer') return Number.isSafeInteger(value) && (rule.minimum == null || value >= rule.minimum);
  return typeof value === rule.type && !(rule.minLength && value.length < rule.minLength) &&
    !(rule.maxLength && value.length>rule.maxLength);
}

async function publicationOptions(args, storeFactory = createCredentialStore) {
  const options = Object.fromEntries(Object.entries(args)
    .filter(([k]) => !['credential_store_path','use_saved_credentials','mfa_code_info'].includes(k)).map(([k,v]) => [optionNames[k] ?? k, v]));
  const useStore = args.use_saved_credentials === true || args.credential_store_path !== undefined;
  if ((args.use_saved_credentials === false && args.credential_store_path !== undefined) ||
      [useStore, args.credentials != null, args.cookie_file != null].filter(Boolean).length > 1) {
    fail('Choose one credential source.');
  }
  if (args.base_url && args.eln_base && new URL(args.base_url).origin !== new URL(args.eln_base).origin)
    fail('Conflicting ELN origins.');
  for (const [chosen, configured] of [[args.base_url ?? args.eln_base, process.env.INELN_BASE_URL], [args.auth_base, process.env.INELN_AUTH_BASE]]) {
    if (chosen && configured && new URL(chosen).origin !== new URL(configured).origin) fail('Requested site differs from the configured MCP site.');
  }
  if ((useStore || !args.cookie_file && !args.credentials) && (args.base_url || args.eln_base || args.auth_base)) {
    const endpoints = [[args.eln_base ?? args.base_url, process.env.INELN_BASE_URL || DEFAULT_ELN_BASE],
      [args.auth_base, process.env.INELN_AUTH_BASE || DEFAULT_AUTH_BASE]];
    if (endpoints.some(([requested, allowed]) => requested && new URL(requested).origin !== new URL(allowed).origin))
      fail('Configure the MCP origin before using stored credentials there.');
  }
  if (options.authBase === undefined && process.env.INELN_AUTH_BASE) options.authBase = process.env.INELN_AUTH_BASE;
  if (useStore) {
    const store = storeFactory(args.credential_store_path !== undefined ? {filePath:args.credential_store_path} : {});
    const stored = await store.load();
    if (!stored) fail('No credentials found in the specified local store.');
    options.credentials = {...stored};
    options.onMfaKey = mfaKey => store.save({...stored, mfaKey});
  }
  if (args.mfa_code_info != null) {
    if (!options.credentials) fail('MFA requires a local account credential.');
    options.credentials = {...options.credentials, mfaCodeInfo:args.mfa_code_info};
  }
  return options;
}

// A separate tool list and dispatch path: an organizing host never gets an
// account, path reader, publisher or any method that can write a draft.
async function organize(deps,name,args) {
  if (name==='record_guide') return {agent:await readFile(new URL('../prompts/agent.md',import.meta.url),'utf8'),
    skill:await readFile(skillFile,'utf8')};
  let state;
  if (name==='open_record') {
    const {compileTextBuffer}=await import('./pdf-record-compiler.mjs');
    const {createRecordSession}=await import('./local-ai-assistant.mjs');
    if (!args.text.trim()) fail('请输入原稿。');
    state=createRecordSession(compileTextBuffer(args.text,{fileName:'记录.md',titlePlaceholder:true}));
  } else {
    if (!deps.record || args.batchId!==deps.batchId) fail('请使用 open_record 返回的当前批次编号。');
    const {batchId,...params}=args;
    state=deps.record.call(name,params);
    if (name!=='place_record' || state.issues) return state;
  }
  if (state.done) {
    deps.record=null;
    const {metadata,materialsRows,abstractHtml,procedureHtml,resultsHtml}=dailyBundle(state.bundle);
    return {done:true,...(state.restoredSections?{restoredSections:state.restoredSections}:{}),
      preview:{metadata,materialsRows,abstractHtml,procedureHtml,resultsHtml}};
  }
  deps.record=state;
  deps.batchId=(deps.batchId ?? 0)+1;
  return {done:false,batchId:deps.batchId,batch:state.batch,totalBatches:state.totalBatches,input:state.request};
}

async function dispatch(req, deps) {
  if (!isObject(req) || req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
    return rpcError(null, -32600, 'Invalid Request');
  }
  if (!has(req, 'id')) return;
  const id = req.id;
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) return rpcError(null, -32600, 'Invalid Request');
  const result = value => ({ jsonrpc: '2.0', id, result: value });
  const tools=deps.organizeOnly ? organizerTools : toolList;
  switch (req.method) {
    case 'initialize': {
      const wanted = req.params?.protocolVersion;
      return result({
        protocolVersion: supportedVersions.includes(wanted) ? wanted : supportedVersions[0],
        capabilities: { tools: {} }, serverInfo: { name: deps.organizeOnly?'ineln-organize':'ineln-draft', version: appVersion },
      });
    }
    case 'ping': return result({});
    case 'tools/list': return result({ tools });
    case 'tools/call': {
      const args = req.params?.arguments ?? (deps.organizeOnly?{}:undefined);
      const tool = tools.find(entry => entry.name === req.params?.name);
      if (!isObject(args) || !tool || !tool.inputSchema.required.every(key => has(args, key)) ||
          Object.keys(args).some(key => !has(tool.inputSchema.properties, key))) {
        return rpcError(id, -32602, 'Invalid tool name or arguments');
      }
      try {
        if (deps.organizeOnly) {
          if (!validInput(args,tool.inputSchema)) return rpcError(id,-32602,'Invalid organizer arguments');
          return result(textResult(await organize(deps,tool.name,args)));
        }
        let value;
        if (tool.name === 'eln_render_table') value = (deps.render ?? renderTable)(args.input);
        else if (tool.name === 'eln_compile_docx') {
          if (typeof args.input_path !== 'string' || typeof args.out_dir !== 'string') fail('Supply local input and output paths.');
          const compile = deps.compileDocx ?? (await import('./docx-record-compiler.mjs')).compileDocxFile;
          const { previewPath, bundlePath, mediaCount } = await compile(args.input_path, args.out_dir);
          value = { previewPath, bundlePath, mediaCount };
        } else if (tool.name === 'eln_publish_docx_headless' || tool.name === 'eln_list_targets') {
          if (!validInput(args, tool.inputSchema)) return rpcError(id, -32602, 'Invalid tool arguments');
          if (tool.name === 'eln_publish_docx_headless' && (
            ['docx_path','bundle_path','bundle'].filter(k => has(args,k)).length !== 1 ||
            [has(args,'exp_id'), has(args,'exp_num'), args.create_new_page === true].filter(Boolean).length !== 1 ||
            args.create_new_page === true && !has(args,'book_id'))) return rpcError(id, -32602, 'Invalid publication arguments');
          const options = await publicationOptions(args, deps.createCredentialStore);
          const action = tool.name === 'eln_list_targets' ? deps.listTargets ?? listTargets : deps.publishDocxHeadless ?? publishDocxHeadless;
          if (options.credentials) {
            const c = options.credentials;
            const accountKey = createHash('sha256').update(JSON.stringify([options.authBase, options.elnBase ?? options.baseUrl,
              args.credential_store_path, !args.credentials, c.account, c.password, c.mfaKey])).digest('hex');
            if (deps.pendingMfa?.accountKey !== accountKey) deps.pendingMfa = undefined;
            const pending = deps.pendingMfa?.session;
            const session = pending ?? (deps.createAuthSession ?? createAuthSession)(options);
            const continued = pending && await session.login({mfaCodeInfo:c.mfaCodeInfo});
            if (pending && !continued?.mfaRequired) deps.pendingMfa = undefined;
            value = continued?.mfaRequired ? continued : await action({...options, authSession:session});
            session.assertSafeResult(value);
            if (value?.mfaRequired) deps.pendingMfa = {accountKey, session};
          } else value = await action(options);
        } else value = await save(args, deps.client ?? createInElnClient());
        return result(textResult(value));
      } catch (error) {
        const message = error instanceof ToolError || error instanceof PublicationError || error instanceof AuthError
          ? error.message : 'Local tool failed. Check inputs and settings locally.';
        return result({ isError: true, content: [{ type: 'text', text: message }] });
      }
    }
    default: return rpcError(id, -32601, 'Method not found');
  }
}

export async function runServer({ input = process.stdin, output = process.stdout, ...deps } = {}) {
  const reader = createInterface({ input, crlfDelay: Infinity, terminal: false });
  for await (const line of reader) {
    if (!line.trim()) continue;
    let req;
    try { req = JSON.parse(line); }
    catch {
      if (output.write(JSON.stringify(rpcError(null, -32700, 'Parse error')) + '\n') === false) await once(output, 'drain');
      continue;
    }
    const reply = await dispatch(req, deps);
    if (reply && output.write(JSON.stringify(reply) + '\n') === false) await once(output, 'drain');
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const flags=process.argv.slice(2);
    if (flags.length && (flags.length!==1 || flags[0]!=='--organize-only')) throw new Error('Unknown mode');
    await runServer({organizeOnly:flags[0]==='--organize-only'});
  }
  catch { process.stderr.write('The local MCP transport stopped.\n'); process.exitCode = 1; }
}
