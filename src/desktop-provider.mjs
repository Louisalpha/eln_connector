import {AiError, reasoningChoices} from './ai-transport.mjs';
import {createDesktopAiKeyStore} from './credential-store.mjs';
import {DEFAULT_ALLOWED_AI_BASE_URLS, externalEndpoint, normalizeAllowedAiBaseUrl} from './network-ai.mjs';

const known = url => DEFAULT_ALLOWED_AI_BASE_URLS.includes(url);
const invalid = message => new AiError(message, 'DESKTOP_CONFIG');
const storageError = message => new AiError(message, 'DESKTOP_STORAGE');

function settings({baseUrl, model = '', visionModel = '', reasoningEffort = 'auto'}) {
  try {
    const normalized = normalizeAllowedAiBaseUrl(baseUrl);
    baseUrl = known(normalized) ? normalized : externalEndpoint(baseUrl);
  } catch {
    throw invalid('请填写有效的 HTTPS 基础地址，省略密钥、参数和具体接口。');
  }
  const id = value => typeof value === 'string' && /^[a-zA-Z0-9_.:/@+-]{0,200}$/.test(value);
  if (!id(model) || !id(visionModel)) throw invalid('请检查文字和图片模型 ID。');
  if (!reasoningChoices.includes(reasoningEffort) || (!known(baseUrl) && reasoningEffort !== 'auto') ||
      (reasoningEffort === 'none' && model !== 'deepseek-v4-flash')) {
    throw invalid('请选择此模型支持的思考强度。');
  }
  return {baseUrl, model, visionModel, reasoningEffort};
}

function key(value) {
  if (typeof value !== 'string' || /[\r\n]/.test(value) || !/^[\x21-\x7e]{1,8192}$/.test(value.trim())) {
    throw invalid('请填写有效的 API Key。');
  }
  return value.trim();
}

function checkFields(fields, apiKey) {
  if (Object.values(fields).some(field => field.includes(apiKey))) throw invalid('Key 只能填写在专用输入框中。');
}

// Only this module resolves a saved desktop Key. Its public status is rebuilt
// from validated fields, never copied from a credential-store result.
export function createDesktopProvider({store, rememberSecret} = {}) {
  if (store === undefined) {
    try { store = createDesktopAiKeyStore({rememberSecret}); }
    catch { store = null; } // The current window can still use an entered Key.
  }
  const temporary = store?.temporary === true;
  const available = Boolean(store && !temporary);
  const describe = fields => ({saved:Boolean(fields), available, temporary, ...fields});

  function remember(value) {
    if (typeof value !== 'string' || !value) return;
    rememberSecret?.(value);
    if (value.trim() !== value) rememberSecret?.(value.trim());
  }

  async function load() {
    if (!store) return null;
    try {
      const value = await store.load();
      if (value == null) return null;
      remember(value.apiKey);
      const apiKey = key(value.apiKey), fields = settings(value);
      checkFields(fields, apiKey);
      return {apiKey, fields};
    } catch {
      throw storageError('无法读取已加密的 AI 设置。请清除后重新设置。');
    }
  }

  async function prepare(config, saving = false) {
    remember(config?.apiKey);
    if (!config || Array.isArray(config) || config.enabled !== true ||
        (config.useSavedKey !== undefined && typeof config.useSavedKey !== 'boolean')) {
      throw invalid('请先确认 AI 服务设置。');
    }
    const fields = settings(config);
    const campus = known(fields.baseUrl);
    if (campus ? config.campusOnly !== true || config.provider !== undefined
      : config.provider !== 'external' || (config.campusOnly !== undefined && config.campusOnly !== false)) {
      throw invalid('服务地址已变更，请重新确认 AI 设置。');
    }
    if (saving && !campus && !fields.model) throw invalid('请填写文字模型 ID，或先读取模型列表。');
    const fromSaved = config.useSavedKey === true;
    if (fromSaved && config.apiKey !== undefined) throw invalid('请仅使用一种 API Key 来源。');
    const entered = fromSaved ? undefined : key(config.apiKey);
    const saved = await load();
    if ((fromSaved || saved?.apiKey === entered) && saved?.fields.baseUrl !== fields.baseUrl) {
      throw invalid('此地址没有对应的已保存 Key，请重新填写。');
    }
    const apiKey = fromSaved ? saved.apiKey : entered;
    checkFields(fields, apiKey);
    if (saved && saved.apiKey !== apiKey) checkFields(fields, saved.apiKey);
    return {fields, apiKey};
  }

  return {
    async status() { return describe((await load())?.fields); },
    async save(config) {
      const {fields, apiKey} = await prepare(config, true);
      if (!available) throw storageError('当前无法加密保存 API Key，请取消勾选“在此设备记住”后继续。');
      try { await store.save({...fields, apiKey}); }
      catch { throw storageError('无法加密保存 AI 设置，请检查系统凭据服务。'); }
      return describe(fields);
    },
    async clear() {
      try { await store?.clear(); }
      catch { throw storageError('无法清除本机保存的 AI 设置。'); }
      return describe();
    },
    async resolve(config) {
      const {fields, apiKey} = await prepare(config);
      const {baseUrl, model, visionModel, reasoningEffort} = fields;
      const common = {enabled:true, baseUrl, apiKey, useSavedKey:false, model};
      return known(baseUrl)
        ? {...common, campusOnly:true, reasoningEffort, ...(visionModel ? {visionModel} : {})}
        : {...common, provider:'external', visionModel:visionModel || model};
    },
  };
}
