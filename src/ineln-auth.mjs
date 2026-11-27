import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { gzipSync, gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { emitLog } from './runtime-logger.mjs';

export const DEFAULT_AUTH_BASE = 'https://fdljzplug.integle.com';
export const DEFAULT_ELN_BASE = 'https://fdljzeln.integle.com';
export const HTML_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
export const ACCEPT_LANGUAGE = 'zh-CN,zh;q=0.9,en;q=0.8';
export const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';
const redirects = new Set([301, 302, 303, 307, 308]);
const writeAction = /(?:^|\/|-|_)(?:del|delete|remove|save|submit|sign|upload|new-exp|add-module|lock|archive)(?:$|\/|-|_)/i;
const preferenceCookies = new Set(['ldap_check', 'page_type', 'eln_page_limit', 'lock_interval',
  'center_language', 'language', 'lang', 'last_active_time', 'um_distinctid']);

export class AuthError extends Error {}

function unsafeSsoRoute(value) {
  // Test the route as received and decoded; percent-encoded action separators remain significant.
  for (let depth = 0; depth <= 8; depth++) {
    if (writeAction.test(value) || /[\\\x00-\x1f]/.test(value)) return true;
    const decoded = value.replace(/%([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    if (decoded === value) return false;
    value = decoded;
  }
  return true;
}

export function validatedOrigin(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Invalid inELN origin.'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' ||
      url.search || url.hash) throw new Error('Invalid inELN origin.');
  return url;
}

export function assertPlugLoginEndpoint(url) {
  if (url instanceof URL && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash) {
    if (url.pathname === '/site/login' && !url.search) return 'site/login';
    if (url.pathname === '/site/login-account') {
      if (!url.search) return 'site/login-account';
      if (url.searchParams.size === 1 && url.searchParams.has('referer')) {
        validatedOrigin(url.searchParams.get('referer'));
        return 'site/login-account';
      }
    }
  }
  throw new Error('Endpoint is outside the Plug login route allowlist.');
}

export class MfaRequiredError extends Error {
  constructor(challenge) {
    super('需要输入邮箱收到的四位验证码。');
    this.challenge = challenge;
  }
}

function loadCookie(cookieHeader, cookieFilePath) {
  let raw = cookieHeader;
  if (raw === undefined) {
    const path = cookieFilePath ?? (process.env.INELN_COOKIE_FILE || undefined);
    if (path !== undefined) {
      if (typeof path !== 'string' || !path.trim()) throw new Error('Invalid local connection settings.');
      try { raw = readFileSync(path, 'utf8'); } catch { throw new Error('Could not read local connection settings.'); }
    } else raw = process.env.INELN_COOKIE;
  }
  const bad = () => { throw new Error('Invalid local connection settings.'); };
  if (typeof raw !== 'string') bad();
  const pairs = raw.trim().split(/\r\n|\r|\n/).flatMap(line =>
    line.trim().replace(/^Cookie\s*:\s*/i, '').split(';').map(pair => pair.trim())).filter(Boolean);
  if (!pairs.length) bad();
  return pairs.join('; ');
}

// Refuse the response instead of editing an identifier, HTML fragment or signed resource URL.
function rejectReflection(result, markers) {
  const reject = () => { throw new Error('inELN response cannot be returned safely. Re-read before retrying a write.'); };
  const fixedFields = new Set(['status', 'data', 'html', 'ok', 'success', 'code', 'error', 'url', 'original', 'title', 'state', 'tempData']);
  const statusFields = new Set(['status', 'ok', 'success', 'code', 'error', 'state']);
  const stack = [result];
  const visited = new Set();
  while (stack.length) {
    const value = stack.pop();
    if (typeof value === 'string') {
      for (const secret of markers) if (value.includes(secret)) reject();
      // A reflected wire payload can contain credentials inside its compressed JSON.
      if (value.startsWith('H4sI')) {
        try {
          if (value.length > (9.5 * 1024 * 1024)) reject();
          const decoded = gunzipSync(Buffer.from(value, 'base64'), { maxOutputLength: 128 * 1024 * 1024 });
          stack.push(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded)));
        } catch { reject(); }
      }
    } else if (value && typeof value === 'object') {
      if (visited.has(value)) continue;
      visited.add(value);
      for (const [key, child] of Object.entries(value)) {
        if (/^(?:set-cookie|cookie|authorization|password|passwd|mfa_?key)$/i.test(key) && child) reject();
        if (!Array.isArray(value) && !fixedFields.has(key)) stack.push(key);
        if (statusFields.has(key) && [true, false, 0, 1, 200, '0', '1', '200', 'SUCCESS', 'true', 'success', 'ok'].includes(child)) continue;
        if (typeof child !== 'object' && markers.has(String(child))) reject();
        stack.push(child);
      }
    }
  }
}

function secretGuard(rememberSecret) {
  const markers = new Set();
  function remember(value) {
    if (typeof value !== 'string' || !value) return;
    const forms = new Set([value]);
    try { forms.add(decodeURIComponent(value)); } catch { /* Cookie values can be opaque. */ }
    for (const form of forms) {
      if (!form) continue;
      if (!markers.has(form)) rememberSecret?.(form);
      markers.add(form);
      try { markers.add(encodeURIComponent(form)); } catch { /* Malformed unicode has no URI representation. */ }
      markers.add(form.replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[char]));
    }
  }
  return {
    remember,
    cookie(name, value) {
      const unquoted = value.replace(/^"(.*)"$/, '$1');
      if (preferenceCookies.has(name.toLowerCase()) || /^hm_l(?:vt|pvt)_/i.test(name)) return;
      if (unquoted.length < 6) { rememberSecret?.(unquoted); return; }
      remember(name + '=' + value);
      remember(unquoted);
    },
    assertSafeResult(value) { rejectReflection(value, markers); return value; },
  };
}

function parsePair(pair) {
  const eq = pair.indexOf('=');
  if (eq < 1 || !/^[!#$%&'*+.^_|~\x60\w-]+$/.test(pair.slice(0, eq)) || /[\x00-\x1f\x7f]/.test(pair)) {
    throw new Error('Invalid local connection settings.');
  }
  return [pair.slice(0, eq), pair.slice(eq + 1).trim()];
}

function cookieJar(guard) {
  const cookies = new Map();
  const domainMatches = (host, domain) => host === domain || host.endsWith('.' + domain);
  function store(url, pair, attributes = {}) {
    const [name, value] = parsePair(pair);
    guard.cookie(name, value);
    if (name.toLowerCase() === 'last_active_time') return;
    const domain = (attributes.domain || url.hostname).replace(/^\./, '').toLowerCase();
    // Shared-domain cookies are useful on sibling Plug and ELN hosts. Reject single-label parent domains.
    if (!domainMatches(url.hostname, domain) || (domain !== url.hostname && (!domain.includes('.') || isIP(url.hostname)))) return;
    const parentPath = url.pathname.slice(0, url.pathname.lastIndexOf('/')) || '/';
    const path = attributes.path?.startsWith('/') ? attributes.path : parentPath;
    const key = JSON.stringify([name, domain, path]);
    let expires = Date.parse(attributes.expires);
    if (/^-?\d+$/.test(attributes['max-age'] ?? '')) expires = Date.now() + Number(attributes['max-age']) * 1000;
    if (expires <= Date.now()) { cookies.delete(key); return; }
    cookies.set(key, { name, value, domain, path, hostOnly: !attributes.domain, secure: Object.hasOwn(attributes, 'secure'), expires });
  }
  function entries(url) {
    return [...cookies.values()].filter(cookie => !(cookie.expires <= Date.now()) &&
      (!cookie.secure || url.protocol === 'https:') &&
      (cookie.hostOnly ? url.hostname === cookie.domain : domainMatches(url.hostname, cookie.domain)) &&
      (url.pathname === cookie.path || url.pathname.startsWith(cookie.path.endsWith('/') ? cookie.path : cookie.path + '/')))
      .sort((a, b) => b.path.length - a.path.length);
  }
  return {
    seed(url, header) {
      guard.remember(header);
      for (const pair of header.split(';')) store(url, pair.trim(), { path: '/' });
    },
    ingest(url, response) {
      const headers = response?.headers;
      const lines = headers?.getSetCookie?.() ?? (headers?.get?.('set-cookie') || '').split(/,(?=\s*[^;,\s=]+=)/);
      for (const line of lines.filter(Boolean)) {
        const [pair, ...attrs] = line.split(';').map(part => part.trim());
        const attributes = Object.create(null);
        for (const attr of attrs) {
          const eq = attr.indexOf('=');
          attributes[(eq < 0 ? attr : attr.slice(0, eq)).toLowerCase()] = eq < 0 ? '' : attr.slice(eq + 1);
        }
        store(url, pair, attributes);
      }
    },
    headerFor: url => entries(url).map(cookie => cookie.name + '=' + cookie.value).join('; '),
    get: (url, name) => entries(url).find(cookie => cookie.name === name)?.value,
  };
}

export function createCookieSession({ baseUrl, cookieHeader, cookieFilePath, rememberSecret }) {
  const guard = secretGuard(rememberSecret);
  guard.remember(cookieHeader);
  const jar = cookieJar(guard);
  jar.seed(validatedOrigin(baseUrl), loadCookie(cookieHeader, cookieFilePath));
  return { headerFor: jar.headerFor, ingest: jar.ingest, assertSafeResult: guard.assertSafeResult };
}

function mfaFields(info) {
  if (!info || typeof info !== 'object' || Array.isArray(info)) throw new AuthError('无效的验证码上下文。');
  const fields = Object.create(null);
  for (const [key, value] of Object.entries(info)) {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(key) || ['__proto__','constructor','prototype'].includes(key) ||
        !['string','number','boolean'].includes(typeof value)) throw new AuthError('无效的验证码上下文。');
    fields[key] = value;
  }
  return fields;
}

export function createAuthSession(options = {}) {
  const credentials = options.credentials ?? options;
  const { account, password } = credentials;
  const {onLog, rememberSecret} = options;
  let mfaKey = credentials.mfaKey ?? '';
  if (typeof account !== 'string' || !account.trim() || typeof password !== 'string' || !password ||
      typeof mfaKey !== 'string') throw new AuthError('请填写账号与密码。');
  let auth, eln;
  try {
    auth = validatedOrigin(options.authBase ?? DEFAULT_AUTH_BASE);
    eln = validatedOrigin(options.elnBase ?? options.baseUrl ?? process.env.INELN_BASE_URL ?? DEFAULT_ELN_BASE);
  } catch { throw new AuthError('鹰谷登录站点或 ELN 站点地址无效。'); }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const guard = secretGuard(rememberSecret);
  const jar = cookieJar(guard);
  rememberSecret?.(account.trim());
  for (const value of [password, mfaKey]) guard.remember(value);
  let ready = false, pending, challenge, inFlight;
  let initialCodeInfo = credentials.mfaCodeInfo;
  let ldapCheck = 0;
  const loginUrl = new URL('/site/login', auth);
  const preflight = new URL('/site/login-account', auth);
  preflight.searchParams.set('referer', eln.href);
  assertPlugLoginEndpoint(preflight);
  assertPlugLoginEndpoint(loginUrl);

  async function send(url, { html = false, body, event } = {}) {
    const started = Date.now();
    const headers = { 'User-Agent': USER_AGENT, 'Accept-Language': ACCEPT_LANGUAGE, Accept: html ? HTML_ACCEPT : 'application/json, text/javascript, */*; q=0.01' };
    if (!html) headers['X-Requested-With'] = 'XMLHttpRequest';
    if (body) Object.assign(headers, { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', Origin: auth.origin, Referer: preflight.href });
    const cookie = jar.headerFor(url);
    if (cookie) headers.Cookie = cookie;
    let response;
    try {
      response = await fetchImpl(url.href, { method: body ? 'POST' : 'GET', headers, body, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    } catch {
      emitLog(onLog, 'error', event, {durationMs:Date.now()-started, ok:false});
      throw new AuthError('无法连接登录站点，请检查网络连接。');
    }
    const ok = Boolean(response?.ok || redirects.has(response?.status));
    if (event !== 'auth.check' || !ok) {
      emitLog(onLog, ok ? 'info' : 'warn', event, {durationMs:Date.now()-started, ok,
        ...(Number.isInteger(response?.status) ? {status:response.status} : {})});
    }
    if (!response || response.redirected || (response.url && response.url !== url.href)) throw new AuthError('登录服务返回了无效地址。');
    try { jar.ingest(url, response); } catch { throw new AuthError('登录站点返回的会话信息无效。'); }
    return response;
  }
  async function json(response) {
    if (!response.ok) throw new AuthError('登录站点未确认请求（HTTP ' + response.status + '）。');
    try { return await response.json(); } catch { throw new AuthError('登录站点返回的格式无效。'); }
  }
  async function readPreflight() {
    let url = preflight;
    for (let hops = 0; ; hops++) {
      const response = await send(url, { html: true, event:'auth.preflight' });
      if (!redirects.has(response.status)) {
        if (!response.ok) {
          await response.body?.cancel();
          throw new AuthError('登录预检失败（HTTP ' + response.status + '）。');
        }
        let html;
        try { html = await response.text(); } catch { throw new AuthError('读取登录预检页面失败。'); }
        const inline = /\bLDAP_CHECK\s*=\s*["']?(\d+)["']?/.exec(html);
        return Number(inline?.[1] ?? jar.get(loginUrl, 'ldap_check') ?? 0);
      }
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location || hops >= 2) throw new AuthError('登录预检跳转异常，请检查登录站点。');
      try {
        url = new URL(location, url);
        if (url.origin !== auth.origin || assertPlugLoginEndpoint(url) !== 'site/login-account' ||
            (url.search && validatedOrigin(url.searchParams.get('referer')).origin !== eln.origin)) throw new Error();
      } catch { throw new AuthError('登录预检跳转超出允许范围。'); }
    }
  }
  async function sso() {
    let url = new URL('/', eln);
    for (let hops = 0; ; hops++) {
      const response = await send(url, { html: true, event:'auth.sso' });
      await response.body?.cancel();
      if (!redirects.has(response.status)) {
        if (!response.ok) throw new AuthError('账号验证通过，但 ELN 单点登录失败（HTTP ' + response.status + '）。');
        break;
      }
      const location = response.headers.get('location');
      if (!location || hops >= 8) throw new AuthError('ELN 单点登录跳转次数或地址异常。');
      try {
        url = new URL(location, url);
        const actions = url.searchParams.getAll('r');
        if (![auth.origin, eln.origin].includes(url.origin) || url.username || url.password ||
            [...url.searchParams.keys()].some(key => /^r(?:\[|\x00)/i.test(key)) || actions.length > 1 ||
            [url.pathname, ...actions].some(unsafeSsoRoute)) throw new Error();
      } catch {
        throw new AuthError('ELN 单点登录跳转超出允许范围。');
      }
      url.hash = '';
    }
    if (!jar.get(eln, 'integle_session')) throw new AuthError('账号验证通过，但未取得 ELN 会话。');
    const started = Date.now();
    const response = await send(new URL('/?r=site/is-login', eln), {event:'auth.check'});
    const status = await json(response);
    const ok = String(status?.status) === '1';
    emitLog(onLog, ok ? 'info' : 'warn', 'auth.check', {durationMs:Date.now()-started, ok, status:response.status});
    if (!ok) throw new AuthError('账号验证通过，但 ELN 未确认登录状态。');
  }

  async function authenticate(info) {
    ready = false;
    if (!pending) ldapCheck = await readPreflight();
    const encoded = ldapCheck === 1
      ? gzipSync(Buffer.from(password, 'utf8')).toString('base64') : createHash('md5').update(password, 'utf8').digest('hex');
    guard.remember(encoded);
    const form = new URLSearchParams({ account: account.trim(), password: encoded, mfa: mfaKey || '' });
    if (info) {
      const supplied = mfaFields(info);
      const fields = { ...supplied, ...pending, code: supplied.code };
      if (typeof fields.code !== 'string' || !/^\d{4}$/.test(fields.code)) throw new AuthError('邮箱验证码必须是四位数字。');
      guard.remember(fields.code);
      for (const [key, value] of Object.entries(fields)) form.set('mfaCodeInfo[' + key + ']', value);
    }
    const result = await json(await send(loginUrl, { body: form, event:'auth.login' }));
    const data = result?.data;
    if (data?.forbidden && !['0','false'].includes(data.forbidden)) throw new AuthError('鹰谷账号已被禁用，请联系管理员。');
    if (data?.message === 'code out off expire') throw new AuthError('邮箱验证码已过期，请重新发送验证码。');
    if (data?.email_verify != null && (!data.email_verify || ['0','false'].includes(data.email_verify))) {
      throw new AuthError('邮箱验证码不正确，请重新输入四位验证码。');
    }
    if (String(result?.status) !== '1') {
      if (data?.mfaVF != true) throw new AuthError('鹰谷账号或密码不正确。');
      if (!data.isVerifyCodeSend || ['0','false'].includes(data.isVerifyCodeSend)) {
        throw new AuthError('需要邮箱验证，但验证码邮件发送失败。请稍后再试。');
      }
      pending = mfaFields(data.codeInfo ?? {});
      for (const value of Object.values(pending)) if (typeof value === 'string') rememberSecret?.(value);
      emitLog(onLog, 'warn', 'auth.mfa');
      let email = typeof data.email === 'string' && data.email.includes('@') ? data.email : '';
      try { guard.assertSafeResult(email); } catch { email = ''; }
      const codeInfo = {};
      for (const [key, value] of Object.entries(pending)) {
        try { guard.assertSafeResult({ [key]: value }); }
        catch { continue; } // The in-process continuation still supplies private fields to Plug.
        codeInfo[key] = value;
      }
      challenge = guard.assertSafeResult({ mfaRequired: true, email, isVerifyCodeSend: Boolean(data.isVerifyCodeSend), codeInfo });
      return challenge;
    }
    pending = challenge = undefined;
    const nextKey = data?.mfa_key;
    if (typeof nextKey === 'string' && nextKey) { guard.remember(nextKey); mfaKey = nextKey; }
    await sso();
    if (nextKey && options.onMfaKey) {
      try { await options.onMfaKey(mfaKey); } catch { throw new AuthError('无法在本机保存登录验证信息。'); }
    }
    ready = true;
    return { authenticated: true };
  }
  function login(input = {}) {
    if (inFlight) return inFlight;
    if (ready) return Promise.resolve({ authenticated: true });
    const info = input.mfaCodeInfo ?? initialCodeInfo;
    if (challenge && !info) return Promise.resolve(challenge);
    initialCodeInfo = undefined;
    const started = Date.now();
    emitLog(onLog, 'info', 'auth.start');
    inFlight = authenticate(info).then(result => {
      if (result.authenticated) emitLog(onLog, 'info', 'auth.done', {durationMs:Date.now()-started});
      return result;
    }).catch(error => {
      emitLog(onLog, 'error', 'auth.failed', {durationMs:Date.now()-started});
      if (error instanceof AuthError) throw error;
      throw new AuthError('登录服务返回的验证信息无效，请重新登录。');
    }).finally(() => { inFlight = undefined; });
    return inFlight;
  }
  return {
    baseUrl: eln.href, login,
    async resendMfa() {
      if (ready || inFlight) throw new AuthError('当前无法重新发送验证码。');
      pending = challenge = initialCodeInfo = undefined;
      return login();
    },
    async ensureLogin() {
      const result = await login();
      if (result.mfaRequired) throw new MfaRequiredError(result);
    },
    async renew() {
      ready = false;
      const result = await login();
      if (result.mfaRequired) throw new MfaRequiredError(result);
    },
    headerFor: jar.headerFor, ingest: jar.ingest, assertSafeResult: guard.assertSafeResult,
  };
}
