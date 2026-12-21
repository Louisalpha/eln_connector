// Only an explicit local request calls this module. The backup is a separate
// workspace snapshot, not a copy of the parent folder or an open database file.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, opendirSync,
  openSync, realpathSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { digest, LibraryError, librarySchema, stages } from './library-store.mjs';
import { appendLimits } from './append-store.mjs';

const MiB=1024*1024, GiB=1024*MiB;
const maxDb=8*GiB, maxPayload=256*MiB, maxItems=100000;
const database=path.join('本机数据','工作台','记录库.sqlite');
const unfinished='未完成.txt', manifest='SHA256SUMS.txt';
const busy=new Set();
const fail=message=>{throw new LibraryError(message,409);};
const changed=()=>fail('备份期间记录库或文件已变化。请暂停其他窗口的编辑，再重新备份。');
const invalid=()=>fail('记录库、历史版本或关联原件未通过校验。请保留现有文件，暂勿用于恢复。');
const unsafe=()=>fail('备份遇到异常路径、链接或重名文件，已停止。请检查本机目录。');
const tooLarge=()=>fail('记录库或关联文件超过单次备份的处理上限，已停止。请保留原库。');
const space=()=>fail('本机磁盘空间不足，未完成备份。请腾出空间后重试。');
const pad=n=>String(n).padStart(2,'0');
const day=date=>[date.getFullYear(),pad(date.getMonth()+1),pad(date.getDate())].join('-');
const nameFor=date=>day(date)+'-'+[date.getHours(),date.getMinutes(),date.getSeconds()].map(pad).join('')+'-'+randomUUID().slice(0,8);
const identity=s=>[s.dev,s.ino,s.birthtimeNs].join(':');
const stamp=s=>[identity(s),s.size,s.mtimeNs,s.ctimeNs].join(':');

function inspect(file,dir=false,optional=false) {
  const st=lstatSync(file,{bigint:true,throwIfNoEntry:!optional});
  if (!st) return;
  if (st.isSymbolicLink() || (dir?!st.isDirectory():!st.isFile() || st.nlink!==1n) ||
      realpathSync.native(file)!==file) unsafe();
  return st;
}
function checkDatabase(file) {
  for(const suffix of ['-wal','-shm','-journal']) inspect(file+suffix,false,true);
  return inspect(file);
}
function readOnly(file) {
  checkDatabase(file);
  const db=new DatabaseSync(file,{readOnly:true,allowExtension:false,enableForeignKeyConstraints:true});
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=2000;');
    let version;
    try { version=librarySchema(db); } catch { invalid(); }
    if(!version)invalid();
    return {db,version};
  } catch(error) { db.close();throw error; }
}
function* names(folder) {
  const dir=opendirSync(folder);
  try {
    let count=0,entry;
    while((entry=dir.readSync())) {
      if(++count>maxItems) tooLarge();
      yield entry.name;
    }
  } finally { dir.closeSync(); }
}

// A removed or restored record can have exactly the same head and bytes.
// Compare its lifecycle independently, without using the normal review list.
function heads(db,version) {
  const extra=version===2?',t.epoch AS life,t.removed':'';
  const join=version===2?' LEFT JOIN record_trash t ON t.id=r.id':'';
  return db.prepare('SELECT r.id,r.created,r.head,r.stage'+extra+' FROM records r'+join).iterate();
}
function sameHead(a,b) {
  return a&&a.head===b.head&&a.created===b.created&&
    (a.life??null)===(b.life??null)&&(a.removed??null)===(b.removed??null);
}
// The database contains all revisions, user corrections and source blobs.
// No directory chosen for drop-off is opened during a backup.
function collect(db,library,version) {
  const records=new Map();
  for(const row of heads(db,version)) {
    if(records.size>=20000) tooLarge();
    if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(row.id) ||
       !Number.isSafeInteger(row.head) || row.head<1 || !Object.hasOwn(stages,row.stage) ||
       row.life!=null&&!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(row.life) ||
       row.removed!=null&&(!Number.isSafeInteger(row.removed)||row.removed<=0||!row.life))invalid();
    const current=version===2?library.backupHead(row.id):library.record(row.id);
    if(!sameHead(current,row)) changed();
    records.set(row.id,{...row,count:0});
  }
  if(!records.size) fail('记录库还没有记录，无需备份。');
  return records;
}

function checkReferences(state,objects) {
  if(typeof state?.name!=='string' || !state.name || !Array.isArray(state.photos??[]) ||
     !Array.isArray(state.attachments??[]) || !Array.isArray(state.bundle?.media??[])) invalid();
  function requireObject(hash,size) {
    if(!objects.has(hash) || (size!==undefined && size!==objects.get(hash))) invalid();
  }
  if(state.source) requireObject(state.source.hash,state.source.size);
  for(const photo of state.photos??[]) {
    requireObject(photo.hash,photo.size);
    const ext=path.extname(photo.name).toLowerCase().slice(1);
    if(!/^(?:jpe?g|png|webp)$/.test(ext)) invalid();
  }
  for(const ref of state.attachments??[]) requireObject(ref.hash,ref.size);
  if(state.pictures) {
    if(!Array.isArray(state.pictures.images)) invalid();
    for(const image of state.pictures.images) {
      requireObject(image.hash);
      if(!/^data:image\/(?:png|jpeg);base64$/.test(image.mime)) invalid();
    }
  }
  for(const item of state.bundle?.media??[]) {
    if(item.blob===undefined) continue;
    requireObject(item.blob);
  }
}

async function verifyBlob(part,key,size,hash) {
  if(!/^[a-f0-9]{64}$/.test(hash)) invalid();
  const sha=createHash('sha256');
  for(let offset=0;offset<size;offset+=4*MiB) {
    const {chunk}=part.get(offset+1,4*MiB,key);
    if(chunk.length!==Math.min(size-offset,4*MiB)) invalid();
    sha.update(chunk);
    if(size>4*MiB) await yieldTurn();
  }
  if(sha.digest('hex')!==hash) invalid();
}

// Supplementary attachments and their receipts live outside the version
// snapshots. A move to trash preserves both, including still-unsent bytes.
async function verifyAppends(db,records) {
  const {n}=db.prepare("SELECT count(*) n FROM sqlite_schema WHERE type='table' AND name IN ('append_files','append_receipts')").get();
  if(!n)return;
  if(n!==2 || db.prepare('SELECT 1 FROM append_files GROUP BY record HAVING count(*)>? OR sum(size)>? LIMIT 1')
    .get(appendLimits.files,appendLimits.totalBytes))invalid();
  const part=db.prepare('SELECT substr(bytes,?,?) AS chunk FROM append_files WHERE id=?');
  let count=0;
  for(const row of db.prepare('SELECT id,record,hash,size,length(bytes) AS stored FROM append_files').iterate()){
    if(!records.has(row.record)||row.size!==row.stored||row.size<1||row.size>appendLimits.fileBytes)invalid();
    await verifyBlob(part,row.id,row.size,row.hash);
    if(++count%64===0)await yieldTurn();
  }
  const receipt=db.prepare('SELECT data FROM append_receipts WHERE record=?');
  for(const {record,hash,size} of db.prepare('SELECT record,hash,length(CAST(data AS BLOB)) AS size FROM append_receipts').iterate()){
    if(!records.has(record)||size>maxPayload)invalid();
    const {data}=receipt.get(record);
    if(digest(data)!==hash || JSON.parse(data)?.id!==record)invalid();
    if(++count%64===0)await yieldTurn();
  }
}

// Verify the independent copy itself, including old revisions that are no
// longer visible in the workbench. Hash each object once, in bounded slices.
async function verifyDatabase(file,records,expectedVersion) {
  const {db,version}=readOnly(file);
  try {
    if(version!==expectedVersion || db.prepare('PRAGMA integrity_check(1)').get().integrity_check!=='ok' ||
       db.prepare('PRAGMA foreign_key_check').get() ||
       db.prepare('SELECT count(*) AS n FROM records').get().n!==records.size ||
       db.prepare('SELECT 1 FROM sources LEFT JOIN objects USING(hash) WHERE objects.hash IS NULL LIMIT 1').get() ||
       db.prepare('SELECT 1 FROM records r LEFT JOIN versions v ON r.id=v.id AND r.sentVersion=v.v WHERE r.sentVersion IS NOT NULL AND v.id IS NULL LIMIT 1').get() ||
       db.prepare('SELECT 1 FROM attempts a LEFT JOIN versions v ON a.record=v.id AND a.v=v.v WHERE v.id IS NULL LIMIT 1').get()) invalid();
    for(const row of heads(db,version)) {
      const record=records.get(row.id);
      if(!sameHead(record,row) || record.stage!==row.stage) invalid();
    }
    await verifyAppends(db,records);
    const objects=new Map();
    const part=db.prepare('SELECT substr(bytes,?,?) AS chunk FROM objects WHERE hash=?');
    for(const {hash,size} of db.prepare('SELECT hash,length(bytes) AS size FROM objects').iterate()) {
      if(objects.size>=maxItems || size>512*MiB) tooLarge();
      await verifyBlob(part,hash,size,hash);
      objects.set(hash,size);
      if(objects.size%64===0) await yieldTurn();
    }
    let versions=0,total=0;
    const body=db.prepare('SELECT body FROM versions WHERE id=? AND v=?');
    const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
    for(const row of db.prepare('SELECT id,v,stage,checksum,length(body) AS size FROM versions ORDER BY id,v').iterate()) {
      // library-store caps the serialized JSON at 256 MiB. Incompressible
      // payloads may take slightly more space after gzip framing.
      if(++versions>maxItems || row.size>maxPayload+MiB) tooLarge();
      const record=records.get(row.id);
      if(!record || row.v!==++record.count || row.v>record.head || !Object.hasOwn(stages,row.stage) ||
         (row.v===record.head && row.stage!==record.stage)) invalid();
      try {
        const raw=gunzipSync(body.get(row.id,row.v).body,{maxOutputLength:maxPayload});
        total+=raw.length;
        if(total>maxDb) tooLarge();
        if(digest(raw)!==row.checksum) invalid();
        checkReferences(JSON.parse(decoder.decode(raw)),objects);
      } catch(error) {
        if(error.code==='ERR_BUFFER_TOO_LARGE') tooLarge();
        if(error instanceof LibraryError) throw error;
        invalid();
      }
      if(versions%32===0) await yieldTurn();
    }
    for(const record of records.values()) if(record.count!==record.head) invalid();
    return versions;
  } finally { db.close(); }
}

async function hashFile(file,expected,buffer) {
  if(stamp(inspect(file))!==expected) changed();
  const input=await open(file,constants.O_RDONLY | (constants.O_NOFOLLOW??0));
  try {
    const first=await input.stat({bigint:true});
    if(stamp(first)!==expected || !first.isFile() || first.nlink!==1n) changed();
    const sha=createHash('sha256');
    for(let at=0;at<Number(first.size);) {
      const {bytesRead}=await input.read(buffer,0,Math.min(buffer.length,Number(first.size)-at),at);
      if(!bytesRead) changed();
      sha.update(buffer.subarray(0,bytesRead));
      at+=bytesRead;
    }
    if(stamp(await input.stat({bigint:true}))!==expected || stamp(inspect(file))!==expected) changed();
    return sha.digest('hex');
  } finally { await input.close(); }
}

async function createBackup(library,root) {
  const local=path.join(root,'本机数据'), parent=path.join(local,'备份');
  const source=path.join(root,database);
  if(library.paths.data!==path.dirname(source)) unsafe();
  for(const dir of [root,local,library.paths.data]) inspect(dir,true);
  const original=checkDatabase(source);
  if(original.size>BigInt(maxDb)) tooLarge();
  const {db,version}=readOnly(source);
  try {
    const dataVersion=()=>db.prepare('PRAGMA data_version').get().data_version;
    const initial=dataVersion();
    const pages=db.prepare('PRAGMA page_count').get().page_count;
    const size=pages*db.prepare('PRAGMA page_size').get().page_size;
    if(size>maxDb) tooLarge();
    const records=collect(db,library,version);
    const disk=statfsSync(local,{bigint:true});
    if(disk.bavail*disk.bsize<BigInt(size+16*MiB)) space();
    if(!inspect(parent,true,true)) mkdirSync(parent,{mode:0o700});
    inspect(parent,true);
    const name=nameFor(new Date()), dest=path.join(parent,name);
    const folders=new Map(), written=new Map();
    function folder(dir) {
      if(!folders.has(dir)) {
        if(dir!==dest) folder(path.dirname(dir));
        mkdirSync(dir,{mode:0o700});
        folders.set(dir,identity(inspect(dir,true)));
      }
      if(identity(inspect(dir,true))!==folders.get(dir)) unsafe();
    }
    function target(relative) {
      const file=path.join(dest,relative);
      if(!file.startsWith(dest+path.sep)) unsafe();
      folder(path.dirname(file));
      return file;
    }
    function register(file,hash) {
      const st=inspect(file);
      written.set(file,{hash,size:Number(st.size),stamp:stamp(st)});
    }
    function write(relative,text) {
      const file=target(relative);
      writeFileSync(file,text,{flag:'wx',mode:0o600,flush:true});
      register(file,digest(text));
    }
    write(unfinished,'备份未完成或未通过校验。请保留原记录库，勿用此目录恢复。\n');
    const copy=target(database);
    const guard=openSync(copy,'wx',0o600);
    try {
      const id=identity(fstatSync(guard,{bigint:true}));
      function checkCopy() {
        if(identity(inspect(copy))!==id) unsafe();
        if(stamp(inspect(source))!==stamp(original)) changed();
      }
      checkCopy();
      for(const ext of ['-journal','-wal','-shm']) if(inspect(copy+ext,false,true)) unsafe();
      const copied=await backup(db,copy,{rate:256,progress:({totalPages})=>{
        if(totalPages!==pages) changed();
        checkCopy();
      }});
      checkCopy();
      if(copied!==pages || dataVersion()!==initial) changed();
      fsyncSync(guard);
    } finally { closeSync(guard); }
    const buffer=Buffer.allocUnsafe(MiB);
    const copyStat=checkDatabase(copy);
    if(Number(copyStat.size)!==size) invalid();
    const checksum=await hashFile(copy,stamp(copyStat),buffer);
    const versions=await verifyDatabase(copy,records,version);
    register(copy,checksum);
    write(manifest,checksum+'  '+database.split(path.sep).join('/')+'\n');
    let bytes=0;
    for(const [file,item] of written) {
      if(await hashFile(file,item.stamp,buffer)!==item.hash) invalid();
      if(file!==path.join(dest,unfinished)) bytes+=item.size;
    }
    for(const [dir,id] of folders) {
      if(identity(inspect(dir,true))!==id) unsafe();
      for(const name of names(dir)) {
        const file=path.join(dir,name);
        if(!written.has(file) && !folders.has(file)) unsafe();
      }
    }
    for(const [file,item] of written) if(stamp(inspect(file))!==item.stamp) changed();
    if(stamp(checkDatabase(source))!==stamp(original) || dataVersion()!==initial) changed();
    unlinkSync(path.join(dest,unfinished));
    return {name,records:records.size,versions,bytes};
  } finally { db.close(); }
}

export async function backupLibrary(library) {
  const root=library?.paths?.root;
  if(!root || typeof root!=='string' || path.resolve(root)!==root ||
     (process.platform==='win32' && !/^[a-z]:\\/i.test(root))) unsafe();
  if(busy.has(root)) fail('本机记录库正在备份，请等待完成。');
  busy.add(root);
  try { return await createBackup(library,root); }
  catch(error) {
    if(error instanceof LibraryError) throw error;
    if(error.code==='ENOSPC') space();
    fail('本机备份未完成。请检查文件是否正在编辑、目录权限和磁盘空间，再重新备份。');
  } finally { busy.delete(root); }
}
