import path from 'node:path';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { compileDocxBuffer } from './docx-record-compiler.mjs';
import { compilePdfBuffer, compileTextBuffer } from './pdf-record-compiler.mjs';
import { bundleToBlocks } from './record-blocks.mjs';
import { digest, LibraryError } from './library-store.mjs';

const MiB=1024*1024;
const picture=/\.(?:jpe?g|png|webp)$/i;
const document=/\.(?:docx|txt|md|pdf)$/i;
const transient=/^(?:[.~]|desktop\.ini$|thumbs\.db$)|\.(?:tmp|part|partial|download|crdownload|swp|bak)$/i;
const privateName=/(?:^|[_. -])(?:api|base_url|[a-z]*_?password|credentials?|secret|token|cookie|api[_-]?key|mfa|dpapi)(?:$|[_. -])|密码|密钥|口令/i;
const sort=new Intl.Collator('zh-Hans-CN',{numeric:true,sensitivity:'variant'}).compare;
const problem=msg=>{ throw new LibraryError(msg); };
const changed=()=>problem('文件仍在变化，稍后再试。');
const misfit=()=>problem('请每个文件夹只放一份文档和最多六张照片。');
const badPath=()=>problem('仅接收普通本地文件，跳过链接、隐藏文件和配置文件。');

export function compileRecord(bytes,name) {
  const options={fileName:name,localMediaReferences:true};
  switch(path.extname(name).toLowerCase()) {
    case '.docx':return compileDocxBuffer(bytes,options);
    case '.pdf':return compilePdfBuffer(bytes,options);
    case '.txt':case '.md':return compileTextBuffer(bytes,{...options,titlePlaceholder:true});
    default:problem('文档类型不受支持。');
  }
}

function checkName(name) {
  if (typeof name!=='string'|| !name || name.length>200 || /[<>:"/\\|?*\u0000-\u001f]/.test(name) || /[ .]$/.test(name) ||
      /^(?:con|aux|prn|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) || privateName.test(name) || transient.test(name)) badPath();
}
function checkSet(items) {
  if(!items.length || items.length>7) misfit();
  let docs=0,photos=0,total=0;
  for (const {name,size} of items) {
    checkName(name);
    if (picture.test(name)) {
      if (++photos>6) misfit();
      if(size>20*MiB) problem('一张照片超过 20 MB，请缩小后投递。');
    } else if (document.test(name)) {
      if (++docs>1) misfit();
      if(size>256*MiB) problem('文档超过 256 MB。');
    } else misfit();
    if(size<=0) changed();
    total+=size;
  }
  if(total>256*MiB) problem('一份投递合计不能超过 256 MB。');
}
export const imageMime=name=>/\.png$/i.test(name)?'image/png':/\.webp$/i.test(name)?'image/webp':'image/jpeg';
// Camera files may carry a vendor trailer after the primary EOI. Skip JPEG
// segments by length so the EOI of an EXIF thumbnail never ends the scan.
// This only checks completeness. The browser still decodes and re-encodes
// clean pixels for recognition, while the original stays byte-for-byte local.
function completeJpeg(bytes) {
  let pos=2,frame=false,inScan=false,hadScan=false;
  while(pos<bytes.length) {
    if(inScan) {
      pos=bytes.indexOf(0xff,pos);
      if(pos<0)return false;
    }
    if(bytes[pos++]!==0xff)return false;
    while(bytes[pos]===0xff)pos++;
    const marker=bytes[pos++];
    if(inScan && (marker===0 || marker>=0xd0 && marker<=0xd7))continue;
    inScan=false;
    if(marker===0xd9)return frame&&hadScan;
    if(!marker || marker===0xd8 || pos+2>bytes.length)return false;
    if(marker===1)continue;
    const size=bytes.readUInt16BE(pos);
    if(size<2 || pos+size>bytes.length)return false;
    if(marker>=0xc0 && marker<=0xcf && ![0xc4,0xc8,0xcc].includes(marker)) {
      if(size<8 || !bytes.readUInt16BE(pos+3) || !bytes.readUInt16BE(pos+5))return false;
      frame=true;
    }
    if(marker===0xda) {
      if(!frame || size<6)return false;
      inScan=hadScan=true;
    }
    pos+=size;
  }
  return false;
}
function checkPicture(file) {
  const {data,name}=file, type=imageMime(name);
  if(!(type==='image/jpeg' && data.length>=10 && data.readUInt16BE()===0xffd8 ||
    type==='image/png' && data.length>=45 && data.readBigUInt64BE()===0x89504e470d0a1a0an ||
    type==='image/webp' && data.length>=20 && data.toString('ascii',0,4)==='RIFF' && data.toString('ascii',8,12)==='WEBP')) {
    problem('图片格式和扩展名不符。');
  }
  if(type==='image/jpeg' && !completeJpeg(data) ||
     type==='image/png' && data.toString('ascii',data.length-8,data.length-4)!=='IEND' ||
     type==='image/webp' && data.readUInt32LE(4)+8!==data.length) changed();
}

// Local embeds are display evidence. They are never fetched from URLs, parsed
// as instructions, or silently converted into uploads. Keep the raw note.
function markdown(bytes,photos) {
  const raw=new TextDecoder('utf8',{fatal:true}).decode(bytes);
  const linked=[];
  const text=raw.replace(/!\[\[([^\]\r\n]+)\]\]|!\[[^\]\r\n]*\]\(([^)\r\n]+)\)/g,(original,wiki,md)=>{
    let name=(wiki||md).split('|')[0].trim();
    try { name=decodeURIComponent(name).replace(/^\.\//,''); } catch { return original; }
    const match=photos.find(f=>f.name===name);
    if(!match) return original;
    if(!linked.includes(match)) linked.push(match);
    return '';
  });
  const missing=/!\[\[|!\[[^\]\r\n]*\]\(/.test(text);
  return {text,missing,ordered:[...linked,...photos.filter(f=>!linked.includes(f))]};
}

export function importGroup(library,files,{label,sourceKey=null,origin='inbox',protect=false}={}) {
  checkSet(files.map(f=>({name:f.name,size:f.data.length})));
  const doc=files.find(f=>document.test(f.name));
  let photos=files.filter(f=>picture.test(f.name));
  for (const f of photos) checkPicture(f);
  // The document's position in a mixed folder is not a page number.
  const note=doc && /\.md$/i.test(doc.name)?markdown(doc.data,photos):null;
  if (note) photos=note.ordered;
  const key=[...(doc?[doc]:[]),...photos].map(f=>[path.extname(f.name).toLowerCase().replace('.jpeg','.jpg'),digest(f.data)]);
  const fingerprint=digest(JSON.stringify(key));
  const existing=library.byFingerprint(fingerprint);
  if(existing && (!protect||existing.protected)) return {entry:existing,duplicate:true};
  let bundle;
  if (doc) {
    let bytes=doc.data,missing=false;
    if (note) {
      missing=note.missing;
      bytes=Buffer.from(note.text,'utf8');
      if(!note.text.trim() && photos.length) bytes=null;
    }
    if (bytes) {
      bundle=compileRecord(bytes,doc.name);
      if(missing) bundle.auditNotes.push('配图未能导入。请把笔记与所引用的图片放在同一子文件夹并核对链接。');
      if(photos.length) bundle.auditNotes.push('已保留同组图片供本机对照，未将其作为正文或自动上传的附件。');
      bundleToBlocks(bundle);
    }
  }
  const ref=f=>({name:f.name,hash:library.putBytes(f.data),size:f.data.length,mtime:f.mtime||0});
  const state={name:doc?.name||label||files[0].name,source:doc?ref(doc):null,photos:photos.map(ref),attachments:[],history:[],
    ...(bundle?{bundle}:{})};
  return library.save({stage:bundle?'preview':'photos',reason:protect?'复核参照 · 本机副本':'投递入库',
    state,origin,label:label||state.name,sourceKey,fingerprint,protect});
}

function stamp(stat) {
  return [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs,stat.birthtimeNs].join(':');
}
const normalizedName=name=>name.normalize('NFC').toLowerCase();
// A filename denotes a revision only within the exact same directory.
// Content fingerprints remain global to avoid a second copy or delivery.
function currentInbox(library) {
  const inbox=library.paths.inbox;
  const info=lstatSync(inbox,{bigint:true});
  if(!info.isDirectory() || info.isSymbolicLink() || realpathSync.native(inbox)!==inbox) badPath();
  const scope=digest(JSON.stringify([inbox,String(info.dev),String(info.ino),String(info.birthtimeNs)]));
  return {inbox,scope};
}
export function lastInboxCheck(library,recent) {
  const {scope}=currentInbox(library);
  const row=library.lastCheck(scope);
  if(!row)return null;
  return recent?.scope===scope&&recent.report?.at===row.at?recent.report:{...row,issues:[]};
}
const sourceKeyFor=(scope,name)=>scope+':'+digest(normalizedName(name));
function checkRoot(full,info,resolved) {
  if (resolved!==full || info.isSymbolicLink()) badPath();
  const folder=info.isDirectory();
  if (!folder && !info.isFile()) badPath();
  return folder;
}
function* members(full,name,children) {
  if (children && children.some(f=>transient.test(f) && !/^(?:desktop\.ini|thumbs\.db|\.DS_Store)$/i.test(f))) changed();
  for(const item of children ? children.sort(sort) : [name]) {
    if (transient.test(item)) continue;
    checkName(item);
    yield {name:item,filename:children?path.join(full,item):full};
  }
}
function addMember(items,file,stat) {
  items.push({...file,size:Number(stat.size),stamp:stamp(stat),mtime:Number(stat.mtimeMs),ctime:Number(stat.ctimeMs)});
  if (items.length>7) misfit();
}
function snapshotOf(info,items) {
  if (!items.length) changed();
  checkSet(items);
  return {items,stamp:digest(JSON.stringify([stamp(info),...items.map(f=>[f.name,f.stamp])]))};
}
async function snapshot(inbox,name) {
  checkName(name);
  const full=path.join(inbox,name), info=await lstat(full,{bigint:true});
  const folder=checkRoot(full,info,await realpath(full)), items=[];
  for(const file of members(full,name,folder?await readdir(full):null)) {
    const stat=folder?await lstat(file.filename,{bigint:true}):info;
    if (!stat.isFile() || stat.nlink!==1n || (folder && await realpath(file.filename)!==file.filename)) badPath();
    addMember(items,file,stat);
  }
  return snapshotOf(info,items);
}

// Freeze the membership of a one-click batch before yielding to the event
// loop. Only metadata is read here. File contents still use readStable.
function snapshotSync(inbox,name) {
  checkName(name);
  const full=path.join(inbox,name), info=lstatSync(full,{bigint:true});
  const folder=checkRoot(full,info,realpathSync.native(full)), items=[];
  for(const file of members(full,name,folder?readdirSync(full):null)) {
    const stat=folder?lstatSync(file.filename,{bigint:true}):info;
    if (!stat.isFile() || stat.nlink!==1n || (folder && realpathSync.native(file.filename)!==file.filename)) badPath();
    addMember(items,file,stat);
  }
  if(stamp(lstatSync(full,{bigint:true}))!==stamp(info)) changed();
  return snapshotOf(info,items);
}

// Last check before the synchronous claim. Use only directory metadata, never
// re-import or mark a changed submission as observed during this check.
export function inboxUnchanged(library,id,observed) {
  try {
    const {origin,sourceKey,fingerprint,label}=library.record(id);
    if (origin!=='inbox' || !sourceKey || !fingerprint) return false;
    if(observed && !observed.has(sourceKey)) return false;
    checkName(label);
    const {inbox,scope}=currentInbox(library);
    if(sourceKeyFor(scope,label)!==sourceKey) return false;
    // sourceKey folds case and Unicode, so also require the exact spelling
    // from the original scan and reject multiple names with the same key.
    const key=normalizedName(label);
    const names=readdirSync(inbox).filter(name=>normalizedName(name)===key);
    if (names.length!==1 || names[0]!==label) return false;
    const current=snapshotSync(inbox,label);
    return (!observed || observed.get(sourceKey)===current.stamp) && library.seen(sourceKey,current.stamp)===fingerprint &&
      currentInbox(library).scope===scope;
  } catch { return false; }
}

async function readStable(item) {
  const fd=await open(item.filename,'r');
  try {
    const first=await fd.stat({bigint:true});
    if(stamp(first)!==item.stamp || !first.isFile() || first.nlink!==1n || await realpath(item.filename)!==item.filename) changed();
    const data=Buffer.allocUnsafe(item.size);
    let at=0;
    while(at<data.length) {
      const {bytesRead}=await fd.read(data,at,data.length-at,at);
      if(!bytesRead) changed();
      at+=bytesRead;
    }
    if(stamp(await fd.stat({bigint:true}))!==item.stamp) changed();
    return {name:item.name,mtime:item.mtime,data};
  } finally { await fd.close(); }
}

export async function scanInbox(library,{quietMs=1200,minAgeMs=1500,onImport,onCheck,onStable}={}) {
  const {inbox,scope}=currentInbox(library);
  function checkInbox() {
    if(currentInbox(library).scope!==scope) throw new LibraryError('投递目录已切换，请重新收件。',409);
  }
  const report={added:0,skipped:0,pending:0,failed:0,issues:[]};
  const candidates=[];
  function account(name,e) {
    const waiting=e?.code==='ENOENT'||e?.code==='EBUSY'||e?.message==='文件仍在变化，稍后再试。';
    report[waiting?'pending':'failed']++;
    if(report.issues.length<20) report.issues.push({name,detail:waiting?'等待复制完成':e instanceof LibraryError?e.message:'无法解析，请检查文件完整性或是否加密。'});
  }
  const names=onStable?readdirSync(inbox):await readdir(inbox);
  for(const name of names.sort(sort)) {
    if (transient.test(name)) continue;
    checkInbox();
    try {
      const snap=onStable?snapshotSync(inbox,name):await snapshot(inbox,name);
      const key=sourceKeyFor(scope,name);
      if(library.seen(key,snap.stamp)) {report.skipped++;onStable?.(key,snap.stamp);continue;}
      candidates.push({name,key,snap});
    } catch(e) { account(name,e); }
  }
  // A single quiet interval for the whole batch. Rescan after each read, too.
  let wait=quietMs;
  if(onStable && minAgeMs>quietMs) {
    // A fresh copy normally needs another 300 ms. Never loop or let a
    // future timestamp extend this click indefinitely.
    const now=Date.now();
    for(const {snap} of candidates) for(const file of snap.items) {
      const needed=Math.max(file.ctime,file.mtime)+minAgeMs-now+5;
      if(needed<=quietMs+500) wait=Math.max(wait,needed);
    }
  }
  if(candidates.length && wait>0) await delay(wait);
  for(const {name,key,snap} of candidates) {
    checkInbox();
    try {
      if(snap.items.some(f=>Date.now()-Math.max(f.ctime,f.mtime)<minAgeMs && minAgeMs>0) ||
          (await snapshot(inbox,name)).stamp!==snap.stamp) changed();
      const files=[];
      for(const item of snap.items) files.push(await readStable(item));
      if ((await snapshot(inbox,name)).stamp!==snap.stamp) changed();
      checkInbox();
      const {entry,duplicate}=importGroup(library,files,{label:name,sourceKey:key});
      if(onImport) await onImport(entry,duplicate);
      library.mark(key,snap.stamp,entry.fingerprint);
      onStable?.(key,snap.stamp);
      report[duplicate?'skipped':'added']++;
    } catch(e) { account(name,e); }
  }
  checkInbox();
  // No filename, path or body. A manual check is not proof of a schedule.
  const at=library.checked(scope,report);
  onCheck?.(scope,at);
  return report;
}
