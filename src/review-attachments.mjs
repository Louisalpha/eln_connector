// These are the user's local choices, never permission to publish. Only the
// review server supplies the verified target scope, pinned refs and staged paths.
import {createHash, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat, open, realpath} from 'node:fs/promises';
import path from 'node:path';
import {cleanPages, maxPages} from './image-pages.mjs';
import {digest, LibraryError} from './library-store.mjs';

const hash = value => typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const key = (...parts) => digest(JSON.stringify(parts));
const invalid = () => { throw new LibraryError('附件或保存位置已变化，请重新核对本次选择。',409); };
const sameList = (a,b) => a.length===b.length && a.every((entry,i)=>entry===b[i]);

function identity(ref) {
  if(!ref?.name || typeof ref.name!=='string' || !hash(ref.hash) ||
      !Number.isSafeInteger(ref.size) || ref.size<0 || ref.size>512*1024*1024) invalid();
  return [ref.name,ref.size,ref.hash];
}

// A photo source means the actual ordered, cleaned pages used by
// withPictureFiles, not the original camera files stored for private review.
function sourceKey({id,source,pages}) {
  if(pages!=null) {
    if(!Array.isArray(pages) || !pages.length || pages.length>maxPages ||
       pages.some(p=>typeof p!=='string' || p.length>7*1024*1024)) invalid();
    return key('pages',id,pages.map(digest));
  }
  return source ? key('source',id,identity(source)) : null;
}

function indexed(ctx) {
  const {id,refs=[],attachments=new Map()}=ctx;
  if(!id || typeof id!=='string' || !Array.isArray(refs) ||
     !(attachments instanceof Map) || refs.length!==attachments.size) invalid();
  const source=sourceKey(ctx);
  const files=new Map(), names=new Set(), duplicates=new Set();
  let i=0;
  for(const [handle,filename] of attachments) {
    const ref=refs[i++];
    const token=key('extra',id,source,identity(ref));
    if(typeof handle!=='string' || !handle || typeof filename!=='string' || path.basename(filename)!==ref.name) invalid();
    const name=ref.name.normalize('NFC').toLowerCase();
    if(names.has(name)) duplicates.add(name);
    names.add(name);
    files.set(handle,{token,name,filename,ref});
  }
  // An explicitly chosen namesake can be sent now, but it has no durable
  // identity. Neither another identically named copy nor its replacement
  // after a restart can silently stand in for it.
  for(const [handle,file] of files) if(duplicates.has(file.name)) file.token=key('ambiguous',file.token,handle);
  return {source,files,duplicates};
}

function choice(ctx,pick) {
  const {source,files}=indexed(ctx);
  const {attachmentIds,attachSource}=pick??{};
  if(typeof attachSource!=='boolean' || (attachSource && !source) || !Array.isArray(attachmentIds) ||
     new Set(attachmentIds).size!==attachmentIds.length || attachmentIds.some(id=>!files.has(id))) invalid();
  const entries=attachmentIds.map(id=>files.get(id));
  const selected=entries.map(item=>item.token);
  if(attachSource && !ctx.pages) entries.push({filename:ctx.filename,ref:ctx.source});
  return {entries,source:attachSource?source:null,selected};
}

function stored(store,ctx) {
  if(!hash(ctx.scope)) invalid();
  const row=store.attachmentChoices(ctx.id);
  if(row && (!hash(row.scope) || (row.source!==null && !hash(row.source)) ||
     !Array.isArray(row.selected) || !row.selected.every(hash) ||
     typeof row.rev!=='string' || !/^[a-f0-9-]{36}$/.test(row.rev))) invalid();
  return row;
}

export function readAttachmentChoices(store,ctx) {
  const row=stored(store,ctx);
  const result={rev:row?.rev??null,attachSource:false,attachmentIds:[],invalidated:0};
  if(!row) return result;
  result.invalidated=row.selected.length+Number(row.source!==null);
  if(row.scope!==ctx.scope) return result;
  const {source,files,duplicates}=indexed(ctx);
  if(source && row.source===source) { result.attachSource=true; result.invalidated--; }
  // Never guess which of several like-named files was meant. Preserve the
  // user's order for the remaining, uniquely identifiable selections.
  const matches=new Map();
  for(const [id,file] of files) if(!duplicates.has(file.name)) matches.set(file.token,id);
  for(const token of row.selected) if(matches.has(token)) {
    result.attachmentIds.push(matches.get(token));
    matches.delete(token);
    result.invalidated--;
  }
  return result;
}

export function writeAttachmentChoices(store,ctx,pick) {
  const {source,selected}=choice(ctx,pick);
  if(pick.rev!==(stored(store,ctx)?.rev??null)) invalid();
  const rev=randomUUID();
  // The store checks both the current head and previous rev under its
  // write lock. Explicitly clearing all checks must rotate rev as well.
  store.saveAttachmentChoices(ctx.id,ctx.head,pick.rev,{scope:ctx.scope,source,selected,rev},ctx.life);
  return {rev,attachSource:pick.attachSource,attachmentIds:[...pick.attachmentIds],invalidated:0};
}

// A cached size/mtime is insufficient. Check the exact bytes again after
// authentication, before the first online write, without loading a large
// attachment into memory. Do not leak staged paths through operating errors.
const stamp = s=>[s.dev,s.ino,s.size,s.birthtimeNs,s.ctimeNs,s.mtimeNs,s.nlink].join(':');
async function verifyFile({filename,ref}) {
  if(typeof filename!=='string' || path.basename(filename)!==ref.name ||
     !(process.platform==='win32'?/^[a-z]:[\\/]/i.test(filename):path.isAbsolute(filename)) ||
     filename.startsWith('//') || await realpath(filename)!==filename) invalid();
  const before=await lstat(filename,{bigint:true});
  if(!before.isFile() || before.nlink!==1n || before.size!==BigInt(ref.size)) invalid();
  const file=await open(filename,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try {
    const same=async()=>stamp(await file.stat({bigint:true}))===stamp(before);
    if(!await same()) invalid();
    const sha=createHash('sha256'), buf=Buffer.allocUnsafe(Math.min(ref.size,1024*1024));
    for(let at=0;at<ref.size;) {
      const {bytesRead}=await file.read(buf,0,Math.min(ref.size-at,buf.length),at);
      if(!bytesRead) invalid();
      sha.update(buf.subarray(0,bytesRead));
      at+=bytesRead;
    }
    if(sha.digest('hex')!==ref.hash || !await same()) invalid();
    return stamp(before);
  } finally { await file.close(); }
}

async function verifyFiles(ctx,pick,entries) {
  try {
    if(pick.attachSource && ctx.pages && !sameList(cleanPages(ctx.pages),ctx.pages)) invalid();
    const stamps=[];
    for(const entry of entries) stamps.push(await verifyFile(entry));
    // An earlier small file could have changed while hashing a later large one.
    for(const [i,{filename}] of entries.entries()) {
      if(stamp(await lstat(filename,{bigint:true}))!==stamps[i] || await realpath(filename)!==filename) invalid();
    }
  } catch { invalid(); }
}

export async function verifyAttachmentFiles(ctx,pick) {
  await verifyFiles(ctx,pick,choice(ctx,pick).entries);
}

export async function verifyAttachmentChoices(store,ctx,pick) {
  const {entries,source,selected}=choice(ctx,pick);
  const check=()=>{
    const row=stored(store,ctx);
    // A version marker with zero selected files can cross a change of book.
    // It still blocks a stale window but requires no extra confirmation.
    if((row?.rev??null)!==pick.rev || (row && row.scope!==ctx.scope && (row.source||row.selected.length)) ||
       (row?.source??null)!==source || !sameList(row?.selected??[],selected)) invalid();
  };
  check();
  await verifyFiles(ctx,pick,entries);
  check();
}
