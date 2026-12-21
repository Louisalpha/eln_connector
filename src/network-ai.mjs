import {isIPv4, isIPv6} from 'node:net';
import {AiError} from './ai-transport.mjs';

// 可在此维护默认内置的学校 / 机构受信任 AI API 地址白名单；本机与局域网私网地址始终默认允许。
export const DEFAULT_ALLOWED_AI_BASE_URLS = Object.freeze([
  'http://console.cfff.fudan.edu.cn/token/v1',
  'https://console.cfff.fudan.edu.cn/token/v1',
]);

const forbiddenTarget = () => new AiError('AI 服务必须使用本机、局域网地址，或已加入白名单的学校 / 机构地址。');
const invalidAllowlistEntry = () => new AiError('白名单地址必须为有效的 http:// 或 https:// 地址，且不能包含通配符、账号密码或查询参数。');
const invalidAllowlistList = () => new AiError('AI 地址白名单格式无效，应为不超过 64 条有效地址的数组。');
export const networkError = () => new AiError('无法连接 AI 服务或连接已中断，请检查网络与服务地址。','NETWORK');

export function isPrivateAiAddress(address) {
  if (address === '::1') return true;
  if (!isIPv4(address)) return false;
  const [a, b] = address.split('.').map(Number);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function isStrictIPv4(host) {
  const parts = host.split('.');
  return parts.length === 4 && parts.every(part => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

function expandIPv6(address) {
  if (typeof address !== 'string' || !address || address.includes('%')) return null;
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part, allowIPv4Tail) => {
    if (!part) return [];
    const tokens = part.split(':');
    const groups = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (allowIPv4Tail && i === tokens.length - 1 && token.includes('.')) {
        if (!isStrictIPv4(token)) return null;
        const [a, b, c, d] = token.split('.').map(Number);
        groups.push((a << 8) | b, (c << 8) | d);
      } else if (/^[0-9a-f]{1,4}$/i.test(token)) {
        groups.push(Number.parseInt(token, 16));
      } else {
        return null;
      }
    }
    return groups;
  };
  const head = parsePart(halves[0], halves.length === 1);
  if (!head) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const tail = parsePart(halves[1], true);
  if (!tail || head.length + tail.length >= 8) return null;
  return [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail];
}

function isRoutableAiAddress(address) {
  if (isPrivateAiAddress(address)) return true;
  if (isIPv4(address)) {
    const [a, b] = address.split('.').map(Number);
    return a !== 0 && !(a === 169 && b === 254) && a < 224;
  }
  if (isIPv6(address)) {
    const groups = expandIPv6(address);
    if (!groups || groups.every(group => group === 0)) return false;
    if ((groups[0] & 0xffc0) === 0xfe80 || (groups[0] & 0xff00) === 0xff00) return false;
    if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 &&
        groups[4] === 0 && groups[5] === 0xffff) {
      const ipv4 = [(groups[6] >> 8) & 0xff, groups[6] & 0xff, (groups[7] >> 8) & 0xff, groups[7] & 0xff].join('.');
      return isRoutableAiAddress(ipv4);
    }
    return true;
  }
  return false;
}

function parseEndpoint(raw, errorFactory) {
  if (typeof raw !== 'string') throw errorFactory();
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) throw errorFactory();
  // Check the authority before WHATWG URL normalizes integer, hex and octal IPv4 spellings.
  const match = /^https?:\/\/(\[::1\]|[a-z0-9.-]+)(?::([0-9]+))?(\/[a-z0-9_./-]*)?$/i.exec(trimmed);
  if (!match) throw errorFactory();
  if (match[2] !== undefined && (/^0/.test(match[2]) || Number(match[2]) > 65535)) throw errorFactory();
  const rawPath = match[3] || '';
  if (rawPath.includes('//') || rawPath.split('/').some(segment => segment === '.' || segment === '..')) {
    throw errorFactory();
  }
  const hostname = match[1].toLowerCase();
  const ipv4 = isStrictIPv4(hostname);
  const labels = hostname.split('.');
  if (hostname !== '[::1]' && !ipv4) {
    const validDomain = labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
      !/^(?:0x[0-9a-f]+|\d+)$/i.test(hostname) && !(labels.length > 1 && /^\d+$/.test(labels.at(-1)));
    if (!validDomain) throw errorFactory();
  }
  let url;
  try { url = new URL(trimmed); } catch { throw errorFactory(); }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' ||
      url.hostname !== hostname) {
    throw errorFactory();
  }
  const pathPrefix = url.pathname.replace(/\/+$/, '');
  return { url, hostname, labels, ipv4, pathPrefix };
}

export function normalizeAllowedAiBaseUrl(raw) {
  const { url, hostname, ipv4, pathPrefix } = parseEndpoint(raw, invalidAllowlistEntry);
  if (ipv4 && !isRoutableAiAddress(hostname)) throw invalidAllowlistEntry();
  return url.origin + pathPrefix;
}

export function normalizeAllowedAiBaseUrls(list) {
  if (!Array.isArray(list) || list.length > 64) throw invalidAllowlistList();
  const seen = new Set();
  for (const item of list) seen.add(normalizeAllowedAiBaseUrl(item));
  return Object.freeze([...seen]);
}

function parseAllowlistRules(allowedBaseUrls) {
  return normalizeAllowedAiBaseUrls(allowedBaseUrls).map(entry => {
    const parsed = new URL(entry);
    return { origin: parsed.origin, pathPrefix: parsed.pathname.replace(/\/+$/, '') };
  });
}

export function apiBase(raw, allowedBaseUrls) {
  const allowlistRules = parseAllowlistRules(allowedBaseUrls);
  const { url, hostname, labels, ipv4, pathPrefix } = parseEndpoint(raw, forbiddenTarget);
  const prefix = pathPrefix.endsWith('/v1') ? pathPrefix : pathPrefix + '/v1';
  url.pathname = prefix + '/';
  const allowPublicDns = allowlistRules.some(rule =>
    url.origin === rule.origin &&
    (rule.pathPrefix === '' || prefix === rule.pathPrefix || prefix.startsWith(rule.pathPrefix + '/')));
  if (!allowPublicDns) {
    const named = !ipv4 && (labels.length === 1 || labels.at(-1) === 'local');
    if (hostname !== '[::1]' && !isPrivateAiAddress(hostname) && !named) throw forbiddenTarget();
  }
  return { url, allowPublicDns };
}

export async function pinAddress(host, resolve, allowPublicDns = false) {
  if (allowPublicDns ? isRoutableAiAddress(host) : isPrivateAiAddress(host)) {
    return [{ address: host, family: isIPv6(host) ? 6 : 4 }];
  }
  if (isIPv4(host) || isIPv6(host)) throw forbiddenTarget();
  let records;
  try { records = await resolve(host, { all: true, verbatim: true }); }
  catch { throw networkError(); }
  const validAddress = allowPublicDns ? isRoutableAiAddress : isPrivateAiAddress;
  if (!Array.isArray(records) || !records.length || records.some(record =>
    !record || !validAddress(record.address) ||
    record.family !== (isIPv6(record.address) ? 6 : 4))) throw forbiddenTarget();
  return records.map(({ address, family }) => ({ address, family }));
}

const externalError = message => new AiError(message, 'EXTERNAL_CONFIG');
export function externalEndpoint(raw) {
  let base;
  try {
    base = normalizeAllowedAiBaseUrl(raw);
    if (!base.startsWith('https://') || /\/(?:chat\/completions|completions|models|responses)$/i.test(base)) {
      throw Error();
    }
    if (!base.endsWith('/v1')) base = normalizeAllowedAiBaseUrl(base + '/v1');
  } catch {
    throw externalError('请填写外部服务的 HTTPS 基础地址，例如 https://api.example.com/v1。不要填写密钥、参数或具体接口。');
  }
  if (DEFAULT_ALLOWED_AI_BASE_URLS.some(value => new URL(value).hostname === new URL(base).hostname)) {
    throw externalError('复旦 CFFF 请使用校内设置，外部服务需单独填写地址和 Key。');
  }
  return base;
}

// Build an exact allowlist for just this request. Never copy arbitrary input
// fields (saved credentials, resolver, logs, workflow, allowlist) into a client.
export function networkConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      config.provider !== 'external' || config.enabled !== true ||
      (config.campusOnly !== undefined && config.campusOnly !== false) ||
      (config.useSavedKey !== undefined && config.useSavedKey !== false)) {
    throw externalError('外部服务须单独启用并输入独立 Key，不能使用已保存的校内 Key。');
  }
  const baseUrl = externalEndpoint(config.baseUrl);
  const apiKey = typeof config.apiKey === 'string' ? config.apiKey.trim() : '';
  if (!/^[\x21-\x7e]{1,8192}$/.test(apiKey) || /[\r\n]/.test(config.apiKey)) {
    throw externalError('请填写有效的外部 API Key。');
  }
  function id(value, label) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9_.:/@+-]{1,200}$/.test(value.trim()) || /[\r\n]/.test(value)) {
      throw externalError('请填写有效的外部' + label + '模型 ID。');
    }
    return value.trim();
  }
  const model = id(config.model, '文字');
  const visionModel = id(config.visionModel, '图片');
  if ([baseUrl, model, visionModel].some(value => value.includes(apiKey))) {
    throw externalError('外部 Key 只能填写在专用输入框中。');
  }
  return {
    provider: 'external', enabled: true, baseUrl, apiKey, model, visionModel,
    allowedBaseUrls: Object.freeze([baseUrl]), workflow: 'adaptive', reasoningEffort: 'auto',
  };
}
