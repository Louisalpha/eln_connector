import childProcess from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {cleanPages} from './image-pages.mjs';
import {LibraryError} from './library-store.mjs';

const script = fileURLToPath(new URL('workbuddy-images.ps1', import.meta.url));
const macScript = fileURLToPath(new URL('macos-imaging.js', import.meta.url));
function diagnostic(message, status) {
  const error = new LibraryError(message, status);
  error.stack = error.name + ' ' + message;
  return error;
}
const unavailable = () => diagnostic('无法生成图片副本。原图已留在本机，请在审阅页打开。', 422);
const stopped = () => diagnostic('图片处理已停止。原图已保留。', 409);
const invalidDetail = () => diagnostic('局部位置仅接受 x、y 两个 0 至 1000 的整数。', 400);
let running = 0;
const valid = bytes => Buffer.isBuffer(bytes) && bytes.length >= 12 && bytes.length <= 20 * 1024 * 1024 &&
  (bytes.readUInt16BE() === 0xffd8 || bytes.readBigUInt64BE() === 0x89504e470d0a1a0an ||
    (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP'));

// Only validated decimal coordinates cross the command line. Neither the
// original name nor any image data is written to a temporary file.
function parameters(options) {
  function fields(value, allowed) {
    if (!value || typeof value !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) throw invalidDetail();
    const result = Object.create(null);
    for (const key of Reflect.ownKeys(value)) {
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (!allowed.includes(key) || !field?.enumerable || !Object.hasOwn(field, 'value')) throw invalidDetail();
      result[key] = field.value;
    }
    return result;
  }
  try {
    const {signal, detail} = fields(options, ['signal', 'detail']);
    if (detail === undefined) return {signal, args: []};
    const {x, y} = fields(detail, ['x', 'y']);
    if (![x, y].every(n => Number.isInteger(n) && n >= 0 && n <= 1000)) throw invalidDetail();
    return {signal, args: [String(x), String(y)]};
  } catch { throw invalidDetail(); }
}

export async function readWorkBuddyImage(bytes, options = {}) {
  const {signal, args} = parameters(options);
  if (signal != null && !(signal instanceof AbortSignal)) throw unavailable();
  if (signal?.aborted) throw stopped();
  const mac = process.platform === 'darwin';
  if (!valid(bytes) || (!mac && process.platform !== 'win32')) throw unavailable();
  if (running >= 2) throw diagnostic('正在处理其他图片，请稍后重试。', 409);
  const system = process.env.SystemRoot || 'C:\\Windows';
  const executable = mac ? '/usr/bin/osascript' : path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const invocation = mac ? ['-l', 'JavaScript', macScript, 'image', ...args] :
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', script, ...args];
  const env = mac ? {PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8'} : {SystemRoot: system, WINDIR: system};
  if (!mac) for (const key of ['TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramData']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = childProcess.spawn(executable, invocation,
        {shell: false, windowsHide: true, cwd: path.dirname(script), env, stdio: ['pipe', 'pipe', 'ignore']});
    } catch { reject(unavailable()); return; }
    running++;
    const chunks = [];
    let length = 0, settled = false;
    const cancel = () => finish(stopped());
    const fail = () => finish(unavailable());
    const timer = setTimeout(fail, 30000);
    function finish(error, page) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      if (error) {
        try { if (child.exitCode === null) child.kill(); } catch { /* no system diagnostics */ }
        reject(error);
      } else resolve(page);
    }
    child.once('error', fail);
    child.once('close', code => {
      running--;
      if (settled) return;
      if (code !== 0 || !length) return fail();
      try {
        const data = Buffer.concat(chunks, length);
        const mime = data[0] === 0x89 ? 'image/png' : 'image/jpeg';
        if (args.length && (mime !== 'image/png' || data.readUInt32BE(16) > 1536 || data.readUInt32BE(20) > 1024)) return fail();
        const [page] = cleanPages(['data:' + mime + ';base64,' + data.toString('base64')]);
        finish(null, page);
      } catch { fail(); }
    });
    if (!child.stdin || !child.stdout) return fail();
    child.stdin.once('error', fail);
    child.stdout.once('error', fail);
    child.stdout.on('data', chunk => {
      if (settled) return;
      length += chunk.length;
      if (length > 2800 * 1024) return fail();
      chunks.push(chunk);
    });
    signal?.addEventListener('abort', cancel, {once: true});
    if (signal?.aborted) return cancel();
    try { child.stdin.end(bytes); } catch { fail(); }
  });
}
