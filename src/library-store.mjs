// Only an explicit folder selection can bind another drop-off directory.
// Scans and individual record operations never accept paths from callers.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync,
  realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createAppendStore } from './append-store.mjs';
import { gzipSync, gunzipSync } from 'node:zlib';
import path from 'node:path';

export class LibraryError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const corrupt = () => { throw new LibraryError('本机版本或关联文件未通过校验。请改选较早版本，并保留记录库备份。',409); };
const conflict = () => { throw new LibraryError('另一窗口已保存更新版本。请从记录库重新打开，避免覆盖。',409); };
const hashPattern = /^[0-9a-f]{64}$/;
// Keep older databases byte-for-byte unchanged on a read. The first
// confirmed move creates the small lifecycle table and upgrades atomically.
// Older installations must not reopen that database and expose hidden rows.
export function librarySchema(db) {
  const {user_version:version}=db.prepare('PRAGMA user_version').get();
  const table=db.prepare("SELECT type FROM sqlite_schema WHERE name='record_trash'").get();
  if((version===0||version===1)&&!table)return version;
  if(version===2&&table?.type==='table'){
    const shape=db.prepare('PRAGMA table_info(record_trash)').all();
    if(shape.length===3&&shape[0].name==='id'&&shape[0].type==='TEXT'&&shape[0].pk===1&&
       shape[1].name==='removed'&&shape[1].type==='INTEGER'&&!shape[1].notnull&&
       shape[2].name==='epoch'&&shape[2].type==='TEXT'&&shape[2].notnull)return version;
  }
  throw new LibraryError('本机记录库来自其他版本，请先备份后升级工作台。');
}
export const stages = Object.freeze({photos:'待识图', review:'待核对', preview:'可继续编辑'});
const notices = Object.freeze({sending:'待核对写入',uncertain:'待核对回执',verified:'已保存',unchanged:'原页一致',reviewed:'已人工核对'});

// Never follow a junction into another workspace, the handoff archive, or a
// user profile. Each path component below the chosen root is checked.
export function childDir(root, name) {
  if (!name || /[\\/:*?"<>|\x00-\x1f]/.test(name) || /[. ]$/.test(name)) throw new LibraryError('记录库目录无效。');
  if (!lstatSync(root).isDirectory() || realpathSync.native(root)!==root) {
    throw new LibraryError('记录库目录已发生变化，请重新检查路径。');
  }
  const dest=path.join(root,name);
  try { mkdirSync(dest,{mode:0o700}); } catch (e) { if (e.code!=='EEXIST') throw e; }
  if (!lstatSync(dest).isDirectory() || realpathSync.native(dest)!==dest) {
    throw new LibraryError('记录库目录必须是本机普通文件夹。');
  }
  return dest;
}
const windows=process.platform==='win32';
const local=dir=>windows?/^[a-z]:[\\/]/i.test(dir):path.isAbsolute(dir) && !dir.startsWith('//');
const project=path.resolve(import.meta.dirname,'..');
const invalidInbox=()=>{throw new LibraryError('投递目录无效或已更换。请选择单独的本机普通文件夹，或明确恢复默认投递目录。',409);};
const identity=s=>[s.dev,s.ino,s.birthtimeNs].join(':');
const fileStamp=s=>s?[identity(s),s.size,s.mtimeNs,s.ctimeNs].join(':'):null;
const inside=(parent,file)=>{
  const relative=path.relative(parent,file);
  return !path.isAbsolute(relative) && relative!=='..' && !relative.startsWith('..'+path.sep);
};
function systemDirectory(dir) {
  if(!local(dir)) return null;
  try {
    const resolved=realpathSync.native(dir);
    return local(resolved)?resolved:null;
  } catch {return dir;}
}
function checkedDirectory(folder) {
  if(!local(folder)) invalidInbox();
  // Check every ancestor before resolving the complete path. On Windows a
  // normal-looking leaf directory may sit under a junction to another drive.
  let current=path.parse(folder).root, info;
  for(const part of folder.slice(current.length).split(path.sep)) {
    if(!part) invalidInbox();
    current=path.join(current,part);
    info=lstatSync(current,{bigint:true});
    if(!info.isDirectory() || info.isSymbolicLink()) invalidInbox();
  }
  const real=realpathSync.native(folder);
  if(!local(real) || path.relative(real,folder)) invalidInbox();
  return {folder:real,identity:identity(info)};
}
function layout(workspace) {
  const {folder:root}=checkedDirectory(path.resolve(workspace));
  const data=childDir(childDir(root,'本机数据'),'工作台');
  return {root,data};
}
function selectedDirectory(root,value) {
  if(typeof value!=='string' || value.length>4096 || !value.isWellFormed() || !local(value) ||
      /[\x00-\x1f<>?"*|:]/.test(value.slice(windows?2:0)) ||
      /[. ](?:[\\/]|$)/.test(value)) invalidInbox();
  const absolute=path.resolve(value);
  // Windows TEMP can be an 8.3 alias. Compare to the same physical path as
  // the picker so a dedicated child of the system temp area stays usable.
  const temp=systemDirectory(tmpdir()), home=systemDirectory(homedir());
  if((home && inside(absolute,home)) || (temp && inside(absolute,temp)) ||
     [project,root].some(dir=>inside(dir,absolute) || inside(absolute,dir))) invalidInbox();
  // The system temporary area can itself be below AppData. Check all
  // components under that boundary as well as ordinary user directories.
  const parts=(temp && inside(temp,absolute)?path.relative(temp,absolute):absolute).split(path.sep);
  if(parts.some(name=>/^(?:\.|\$|(?:appdata|programdata|program files(?: \(x86\))?|windows|system volume information|node_modules|eln_connector|本机数据|实验记录库|配置|备份|交接归档|凭据|密码|密钥|credentials?|secrets?)$)/i.test(name))) invalidInbox();
  return checkedDirectory(absolute);
}

// Keep machine-specific paths out of portable database snapshots and retain
// the v1 schema. The binding itself is private to the selected workspace.
const configFile=data=>path.join(data,'投递目录.json');
function configStat(file) {
  const dir=path.dirname(file);
  if(!lstatSync(dir).isDirectory() || realpathSync.native(dir)!==dir) invalidInbox();
  const stat=lstatSync(file,{bigint:true,throwIfNoEntry:false});
  if(stat && (!stat.isFile() || stat.nlink!==1n || realpathSync.native(file)!==file)) invalidInbox();
  return stat;
}
function readInbox(root,data) {
  try {
    const file=configFile(data), stat=configStat(file);
    if(!stat) return checkedDirectory(path.join(root,'投递')).folder;
    if(!stat.size || stat.size>32768n) invalidInbox();
    const fd=openSync(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
    const bytes=Buffer.alloc(Number(stat.size));
    try {
      const same=()=>fileStamp(fstatSync(fd,{bigint:true}))===fileStamp(stat);
      if(!same() || readSync(fd,bytes)!==bytes.length || !same() || fileStamp(configStat(file))!==fileStamp(stat)) invalidInbox();
    } finally {closeSync(fd);}
    const config=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(bytes));
    if(config?.version!==1 || Object.keys(config).sort().join(',')!=='folder,identity,version') invalidInbox();
    if(config.folder===null && config.identity===null) return checkedDirectory(path.join(root,'投递')).folder;
    const selected=selectedDirectory(root,config.folder);
    if(selected.folder!==config.folder || selected.identity!==config.identity) invalidInbox();
    return selected.folder;
  } catch { invalidInbox(); }
}
export function setInboxFolder(workspace,absolutePath) {
  try {
    const {root,data}=layout(workspace);
    const choice=absolutePath===null?{folder:null,identity:null}:selectedDirectory(root,absolutePath);
    if(absolutePath===null) childDir(root,'投递');
    const file=configFile(data), before=fileStamp(configStat(file));
    const temp=path.join(data,'.inbox-'+randomUUID()+'.tmp');
    let created=false;
    try {
      writeFileSync(temp,JSON.stringify({version:1,...choice}),{flag:'wx',mode:0o600,flush:true});
      created=true;
      if(!configStat(temp) || fileStamp(configStat(file))!==before) invalidInbox();
      renameSync(temp,file);
      created=false;
    } finally {if(created && configStat(temp)) unlinkSync(temp);}
    return readInbox(root,data);
  } catch { invalidInbox(); }
}
export function libraryPaths(workspace) {
  const {root,data}=layout(workspace);
  if(!lstatSync(configFile(data),{throwIfNoEntry:false})) childDir(root,'投递');
  // Open sessions see a folder switch on the next scan. A missing custom
  // folder blocks scanning but never blocks access to records or backups.
  return {root,get inbox(){return readInbox(root,data);},data};
}
export function getInboxFolder(workspace) { return libraryPaths(workspace).inbox; }

// Only an active, unexpired process owns a first-pass job. Keeping released
// rows provides FIFO retry order even when several attempts share a timestamp.
const leaseTime=30*60*1000;
export {inUse as intakeClaimActive};
function inUse(row) {
  if(!row?.lease || Date.now()-row.started>=leaseTime) return false;
  if(row.pid===process.pid) return true;
  if(!Number.isSafeInteger(row.pid) || row.pid<=0) corrupt();
  try {process.kill(row.pid,0);return true;}
  catch(error) {return error.code!=='ESRCH';}
}
// An equal filename relates two sources for comparison. It never proves that
// one supersedes a different record, especially after a camera counter wraps.
const original=row=>row.origin==='inbox'&&row.head===1&&row.delivery===null&&['preview','photos'].includes(row.stage);
const freshInbox=row=>Boolean(row&&original(row)&&!row.protected&&
  ((!row.previous&&!row.replaced)||row.observed));
const flags='EXISTS(SELECT 1 FROM records newer WHERE newer.previous=r.id) AS replaced,'+
  'EXISTS(SELECT 1 FROM observations o WHERE o.key=r.sourceKey AND o.fingerprint=r.fingerprint) AS observed,'+
  'EXISTS(SELECT 1 FROM review_shelf s WHERE s.id=r.id AND s.v=r.head) AS held,'+
  'EXISTS(SELECT 1 FROM review_focus f WHERE f.id=r.id) AS focused';
export function reviewStatus(row) {
  const uncertain=['sending','uncertain'].includes(row.delivery);
  const saved=['verified','unchanged'].includes(row.delivery)&&row.sentVersion===row.head;
  const shelved=Boolean(row.held&&!saved&&!uncertain);
  const actionable=Boolean(!row.protected&&!saved&&!shelved&&!original(row)&&row.stage!=='photos');
  return {uncertain,saved,shelved,actionable};
}

export function openLibrary(workspace) {
  const paths=libraryPaths(workspace);
  const file=path.join(paths.data,'记录库.sqlite');
  for(const suffix of ['','-wal','-shm','-journal']) {
    const stat=lstatSync(file+suffix,{throwIfNoEntry:false});
    if(stat && (!stat.isFile() || stat.nlink!==1)) throw new LibraryError('本机记录库路径异常。');
  }
  const db=new DatabaseSync(file,{enableForeignKeyConstraints:true,allowExtension:false});
  const normalWait='PRAGMA busy_timeout=5000;';
  let mediaIndex=true;
  function transaction(fn,begin='BEGIN IMMEDIATE') {
    db.exec(begin);
    try { const result=fn(); db.exec('COMMIT'); return result; }
    catch(e) { db.exec('ROLLBACK'); throw e; }
  }
  // Each projection must pair a head with the lifecycle and receipts from
  // the same SQLite snapshot, even during the first move on another worker.
  const readSnapshot=fn=>db.isTransaction?fn():transaction(fn,'BEGIN');
  try {
    db.exec(normalWait+' PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;');
    const version=librarySchema(db);
    // Rollback journal keeps an idle library in one portable file. Nothing
    // awaits network I/O while holding a write lock.
    if (!version) transaction(()=>db.exec(
      'CREATE TABLE IF NOT EXISTS objects (hash TEXT PRIMARY KEY, bytes BLOB NOT NULL) STRICT;'+
      'CREATE TABLE IF NOT EXISTS records ('+
      ' id TEXT PRIMARY KEY, created INTEGER NOT NULL, updated INTEGER NOT NULL, label TEXT NOT NULL,'+
      ' origin TEXT NOT NULL, fingerprint TEXT UNIQUE, sourceKey TEXT, previous TEXT REFERENCES records(id),'+
      ' head INTEGER NOT NULL, stage TEXT NOT NULL, delivery TEXT, sentVersion INTEGER, expId TEXT,'+
      ' protected INTEGER NOT NULL DEFAULT 0) STRICT;'+
      'CREATE INDEX IF NOT EXISTS source_index ON records(sourceKey,created);'+
      'CREATE INDEX IF NOT EXISTS previous_index ON records(previous);'+
      'CREATE TABLE IF NOT EXISTS versions ('+
      ' id TEXT REFERENCES records(id), v INTEGER NOT NULL, saved INTEGER NOT NULL, stage TEXT NOT NULL,'+
      ' reason TEXT NOT NULL, checksum TEXT NOT NULL, body BLOB NOT NULL, PRIMARY KEY(id,v)) STRICT;'+
      'CREATE TABLE IF NOT EXISTS observations (key TEXT PRIMARY KEY, stamp TEXT NOT NULL, fingerprint TEXT NOT NULL) STRICT;'+
      'CREATE TABLE IF NOT EXISTS attempts ('+
      ' id TEXT PRIMARY KEY, record TEXT NOT NULL REFERENCES records(id), v INTEGER NOT NULL,'+
      ' started INTEGER NOT NULL, status TEXT NOT NULL, expId TEXT, mode TEXT NOT NULL) STRICT;'+
      'CREATE TABLE IF NOT EXISTS exports (file TEXT PRIMARY KEY, hash TEXT NOT NULL) STRICT;'+
      'PRAGMA user_version=1;'
    ));
    db.exec('CREATE TABLE IF NOT EXISTS preparations (id TEXT PRIMARY KEY REFERENCES records(id), started INTEGER NOT NULL) STRICT');
    // Keep the old table intact for compatibility. Its one-way marks have no
    // owner or completion receipt, so they cannot block recovery of a v1 job.
    db.exec('CREATE TABLE IF NOT EXISTS intake_claims (id TEXT PRIMARY KEY REFERENCES records(id), pid INTEGER, lease TEXT, started INTEGER NOT NULL) STRICT');
    db.exec('CREATE TABLE IF NOT EXISTS titles (id TEXT PRIMARY KEY REFERENCES records(id), title TEXT NOT NULL) STRICT');
    db.exec('CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY REFERENCES records(id), hash TEXT NOT NULL) STRICT;'+
      'CREATE INDEX IF NOT EXISTS sources_hash ON sources(hash)');
    db.exec('CREATE TABLE IF NOT EXISTS inbox_checks (scope TEXT PRIMARY KEY, checked INTEGER NOT NULL, added INTEGER NOT NULL, pending INTEGER NOT NULL, failed INTEGER NOT NULL) STRICT');
    db.exec('CREATE TABLE IF NOT EXISTS review_shelf (id TEXT PRIMARY KEY REFERENCES records(id), v INTEGER NOT NULL) STRICT;'+
      'CREATE TABLE IF NOT EXISTS review_focus (slot INTEGER PRIMARY KEY CHECK(slot=1), id TEXT NOT NULL REFERENCES records(id)) STRICT;');
    db.exec('CREATE TABLE IF NOT EXISTS review_attachments (id TEXT PRIMARY KEY REFERENCES records(id),'+
      ' scope TEXT NOT NULL, source TEXT, selected TEXT NOT NULL, rev TEXT NOT NULL) STRICT');
    db.exec('CREATE TABLE IF NOT EXISTS owners (attempt TEXT PRIMARY KEY REFERENCES attempts(id), pid INTEGER NOT NULL) STRICT');
    // This optional projection holds only the current revision. Do not read
    // any snapshots on upgrade or assume an older record contains no media.
    try {
      db.exec('CREATE TABLE IF NOT EXISTS review_media (id TEXT PRIMARY KEY, v INTEGER NOT NULL,'+
        ' pictures INTEGER NOT NULL CHECK(pictures IN (0,1)), attachments INTEGER NOT NULL CHECK(attachments IN (0,1)),'+
        ' FOREIGN KEY(id,v) REFERENCES versions(id,v)) STRICT');
    } catch(error) {
      if((error.errcode&255)!==8) throw error; // SQLITE_READONLY, including extended codes
      mediaIndex=false;
    }
  } catch (e) { db.close(); throw e; }
  const sql = s=>db.prepare(s);
  const owned=new Map();
  const intake=id=>sql('SELECT pid,lease,started FROM intake_claims WHERE id=?').get(id);
  function putBytes(bytes) {
    if (!(bytes instanceof Uint8Array)) throw new LibraryError('未找到可保存的原件。');
    const hash=digest(bytes);
    if(!sql('SELECT 1 FROM objects WHERE hash=?').get(hash)) {
      sql('INSERT OR IGNORE INTO objects VALUES (?,?)').run(hash,bytes);
    }
    return hash;
  }
  function bytes(hash) {
    if (!hashPattern.test(hash)) corrupt();
    const row=sql('SELECT bytes FROM objects WHERE hash=?').get(hash);
    if (!row || digest(row.bytes)!==hash) corrupt();
    return Buffer.from(row.bytes.buffer,row.bytes.byteOffset,row.bytes.byteLength);
  }
  // Another panel may perform the first move while this connection lives.
  // Never cache absence of the table or a previous lifecycle per connection.
  function hasTrash(){
    return sql('PRAGMA user_version').get().user_version===2;
  }
  function checkedLife(row) {
    if(row&&(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(row.epoch)||
      row.removed!==null&&(!Number.isSafeInteger(row.removed)||row.removed<=0)))corrupt();
    return row;
  }
  function lifecycle(id) {
    if(!hasTrash())return;
    return checkedLife(sql('SELECT epoch,removed FROM record_trash WHERE id=?').get(id));
  }
  function decorate(row,life){
    if(row&&life){
      row.life=life.epoch;
      if(life.removed!==null)row.removed=life.removed;
    }
    return row;
  }
  function rawRecord(id){
    if(typeof id!=='string')return;
    return readSnapshot(()=>{
      const row=sql('SELECT r.*,'+flags+' FROM records r WHERE r.id=?').get(id);
      return row&&decorate(row,lifecycle(id));
    });
  }
  function findRecord(id) {
    const row=rawRecord(id);
    if(row?.removed)throw new LibraryError('这份记录已移入本机回收站，可在记录库选择「回收站」恢复。',409);
    return row;
  }
  function backupHead(id) {
    const row=rawRecord(id);
    if(!row)conflict();
    const {head,created,life,removed}=row;
    return {head,created,life,removed};
  }
  function assertLife(id,life) {
    const row=record(id);
    if(row.life!==life)throw new LibraryError('这份记录已移入过回收站。请从记录库重新打开。',409);
    return row;
  }
  function record(id) {
    const row=findRecord(id);
    if (!row) throw new LibraryError('这份记录不存在，请刷新记录库。',404);
    return {...row};
  }
  // Normalise media only in the known server-owned fields. User text is
  // never treated as a reference, a path, or a serialised executable object.
  function pack(state) {
    const value={...state};
    if(state.pictures) {
      const {pages,id,...review}=state.pictures;
      const images=pages.map(page=>{
        const comma=page.indexOf(',');
        const mime=page.slice(0,comma);
        if (!/^data:image\/(?:png|jpeg);base64$/.test(mime)) corrupt();
        return {mime,hash:putBytes(Buffer.from(page.slice(comma+1),'base64'))};
      });
      value.pictures={...review,images};
    }
    if(state.bundle) {
      value.bundle={...state.bundle,media:(state.bundle.media??[]).map(({base64,...rest})=>
        base64 ? {...rest,blob:putBytes(Buffer.from(base64,'base64'))}:rest)};
    }
    return Buffer.from(JSON.stringify(value),'utf8');
  }
  function snapshot(body,checksum) {
    try {
      const buf=gunzipSync(body,{maxOutputLength:256*1024*1024});
      if(digest(buf)!==checksum) corrupt();
      return JSON.parse(buf.toString('utf8'));
    } catch { corrupt(); }
  }
  function unpack(body,checksum) {
    const value=snapshot(body,checksum);
    if(value.pictures) {
      const {images,...review}=value.pictures;
      value.pictures={...review,id:randomUUID(),pages:images.map(({mime,hash})=>mime+','+bytes(hash).toString('base64'))};
    }
    if(value.bundle) value.bundle.media=value.bundle.media.map(({blob,...rest})=>
      blob ? {...rest,base64:bytes(blob).toString('base64')}:rest);
    return value;
  }
  function indexMedia(id,v,state) {
    if(!mediaIndex) return;
    // Match allowBatch's original-photo and pinned-attachment flags. Inline
    // document media and other content are inspected separately at preflight.
    // The head predicate also protects a lazy fill racing a newer save.
    sql('INSERT OR REPLACE INTO review_media(id,v,pictures,attachments) '+
      'SELECT id,head,?,? FROM records WHERE id=? AND head=?').run(
        (state.pictures||state.photos?.length)?1:0,state.attachments?.length?1:0,id,v);
  }
  function load(id,v) {
    const entry=record(id);
    v??=entry.head;
    const row=Number.isSafeInteger(v) && sql('SELECT * FROM versions WHERE id=? AND v=?').get(id,v);
    if (!row) throw new LibraryError('未找到这个本机版本。',404);
    const state=unpack(row.body,row.checksum);
    if(mediaIndex && v===entry.head) {
      try {
        if(!sql('SELECT 1 FROM review_media WHERE id=? AND v=?').get(id,v)) {
          // A concurrent editor takes priority over this optional cache fill.
          db.exec('PRAGMA busy_timeout=0');
          try {indexMedia(id,v,state);} finally {db.exec(normalWait);}
        }
      } catch { /* A read-only or busy cache cannot invalidate a verified snapshot. */ }
    }
    return {entry,v,stage:row.stage,state};
  }
  function byFingerprint(hash) {
    if (!hash) return;
    const row=sql('SELECT id FROM records WHERE fingerprint=?').get(hash);
    // Keep global de-duplication, including renames and re-scans. Do not
    // expose content from a removed item to intake or re-create it.
    const found=row&&rawRecord(row.id);
    return found?.removed?{id:found.id,removed:found.removed,fingerprint:hash}:found;
  }
  // The reference lives in the versioned snapshot, including for copies
  // made before this shortcut existed. Inspect heads without loading images.
  function copyCandidates(reference,photos,skip) {
    if(!reference||typeof reference.id!=='string'||!Number.isSafeInteger(reference.v))conflict();
    const copyIds=[];
    const heads=sql("SELECT r.id,r.head FROM records r JOIN versions first ON first.id=r.id AND first.v=1 "+
      "WHERE r.origin='copy' AND first.stage=? AND "+(photos?'':"r.stage='preview' AND ")+"r.protected=0 "+
      "AND r.delivery IS NULL AND r.sentVersion IS NULL AND r.expId IS NULL "+
      "AND NOT EXISTS(SELECT 1 FROM review_shelf s WHERE s.id=r.id AND s.v=r.head) "+
      "ORDER BY r.updated DESC,r.rowid DESC");
    const version=sql('SELECT body,checksum FROM versions WHERE id=? AND v=?');
    for(const {id,head} of heads.iterate(photos?'photos':'preview')){
      if(id===skip||lifecycle(id)?.removed||inUse(intake(id))||append.blocked(id))continue;
      const {body,checksum}=version.get(id,photos?1:head);
      const data=snapshot(body,checksum),ref=data.reference??data.copyOrigin;
      if(ref?.id!==reference.id||ref.v!==reference.v)continue;
      if(photos&&(!Array.isArray(data.photos)||photos.length!==data.photos.length||
        photos.some((p,i)=>!p.hash||p.hash!==data.photos[i]?.hash)))continue;
      copyIds.push(id);
    }
    return copyIds;
  }
  function chooseCopy(copyIds) {
    throw Object.assign(new LibraryError('已有可继续的工作副本，请选择要继续的一份。',409),{copyIds});
  }
  function save({id,base,stage,reason,state,label,origin='manual',fingerprint=null,sourceKey=null,life,from,
    guardCopy=false,createAnother=false,copyIds,
    protect=false,force=false,requireFreshInbox=false,intakeLease,requireReview=false,focus=false,knownNamesake=false,explicitOriginal=false,reuseReference=false}) {
    if (!Object.hasOwn(stages,stage) || typeof reason!=='string' || !state?.name ||
        (fingerprint && !hashPattern.test(fingerprint))) throw new LibraryError('缺少有效的版本信息。');
    const now=Date.now();
    const guarded=requireFreshInbox || intakeLease!==undefined;
    const result=transaction(()=>{
      if(from)assertLife(from.id,from.life);
      // Check and create under the same BEGIN IMMEDIATE across windows.
      if(reuseReference){
        if(id||protect||origin!=='copy'||stage!=='preview')conflict();
        const reference=state.reference;
        if(!reference||!findRecord(reference.id)?.protected||!Number.isSafeInteger(reference.v)||
           !sql("SELECT 1 FROM versions WHERE id=? AND v=? AND stage='preview'").get(reference.id,reference.v))conflict();
        const ids=copyCandidates(reference);
        if(ids.length>1)chooseCopy(ids);
        if(ids.length)return {entry:record(ids[0]),duplicate:true};
      }else if(guardCopy){
        if(id||protect||origin!=='copy'||!from||!['photos','preview'].includes(stage))conflict();
        const ids=copyCandidates(state.reference??state.copyOrigin,stage==='photos'?state.photos:null,from.id);
        if(createAnother&&(!ids.length||!Array.isArray(copyIds)))conflict();
        if(ids.length&&(!createAnother||copyIds.length!==ids.length||ids.some((id,i)=>copyIds[i]!==id)))chooseCopy(ids);
      }
      // Recognition can finish after another connection protected, submitted
      // or superseded a record without changing its head. Check under the same
      // write lock as the revision insert, before storing any new media.
      const fresh=(guarded || requireReview) && findRecord(id);
      if(fresh&&fresh.life!==life)conflict();
      if(requireReview && (!fresh || (original(fresh)&&!(explicitOriginal===true&&stage==='preview')) || fresh.head!==base || fresh.delivery!==null || fresh.protected ||
          (fresh.replaced&&!knownNamesake) || fresh.held || !['preview','review'].includes(fresh.stage) || fresh.stage!==stage)) {
        throw new LibraryError('稿件已变化或不再允许修改，请重新读取后核对。',409);
      }
      if(guarded) {
        if(!freshInbox(fresh) || duplicateSource(id)) {
          throw new LibraryError('这份投递不再是可处理的新稿，未写入本次结果。请重新核对记录。',409);
        }
        const active=intake(id), token=intakeLease===undefined?owned.get(id):intakeLease;
        if(token===undefined?inUse(active):!token || owned.get(id)!==token || active?.lease!==token || !inUse(active)) {
          throw new LibraryError('这份投递的处理权已变化，请重新收件。',409);
        }
      }
      if (!id) {
        const existing=byFingerprint(fingerprint);
        if (existing) {
          if(existing.removed)throw new LibraryError('原记录在本机回收站中，请先恢复。',409);
          if (protect && !existing.protected) {
            sql('UPDATE records SET protected=1 WHERE id=?').run(existing.id);
          }
          return {entry:record(existing.id),duplicate:true};
        }
        // An identical file may have been renamed before its next edit.
        // Deduplication is global, but matching an edited filename to its
        // predecessor must not cross a change of drop-off directory.
        const previous=sourceKey && (sql('SELECT r.id FROM observations o JOIN records r ON r.fingerprint=o.fingerprint '+
          'WHERE o.key=? AND substr(r.sourceKey,1,65)=substr(o.key,1,65)').get(sourceKey)
          ?? sql('SELECT id FROM records WHERE sourceKey=? ORDER BY rowid DESC LIMIT 1').get(sourceKey));
        id=randomUUID();
        sql('INSERT INTO records (id,created,updated,label,origin,fingerprint,sourceKey,previous,head,stage,protected) '+
          'VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,now,now,label||state.name,origin,fingerprint,sourceKey,previous?.id??null,0,stage,protect?1:0);
        base=0;
      }
      const entry=fresh || assertLife(id,life);
      if (entry.head!==base) conflict();
      if (base && entry.protected) throw new LibraryError('这是复核参照。请先另存为工作副本。',409);
      const payload=pack(state), checksum=digest(payload);
      if (base && !force && sql('SELECT checksum FROM versions WHERE id=? AND v=?').get(id,base)?.checksum===checksum &&
          entry.stage===stage) return {entry,unchanged:true};
      if (payload.length>256*1024*1024) throw new LibraryError('当前版本超出本机快照容量。');
      sql('INSERT INTO versions VALUES(?,?,?,?,?,?,?)').run(id,base+1,now,stage,reason,checksum,gzipSync(payload,{level:3}));
      sql('UPDATE records SET head=?,stage=?,updated=?,label=? WHERE id=?').run(base+1,stage,now,label||entry.label,id);
      indexMedia(id,base+1,state);
      const title=state.bundle?.metadata?.title;
      sql('INSERT OR REPLACE INTO titles VALUES (?,?)').run(id,typeof title==='string'?title.trim().slice(0,240):'');
      if(hashPattern.test(state.source?.hash)) sql('INSERT OR IGNORE INTO sources VALUES (?,?)').run(id,state.source.hash);
      if(base) sql('DELETE FROM intake_claims WHERE id=?').run(id);
      if(!guarded&&!protect) {
        // A reply to an earlier conversation must not move the position
        // established by the person who is already reviewing another item.
        const cursor=!focus&&requireReview&&sql('SELECT id FROM review_focus WHERE slot=1').get();
        if(focus||requireReview&&(!cursor||!reviewStatus(record(cursor.id)).actionable))remember(id,base+1);
      }
      return {entry:record(id)};
    });
    if(result.entry.head>1) owned.delete(result.entry.id);
    return result;
  }
  function describe(row) {
    const {id,head,stage,label,origin,updated,delivery,sentVersion,expId,previous}=row;
    const state=reviewStatus(row);
    const {saved,uncertain}=state;
    return {id,head,stage,label,origin,updated,created:row.created,...(row.life?{life:row.life}:{}),
      delivery,sentVersion,expId,previous,protected:Boolean(row.protected),replaced:Boolean(row.replaced),
      status:uncertain||saved||delivery==='reviewed'?notices[delivery]:stages[stage],...state};
  }
  const rows=queue=>sql('SELECT r.*,t.title,q.pid,q.lease,q.started,'+flags+
    (mediaIndex?',m.pictures,m.attachments ':',NULL AS pictures,NULL AS attachments ')+
    'FROM records r LEFT JOIN titles t ON r.id=t.id LEFT JOIN intake_claims q ON r.id=q.id '+
    (mediaIndex?'LEFT JOIN review_media m ON m.id=r.id AND m.v=r.head ':'')+
    (queue?'WHERE r.head=1 AND r.origin=\'inbox\' ORDER BY q.id IS NOT NULL,q.rowid,r.created,r.rowid':
      'ORDER BY r.updated DESC,r.rowid DESC')).all();
  function item(row,blocked) {
    const awaiting=freshInbox(row)&&!duplicateSource(row.id);
    const info=describe(row);
    const reason=row.removed?undefined:trashReason(row,blocked);
    return {...info,...(reason?{trashReason:reason}:{}),focused:Boolean(info.actionable&&row.focused),title:row.title||'',awaiting,processing:awaiting&&inUse(row),
      hasPictures:row.pictures===null?null:Boolean(row.pictures),
      hasAttachments:row.attachments===null?null:Boolean(row.attachments)};
  }
  function listing(queue=false,includeTrash=false) {
    return readSnapshot(()=>readRows(queue,includeTrash));
  }
  function readRows(queue,includeTrash) {
    const records=[],trash=[];
    const all=rows(queue);
    const lives=new Map(hasTrash()?sql('SELECT id,epoch,removed FROM record_trash').all().map(row=>[row.id,checkedLife(row)]):[]);
    const blocked=new Set(sql("SELECT 1 FROM sqlite_schema WHERE name='append_receipts' AND type='table'").get()?
      sql('SELECT record FROM append_receipts WHERE page IS NOT NULL').all().map(r=>r.record):[]);
    for(const row of all){
      decorate(row,lives.get(row.id));
      if(row.removed){
        if(includeTrash)trash.push({...describe(row),removed:row.removed,title:row.title||'',actionable:false,focused:false});
      }else records.push(item(row,blocked.has(row.id)));
    }
    if(includeTrash)trash.sort((a,b)=>b.removed-a.removed);
    return {records,trash};
  }
  const list=()=>listing().records;
  const trashList=()=>listing(false,true).trash;
  const intakeQueue=()=>listing(true).records.filter(row=>row.awaiting&&!row.processing);
  // A move hides one complete record without changing its versions, source,
  // object references, receipt history or position in the duplicate index.
  function trashReason(row,blocked) {
    if(row.protected||row.origin==='reference')return '复核参照受保护。';
    if(['sending','uncertain'].includes(row.delivery))return '请先核对整份记录的保存回执。';
    if(blocked)return '请先核对附件回执。';
    if(inUse(row))return '正在整理，请稍后再试。';
  }
  function inspectTrash(id,v,expected) {
    const row=record(id);
    if(row.head!==v)throw new LibraryError('此稿已更新至 v'+row.head+'，请核对后重新选择。',409);
    if(expected&&row.life!==expected.life)throw new LibraryError('此稿已恢复，请重新选择。',409);
    const reason=trashReason({...row,...intake(id)},append.blocked(id));
    if(reason)throw new LibraryError(reason,409);
    const current=sql('SELECT reason,checksum,body FROM versions WHERE id=? AND v=?').get(id,v);
    if(!current)corrupt();
    const {files,receipt}=append.list(id);
    // Same visible count or name can describe different bytes. Bind the full
    // head and pending file identities, not the label or the position in a list.
    const stamp=digest(JSON.stringify([id,v,row.life,current.checksum,row.updated,row.delivery,
      row.expId,row.sentVersion,row.protected,row.held,row.stage,row.label,attachmentChoices(id),files,receipt]));
    return {row,current,stamp,pending:files.length};
  }
  function trashPreview(id,v,life) {
    return readSnapshot(()=>readTrashPreview(id,v,life));
  }
  function readTrashPreview(id,v,life) {
    const {row,current,stamp,pending}=inspectTrash(id,v,{life});
    const data=snapshot(current.body,current.checksum);
    const photos=data.photos?.length||data.pictures?.images?.length||0;
    const equivalent=sql('SELECT r.id FROM records r JOIN versions v ON v.id=r.id AND v.v=r.head '+
      'WHERE r.id<>? AND v.checksum=? AND r.stage=?').all(id,current.checksum,row.stage);
    const identicalCount=equivalent.filter(other=>!lifecycle(other.id)?.removed).length;
    return {stamp,summary:{sourceName:data.source?.name||data.name,photos,attachments:data.attachments?.length||0,
      pending,created:row.created,updated:row.updated,lastReason:current.reason,identicalCount}};
  }
  function trash(id,v,stamp) {
    return transaction(()=>{
      if(inspectTrash(id,v).stamp!==stamp)throw new LibraryError('这份记录或附件已变化，请核对后重新选择。',409);
      if(!hasTrash())db.exec('CREATE TABLE record_trash (id TEXT PRIMARY KEY REFERENCES records(id),'+
        ' removed INTEGER, epoch TEXT NOT NULL) STRICT; PRAGMA user_version=2;');
      sql('INSERT INTO record_trash VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET '+
        'removed=excluded.removed,epoch=excluded.epoch').run(id,Date.now(),randomUUID());
      sql('DELETE FROM review_focus WHERE id=?').run(id);
      sql('DELETE FROM intake_claims WHERE id=?').run(id);
      // Bytes and receipts stay with the record. A previous checkbox selection
      // is never authority to send files after a restore.
      sql('DELETE FROM review_attachments WHERE id=?').run(id);
      const result=trashList().find(r=>r.id===id);
      if(!result)conflict();
      return result;
    });
  }
  function untrash(id,v,life) {
    return transaction(()=>{
      const row=rawRecord(id);
      if(!row?.removed||row.head!==v||row.life!==life||row.protected)conflict();
      sql('UPDATE record_trash SET removed=NULL,epoch=? WHERE id=?').run(randomUUID(),id);
      return list().find(r=>r.id===id);
    });
  }
  function remember(id,v) {
    const row=record(id);
    if(row.head!==v||!reviewStatus(row).actionable||row.focused)return;
    sql('INSERT OR REPLACE INTO review_focus VALUES(1,?)').run(id);
  }
  function shelf(id,v,hide,life) {
    return transaction(()=>{
      const row=assertLife(id,life),state=reviewStatus(row);
      if(row.head!==v||row.protected||state.saved||state.uncertain||(!row.previous&&!row.replaced)||
         typeof hide!=='boolean'||(hide?!state.actionable:!state.shelved))conflict();
      if(hide){
        sql('INSERT OR REPLACE INTO review_shelf VALUES(?,?)').run(id,v);
        sql('DELETE FROM review_focus WHERE id=?').run(id);
      } else sql('DELETE FROM review_shelf WHERE id=?').run(id);
      return describe(record(id));
    });
  }
  function stats() {
    const counts={total:0,photos:0,review:0,preview:0,saved:0,uncertain:0};
    for(const row of list()) {
      counts.total++;
      counts[row.uncertain?'uncertain':row.saved?'saved':row.stage]++;
    }
    return counts;
  }
  function history(id) {
    record(id);
    return sql('SELECT v,stage,reason,saved FROM versions WHERE id=? ORDER BY v DESC').all(id).map(r=>({...r}));
  }
  // An in-flight entry survives exits and network failure. Never infer success
  // from the absence of an error or let another process issue a second create.
  function duplicateSource(id) {
    return Boolean(sql('SELECT 1 FROM sources s JOIN sources other ON other.hash=s.hash AND other.id<>s.id '+
      'JOIN records r ON r.id=other.id WHERE s.id=? AND (r.delivery IS NOT NULL OR r.protected=1) LIMIT 1').get(id));
  }
  function claimIntake(id) {
    const lease=transaction(()=>{
      if(!freshInbox(findRecord(id)) || duplicateSource(id) || inUse(intake(id))) return null;
      const token=randomUUID();
      sql('INSERT OR REPLACE INTO intake_claims(id,pid,lease,started) VALUES(?,?,?,?)').run(id,process.pid,token,Date.now());
      return token;
    });
    if(lease) owned.set(id,lease);
    return lease;
  }
  function releaseIntake(id,lease) {
    if(!lease || owned.get(id)!==lease) return false;
    const released=sql('UPDATE intake_claims SET pid=NULL,lease=NULL WHERE id=? AND lease=?').run(id,lease).changes===1;
    owned.delete(id);
    return released;
  }
  function close() {
    try {
      if(owned.size) transaction(()=>{for(const [id,lease] of owned) releaseIntake(id,lease);});
    } finally {owned.clear();db.close();}
  }
  function attachmentChoices(id) {
    const row=sql('SELECT scope,source,selected,rev FROM review_attachments WHERE id=?').get(id);
    if(!row)return null;
    try{return {...row,selected:JSON.parse(row.selected)};}catch{corrupt();}
  }
  function saveAttachmentChoices(id,head,expectedRev,{scope,source,selected,rev},life) {
    if(!hashPattern.test(scope)||source!==null&&!hashPattern.test(source)||!Array.isArray(selected)||
       selected.some(v=>!hashPattern.test(v))||!/^[a-f0-9-]{36}$/.test(rev))conflict();
    transaction(()=>{
      const row=assertLife(id,life);
      if(row.head!==head||row.protected||row.held||row.delivery||row.stage!=='preview'||
         (attachmentChoices(id)?.rev??null)!==expectedRev)conflict();
      sql('INSERT OR REPLACE INTO review_attachments VALUES(?,?,?,?,?)')
        .run(id,scope,source,JSON.stringify(selected),rev);
    });
  }
  const append=createAppendStore({sql,transaction,record,assertLife,LibraryError});
  function claim(id,v,mode,expectedChoices,{reuseBook=false,expId,life}={}) {
    return transaction(()=>{
      const row=assertLife(id,life);
      if(append.blocked(id,expId))return null;
      const pick=mode==='batch'||expectedChoices!==undefined?attachmentChoices(id):null;
      if(expectedChoices!==undefined&&(pick?.rev??null)!==expectedChoices)return null;
      // Selecting the source itself need not create a new body revision.
      // A concurrent batch must never silently drop a user's chosen files.
      if(mode==='batch'&&pick&&(pick.source||pick.selected.length))return null;
      if (row.head!==v || row.protected || row.held || row.stage!=='preview' ||
          ['sending','uncertain'].includes(row.delivery) || (mode!=='update' && row.delivery) ||
          // A new file can arrive after the last preview or target check.
          ((reuseBook || mode==='batch') && (row.previous || row.replaced)) ||
          (mode==='batch' && (row.origin!=='inbox' || duplicateSource(id)))) return null;
      const attempt=randomUUID();
      sql('INSERT INTO attempts VALUES(?,?,?,?,?,?,?)').run(attempt,id,v,Date.now(),'sending',expId??null,mode);
      sql('INSERT INTO owners VALUES(?,?)').run(attempt,process.pid);
      sql('UPDATE records SET delivery=?,sentVersion=?,expId=NULL WHERE id=?').run('sending',v,id);
      return attempt;
    });
  }
  function outcome(attempt,status,expId) {
    if (!['sending','uncertain','verified','unchanged','login'].includes(status)) throw new LibraryError('无效的草稿保存状态。');
    const target=expId!=null && /^[A-Za-z0-9_-]{1,96}$/.test(String(expId)) ? String(expId):null;
    transaction(()=>{
      const item=sql("SELECT * FROM attempts WHERE id=? AND status='sending'").get(attempt);
      if (!item) conflict();
      if(status==='sending'&&target&&append.blocked(item.record,target))
        throw new LibraryError('附件还在核对中，请先核对附件回执。',409);
      sql('UPDATE attempts SET status=?,expId=coalesce(?,expId) WHERE id=?').run(status,target,attempt);
      if (status==='login') {
        const previous=sql("SELECT * FROM attempts WHERE record=? AND status IN ('verified','unchanged','reviewed') ORDER BY rowid DESC LIMIT 1").get(item.record);
        sql('UPDATE records SET delivery=?,sentVersion=?,expId=? WHERE id=?').run(previous?.status??null,previous?.v??null,previous?.expId??null,item.record);
      } else {
        sql('UPDATE records SET delivery=?,expId=coalesce(?,expId),updated=? WHERE id=?').run(status,target,Date.now(),item.record);
      }
    });
  }
  function acknowledge(id,version,target,expectedHead) {
    if(!/^[A-Za-z0-9_-]{1,96}$/.test(target??'')) conflict();
    transaction(()=>{
      const r=record(id);
      if(expectedHead!==undefined && r.head!==expectedHead) conflict();
      if(!['sending','uncertain'].includes(r.delivery) || r.sentVersion!==version || (r.expId && r.expId!==target)) conflict();
      const op=sql("SELECT * FROM attempts WHERE record=? AND status IN ('sending','uncertain') ORDER BY rowid DESC LIMIT 1").get(id);
      if(!op || op.v!==version) conflict();
      if(op.status==='sending') {
        const owner=sql('SELECT pid FROM owners WHERE attempt=?').get(op.id);
        let running=true;
        try { if(owner) process.kill(owner.pid,0); } catch(e) {running=e.code!=='ESRCH';}
        if(running) throw new LibraryError('另一窗口仍可能在写入。请等待完成，再核对。',409);
      }
      sql("UPDATE attempts SET status='reviewed',expId=? WHERE id=?").run(target,op.id);
      sql("UPDATE records SET delivery='reviewed',expId=? WHERE id=?").run(target,id);
    });
  }
  return {paths,putBytes,bytes,save,load,record,byFingerprint,list,history,stats,describe,claim,outcome,acknowledge,duplicateSource,
    backupHead,assertLife,libraryView:()=>listing(false,true),trashList,trashPreview,trash,untrash,
    dataVersion:()=>sql('PRAGMA data_version').get().data_version,
    intakeQueue,claimIntake,releaseIntake,shelf,remember:(id,v)=>transaction(()=>remember(id,v)),
    append,attachmentChoices,saveAttachmentChoices,
    invalidateAttachmentChoices:()=>transaction(()=>{
      // Keep a revision marker so an older window cannot resurrect choices
      // if the original account is selected again before the window returns.
      sql('UPDATE review_attachments SET scope=?, rev=?').run('0'.repeat(64),randomUUID());
    }),
    beginPreparation:id=>Boolean(claimIntake(id)),
    releasePreparation:id=>releaseIntake(id,owned.get(id)),
    lastCheck:scope=>sql('SELECT checked AS at,added,pending,failed FROM inbox_checks WHERE scope=?').get(scope),
    checked:(scope,{added,pending,failed})=>{
      const at=Date.now();
      sql('INSERT OR REPLACE INTO inbox_checks VALUES(?,?,?,?,?)').run(scope,at,added,pending,failed);
      return at;
    },
    seen:(key,stamp)=>sql('SELECT fingerprint FROM observations WHERE key=? AND stamp=?').get(key,stamp)?.fingerprint,
    mark:(key,stamp,hash)=>sql('INSERT OR REPLACE INTO observations VALUES(?,?,?)').run(key,stamp,hash),
    close};
}
