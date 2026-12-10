import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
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

export class KeychainAccessError extends Error {}
const keychainErrors = new Map([
  [-128, '已取消钥匙串授权。请重试，并在系统提示时允许访问。'],
  [-25293, '钥匙串未授权。请解锁“登录”钥匙串，然后重试。'],
  [-25308, '钥匙串需要交互。请在 Mac 图形桌面打开助手，解锁“登录”钥匙串后重试。'],
  [100001, 'macOS 拒绝访问钥匙串。请用当前用户在 Finder 中打开 Start-InELN.command 后重试。'],
]);

function runHelper({ command, args, stdin }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '', diagnostic = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-1024); });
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
      else {
        const status = /Keychain OSStatus (-?\d+)/.exec(diagnostic);
        const message = command === '/usr/bin/osascript' && status && keychainErrors.get(Number(status[1]));
        if (message) reject(new KeychainAccessError(message));
        else fail();
      }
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

// Keep each optional CLI store separate, just as separate DPAPI files are on Windows.
function macKeychain(filePath, provider, protectedCredentials) {
  const service = 'com.integle.eln-connector' + (filePath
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
  return createProtectedStore(options, credentials);
}

export function createAiSettingsStore(options) {
  return createProtectedStore(options, value => {
    if (!value || !['baseUrl','apiKey','model'].every(key => typeof value[key] === 'string') ||
        value.baseUrl.length > 2048 || value.model.length > 512 || value.apiKey.length > 8192) {
      throw new Error('AI 设置格式无效。');
    }
    return {baseUrl:value.baseUrl.trim(), apiKey:value.apiKey, model:value.model.trim()};
  });
}

function createProtectedStore({filePath, platform = process.platform, provider = runHelper, onLog, rememberSecret}, validate) {
  function protectedCredentials(value) {
    const checked = validate(value);
    for (const field of Object.values(checked)) rememberSecret?.(field);
    return checked;
  }
  if (platform !== 'darwin') filePath ??= defaultCredentialPath();
  const store = platform === 'darwin' ? macKeychain(filePath, provider, protectedCredentials) : {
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
