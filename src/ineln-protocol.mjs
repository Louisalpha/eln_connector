import { gzipSync, gunzipSync } from 'node:zlib';
import { isDeepStrictEqual } from 'node:util';
import { ACCEPT_LANGUAGE, assertPlugLoginEndpoint, createAuthSession, createCookieSession, DEFAULT_ELN_BASE, validatedOrigin } from './ineln-auth.mjs';
import { extractReloadEditorHtml, htmlElements, parseHtml, parseExperimentViewResponse } from './ineln-view.mjs';
import { emitLog, logBusinessCode, logResponseFields } from './runtime-logger.mjs';
import { isEditorType } from './record-sections.mjs';
export { parseExperimentViewResponse };

export const MAX_TEMP_DATA_LENGTH = 9.5 * 1024 * 1024;
// Maximum UTF-8 length of an image URL whose location is supplied by an upload.
export const MAX_UPLOADED_IMAGE_URL_BYTES = 8192;
const ROUTES = new Map([
  ['experiment/view-exp', {}],
  ['experiment/reload-module', { relay_id: /^\d+$/, for_edit: /^[01]$/ }],
  ['experiment/add-module', {}],
  ['experiment/save-module', {}],
  ['experiment/save-experiment', {}],
  ['upload/ue-editor-img-upload', { action: /^uploadimage$/ }],
  ['upload/upload-file', { type: /^2$/ }],
  ['site/is-login', {}],
  ['selection/get-book-list-template', {}],
  ['experiment/get-exp-id-by-exp-num', { exp_num: /^[^\s&=#\\/?\x00-\x1f]{1,120}$/ }],
  ['experiment/get-exp-id-by-page', {}],
  ['experiment-list/my', {}],
  ['experiment-list/book', {}],
  ['experiment/new-exp', {}],
  ['upload/create-log', {}],
  ['upload/merge-chunks', {}],
  ['upload/verify-file', {}],
]);
const readRoutes = new Set(['site/is-login', 'experiment/view-exp', 'experiment/reload-module',
  'selection/get-book-list-template', 'experiment/get-exp-id-by-exp-num', 'experiment/get-exp-id-by-page',
  'experiment-list/my', 'experiment-list/book', 'upload/verify-file']);
const getRoutes = new Set(['site/is-login', 'experiment/reload-module', 'experiment/get-exp-id-by-exp-num']);
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
// Values and dynamic keys from the wire can be document text, session data or file names.
function responseSummary(value) {
  if (!isObject(value)) return {};
  const responseKeys = logResponseFields.filter(key => Object.hasOwn(value,key));
  const businessCode = logBusinessCode(value.code ?? value.status);
  return {responseKeys, ...(businessCode !== undefined ? {businessCode} : {})};
}

export function encodeTempData(value) {
  let json;
  try { json = JSON.stringify(value); } catch { throw new Error('Expected a serializable JSON value.'); }
  if (typeof json !== 'string') throw new Error('Expected a JSON value.');
  const encoded = gzipSync(Buffer.from(json, 'utf8'), { level: 3 }).toString('base64');
  if (encoded.length > MAX_TEMP_DATA_LENGTH) throw new Error('Encoded tempData exceeds the size limit.');
  return encoded;
}

export function preflightTempData(payload, unknownBytes = 0) {
  encodeTempData(payload);
  if (!unknownBytes) return;
  // A zlib compressBound-style bound, including the gzip wrapper and Base64
  // padding. This is conservative even if every server-supplied byte is new
  // and changing the URLs prevents compression of the surrounding HTML.
  const bytes = Buffer.byteLength(JSON.stringify(payload)) + unknownBytes;
  const bound = bytes + Math.ceil(bytes / 4096) + Math.ceil(bytes / 16384) + Math.ceil(bytes / 33554432) + 32;
  if (4 * Math.ceil(bound / 3) > MAX_TEMP_DATA_LENGTH) {
    throw new Error('The draft may exceed the size limit after inserting server-issued URLs or module details.');
  }
}

export function decodeTempData(encoded) {
  if (typeof encoded !== 'string' || !encoded.length || encoded.length > MAX_TEMP_DATA_LENGTH
      || encoded.length % 4 || /[^a-zA-Z0-9+/=]/.test(encoded)) {
    throw new Error('Invalid encoded tempData.');
  }
  try {
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) throw new Error();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(gunzipSync(bytes)));
  } catch {
    throw new Error('Invalid encoded tempData.');
  }
}

export function assertDraftOnlyEndpoint(urlOrRoute) {
  let raw = urlOrRoute instanceof URL ? urlOrRoute.href : urlOrRoute;
  const fail = () => { throw new Error('Endpoint is outside the draft route allowlist.'); };
  if (typeof raw !== 'string' || !raw || /[\\\s\x00-\x1f#]/.test(raw)) fail();
  if (/^(?:https?:\/\/[^/?#]+)?\/?site\/login(?:-account)?(?:\?|$)/.test(raw)) {
    let target;
    try { target = new URL(raw, 'https://ineln.invalid/'); } catch { fail(); }
    return assertPlugLoginEndpoint(target);
  }
  // Bare routes and route?parameters are convenient for offline policy checks.
  if (/^(?:experiment(?:-list)?|selection|site|upload)\//.test(raw)) raw = '/?r=' + raw.replace('?', '&');
  if (!/^(?:https?:\/\/[^/?#]+)?\/\?/.test(raw) && !raw.startsWith('?')) fail();
  let url;
  try {
    url = new URL(raw, 'https://ineln.invalid/');
  } catch {
    fail();
  }
  if (url.pathname !== '/' || url.username || url.password) fail();
  const params = url.searchParams;
  const route = params.get('r');
  const rules = route === 'upload/upload-file' && !params.has('type') ? {} : ROUTES.get(route);
  if (!rules || params.getAll('r').length !== 1 || params.size !== 1 + Object.keys(rules).length) fail();
  for (const [key, pattern] of Object.entries(rules)) {
    const values = params.getAll(key);
    if (values.length !== 1 || !pattern.test(values[0]) || /[\r\n]/.test(values[0])) fail();
  }
  return route;
}

export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateWire(payload) {
  if (!isObject(payload) || !isObject(payload.base_data)
      || !(Array.isArray(payload.module_data) || isObject(payload.module_data))
      || Object.keys(payload).some(key => !['base_data', 'module_data'].includes(key))) {
    throw new Error('Expected base_data and module_data.');
  }
}

export function recordId(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string' && value.trim() === value && value.length > 0) return value;
  throw new Error('An explicit experiment identifier is required.');
}

function acknowledgedFields(result, mergePoll = false) {
  let acknowledged = false;
  for (const key of ['success', 'ok']) {
    if (!Object.hasOwn(result, key)) continue;
    if (![true, 1, '1', 'true'].includes(result[key])) throw new Error('inELN rejected the request.');
    acknowledged = true;
  }
  if (Object.hasOwn(result, 'code')) {
    if (![0, 200, '0', '200'].includes(result.code)) throw new Error('inELN rejected the request.');
    acknowledged = true;
  }
  if (Object.hasOwn(result, 'error')) {
    if (![false, 0, '0', '', null].includes(result.error)) throw new Error('inELN rejected the request.');
    acknowledged = true;
  }
  if (Object.hasOwn(result, 'status')) {
    const accepted = mergePoll ? [3, '3', 4, '4'] : ['success', 'ok', 1, '1', 200, '200', true];
    if (accepted.includes(result.status)) acknowledged = true;
    else throw new Error('Unrecognized or unsuccessful inELN response status.');
  }
  return acknowledged;
}

// A status envelope and a nested write result can contradict each other.
// Share rejection checks between document saves and attachment transfers.
export function checkWriteResult(part, {mergePoll = false} = {}) {
  let acknowledged = acknowledgedFields(part, mergePoll);
  for (const [key, accepted] of [
    ['state', ['SUCCESS', 'success', 'ok', 1, '1', true]],
    ['result', [true, 1, '1', 'true', 'success', 'ok']],
  ]) {
    if (!Object.hasOwn(part, key)) continue;
    if (!accepted.includes(part[key])) throw new Error('inELN rejected the draft save.');
    acknowledged = true;
  }
  const messages = [part.message, part.msg, part.info, part.data].filter(value => typeof value === 'string' && value.trim());
  if (messages.some(msg => /fail|error|reject|denied|forbidden|locked|invalid|unsuccess|not (?:saved|uploaded)|失败|错误|异常|未(?:能|成功|保存)|不成功|拒绝|(?:无|没有)权限|锁定|不允许|禁止/i.test(msg)) ||
      [part.errmsg, part.error_message, part.errorMessage, part.errorMsg].some(msg => typeof msg === 'string' && msg.trim()) ||
      [part.errcode, part.error_code, part.errorCode, part.errCode].some(code => code != null && ![0,'0'].includes(code))) throw new Error('inELN rejected the draft save.');
  return {acknowledged, messages};
}

function checkBusiness(result, saving, finalDraft = false, expId) {
  if (!isObject(result)) {
    if (finalDraft && [true, 1, '1'].includes(result)) return result;
    if (finalDraft && ![false, 0, '0'].includes(result)) throw new DraftSaveUnconfirmedError();
    throw new Error('Unrecognized or unsuccessful inELN response.');
  }
  let acknowledged = !finalDraft && acknowledgedFields(result);
  if (finalDraft) {
    if (expId != null && !receiptMatchesRecord(result, expId)) throw new Error('Unexpected record in save receipt.');
    if ([false,0,'0'].includes(result.data)) throw new Error('inELN rejected the draft save.');
    let identified = false, ambiguousMessage = false;
    for (const part of [result, result.data].filter(isObject)) {
      const {acknowledged: accepted, messages} = checkWriteResult(part);
      if (accepted) acknowledged = true;
      if (messages.some(msg => /保存成功/.test(msg))) acknowledged = true;
      if ([part.message, part.msg, part.info].some(msg => typeof msg === 'string' && msg.trim() &&
          !/成功|已保存|已完成|\b(?:saved|ok|completed|success(?:ful(?:ly)?)?)\b/i.test(msg))) ambiguousMessage = true;
      if (['exp_id','experiment_id','expId','experimentId'].some(key => part[key] != null && String(part[key]).trim() !== '') ||
          (part.exp_version != null && /^\d+$/.test(String(part.exp_version)))) identified = true;
    }
    if (!acknowledged && identified) acknowledged = true;
    if (!acknowledged || ambiguousMessage) throw new DraftSaveUnconfirmedError();
  }
  if (saving && !acknowledged) throw new Error('Draft save was not acknowledged. Re-read before retrying.');
  return result;
}

// Return the raw resource URL; HTML writers escape it when constructing an attribute.
export class DraftSaveUnconfirmedError extends Error {
  constructor(status) {
    super('Draft save unconfirmed. Check the record before retrying.');
    if (Number.isInteger(status) && status>=100 && status<=599) this.httpStatus=status;
  }
}

export function checkDraftAcknowledgement(result, expId) {
  return checkBusiness(result, true, true, expId);
}

export function receiptMatchesRecord(receipt, expId) {
  return [receipt, receipt?.data].every(part => !isObject(part) ||
    ['exp_id', 'experiment_id', 'expId', 'experimentId'].every(key => part[key] == null || String(part[key]) === String(expId)));
}

// The open-tab clock changes on reads. Keep its presence and every other field
// in the comparison, and never rewrite the payload sent to the server.
export function comparisonBase(base) {
  return Object.hasOwn(base, 'last_tab_open_time') ? { ...base, last_tab_open_time: '' } : base;
}

export function comparisonEvidence(evidence) {
  if (typeof evidence !== 'string') return { ...evidence, base_data: comparisonBase(evidence.base_data) };
  const clocks = htmlElements(parseHtml(evidence), node => node.tag === 'input' &&
    (node.attrs.class ?? '').split(/\s+/).includes('last_tab_open_time') && node.attrRanges.value);
  let html = evidence;
  for (const clock of clocks.reverse()) {
    const { start, end } = clock.attrRanges.value;
    html = html.slice(0, start) + html.slice(end);
  }
  return html;
}

export function hiddenControlsMatch(before, after) {
  if (typeof before !== 'string' && typeof after !== 'string') return true;
  if (typeof before !== 'string' || typeof after !== 'string') return false;
  const signature = html => outerControls(htmlElements(parseHtml(html)))
      .filter(n => n.tag === 'input' && n.attrs.type?.toLowerCase() === 'hidden' && !['title','keywords','company_id'].includes(n.attrs.name))
      .map(n => (n.attrs.class ?? '').split(/\s+/).includes('last_tab_open_time') ? {...n.attrs,value:''} : n.attrs);
  return isDeepStrictEqual(signature(before), signature(after));
}

function outerControls(nodes) {
  const lines = nodes.filter(n => (n.attrs.class ?? '').split(/\s+/).includes('modul_line'));
  return nodes.filter(n => ['input','textarea','select'].includes(n.tag) &&
    !lines.some(line => n.start >= line.start && n.end <= line.end));
}

export function completeBaseControls(nodes) {
  const outer = outerControls(nodes);
  return ['title','keywords','exp_page','book_id'].every(key => outer.some(n => n.attrs.id === key || n.attrs.name === key));
}

export function safeImageUrl(value) {
  if (typeof value !== 'string' || /[\s\x00-\x1f\x7f<>"'\\]/.test(value)
      || (!/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value) && !/^\/(?!\/)/.test(value))) throw new Error('Invalid image URL.');
  let url;
  try { url = new URL(value, 'https://ineln.invalid'); } catch { throw new Error('Invalid image URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid image URL.');
  return value;
}

// Direct protocol callers can save without the publisher's richer verification callback.
// Preserve a snapshot while the original is still observable for an ambiguous expired save.
async function saveRecovery(client, payload, onLog) {
  const target = parseExperimentViewResponse(payload);
  const expId = target.base_data.experiment_id;
  async function snapshot() {
    const reply = await client.viewExperiment(expId);
    const state = parseExperimentViewResponse(reply);
    if (state.editable !== true || state.base_data.experiment_id !== expId) throw new Error('Expected an editable draft.');
    const seen = new Set();
    for (const module of state.modules) {
      if (!/^[1-9]\d*$/.test(module.relayId) || seen.has(module.relayId) ||
          !(isEditorType(module.dataType) || ['upload_file_data','define_data'].includes(module.dataType))) throw new Error('Incomplete draft readback.');
      seen.add(module.relayId);
      if (isEditorType(module.dataType)) {
        const { html } = await client.reloadModule(module.relayId, 0);
        if (!html.trim()) throw new Error('Incomplete editor readback.');
        const contents = extractReloadEditorHtml(html);
        if (module.editorHtml && contents !== module.editorHtml) throw new Error('Inconsistent editor readback.');
        module.editorHtml = contents;
      }
    }
    const sources = [reply, reply?.data].filter(isObject);
    const source = sources.find(part => typeof part.contentHtml === 'string');
    if (source && !completeBaseControls(htmlElements(parseHtml(source.contentHtml)))) throw new Error('Incomplete draft readback.');
    const encoded = sources.find(part => typeof part.tempData === 'string');
    const wire = sources.find(part => isObject(part.base_data)) ?? (encoded && decodeTempData(encoded.tempData));
    return { base_data: comparisonBase(state.base_data), modules: state.modules,
      evidence: source ? comparisonEvidence(source.contentHtml) : wire && comparisonEvidence({base_data:wire.base_data,module_data:wire.module_data}) };
  }
  const original = await snapshot();
  const identity = modules => modules.map(({ relayId, dataType }) => [relayId, isEditorType(dataType)?'editor_data':dataType]);
  if (!isDeepStrictEqual(identity(target.modules), identity(original.modules))) throw new Error('Unexpected draft module identity.');
  for (const [index, module] of target.modules.entries()) {
    if (module.dataType === 'upload_file_data') module.uploadedFiles = original.modules[index].uploadedFiles;
  }
  const expected = { base_data: comparisonBase({ ...original.base_data, ...target.base_data }), modules: target.modules };
  return async function reconcile() {
    const current = await snapshot();
    const matched = hiddenControlsMatch(original.evidence, current.evidence);
    emitLog(onLog, matched ? 'info' : 'warn', 'eln.reconcile', {hiddenControlsMatch:matched});
    if (isDeepStrictEqual({ base_data: current.base_data, modules: current.modules }, expected) && matched) return 'saved';
    if (isDeepStrictEqual(current, original)) return 'unchanged';
    return 'partial';
  };
}

export function createInElnClient(options = {}) {
  const { cookieHeader, cookieFilePath, fetchImpl = globalThis.fetch, onLog, rememberSecret } = options;
  const base = validatedOrigin(options.elnBase ?? options.baseUrl ?? options.authSession?.baseUrl ?? process.env.INELN_BASE_URL ?? DEFAULT_ELN_BASE);
  const useAuth = options.authSession || options.credentials || options.account || options.password;
  const session = options.authSession ?? (useAuth ? createAuthSession({ ...options, elnBase: base.href }) :
    createCookieSession({ baseUrl: base.href, cookieHeader, cookieFilePath, rememberSecret }));
  if (session.baseUrl && session.baseUrl !== base.href) throw new Error('Unexpected session origin.');
  if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required.');

  let renewalUsed = false;
  async function request(route, { method = 'POST', query, body, reconcile } = {}) {
    const savingDraft = route === 'experiment/save-experiment';
    const target = new URL('/', base);
    target.search = '?r=' + route;
    if (query) target.search += '&' + new URLSearchParams(query);
    if (assertDraftOnlyEndpoint(target) !== route || method !== (getRoutes.has(route) ? 'GET' : 'POST') ||
        (body && (!(body instanceof URLSearchParams || body instanceof FormData) ||
          [...body.keys()].some(key => /^(?:r(?:$|\[)|_method$)/i.test(key))))) throw new Error('Invalid draft route request.');
    let status;
    const started = Date.now();
    async function recover() {
      emitLog(onLog, 'warn', 'eln.renew', {route,status});
      if (!session.renew || renewalUsed) throw new Error('ELN 登录已失效，请重新登录并核对草稿。');
      renewalUsed = true;
      await session.renew();
      if (savingDraft) {
        if (typeof reconcile !== 'function') throw new DraftSaveUnconfirmedError();
        const state = await reconcile();
        if (state === 'saved') return { status: 1, recovered: true };
        if (state !== 'unchanged') throw new Error('草稿仅部分匹配或无法完整回读，已停止保存。');
      } else if (!readRoutes.has(route)) throw new Error('写入时登录失效，请回读核对后再操作。');
      return send();
    }
    async function send() {
      const headers = {
        Cookie: session.headerFor(target), Referer: base.origin + '/', Origin: base.origin,
        'Accept-Language': ACCEPT_LANGUAGE, 'X-Requested-With': 'XMLHttpRequest', 'User-Agent': USER_AGENT,
      };
      if (body instanceof URLSearchParams) headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
      let response;
      emitLog(onLog, 'info', 'eln.request', {route});
      try {
        response = await fetchImpl(target.href, {
          method, redirect: 'manual', headers, signal: AbortSignal.timeout(60000), ...(body === undefined ? {} : { body }),
        });
      } catch {
        if (savingDraft) throw new DraftSaveUnconfirmedError();
        throw new Error('inELN request failed. Check the record before retrying a save.');
      }
      status = Number.isInteger(response?.status) ? response.status : undefined;
      session.ingest(target, response);
      if (response?.status === 302 || (response?.status >= 300 && response?.status < 400 &&
          /\/login-account(?:[?#]|$)/i.test(response.headers?.get?.('location') ?? '')) ||
          (response?.redirected && /\/login-account(?:[?#]|$)/i.test(response.url ?? ''))) {
        await response.body?.cancel();
        return recover();
      }
      if (!response?.ok || response.redirected || (response.status >= 300 && response.status < 400)) {
        if (savingDraft && (!response || response.status === 408 || response.status >= 500)) {
          await response?.body?.cancel().catch(()=>{});
          throw new DraftSaveUnconfirmedError(status);
        }
        throw new Error('inELN HTTP request was not successful.');
      }
      if (response.url) {
        let actual;
        try { actual = new URL(response.url); } catch { throw new Error('Invalid response endpoint.'); }
        if (actual.origin !== target.origin || assertDraftOnlyEndpoint(actual) !== route
            || [...target.searchParams].some(([key, value]) => actual.searchParams.get(key) !== value)) {
          throw new Error('Unexpected response endpoint.');
        }
      }
      let result;
      try { result = JSON.parse((await response.text()).replace(/^\uFEFF/, '').trim()); } catch {
        if (savingDraft) throw new DraftSaveUnconfirmedError(status);
        throw new Error('Invalid inELN JSON response.');
      }
      if (onLog) emitLog(onLog, 'info', 'eln.response', {route,status,durationMs:Date.now()-started,...responseSummary(result)});
      const messages = [result?.message, result?.msg, result?.info, result?.error, result?.data, result?.data?.message, result?.data?.msg, result];
      if (String(result?.status) === '302' || messages.some(value => typeof value === 'string' && value.includes('请先登录'))) return recover();
      return session.assertSafeResult(result);
    }
    try {
      await session.ensureLogin?.();
      return await send();
    } catch (error) {
      emitLog(onLog, error instanceof DraftSaveUnconfirmedError ? 'warn' : 'error', 'eln.failed',
        {route,status,durationMs:Date.now()-started});
      throw error;
    }
  }

  async function checkedRequest(route, args, saving, finalDraft = false, expId) {
    const result = await request(route, args);
    try { return checkBusiness(result, saving, finalDraft, expId); }
    catch (error) {
      if (onLog) emitLog(onLog, error instanceof DraftSaveUnconfirmedError ? 'warn' : 'error', 'eln.failed',
        {route,...responseSummary(result)});
      throw error;
    }
  }

  const client = {
    baseUrl: base.href,
    request,
    requestDraftRoute: (route, args) => checkedRequest(route, args, true),
    async imageMatches(value, bytes) {
      return (await client.matchEditorImage(value,[{bytes}])).length > 0;
    },
    // Compare a same-origin image against all remaining local candidates in
    // one streaming pass. A move between editors need not cause a new upload.
    async matchEditorImage(value, candidates) {
      let reader;
      try {
        const url = new URL(safeImageUrl(value), base);
        if (url.origin !== base.origin || url.searchParams.has('r') ||
            !/\.(?:png|jpe?g|gif|webp|svg|bmp|tiff?|avif|ico)$/i.test(url.pathname)) return [];
        let matches = candidates.filter(item=>item.bytes?.length>0);
        if (!matches.length) return [];
        await session.ensureLogin?.();
        const response = await fetchImpl(url.href, {
          method: 'GET', headers: { Cookie: session.headerFor(url) }, redirect: 'error', cache: 'no-store',
          signal: AbortSignal.timeout(10000),
        });
        session.ingest(url, response);
        if (response.status !== 200 || response.redirected || (response.url && new URL(response.url).origin !== base.origin) ||
            !/^(?:image\/|application\/octet-stream\b)/i.test(response.headers.get('content-type') ?? '') || !response.body) {
          await response.body?.cancel();
          return [];
        }
        reader = response.body.getReader();
        let offset = 0;
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) return matches.filter(({bytes})=>offset===bytes.length);
          const end = offset + chunk.value.length;
          matches = matches.filter(({bytes})=>end<=bytes.byteLength &&
            Buffer.from(bytes.buffer, bytes.byteOffset+offset, chunk.value.length).equals(chunk.value));
          if (!matches.length) {
            await reader.cancel();
            return [];
          }
          offset = end;
        }
      } catch {
        return [];
      } finally {
        reader?.releaseLock();
      }
    },
    assertSafeResult(value) {
      return session.assertSafeResult(value);
    },
    viewExperiment(expId) {
      const fields = new URLSearchParams({ id: recordId(expId), isPerson: '1' });
      return checkedRequest('experiment/view-exp', { body: fields }, false);
    },
    async reloadModule(relayId, forEdit = 0) {
      const query = { relay_id: recordId(relayId), for_edit: recordId(forEdit) };
      const result = await checkedRequest('experiment/reload-module', { method: 'GET', query }, true);
      if (typeof result.data !== 'string') throw new Error('Invalid module HTML response.');
      return { status: result.status, data: result.data, html: result.data };
    },
    async addModule({ expId, componentId, componentType = '', name, position } = {}) {
      if (typeof name !== 'string' || !name.trim() || !(typeof componentType === 'string' || Number.isSafeInteger(componentType))) {
        throw new Error('Invalid module fields.');
      }
      const body = new URLSearchParams({
        type: '1', id: recordId(expId), componentId: recordId(componentId), name, class: recordId(position),
      });
      if (componentType !== '') body.set('componentType', String(componentType));
      return checkedRequest('experiment/add-module', { body }, true);
    },
    async uploadEditorImage({ bytes, fileName, mimeType = 'image/png' } = {}) {
      if (!(bytes instanceof Uint8Array || bytes instanceof ArrayBuffer) || !bytes.byteLength ||
          typeof fileName !== 'string' || !fileName.trim() || /[\\/\x00-\x1f\x7f]/.test(fileName) ||
          typeof mimeType !== 'string' || /\s/.test(mimeType) || !/^image\/[a-z0-9.+-]+$/i.test(mimeType)) {
        throw new Error('Invalid image input.');
      }
      const body = new FormData();
      body.set('upfile', new Blob([bytes], { type: mimeType }), fileName);
      const reply = await checkedRequest('upload/ue-editor-img-upload', { query: { action: 'uploadimage' }, body }, false);
      const image = isObject(reply.data) ? reply.data : reply;
      if (image.state !== undefined && image.state !== 'SUCCESS') throw new Error('Image upload was not acknowledged.');
      const url = safeImageUrl(image.url);
      if (Buffer.byteLength(url) > MAX_UPLOADED_IMAGE_URL_BYTES) throw new Error('Unexpected length of the uploaded image URL.');
      return {
        url, original: typeof image.original === 'string' ? image.original : '',
        title: typeof image.title === 'string' ? image.title : '', state: image.state ?? '',
      };
    },
    async saveSingleModule({ expId, moduleData } = {}) {
      if (!isObject(moduleData?.info) || !(isObject(moduleData.data) || Array.isArray(moduleData.data))) {
        throw new Error('Expected module info and data.');
      }
      const fields = new URLSearchParams({ exp_id: recordId(expId) });
      for (const [key, value] of Object.entries(moduleData.info)) {
        if (!/^[a-z][a-z0-9_]*$/i.test(key) || !['string', 'number', 'boolean'].includes(typeof value)) {
          throw new Error('Invalid module info field.');
        }
        fields.set('module_data[info][' + key + ']', String(value));
      }
      fields.set('module_data[info][encode_type]', 'gzip');
      fields.set('module_data[data]', encodeTempData(moduleData.data));
      return checkedRequest('experiment/save-module', { body: fields }, true);
    },
    async saveExperimentDraft(payload, { reconcile } = {}) {
      validateWire(payload);
      if (session.renew && !reconcile) reconcile = await saveRecovery(client, payload, onLog);
      const fields = new URLSearchParams({ tempData: encodeTempData(payload) });
      const base = payload.base_data;
      return checkedRequest('experiment/save-experiment', { body: fields, reconcile }, true, true,
        base.experiment_id ?? base.exp_id ?? base.expId ?? base.id);
    },
  };
  return client;
}
