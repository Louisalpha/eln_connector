import assert from 'node:assert/strict';
import { appendFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { importGroup } from '../src/inbox.mjs';
import { backupLibrary } from '../src/library-backup.mjs';
import { digest, LibraryError, openLibrary } from '../src/library-store.mjs';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
const document=(title='虚构折纸')=>({name:title+'.md',
  data:Buffer.from('# '+title+'\n## 实验操作\n沿对角线折纸。\n## 结果与讨论\n折痕清晰。\n')});
const rejected=e=>e instanceof LibraryError && e.status===409 && !/ineln-backup-|synthetic-private|虚构折纸/.test(e.message);
const relative=(root,file)=>path.relative(root,file).split(path.sep).join('/');
const marker='未完成.txt';
const dbName='本机数据/工作台/记录库.sqlite';

function workspace(t) {
  const base=realpathSync.native(tmpdir()), root=mkdtempSync(path.join(base,'ineln-backup-'));
  const opened=[],links=[];
  const connect=(dir=root)=>{
    const library=openLibrary(dir);
    opened.push(library);
    return library;
  };
  t.after(()=>{
    for(const library of opened) library.close();
    assert.equal(realpathSync.native(root),root);
    assert.equal(path.dirname(root),base);
    assert.match(path.basename(root),/^ineln-backup-[a-z0-9]+$/i);
    for(const link of links) if(lstatSync(link,{throwIfNoEntry:false})?.isSymbolicLink()) unlinkSync(link);
    rmSync(root,{recursive:true,maxRetries:4});
  });
  const lib=connect();
  const parent=path.join(root,'本机数据','备份');
  const copies=()=>existsSync(parent)?readdirSync(parent).map(name=>path.join(parent,name)):[];
  const junction=(target,link)=>{
    symlinkSync(target,link,process.platform==='win32'?'junction':'dir');
    links.push(link);
  };
  function alter(callback) {
    const db=new DatabaseSync(path.join(root,dbName));
    try { callback(db); } finally { db.close(); }
  }
  return {lib,root,parent,copies,connect,junction,alter};
}

function filesIn(directory,base=directory) {
  return readdirSync(directory,{withFileTypes:true}).flatMap(entry=>{
    const file=path.join(directory,entry.name);
    assert.equal(entry.isSymbolicLink(),false);
    return entry.isDirectory()?filesIn(file,base):[relative(base,file)];
  });
}
function verifyManifest(dir,result) {
  const actual=filesIn(dir).sort();
  assert.deepEqual(actual,[dbName,'SHA256SUMS.txt'].sort());
  assert.ok(!actual.includes(marker));
  const expected=actual.filter(name=>name!=='SHA256SUMS.txt').map(name=>
    digest(readFileSync(path.join(dir,name)))+'  '+name).sort().join('\n')+'\n';
  assert.equal(readFileSync(path.join(dir,'SHA256SUMS.txt'),'utf8'),expected);
  assert.equal(result.bytes,actual.reduce((sum,name)=>sum+lstatSync(path.join(dir,name)).size,0));
  return actual;
}

test('an empty or missing library never creates an empty recovery point',async t=>{
  const {lib,copies}=workspace(t);
  await assert.rejects(backupLibrary(undefined),rejected);
  await assert.rejects(backupLibrary(lib),rejected);
  assert.deepEqual(copies(),[]);
});

function discard(lib,id) {
  const {head,life}=lib.record(id);
  return lib.trash(id,head,lib.trashPreview(id,head,life).stamp);
}

function stageAppend(lib,id) {
  const {files:[file]}=lib.append.add(id,'蓝卡.txt',Buffer.from('蓝卡'));
  const summary={expId:'paper-1',relayId:'123',tabName:'纸片',title:'颜色',skipped:[],existing:[],
    adding:[{fileName:file.name,fileSize:file.size}]};
  const attempt=lib.append.claim(id,[file.id],{scope:'1'.repeat(64),plan:{site:'https://paper.invalid',
    signature:'2'.repeat(64),summary}});
  lib.append.result(id,attempt,{status:'verified',progress:{attempted:1,transferred:1,verified:1,fileIds:['file1']}});
  const bytes=Buffer.from('尚未发送的绿卡');
  const queue=lib.append.add(id,'绿卡.txt',bytes);
  return {queue,bytes};
}

test('a verified backup retains removed records, restored lifecycles and every revision',async t=>{
  const {lib,copies,connect}=workspace(t);
  const {id}=importGroup(lib,[document()],{origin:'manual'}).entry;
  const {state}=lib.load(id);
  state.notes='第二版折纸说明';
  const bytes=Buffer.from('纸卡补充说明');
  state.attachments=[{name:'附注.txt',hash:lib.putBytes(bytes),size:bytes.length}];
  lib.save({id,base:1,stage:'preview',state,reason:'修订'});
  const history=lib.history(id);
  const staged=stageAppend(lib,id);
  const removed=discard(lib,id);
  const active=importGroup(lib,[document('另一张纸')],{origin:'manual'}).entry;
  lib.untrash(active.id,1,discard(lib,active.id).life);
  const other=importGroup(lib,[document('蓝色卡')],{origin:'manual'}).entry;
  const result=await backupLibrary(lib);
  assert.deepEqual([result.records,result.versions],[3,4]);
  const [folder]=copies();
  verifyManifest(folder,result);
  const recovered=connect(folder);
  for(const key of [id,active.id,other.id])assert.deepEqual(recovered.backupHead(key),lib.backupHead(key));
  assert.deepEqual(recovered.trashList(),lib.trashList());
  assert.throws(()=>recovered.record(id),LibraryError);
  recovered.untrash(id,2,removed.life);
  assert.deepEqual(recovered.history(id),history);
  assert.deepEqual(recovered.load(id).state,state);
  assert.deepEqual(recovered.bytes(state.attachments[0].hash),bytes);
  assert.deepEqual(recovered.append.list(id),staged.queue);
  assert.deepEqual(recovered.append.bytes(id,staged.queue.files[0].id),staged.bytes);
  assert.equal(lib.trashList().length,1);
});

for(const bad of ['staged bytes','append receipt']){
  test('backup detects damage to a removed record’s '+bad,async t=>{
    const {lib,alter,copies}=workspace(t);
    const {id}=importGroup(lib,[document()],{origin:'manual'}).entry;
    stageAppend(lib,id);
    discard(lib,id);
    alter(db=>db.exec(bad==='staged bytes'?'UPDATE append_files SET bytes=zeroblob(size)':"UPDATE append_receipts SET data='{}'"));
    await assert.rejects(backupLibrary(lib),rejected);
    assert.ok(existsSync(path.join(copies()[0],marker)));
  });
}

test('an all-removed library is still backed up and hidden history must pass verification',async t=>{
  const {lib,alter,copies,parent}=workspace(t);
  const {id}=importGroup(lib,[document()],{origin:'manual'}).entry;
  discard(lib,id);
  assert.equal(lib.list().length,0);
  const result=await backupLibrary(lib);
  assert.equal(result.records,1);
  verifyManifest(path.join(parent,result.name),result);
  alter(db=>db.prepare('UPDATE versions SET checksum=? WHERE id=?').run('0'.repeat(64),id));
  await assert.rejects(backupLibrary(lib),rejected);
  assert.equal(copies().filter(folder=>existsSync(path.join(folder,marker))).length,1);
});

test('a lifecycle change during backup invalidates the snapshot even with the same head',async t=>{
  const {lib,copies,connect}=workspace(t);
  const {id}=importGroup(lib,[document()],{origin:'manual'}).entry;
  const removed=discard(lib,id);
  const other=connect();
  const pending=backupLibrary(lib);
  other.untrash(id,1,removed.life);
  await assert.rejects(pending,rejected);
  assert.equal(other.record(id).head,1);
  assert.ok(existsSync(path.join(copies()[0],marker)));
});

for(const bad of ['missing table','unknown schema','broken epoch','negative time']){
  test('backup rejects invalid lifecycle metadata for '+bad,async t=>{
    const {lib,alter}=workspace(t);
    const {id}=importGroup(lib,[document()],{origin:'manual'}).entry;
    if(bad==='missing table')alter(db=>db.exec('PRAGMA user_version=2'));
    else if(bad==='unknown schema')alter(db=>db.exec('PRAGMA user_version=3'));
    else {
      discard(lib,id);
      alter(db=>db.exec(bad==='broken epoch'?"UPDATE record_trash SET epoch='invalid'":"UPDATE record_trash SET removed=-1"));
    }
    await assert.rejects(backupLibrary(lib),rejected);
  });
}

test('a verified copy preserves all revisions, raw sources, attachments, reviews and receipts without adjacent files',async t=>{
  const {lib,root,parent,copies,connect}=workspace(t);
  const {id}=importGroup(lib,[document()]).entry;
  const {state}=lib.load(id);
  state.bundle.metadata.title='修改后的纸片标题';
  state.bundle.media=[{fileName:'示例.png',mediaPath:'media/paper.png',mimeType:'image/png',base64:png.toString('base64')}];
  state.bundle.resultsHtml+='<p><img src="media/paper.png"></p>';
  state.history=[{role:'user',content:'保留这处折痕。'}];
  const attached=Buffer.from('仅在 SQLite 内的虚构附件');
  state.attachments=[{name:'备注.txt',hash:lib.putBytes(attached),size:attached.length}];
  lib.save({id,base:1,state,stage:'preview',reason:'修订'});
  const attempt=lib.claim(id,2,'update');
  lib.outcome(attempt,'verified','fake-page');

  const photo=importGroup(lib,[{name:'纸卡.png',data:png}]).entry;
  const review=lib.load(photo.id).state;
  review.pictures={pages:['data:image/png;base64,'+png.toString('base64')],text:'纸卡？',
    questions:[],draft:{text:'纸卡甲',answers:[]},history:[]};
  lib.save({id:photo.id,base:1,state:review,stage:'review',reason:'待核对'});
  const protectedRow=importGroup(lib,[document('只读纸片')],{protect:true,origin:'reference'}).entry;

  for(const name of ['本机数据/密码.txt','本机数据/工作台/凭据文件.json','本机数据/工作台/投递目录.json',
    '投递/未收件.md','实验记录库/10-记录/旧资料/记录.md']) {
    const file=path.join(root,name);
    mkdirSync(path.dirname(file),{recursive:true});
    writeFileSync(file,'synthetic-private');
  }
  assert.deepEqual(copies(),[]);
  const result=await backupLibrary(lib);
  assert.deepEqual(Object.keys(result).sort(),['bytes','name','records','versions']);
  assert.match(result.name,/^\d{4}-\d{2}-\d{2}-\d{6}-[0-9a-f]{8}$/);
  assert.deepEqual([result.records,result.versions],[3,5]);
  const dest=path.join(parent,result.name);
  verifyManifest(dest,result);
  assert.equal(existsSync(path.join(dest,'投递')),false);
  assert.equal(existsSync(path.join(dest,'实验记录库')),false);
  assert.equal(readFileSync(path.join(root,'实验记录库','10-记录','旧资料','记录.md'),'utf8'),'synthetic-private');
  const restored=connect(dest);
  assert.equal(restored.record(id).delivery,'verified');
  assert.equal(restored.record(id).sentVersion,2);
  assert.equal(restored.record(protectedRow.id).protected,1);
  assert.equal(restored.load(id,1).state.bundle.metadata.title,'虚构折纸');
  assert.deepEqual(restored.load(id,2).state,state);
  assert.deepEqual(restored.bytes(state.attachments[0].hash),attached);
  assert.equal(restored.load(photo.id).state.pictures.draft.text,'纸卡甲');
  assert.deepEqual(restored.bytes(review.photos[0].hash),png);
  assert.deepEqual(restored.load(photo.id).state.pictures.pages,review.pictures.pages);
  assert.deepEqual(lib.history(id),restored.history(id));
});

test('successive backups use distinct directories and keep earlier database snapshots untouched',async t=>{
  const {lib,parent,copies,connect}=workspace(t);
  const {id}=importGroup(lib,[document()]).entry;
  const first=await backupLibrary(lib);
  const {state}=lib.load(id);
  state.notes='后加一句。';
  lib.save({id,base:1,state,stage:'preview',reason:'追加备注'});
  const second=await backupLibrary(lib);
  assert.notEqual(first.name,second.name);
  assert.equal(copies().length,2);
  for(const result of [first,second]) verifyManifest(path.join(parent,result.name),result);
  const old=connect(path.join(parent,first.name)), latest=connect(path.join(parent,second.name));
  assert.equal(old.record(id).head,1);
  assert.equal(old.load(id).state.notes,undefined);
  assert.equal(latest.load(id).state.notes,'后加一句。');
});

test('one active backup per local library with no dependence on adjacent files',async t=>{
  const {lib,copies,connect,root}=workspace(t);
  importGroup(lib,[document()]);
  const other=connect();
  const pending=backupLibrary(lib);
  await assert.rejects(backupLibrary(other),rejected);
  const result=await pending;
  assert.equal(copies().length,1);
  assert.equal(existsSync(path.join(root,'实验记录库')),false);
  verifyManifest(copies()[0],result);
});

test('multi-chunk source blobs survive backup and readback in a separate library',async t=>{
  const {lib,copies,connect}=workspace(t);
  const {id:first}=importGroup(lib,[document()]).entry;
  const {state}=lib.load(first);
  const body=Buffer.alloc(4*1024*1024+37,41);
  state.source={name:'虚构纸卡.pdf',size:body.length,hash:lib.putBytes(body)};
  const {entry}=lib.save({stage:'preview',state,reason:'虚构记录'});
  const result=await backupLibrary(lib);
  const [dest]=copies();
  verifyManifest(dest,result);
  const recovered=connect(dest);
  assert.deepEqual(recovered.bytes(recovered.load(entry.id).state.source.hash),body);
  assert.equal(result.records,2);
});

for(const problem of ['incorrect checksum','malformed gzip','missing version','missing attachment','damaged object','missing media','missing source']) {
  test('backup verification detects '+problem+' even when the current preview opens',async t=>{
    const {lib,alter,copies}=workspace(t);
    const {id}=importGroup(lib,[document()]).entry;
    const {state}=lib.load(id);
    const hash=lib.putBytes(Buffer.from('synthetic-private'));
    state.attachments=[{name:'历史备注.txt',hash}];
    state.pictures={pages:['data:image/png;base64,'+png.toString('base64')],text:'虚构图片'};
    lib.save({id,base:1,state,stage:'preview',reason:'历史版本'});
    delete state.pictures;
    state.attachments=[];
    lib.save({id,base:2,state,stage:'preview',reason:'当前版本'});
    alter(db=>{
      if(problem==='incorrect checksum') db.prepare('UPDATE versions SET checksum=? WHERE id=? AND v=1').run('0'.repeat(64),id);
      if(problem==='malformed gzip') db.prepare('UPDATE versions SET body=? WHERE id=? AND v=1').run(Buffer.from('synthetic-private'),id);
      if(problem==='missing version') db.prepare('DELETE FROM versions WHERE v=1 AND id=?').run(id);
      if(problem==='missing attachment') db.prepare('DELETE FROM objects WHERE hash=?').run(hash);
      if(problem==='damaged object') db.prepare('UPDATE objects SET bytes=? WHERE hash=?').run(Buffer.from('bad'),hash);
      if(problem==='missing media') db.prepare('DELETE FROM objects WHERE hash=?').run(digest(png));
      if(problem==='missing source') db.prepare('DELETE FROM objects WHERE hash=?').run(state.source.hash);
    });
    assert.equal(lib.load(id).v,3);
    await assert.rejects(backupLibrary(lib),rejected);
    const [dest]=copies();
    assert.ok(existsSync(path.join(dest,marker)));
    assert.equal(lib.load(id).v,3);
  });
}

for(const change of ['another window saving','a destination collision']) {
  test('the partial copy is retained after '+change,async t=>{
    const {lib,copies,connect}=workspace(t);
    const other=connect();
    const {id}=importGroup(lib,[document()]).entry;
    const pending=backupLibrary(lib);
    const [dest]=copies();
    assert.ok(existsSync(path.join(dest,marker)));
    if(change==='another window saving') {
      const {state}=other.load(id);
      state.notes='另一窗口的修改';
      other.save({id,base:1,state,stage:'preview',reason:'改稿'});
    } else {
      writeFileSync(path.join(dest,'SHA256SUMS.txt'),'外部新建的文件',{flag:'wx'});
    }
    await assert.rejects(pending,rejected);
    assert.ok(existsSync(path.join(dest,marker)));
    if(change==='another window saving') assert.equal(lib.load(id).state.notes,'另一窗口的修改');
    if(change==='a destination collision') assert.equal(readFileSync(path.join(dest,'SHA256SUMS.txt'),'utf8'),'外部新建的文件');
    const retry=await backupLibrary(lib);
    assert.notEqual(path.basename(dest),retry.name);
    assert.equal(copies().length,2);
    assert.ok(existsSync(path.join(dest,marker)));
  });
}

test('modifying the manifest during readback leaves the incomplete marker in place', {timeout:8000},async t=>{
  const {lib,copies}=workspace(t);
  importGroup(lib,[document()]);
  let done=false;
  const checked=assert.rejects(backupLibrary(lib).finally(()=>{done=true;}),rejected);
  const [dest]=copies(), file=path.join(dest,'SHA256SUMS.txt');
  while(!done && !existsSync(file)) await yieldTurn();
  assert.equal(done,false);
  appendFileSync(file,'外部改动\n');
  await checked;
  assert.ok(existsSync(path.join(dest,marker)));
  assert.match(readFileSync(file,'utf8'),/外部改动/);
});

for(const kind of ['backup junction','database hard link','journal hard link']) {
  test('backup rejects the '+kind+' without writing to the linked location',async t=>{
    const {lib,root,parent,junction}=workspace(t);
    importGroup(lib,[document()]);
    const outside=path.join(root,'isolated-other');
    mkdirSync(outside);
    writeFileSync(path.join(outside,'记录.md'),'synthetic-private');
    if(kind==='database hard link') linkSync(path.join(root,dbName),path.join(outside,'alias'));
    if(kind==='backup junction') junction(outside,parent);
    if(kind==='journal hard link') linkSync(path.join(outside,'记录.md'),path.join(root,dbName+'-journal'));
    const contents=readdirSync(outside);
    await assert.rejects(backupLibrary(lib),rejected);
    assert.deepEqual(readdirSync(outside),contents);
    assert.equal(readFileSync(path.join(outside,'记录.md'),'utf8'),'synthetic-private');
  });
}
