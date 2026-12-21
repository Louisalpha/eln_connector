import childProcess from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AiError } from './ai-transport.mjs';
import { cleanPages } from './image-pages.mjs';
import { maxTranscript } from './image-review.mjs';

const script=fileURLToPath(new URL('./windows-ocr.ps1',import.meta.url));
const macScript=fileURLToPath(new URL('./macos-imaging.js',import.meta.url));
const maxOutput=256*1024;
const diagnostics={
  UNAVAILABLE:'本机文字识别不可用，可手动录入核对稿。',
  INVALID:'请使用有效的 PNG 或 JPEG 预览图，每次最多 6 张。',
  FAILED:'本机未能识别图片，请更换图片或手动录入核对稿。',
  TIMEOUT:'本机文字识别超时，请分批处理。',
  LIMIT:'本机识别文本过长，请分批处理，每批最多 5 万字。',
};

// Do not propagate an OS error, a helper diagnostic or an AbortSignal
// reason. Each may include a private path, image content or a caller's data.
function failure(kind) {
  const error=kind==='ABORT'
    ? Object.assign(new Error('已停止本机文字识别。'),{name:'AbortError',code:'ABORT_ERR'})
    : new AiError(diagnostics[kind],'LOCAL_OCR_'+kind);
  error.stack=error.name+' '+error.message;
  return error;
}

function parsePages(raw,count) {
  const frames=raw.split(/\r?\n/);
  if (frames.pop()!=='' || frames.length!==count) throw failure('FAILED');
  const pages=frames.map(frame=>{
    if (!frame.startsWith('P')) throw failure('FAILED');
    const data=frame.slice(1), bytes=Buffer.from(data,'base64');
    if (bytes.toString('base64')!==data) throw failure('FAILED');
    let text;
    try { text=new TextDecoder('utf-8',{fatal:true}).decode(bytes); }
    catch { throw failure('FAILED'); }
    if (/[\0-\x08\x0b-\x1f\x7f]/.test(text)) throw failure('FAILED');
    return {text,lines:text?text.split('\n').length:0};
  });
  const text=pages.map(page=>page.text).filter(Boolean).join('\n\n');
  if (text.length>maxTranscript) throw failure('LIMIT');
  return {text,pages};
}

// Keep the existing entry point for both hosts. The platform-specific helper
// only receives validated pixels on stdin. No image, path chosen by
// the caller, token, or script fragment is ever inserted into the command line.
export async function readWindowsPages(pages,{signal}={}) {
  if (signal!=null && !(signal instanceof AbortSignal)) throw failure('FAILED');
  if (signal?.aborted) throw failure('ABORT');
  let images;
  try { images=cleanPages(pages); }
  catch { throw failure('INVALID'); }
  if (images.includes(undefined)) throw failure('INVALID');
  const mac=process.platform==='darwin';
  if (!mac && process.platform!=='win32') throw failure('UNAVAILABLE');
  const system=process.env.SystemRoot || 'C:\\Windows';
  const executable=mac?'/usr/bin/osascript':path.join(system,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const args=mac?['-l','JavaScript',macScript,'ocr']:['-NoLogo','-NoProfile','-NonInteractive','-File',script];
  const env=mac?{PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8'}:{SystemRoot:system,WINDIR:system};
  if (!mac) for (const key of ['TEMP','TMP','USERPROFILE','APPDATA','LOCALAPPDATA','ProgramData']) {
    if (process.env[key]) env[key]=process.env[key];
  }
  return new Promise((resolve,reject)=>{
    let child;
    try {
      child=childProcess.spawn(executable,args,{
        shell:false,windowsHide:true,cwd:path.dirname(script),env,stdio:['pipe','pipe','ignore'],
      });
    } catch { reject(failure('UNAVAILABLE')); return; }
    let raw='', finished=false, writeFailed=false;
    const cancel=()=>finish(failure('ABORT'));
    const timer=setTimeout(()=>finish(failure('TIMEOUT')),15000+12000*images.length);
    function finish(error,result) {
      if (finished) return;
      finished=true;
      clearTimeout(timer);
      signal?.removeEventListener('abort',cancel);
      if (error) {
        if (child.exitCode===null) {
          try { child.kill(); } catch { /* No OS details leave this adapter. */ }
        }
        reject(error);
      } else resolve(result);
    }
    child.once('error',()=>finish(failure('UNAVAILABLE')));
    if (!child.stdin||!child.stdout) return finish(failure('UNAVAILABLE'));
    // An unavailable script may close stdin first. Wait for its exit code.
    child.stdin.on('error',()=>{writeFailed=true;});
    child.stdout.on('error',()=>finish(failure('FAILED')));
    child.stdout.on('data',chunk=>{
      if (finished) return;
      if (raw.length+chunk.length>maxOutput) return finish(failure('LIMIT'));
      raw+=chunk.toString('latin1');
    });
    child.once('close',code=>{
      if (finished) return;
      if (code===1 || code===11) return finish(failure('UNAVAILABLE'));
      if (code===13) return finish(failure('LIMIT'));
      if (code!==0 || writeFailed) return finish(failure('FAILED'));
      try { finish(null,parsePages(raw,images.length)); }
      catch (error) { finish(error instanceof AiError?error:failure('FAILED')); }
    });
    signal?.addEventListener('abort',cancel,{once:true});
    if (signal?.aborted) return cancel();
    try {
      for (const page of images) child.stdin.write(page.slice(page.indexOf(',')+1)+'\n','ascii');
      child.stdin.end();
    } catch { finish(failure('FAILED')); }
  });
}
