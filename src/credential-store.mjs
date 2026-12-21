import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitLog } from './runtime-logger.mjs';

const maxPayload = 128 * 1024;
const commonScript = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Security',
  '$inputBytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())',
  '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
];

function runHelper({ command, args, stdin }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
    });
    let output = '';
    const timer = setTimeout(() => child.kill(), 30000);
    function fail() {
      clearTimeout(timer);
      reject(new Error('系统凭据保护操作失败。'));
    }
    child.once('error', fail);
    child.stdin.once('error', () => { child.kill(); fail(); });
    child.stdout.setEncoding('ascii');
    child.stdout.on('data', chunk => {
      if (output.length + chunk.length > maxPayload) { child.kill(); fail(); }
      else output += chunk;
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(output);
      else fail();
    });
    child.stdin.end(stdin, 'ascii');
  });
}

function base64(value) {
  if (typeof value !== 'string' || value.length > maxPayload) throw new Error();
  const trimmed = value.trim();
  if (!trimmed || Buffer.from(trimmed, 'base64').toString('base64') !== trimmed) throw new Error();
  return trimmed;
}

async function dpapi(provider, mode, input) {
  try {
    const operation = mode === 'encrypt' ? 'Protect' : 'Unprotect';
    const script = [...commonScript,
      '$result = [System.Security.Cryptography.ProtectedData]::' + operation + '($inputBytes, $null, $scope)',
      '[Console]::Out.Write([Convert]::ToBase64String($result))',
    ].join('\r\n');
    return base64(await provider({
      mode, command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', script],
      stdin: base64(input),
    }));
  } catch {
    throw new Error('Windows 当前用户的凭据加解密失败。');
  }
}

function credentials(value) {
  if (!value || typeof value.account !== 'string' || !value.account.trim() ||
      typeof value.password !== 'string' || !value.password ||
      (value.mfaKey != null && typeof value.mfaKey !== 'string')) {
    throw new Error('凭据需要账号和密码。');
  }
  return {account: value.account, password: value.password, ...(value.mfaKey ? {mfaKey: value.mfaKey} : {})};
}

export function defaultCredentialPath() {
  if (!process.env.LOCALAPPDATA) throw new Error('未找到本机用户的 LOCALAPPDATA。');
  return path.join(process.env.LOCALAPPDATA, 'InELNAssistant', 'credentials.dpapi.json');
}

// Only the fixed, local config directory is accepted at startup. WorkBuddy
// can review without a provider and can use either valid file set alone.
export async function loadSessionStores(folder,allowedBases,{independent=false}={}) {
  async function plain(name) {
    const file=path.join(folder,name);
    const stat=await lstat(file);
    if (!stat.isFile() || stat.nlink!==1 || stat.size>16384) throw Error();
    return (await readFile(file,'utf8')).replace(/^\uFEFF/,'').replace(/[\r\n]+$/,'');
  }
  function session(value) {
    return {
      temporary:true,
      async has(){return Boolean(value);},
      async load(){return value?{...value}:null;},
      async save(next){value={...next};},
      async clear(){value=null;},
    };
  }
  async function provider() {
    const baseUrl=(await plain('base_url.txt')).trim().replace(/\/+$/,'');
    if (!allowedBases.includes(baseUrl)) throw Error();
    const apiKey=(await plain('api.txt')).trim();
    if (!/^[\x21-\x7e]{1,8192}$/.test(apiKey)) throw Error();
    return session({baseUrl,apiKey,model:''});
  }
  async function login() {
    const lines=(await plain('eln_password.txt')).split(/\r?\n/);
    if (lines.length!==2) throw Error();
    const account=/^\s*(?:账号|邮箱|帐户|账户|用户名|account|username)\s*[:=：]\s*(.+)$/i.exec(lines[0])?.[1].trim();
    const password=/^\s*(?:密码|password)\s*[:=：]\s*(.+)$/i.exec(lines[1])?.[1];
    return session(credentials({account,password}));
  }
  if(independent) {
    const options={};
    try {options.store=await login();} catch { /* Fall back to the system credential store. */ }
    try {options.aiKeyStore=await provider();} catch { /* The optional API is disabled by default. */ }
    return options;
  }
  try {
    return {store:await login(),aiKeyStore:await provider()};
  } catch {
    throw Error('本机配置缺失或格式不正确。请核对三个配置文件，或直接使用普通启动器。');
  }
}

// Keep each optional CLI store separate, just as separate DPAPI files are on Windows.
function macKeychain(filePath, provider, protectedCredentials, suffix) {
  const service = 'com.integle.eln-connector' + suffix + (filePath
    ? '.' + createHash('sha256').update(path.resolve(filePath)).digest('hex') : '');
  const helper = fileURLToPath(new URL('../launcher/keychain.js', import.meta.url));
  const invoke = async (mode, value) => {
    const input = value ? Buffer.from(JSON.stringify(protectedCredentials(value)), 'utf8') : null;
    try {
      if (input && input.length > maxPayload * 0.75) throw new Error();
      return (await provider({command:'/usr/bin/osascript', args:['-l','JavaScript',helper,mode,service],
        stdin:input?.toString('base64') ?? ''})).trim();
    } finally { input?.fill(0); }
  };
  return {
    async has() { return await invoke('has') === 'present'; },
    async load() {
      const result = await invoke('load');
      if (result === 'missing') return null;
      const bytes = Buffer.from(base64(result), 'base64');
      try { return protectedCredentials(JSON.parse(bytes.toString('utf8'))); }
      finally { bytes.fill(0); }
    },
    async save(value) { await invoke('save', value); },
    async clear() { await invoke('clear'); },
  };
}

export function createCredentialStore(options = {}) {
  return encryptedStore(options,credentials,'');
}

// A distinct credential scope prevents a login update or logout from replacing
// the model key. No plaintext fallback, even if a system helper is unavailable.
export function createAiKeyStore(options = {}) {
  const platform=options.platform ?? process.platform;
  if (!['win32','darwin'].includes(platform)) throw Error('当前系统不支持加密保存校内 API Key。');
  const filePath=options.filePath ?? (platform==='darwin' ? undefined :
    path.join(path.dirname(defaultCredentialPath()),'campus-ai.dpapi.json'));
  return encryptedStore({...options,filePath},value=>{
    const {baseUrl,apiKey,model=''}=value ?? {};
    if (typeof baseUrl!=='string' || !baseUrl || typeof apiKey!=='string' || !/^[\x21-\x7e]{1,8192}$/.test(apiKey) ||
        typeof model!=='string' || model.length>256 || /[\x00-\x1f\x7f]/.test(model)) throw Error('校内模型凭据无效。');
    return {baseUrl,apiKey,model};
  },'.campus-ai');
}

// A desktop service selection must never replace the WorkBuddy/manual key or
// the ELN login. Only the encrypted envelope contains the URL and model IDs.
export function createDesktopAiKeyStore(options = {}) {
  const platform = options.platform ?? process.platform;
  if (!['win32','darwin'].includes(platform)) throw Error('当前系统不支持加密保存 API Key。');
  const filePath = options.filePath ?? (platform === 'darwin' ? undefined :
    path.join(path.dirname(defaultCredentialPath()), 'desktop-ai.dpapi.json'));
  return encryptedStore({...options, filePath}, value => {
    const {baseUrl, apiKey, model = '', visionModel = '', reasoningEffort = 'auto'} = value ?? {};
    if (typeof baseUrl !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(baseUrl) ||
        typeof apiKey !== 'string' || !/^[\x21-\x7e]{1,8192}$/.test(apiKey) ||
        ![model, visionModel, reasoningEffort].every(field => typeof field === 'string' && /^[\x21-\x7e]{0,200}$/.test(field))) {
      throw Error('AI 服务设置无效。');
    }
    return {baseUrl, apiKey, model, visionModel, reasoningEffort};
  }, '.desktop-ai');
}

function encryptedStore({ filePath, platform = process.platform, provider = runHelper, onLog, rememberSecret },validate,suffix) {
  function protectedCredentials(value) {
    const checked = validate(value);
    for (const field of suffix ? [checked.apiKey] : Object.values(checked)) rememberSecret?.(field);
    return checked;
  }
  if (platform !== 'darwin') filePath ??= defaultCredentialPath();
  const store = platform === 'darwin' ? macKeychain(filePath, provider, protectedCredentials, suffix) : {
    async has() {
      try { await access(filePath); return true; }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    },
    async save(value) {
      const input = Buffer.from(JSON.stringify(protectedCredentials(value)), 'utf8');
      let encrypted;
      try { encrypted = await dpapi(provider, 'encrypt', input.toString('base64')); }
      finally { input.fill(0); }
      rememberSecret?.(encrypted);
      await mkdir(path.dirname(filePath), { recursive: true });
      const temporary = filePath + '.' + randomUUID() + '.tmp';
      const handle = await open(temporary, 'wx', 0o600);
      try {
        try { await handle.writeFile(JSON.stringify({version: 1, encrypted}) + '\n'); }
        finally { await handle.close(); }
        await rename(temporary, filePath);
      } finally { await rm(temporary, {force: true}); }
    },
    async load() {
      let contents;
      try { contents = await readFile(filePath, 'utf8'); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      try {
        if (contents.length > maxPayload + 100) throw new Error();
        const envelope = JSON.parse(contents);
        if (envelope?.version !== 1) throw new Error();
        rememberSecret?.(envelope.encrypted);
        const output = await dpapi(provider, 'decrypt', envelope.encrypted);
        const plain = Buffer.from(output, 'base64');
        try { return protectedCredentials(JSON.parse(plain.toString('utf8'))); }
        finally { plain.fill(0); }
      } catch {
        throw new Error('无法读取已保存的 Windows 凭据。');
      }
    },
    async clear() { await rm(filePath, {force: true}); },
  };
  async function operation(method, ...args) {
    const start = Date.now();
    try {
      const result = await store[method](...args);
      emitLog(onLog, 'info', 'credentials.'+method, {durationMs:Date.now()-start, ok:true});
      return result;
    } catch (error) {
      emitLog(onLog, 'error', 'credentials.'+method, {durationMs:Date.now()-start, ok:false});
      throw error;
    }
  }
  return {has:store.has, save:value => operation('save',value), load:() => operation('load'), clear:() => operation('clear')};
}
