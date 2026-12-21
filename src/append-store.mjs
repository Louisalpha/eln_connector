import {createHash,randomUUID} from 'node:crypto';

export const appendLimits=Object.freeze({files:20,fileBytes:64*1024*1024,totalBytes:256*1024*1024});
const digest=value=>createHash('sha256').update(value).digest('hex');
const key=name=>name.normalize('NFC').toLowerCase();
const label=value=>typeof value==='string'&&value.length<=512&&value.isWellFormed()&&!/[\x00-\x1f\x7f]/.test(value);
const safeName=name=>label(name)&&name.length>0&&name.length<=200&&name.trim()===name&&
  !/[<>:"/\\|?*\u202a-\u202e\u2066-\u2069]|\.$/.test(name)&&
  !/^(?:con|aux|prn|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name);
const remoteId=id=>typeof id==='string'&&/^(?!0+$)[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(id);
const hash=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const only=(value,...keys)=>value&&Object.getPrototypeOf(value)===Object.prototype&&
  Object.keys(value).every(k=>keys.includes(k));
const locked=({status,progress})=>status==='sending'||status==='uncertain'||
  (status==='partial'&&progress.attempted>progress.verified);

// Keep only the proof used for readback. The live, single-use upload plan
// and its credentials and local paths never belong in the receipt.
function matches(target,files) {
  if(!only(target,'plan','scope')||(target.scope!==undefined&&!hash(target.scope)))return false;
  const {plan}=target;
  if(!only(plan,'site','signature','summary','expNum')||!hash(plan.signature)||
     typeof plan.site!=='string'||plan.site.length>512||!/^https?:\/\//.test(plan.site)||
     !URL.canParse(plan.site)||new URL(plan.site).origin!==plan.site)return false;
  if(plan.expNum!==undefined&&(typeof plan.expNum!=='string'||!/^[\p{L}\d][\p{L}\d._-]{0,119}$/u.test(plan.expNum)))return false;
  const s=plan.summary;
  if(!only(s,'expId','tabName','title','relayId','existing','adding','skipped')||
     !remoteId(s.expId)||!label(s.tabName)||!label(s.title)||typeof s.relayId!=='string'||
     !/^[1-9]\d*$/.test(s.relayId)||!Number.isSafeInteger(Number(s.relayId))||
     !Array.isArray(s.skipped)||s.skipped.length||!Array.isArray(s.adding)||s.adding.length!==files.length||
     !Array.isArray(s.existing)||s.existing.length+files.length>10000)return false;
  const ids=new Set(),names=new Set(files.map(f=>key(f.name)));
  for(const item of s.existing){
    if(!only(item,'fileId','fileName')||!remoteId(item.fileId)||ids.has(item.fileId)||
       !safeName(item.fileName)||names.has(key(item.fileName)))return false;
    ids.add(item.fileId);
  }
  return files.every(({name,size},i)=>{
    const f=s.adding[i];
    return only(f,'fileName','fileSize')&&f.fileName===name&&f.fileSize===size;
  });
}

function advanced(old,p,summary,reading) {
  if(!only(p,'attempted','transferred','verified','fileIds'))return false;
  const {attempted:a,transferred:t,verified:v,fileIds:ids}=p;
  if(![a,t,v].every(Number.isSafeInteger)||!Array.isArray(ids)||v<old.verified||v>t||t>ids.length||
     ids.length>a||a>v+1||a>summary.adding.length||a<old.attempted||t<old.transferred||
     !old.fileIds.every((id,i)=>id===ids[i]))return false;
  // A read-only recovery can confirm a completed transfer, never invent one.
  if(reading&&(a!==old.attempted||t!==old.transferred||ids.length!==old.fileIds.length))return false;
  const seen=new Set(summary.existing.map(f=>f.fileId));
  for(const id of ids){
    if(!remoteId(id)||seen.has(id))return false;
    seen.add(id);
  }
  return true;
}

export function createAppendStore({sql,transaction,record,assertLife,LibraryError}) {
  const owner=randomUUID();
  function check(ok,message='附件或目标页已变化，请刷新后重新核对。',status=409) {
    if(!ok)throw new LibraryError(message,status);
  }
  function tables() {
    const {n}=sql("SELECT count(*) n FROM sqlite_schema WHERE type='table' AND name IN ('append_files','append_receipts')").get();
    check(n!==1);
    return n===2;
  }
  function init() {
    sql('CREATE TABLE append_files (id TEXT PRIMARY KEY, record TEXT NOT NULL REFERENCES records(id),'+
        'name TEXT NOT NULL, folded TEXT NOT NULL, size INTEGER NOT NULL, hash TEXT NOT NULL, bytes BLOB NOT NULL,'+
        'UNIQUE(record,folded)) STRICT').run();
    sql('CREATE TABLE append_receipts (record TEXT PRIMARY KEY REFERENCES records(id),'+
        'page TEXT UNIQUE COLLATE NOCASE, data TEXT NOT NULL, hash TEXT NOT NULL) STRICT').run();
  }
  function blocked(id,expId) {
    return tables()&&!!sql('SELECT 1 FROM append_receipts WHERE page IS NOT NULL AND (record=? OR page=?)').get(id,expId??null);
  }
  function writable(id,life) {
    const row=assertLife(id,life);
    check(row.stage==='preview'&&!row.held&&!['sending','uncertain'].includes(row.delivery)&&!blocked(id,row.expId),
      '请先完成这份记录的核对，再补附件。');
    return row;
  }
  function saveReceipt(id,job) {
    const data=JSON.stringify(job);
    const page=locked(job.receipt)?job.receipt.target.plan.summary.expId:null;
    sql('INSERT INTO append_receipts VALUES(?,?,?,?) ON CONFLICT(record) DO UPDATE SET '+
        'page=excluded.page,data=excluded.data,hash=excluded.hash').run(id,page,data,digest(data));
  }
  function decode(row,id) {
    check(row&&digest(row.data)===row.hash);
    const job=JSON.parse(row.data),r=job.receipt;
    check(job.id===id&&row.page===(locked(r)?r.target.plan.summary.expId:null));
    if(r.status==='sending'&&job.pid!==process.pid){
      // Only a confirmed process exit permits readback by another sender.
      try{process.kill(job.pid,0);}catch(error){if(error.code==='ESRCH')r.status='uncertain';}
    }
    return job;
  }
  function list(id) {
    record(id);
    if(!tables())return {files:[]};
    // One SQLite snapshot, with no BLOBs and at most one copy of the proof.
    const row=sql("SELECT (SELECT json_group_array(json_object('id',id,'name',name,'size',size) ORDER BY rowid) "+
      'FROM append_files WHERE record=?) files, page,data,hash FROM (SELECT 1) LEFT JOIN append_receipts ON record=?').get(id,id);
    const files=JSON.parse(row.files);
    return row.data===null?{files}:{files,receipt:decode(row,id).receipt};
  }
  function add(id,name,bytes,life) {
    check(safeName(name),'请使用不含路径和特殊字符的有效文件名。',400);
    check(bytes instanceof Uint8Array&&bytes.byteLength>0,'请选择非空附件。',400);
    check(bytes.byteLength<=appendLimits.fileBytes,'单个附件不能超过 64 MiB。',413);
    return transaction(()=>{
      writable(id,life);
      const {files}=list(id);
      check(files.length<appendLimits.files&&files.reduce((n,f)=>n+f.size,bytes.byteLength)<=appendLimits.totalBytes,
        '一次最多暂存 20 个附件，总计不超过 256 MiB。',413);
      check(!files.some(f=>key(f.name)===key(name)),'已暂存同名附件，请先移除旧文件。');
      if(!tables())init();
      sql('INSERT INTO append_files VALUES(?,?,?,?,?,?,?)').run(randomUUID(),id,name,key(name),bytes.byteLength,digest(bytes),bytes);
      return list(id);
    });
  }
  function bytes(id,fileId) {
    record(id);
    check(tables()&&typeof fileId==='string');
    const row=sql('SELECT bytes,hash FROM append_files WHERE record=? AND id=? AND size=length(bytes) AND size BETWEEN 1 AND ?')
      .get(id,fileId,appendLimits.fileBytes);
    check(row&&digest(row.bytes)===row.hash,'暂存附件未通过完整性校验，请移除后重新选择。');
    return Buffer.from(row.bytes.buffer,row.bytes.byteOffset,row.bytes.byteLength);
  }
  function clear(id,ids) {
    if(!ids.length)return;
    const {secure_delete:mode}=sql('PRAGMA secure_delete').get();
    if(mode!==1)sql('PRAGMA secure_delete=ON').get();
    try {
      const remove=sql('DELETE FROM append_files WHERE record=? AND id=?');
      for(const file of ids)check(typeof file==='string'&&remove.run(id,file).changes===1);
    } finally {
      if(mode!==1)sql(mode===2?'PRAGMA secure_delete=FAST':'PRAGMA secure_delete=OFF').get();
    }
  }
  function remove(id,fileId,life) {
    return transaction(()=>{
      writable(id,life);
      check(tables());
      clear(id,[fileId]);
      return list(id);
    });
  }
  function claim(id,ids,target,expectedHead,attempt=randomUUID(),life) {
    return transaction(()=>{
      const row=writable(id,life),{files}=list(id);
      check(expectedHead===undefined||expectedHead===row.head);
      check(files.length&&Array.isArray(ids)&&files.length===ids.length&&files.every((f,i)=>f.id===ids[i])&&matches(target,files));
      const page=target.plan.summary.expId;
      check((!row.expId||row.expId===page)&&!blocked(id,page));
      // Older full-page updates can have a missing page until their first
      // receipt. An unknown destination cannot establish non-interference.
      check(!sql("SELECT 1 FROM attempts WHERE status IN ('sending','uncertain') "+
        "AND (expId=? COLLATE NOCASE OR (expId IS NULL AND mode='update')) LIMIT 1").get(page),
        '请先完成这页的整稿保存核对，再补附件。');
      for(const file of files)bytes(id,file.id);
      check(typeof attempt==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(attempt));
      const progress={attempted:0,transferred:0,verified:0,fileIds:[]};
      saveReceipt(id,{id,ids,owner,pid:process.pid,receipt:{attempt,target,status:'sending',progress}});
      return attempt;
    });
  }
  function current(id,attempt) {
    record(id);
    check(tables());
    const job=decode(sql('SELECT * FROM append_receipts WHERE record=?').get(id),id);
    check(job.receipt.attempt===attempt&&locked(job.receipt));
    return job;
  }
  function result(id,attempt,{progress,status}={}) {
    return transaction(()=>{
      const job=current(id,attempt),r=job.receipt;
      const reading=r.status!=='sending';
      check((reading||job.owner===owner)&&advanced(r.progress,progress,r.target.plan.summary,reading));
      const {verified,attempted}=progress;
      check((status==='sending'&&!reading)||(status==='cancelled'&&!reading&&!attempted)||
        (status==='verified'&&verified===job.ids.length)||(status==='partial'&&verified>0&&verified<job.ids.length)||
        status==='uncertain');
      clear(id,job.ids.slice(r.progress.verified,verified));
      r.progress=progress;
      r.status=status;
      saveReceipt(id,job);
      return list(id);
    });
  }
  function acknowledge(id,attempt,{expId,confirmed}={}) {
    return transaction(()=>{
      const job=current(id,attempt),r=job.receipt;
      check(confirmed===true&&expId===r.target.plan.summary.expId&&r.status!=='sending');
      clear(id,job.ids.slice(r.progress.verified,r.progress.attempted));
      r.status='reviewed';
      saveReceipt(id,job);
      return list(id);
    });
  }
  return {list,add,remove,bytes,claim,result,acknowledge,blocked};
}
