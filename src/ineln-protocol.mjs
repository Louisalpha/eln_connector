import { gzipSync, gunzipSync } from 'node:zlib';
import { isDeepStrictEqual } from 'node:util';
import { ACCEPT_LANGUAGE, assertPlugLoginEndpoint, createAuthSession, createCookieSession, DEFAULT_ELN_BASE, validatedOrigin } from './ineln-auth.mjs';
import { extractReloadEditorHtml, parseExperimentViewResponse } from './ineln-view.mjs';
export { parseExperimentViewResponse };

export const MAX_TEMP_DATA_LENGTH = 9.5 * 1024 * 1024;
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

export function encodeTempData(value) {
  let json;
  try { json = JSON.stringify(value); } catch { throw new Error('Expected a serializable JSON value.'); }
  if (typeof json !== 'string') throw new Error('Expected a JSON value.');
  const encoded = gzipSync(Buffer.from(json, 'utf8'), { level: 3 }).toString('base64');
  if (encoded.length > MAX_TEMP_DATA_LENGTH) throw new Error('Encoded tempData exceeds the size limit.');
  return encoded;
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

function checkBusiness(result, saving, finalDraft = false) {
  if (!isObject(result)) {
    if (finalDraft) throw new DraftSaveUnconfirmedError();
    throw new Error('Unrecognized inELN response.');
  }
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
    if (['success', 'ok', 1, '1', 200, '200', true].includes(result.status)) acknowledged = true;
    else throw new Error('Unrecognized or unsuccessful inELN response status.');
  }
  if (!acknowledged && finalDraft) throw new DraftSaveUnconfirmedError();
  if (saving && !acknowledged) throw new Error('Draft save was not acknowledged. Re-read before retrying.');
  return result;
}

// Return the raw resource URL; HTML writers escape it when constructing an attribute.
export class DraftSaveUnconfirmedError extends Error {
  constructor() { super('Draft save unconfirmed. Check the record before retrying.'); }
}

export function checkDraftAcknowledgement(result) {
  return checkBusiness(result, true, true);
}

export function receiptMatchesRecord(receipt, expId) {
  return [receipt, receipt?.data].every(part => !isObject(part) ||
    ['exp_id', 'experiment_id', 'expId', 'experimentId'].every(key => part[key] == null || String(part[key]) === String(expId)));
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
async function saveRecovery(client, payload) {
  const target = parseExperimentViewResponse(payload);
  const expId = target.base_data.experiment_id;
  async function snapshot() {
    const state = parseExperimentViewResponse(await client.viewExperiment(expId));
    if (state.editable !== true || state.base_data.experiment_id !== expId) throw new Error('Expected an editable draft.');
    const seen = new Set();
    for (const module of state.modules) {
      if (!/^[1-9]\d*$/.test(module.relayId) || seen.has(module.relayId) ||
          !['editor_data','upload_file_data','define_data'].includes(module.dataType)) throw new Error('Incomplete draft readback.');
      seen.add(module.relayId);
      if (module.dataType === 'editor_data') {
        const { html } = await client.reloadModule(module.relayId, 0);
        if (!html.trim()) throw new Error('Incomplete editor readback.');
        const contents = extractReloadEditorHtml(html);
        if (module.editorHtml && contents !== module.editorHtml) throw new Error('Inconsistent editor readback.');
        module.editorHtml = contents;
      }
    }
    return { base_data: state.base_data, modules: state.modules };
  }
  const original = await snapshot();
  const identity = modules => modules.map(({ relayId, dataType }) => [relayId, dataType]);
  if (!isDeepStrictEqual(identity(target.modules), identity(original.modules))) throw new Error('Unexpected draft module identity.');
  for (const [index, module] of target.modules.entries()) {
    if (module.dataType === 'upload_file_data') module.uploadedFiles = original.modules[index].uploadedFiles;
  }
  const expected = { base_data: { ...original.base_data, ...target.base_data }, modules: target.modules };
  return async function reconcile() {
    const current = await snapshot();
    if (isDeepStrictEqual(current, expected)) return 'saved';
    if (isDeepStrictEqual(current, original)) return 'unchanged';
    return 'partial';
  };
}

export function createInElnClient(options = {}) {
  const { cookieHeader, cookieFilePath, fetchImpl = globalThis.fetch } = options;
  const base = validatedOrigin(options.elnBase ?? options.baseUrl ?? options.authSession?.baseUrl ?? process.env.INELN_BASE_URL ?? DEFAULT_ELN_BASE);
  const useAuth = options.authSession || options.credentials || options.account || options.password;
  const session = options.authSession ?? (useAuth ? createAuthSession({ ...options, elnBase: base.href }) :
    createCookieSession({ baseUrl: base.href, cookieHeader, cookieFilePath }));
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
    await session.ensureLogin?.();
    async function recover() {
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
      try {
        response = await fetchImpl(target.href, {
          method, redirect: 'manual', headers, signal: AbortSignal.timeout(60000), ...(body === undefined ? {} : { body }),
        });
      } catch {
        if (savingDraft) throw new DraftSaveUnconfirmedError();
        throw new Error('inELN request failed. Check the record before retrying a save.');
      }
      session.ingest(target, response);
      if (response?.status === 302 || (response?.status >= 300 && response?.status < 400 &&
          /\/login-account(?:[?#]|$)/i.test(response.headers?.get?.('location') ?? '')) ||
          (response?.redirected && /\/login-account(?:[?#]|$)/i.test(response.url ?? ''))) {
        await response.body?.cancel();
        return recover();
      }
      if (!response?.ok || response.redirected || (response.status >= 300 && response.status < 400)) {
        if (savingDraft && (!response || response.status === 408 || response.status >= 500)) throw new DraftSaveUnconfirmedError();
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
      try { result = await response.json(); } catch {
        if (savingDraft) throw new DraftSaveUnconfirmedError();
        throw new Error('Invalid inELN JSON response.');
      }
      const messages = [result?.message, result?.msg, result?.info, result?.error, result?.data, result?.data?.message, result?.data?.msg, result];
      if (String(result?.status) === '302' || messages.some(value => typeof value === 'string' && value.includes('请先登录'))) return recover();
      return session.assertSafeResult(result);
    }
    return send();
  }

  const client = {
    baseUrl: base.href,
    request,
    requestDraftRoute: (route, args) => request(route, args).then(result => checkBusiness(result, true)),
    async imageMatches(value, bytes) {
      let reader;
      try {
        const url = new URL(safeImageUrl(value), base);
        if (url.origin !== base.origin || url.searchParams.has('r') ||
            !/\.(?:png|jpe?g|gif|webp|svg|bmp|tiff?|avif|ico)$/i.test(url.pathname)) return false;
        await session.ensureLogin?.();
        const response = await fetchImpl(url.href, {
          method: 'GET', headers: { Cookie: session.headerFor(url) }, redirect: 'error', cache: 'no-store',
          signal: AbortSignal.timeout(10000),
        });
        session.ingest(url, response);
        if (response.status !== 200 || response.redirected || (response.url && new URL(response.url).origin !== base.origin) ||
            !/^(?:image\/|application\/octet-stream\b)/i.test(response.headers.get('content-type') ?? '') || !response.body) {
          await response.body?.cancel();
          return false;
        }
        reader = response.body.getReader();
        const expected = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        let offset = 0;
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) return offset === bytes.length;
          const end = offset + chunk.value.length;
          if (end > expected.length || !expected.subarray(offset, end).equals(chunk.value)) {
            await reader.cancel();
            return false;
          }
          offset = end;
        }
      } catch {
        return false;
      } finally {
        reader?.releaseLock();
      }
    },
    assertSafeResult(value) {
      return session.assertSafeResult(value);
    },
    viewExperiment(expId) {
      const fields = new URLSearchParams({ id: recordId(expId), isPerson: '1' });
      return request('experiment/view-exp', { body: fields }).then(result => checkBusiness(result, false));
    },
    async reloadModule(relayId, forEdit = 0) {
      const query = { relay_id: recordId(relayId), for_edit: recordId(forEdit) };
      const result = checkBusiness(await request('experiment/reload-module', { method: 'GET', query }), true);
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
      return checkBusiness(await request('experiment/add-module', { body }), true);
    },
    async uploadEditorImage({ bytes, fileName, mimeType = 'image/png' } = {}) {
      if (!(bytes instanceof Uint8Array || bytes instanceof ArrayBuffer) || !bytes.byteLength ||
          typeof fileName !== 'string' || !fileName.trim() || /[\\/\x00-\x1f\x7f]/.test(fileName) ||
          typeof mimeType !== 'string' || /\s/.test(mimeType) || !/^image\/[a-z0-9.+-]+$/i.test(mimeType)) {
        throw new Error('Invalid image input.');
      }
      const body = new FormData();
      body.set('upfile', new Blob([bytes], { type: mimeType }), fileName);
      const reply = checkBusiness(await request('upload/ue-editor-img-upload', { query: { action: 'uploadimage' }, body }), false);
      const image = isObject(reply.data) ? reply.data : reply;
      if (image.state !== undefined && image.state !== 'SUCCESS') throw new Error('Image upload was not acknowledged.');
      const url = safeImageUrl(image.url);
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
      return checkBusiness(await request('experiment/save-module', { body: fields }), true);
    },
    async saveExperimentDraft(payload, { reconcile } = {}) {
      validateWire(payload);
      if (session.renew && !reconcile) reconcile = await saveRecovery(client, payload);
      const fields = new URLSearchParams({ tempData: encodeTempData(payload) });
      return request('experiment/save-experiment', { body: fields, reconcile }).then(checkDraftAcknowledgement);
    },
  };
  return client;
}
