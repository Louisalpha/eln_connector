import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {homedir,tmpdir} from 'node:os';
import {appendFileSync,linkSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,
  renameSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {Worker} from 'node:worker_threads';
import {compileRecord,importGroup,inboxUnchanged,scanInbox} from '../src/inbox.mjs';
import {digest,getInboxFolder,libraryPaths,LibraryError,openLibrary,setInboxFolder} from '../src/library-store.mjs';

const root=realpathSync.native(tmpdir());
const photo=readFileSync(new URL('../examples/synthetic-photo.png',import.meta.url));
const picture='data:image/png;base64,'+photo.toString('base64');
const text='# 虚构纸片练习\n## 实验操作\n沿对角线折纸。\n## 结果与讨论\n折痕完整。\n';
const document=(name='折纸.md',value=text)=>({name,data:Buffer.from(value)});
const image=name=>({name,data:photo});
const quick={quietMs:0,minAgeMs:0};
const scan=(lib,settings={})=>scanInbox(lib,{...quick,...settings});
const conflict=e=>e instanceof LibraryError && e.status===409;
const mediaFlags=(lib,id)=>{
  const {hasPictures,hasAttachments}=lib.list().find(row=>row.id===id);
  return [hasPictures,hasAttachments];
};

function workspace(t) {
  const dir=mkdtempSync(path.join(root,'.fictional-library-'));
  const opened=new Set(),links=[];
  const open=()=>{const lib=openLibrary(dir);opened.add(lib);return lib;};
  const close=lib=>{lib.close();opened.delete(lib);};
  const junction=(target,link)=>{
    symlinkSync(target,link,process.platform==='win32'?'junction':'dir');
    links.push(link);
  };
  t.after(()=>{
    for (const lib of opened) close(lib);
    assert.equal(realpathSync.native(dir),dir);
    assert.equal(path.dirname(dir),root);
    assert.match(path.basename(dir),/^\.fictional-library-[a-z0-9]+$/i);
    for (const link of links) if (lstatSync(link,{throwIfNoEntry:false})?.isSymbolicLink()) unlinkSync(link);
    rmSync(dir,{recursive:true,maxRetries:4});
  });
  const lib=open();
  return {dir,lib,open,close,junction,inbox:lib.paths.inbox};
}

function external(t) {
  const folder=mkdtempSync(path.join(root,'ineln-drop-'));
  t.after(()=>{
    assert.equal(realpathSync.native(folder),folder);
    assert.equal(path.dirname(folder),root);
    assert.match(path.basename(folder),/^ineln-drop-[a-z0-9]+$/i);
    rmSync(folder,{recursive:true,maxRetries:4});
  });
  return folder;
}

test('the new layout preserves v1 history and leaves the previous folders and export receipts untouched',async t=>{
  const {dir,lib,inbox,open,close}=workspace(t);
  assert.deepEqual(Object.keys(lib.paths).sort(),['data','inbox','root']);
  assert.equal(inbox,path.join(dir,'投递'));
  assert.deepEqual(readdirSync(dir).sort(),['本机数据','投递'].sort());
  const file=path.join(lib.paths.data,'记录库.sqlite');
  assert.equal(file,path.join(dir,'本机数据','工作台','记录库.sqlite'));
  const {id}=importGroup(lib,[document()],{protect:true,origin:'reference'}).entry;
  const original=lib.load(id);
  const old=path.join(dir,'实验记录库','00-投递');
  mkdirSync(old,{recursive:true});
  writeFileSync(path.join(old,'原件.md'),text+'旧稿。');
  close(lib);
  const db=new DatabaseSync(file);
  try {
    db.exec('DROP TABLE intake_claims');
    db.prepare('INSERT INTO exports VALUES(?,?)').run('旧导出',digest(text));
  } finally {db.close();}
  const restored=open();
  assert.equal((await scan(restored)).added,0);
  assert.deepEqual(restored.load(id),original);
  assert.deepEqual(restored.bytes(original.state.source.hash),Buffer.from(text));
  assert.equal(readFileSync(path.join(old,'原件.md'),'utf8'),text+'旧稿。');
  assert.deepEqual(readdirSync(path.dirname(old)),['00-投递']);
  const check=new DatabaseSync(file,{readOnly:true});
  try {
    assert.equal(check.prepare('PRAGMA user_version').get().user_version,1);
    assert.equal(check.prepare('SELECT hash FROM exports WHERE file=?').get('旧导出').hash,digest(text));
  } finally {check.close();}
});

test('the list follows original photos, transcribed pages and pinned attachments on the current revision only',t=>{
  const {lib,open,close}=workspace(t), other=open();
  const doc=importGroup(lib,[document()]).entry;
  const raw=importGroup(lib,[image('纸片.png')]).entry;
  assert.deepEqual(mediaFlags(other,doc.id),[false,false]);
  assert.deepEqual(mediaFlags(other,raw.id),[true,false]);
  const {state}=lib.load(raw.id);
  state.photos=[];
  state.pictures={pages:[picture],text:'虚构红纸片',questions:[]};
  state.bundle=compileRecord(Buffer.from(text),'折纸.md');
  lib.save({id:raw.id,base:1,stage:'preview',state,reason:'已转录照片'});
  assert.deepEqual(mediaFlags(other,raw.id),[true,false]);
  const attachment=Buffer.from('虚构的颜色说明');
  state.attachments=[{hash:lib.putBytes(attachment),size:attachment.length,name:'独立附件.txt'}];
  lib.save({id:raw.id,base:2,stage:'preview',state,reason:'增加附件'});
  assert.deepEqual(mediaFlags(other,raw.id),[true,true]);
  assert.doesNotMatch(JSON.stringify(other.list()),/独立附件|虚构红纸片|data:image/);
  delete state.pictures;
  lib.save({id:raw.id,base:3,stage:'preview',state,reason:'改为文档'});
  assert.deepEqual(mediaFlags(other,raw.id),[false,true]);
  other.load(raw.id,3);
  assert.deepEqual(mediaFlags(lib,raw.id),[false,true]);
  state.attachments=[];
  lib.save({id:raw.id,base:4,stage:'preview',state,reason:'移除附件'});
  close(lib);
  assert.deepEqual(mediaFlags(open(),raw.id),[false,false]);
  assert.equal(other.load(raw.id,3).state.attachments[0].hash,digest(attachment));
  assert.deepEqual(mediaFlags(other,raw.id),[false,false]);
});

test('legacy media flags stay unknown until that exact head is opened, without rewriting history or repeated reads',t=>{
  const {lib,open,close}=workspace(t);
  const {id}=importGroup(lib,[document()]).entry;
  const raw=importGroup(lib,[image('虚构.png')]).entry;
  const {state}=lib.load(id);
  state.attachments=[{...state.source,name:'纸卡副本.md'}];
  lib.save({id,base:1,stage:'preview',state,reason:'加入附件'});
  const history=lib.history(id), current=lib.load(id);
  const file=path.join(lib.paths.data,'记录库.sqlite');
  close(lib);
  const db=new DatabaseSync(file);
  try {
    db.exec('DROP TABLE review_media');
    const snapshots=()=>db.prepare('SELECT id,v,checksum,body FROM versions ORDER BY id,v').all();
    const before=snapshots();
    const restored=open(), second=open();
    const revision=()=>db.prepare('PRAGMA data_version').get().data_version;
    const opened=revision();
    assert.deepEqual(mediaFlags(restored,id),[null,null]);
    assert.deepEqual(mediaFlags(second,raw.id),[null,null]);
    assert.equal(restored.load(id,1).state.attachments.length,0);
    assert.equal(revision(),opened);
    assert.deepEqual(mediaFlags(second,id),[null,null]);
    assert.deepEqual(restored.load(id),current);
    assert.deepEqual(mediaFlags(second,id),[false,true]);
    assert.deepEqual(mediaFlags(second,raw.id),[null,null]);
    const filled=revision();
    assert.deepEqual(second.load(id),current);
    assert.equal(revision(),filled);
    // Simulate an older installation advancing the head without refreshing
    // this optional projection. An earlier row is never a current answer.
    db.prepare('UPDATE review_media SET v=1,pictures=1,attachments=0 WHERE id=?').run(id);
    assert.deepEqual(mediaFlags(second,id),[null,null]);
    second.load(id,2);
    assert.deepEqual(mediaFlags(restored,id),[false,true]);
    assert.deepEqual(restored.history(id),history);
    assert.deepEqual(snapshots(),before);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version,1);
  } finally {db.close();}
});

test('an old read-only library remains readable whether the media index is missing or empty',t=>{
  const {lib,open,close}=workspace(t);
  const {id}=importGroup(lib,[image('虚构纸片.png')]).entry;
  const snapshot=lib.load(id), file=path.join(lib.paths.data,'记录库.sqlite');
  close(lib);
  const db=new DatabaseSync(file);
  try {db.exec('DROP TABLE review_media');} finally {db.close();}
  function readOnly() {
    // Restrict just this synthetic SQLite connection without depending on
    // Windows ACLs or changing permissions on any directory.
    const exec=DatabaseSync.prototype.exec;
    let restricted=false;
    const hook=t.mock.method(DatabaseSync.prototype,'exec',function(statement){
      if(!restricted && path.resolve(this.location('main')??'')===file) {
        exec.call(this,'PRAGMA query_only=ON');
        restricted=true;
      }
      return exec.call(this,statement);
    });
    try {
      const reader=open();
      assert.ok(restricted);
      return reader;
    } finally {hook.mock.restore();}
  }
  const old=readOnly();
  assert.deepEqual(old.load(id),snapshot);
  assert.deepEqual(mediaFlags(old,id),[null,null]);
  close(old);
  const writable=open(), reader=readOnly();
  assert.deepEqual(reader.load(id),snapshot);
  assert.deepEqual(mediaFlags(writable,id),[null,null]);
  assert.deepEqual(writable.load(id),snapshot);
  assert.deepEqual(mediaFlags(reader,id),[true,false]);
  assert.equal(reader.history(id).length,1);
});

test('an optional media fill yields to a concurrent editor and skips a corrupt legacy snapshot',t=>{
  const {lib}=workspace(t);
  const {id}=importGroup(lib,[document()]).entry;
  const raw=importGroup(lib,[image('虚构纸片.png')]).entry;
  const snapshot=lib.load(id);
  const db=new DatabaseSync(path.join(lib.paths.data,'记录库.sqlite'));
  try {
    db.exec('DELETE FROM review_media');
    db.prepare('UPDATE versions SET checksum=? WHERE id=?').run('0'.repeat(64),raw.id);
    assert.throws(()=>lib.load(raw.id),conflict);
    assert.deepEqual(mediaFlags(lib,raw.id),[null,null]);
    db.exec('BEGIN IMMEDIATE');
    try {
      const before=performance.now();
      assert.deepEqual(lib.load(id),snapshot);
      assert.ok(performance.now()-before<4000,'a cache miss should not wait for the five-second write timeout');
      assert.deepEqual(mediaFlags(lib,id),[null,null]);
    } finally {db.exec('ROLLBACK');}
    assert.deepEqual(lib.load(id),snapshot);
    assert.deepEqual(mediaFlags(lib,id),[false,false]);
    assert.deepEqual(mediaFlags(lib,raw.id),[null,null]);
  } finally {db.close();}
});

test('a failed save rolls its media projection back with the head and snapshot',t=>{
  const {lib}=workspace(t);
  const {id}=importGroup(lib,[document()]).entry;
  const {state}=lib.load(id);
  state.pictures={pages:[picture],text:'虚构纸卡'};
  const db=new DatabaseSync(path.join(lib.paths.data,'记录库.sqlite'));
  try {
    db.exec("CREATE TRIGGER reject_title BEFORE INSERT ON titles BEGIN SELECT RAISE(ABORT,'synthetic failure'); END");
    assert.throws(()=>lib.save({id,base:1,stage:'preview',state,reason:'加入照片'}),/synthetic failure/);
    assert.deepEqual(mediaFlags(lib,id),[false,false]);
    assert.equal(lib.record(id).head,1);
    assert.deepEqual(lib.history(id).map(row=>row.v),[1]);
  } finally {db.close();}
});

test('changing the selected folder is live across windows, survives a restart and isolates same-name revisions',async t=>{
  const {dir,lib,inbox,open,close}=workspace(t);
  const other=open(),custom=external(t), name='虚构折纸.md';
  writeFileSync(path.join(inbox,name),text);
  assert.equal((await scan(lib)).added,1);
  const [first]=lib.list();
  assert.equal(inboxUnchanged(lib,first.id),true);
  assert.equal(setInboxFolder(dir,custom),custom);
  assert.equal(lib.paths.inbox,custom);
  assert.equal(other.paths.inbox,custom);
  assert.equal(libraryPaths(dir).inbox,custom);
  assert.equal(inboxUnchanged(lib,first.id),false);
  writeFileSync(path.join(custom,name),text);
  assert.equal((await scan(other)).skipped,1);
  assert.equal(lib.stats().total,1);
  appendFileSync(path.join(custom,name),'新目录中的修订。');
  assert.equal((await scan(lib)).added,1);
  const [second]=lib.list();
  assert.equal(second.previous,null);
  assert.equal(inboxUnchanged(lib,second.id),true);
  assert.notEqual(lib.record(first.id).sourceKey,lib.record(second.id).sourceKey);
  close(lib);
  close(other);
  const reopened=open();
  assert.equal(getInboxFolder(dir),custom);
  appendFileSync(path.join(custom,name),'再次修订。');
  assert.equal((await scan(reopened)).added,1);
  assert.equal(reopened.list()[0].previous,second.id);
  assert.ok(!JSON.stringify(reopened.list()).includes(custom));
  assert.equal(setInboxFolder(dir,null),inbox);
  assert.equal(reopened.paths.inbox,inbox);
  assert.equal(inboxUnchanged(reopened,first.id),true);
  assert.equal((await scan(reopened)).skipped,1);
  appendFileSync(path.join(inbox,name),'默认目录中的修订。');
  assert.equal((await scan(reopened)).added,1);
  assert.equal(reopened.list()[0].previous,first.id);
});

test('an invalid selection cannot redirect scans to roots, projects, private locations, arbitrary files or UNC paths',t=>{
  const {dir,lib,inbox}=workspace(t);
  const area=external(t), file=path.join(area,'纸卡.md');
  writeFileSync(file,text);
  const blocked=['.git','.ssh','本机数据','配置','凭据','node_modules','AppData','eln_connector'].map(name=>{
    const sub=path.join(area,name,'投递');
    mkdirSync(sub,{recursive:true});
    return sub;
  });
  for(const selected of [undefined,{},[],'','..','relative',dir,root,homedir(),path.parse(dir).root,
    fileURLToPath(new URL('../src/',import.meta.url)),path.join(dir,'本机数据'),lib.paths.data,file,
    path.join(area,'未创建'),area+path.sep+'..'+path.sep+path.basename(area),
    '\\\\host.invalid\\share','//host.invalid/share','\\\\?\\C:\\test','C:投递',...blocked]) {
    assert.throws(()=>setInboxFolder(dir,selected),e=>conflict(e) && !e.message.includes(area));
  }
  assert.equal(getInboxFolder(dir),inbox);
  assert.equal(readFileSync(file,'utf8'),text);
  assert.equal(lib.stats().total,0);
});

test('a missing, replaced or corrupted binding fails closed while history and explicit reset still work',async t=>{
  const {dir,lib,inbox,open}=workspace(t);
  const area=external(t), folder=path.join(area,'虚构投递 甲');
  mkdirSync(folder);
  setInboxFolder(dir,folder);
  writeFileSync(path.join(folder,'原件.md'),text);
  await scan(lib);
  const [row]=lib.list();
  writeFileSync(path.join(inbox,'不得误收.md'),text+'不得误收。');
  renameSync(folder,path.join(area,'已移走'));
  assert.throws(()=>getInboxFolder(dir),conflict);
  await assert.rejects(scan(lib),conflict);
  mkdirSync(folder);
  writeFileSync(path.join(folder,'替代.md'),text+'替代。');
  const other=open();
  await assert.rejects(scan(other),conflict);
  assert.equal(inboxUnchanged(other,row.id),false);
  assert.equal(other.load(row.id).entry.head,1);
  const config=path.join(lib.paths.data,'投递目录.json');
  for(const value of ['{','{}','null','{"version":1,"folder":"../","identity":"1"}','x'.repeat(32769)]) {
    writeFileSync(config,value);
    await assert.rejects(scan(other),conflict);
  }
  assert.equal(other.stats().total,1);
  assert.equal(setInboxFolder(dir,null),inbox);
  assert.equal((await scan(other)).added,1);
});

test('an in-progress scan stops at a folder switch before importing the old batch',async t=>{
  const {dir,lib,inbox}=workspace(t);
  const other=external(t);
  writeFileSync(path.join(inbox,'旧目录.md'),text);
  writeFileSync(path.join(other,'新目录.md'),text+'新目录。');
  const switching={...lib,seen(...args){
    setInboxFolder(dir,other);
    return lib.seen(...args);
  }};
  await assert.rejects(scan(switching),conflict);
  assert.equal(lib.stats().total,0);
  assert.equal((await scan(lib)).added,1);
  assert.equal(lib.list()[0].label,'新目录.md');
});

test('folder selection rejects junction ancestors and hard links to its private binding',async t=>{
  const {dir,lib,junction}=workspace(t);
  const area=external(t),target=path.join(area,'实际目录'),link=path.join(area,'别名');
  mkdirSync(path.join(target,'投递'),{recursive:true});
  junction(target,link);
  for(const folder of [link,path.join(link,'投递')]) assert.throws(()=>setInboxFolder(dir,folder),conflict);
  assert.equal(setInboxFolder(dir,target),target);
  const config=path.join(lib.paths.data,'投递目录.json'),original=readFileSync(config);
  linkSync(config,path.join(dir,'别名.json'));
  assert.throws(()=>getInboxFolder(dir),conflict);
  assert.throws(()=>setInboxFolder(dir,null),conflict);
  await assert.rejects(scan(lib),conflict);
  assert.deepEqual(readFileSync(config),original);
});

test('the stability gate defers very recent or changing files without creating a partial record',async t=>{
  const {lib,inbox}=workspace(t);
  const file=path.join(inbox,'路线.md');
  writeFileSync(file,text);
  assert.equal((await scan(lib,{minAgeMs:60000})).pending,1);
  assert.equal(lib.stats().total,0);
  // Change bytes after the first stamp but before the next filesystem check.
  const changing={...lib,seen:(...args)=>{appendFileSync(file,'纸边平整。');return lib.seen(...args);}};
  assert.equal((await scan(changing,{quietMs:2})).pending,1);
  assert.equal(lib.stats().total,0);
  assert.equal((await scan(lib)).added,1);
  const [{id}]=lib.list();
  const {state}=lib.load(id);
  assert.deepEqual(lib.bytes(state.source.hash),readFileSync(file));
  assert.match(state.bundle.resultsHtml,/纸边平整/);
  assert.equal((await scan(lib)).skipped,1);
  assert.equal(lib.history(id).length,1);
});

test('renaming a file does not duplicate it, and later edits link to the prior version across a restart',async t=>{
  const {lib,inbox,close,open}=workspace(t);
  const first=path.join(inbox,'初稿.md'),renamed=path.join(inbox,'改名后.md');
  writeFileSync(first,text);
  await scan(lib);
  const [old]=lib.list();
  renameSync(first,renamed);
  assert.equal((await scan(lib)).skipped,1);
  close(lib);
  const reopened=open();
  appendFileSync(renamed,'追加一次观察。');
  assert.equal((await scan(reopened)).added,1);
  const list=reopened.list(),revision=list.find(r=>r.id!==old.id);
  assert.equal(list.length,2);
  assert.equal(revision.previous,old.id);
  assert.equal(list.find(r=>r.id===old.id).replaced,true);
  assert.equal(reopened.bytes(reopened.load(old.id).state.source.hash).toString(),text);
  assert.match(reopened.load(revision.id).state.bundle.resultsHtml,/追加一次观察/);
  for (const entry of list) assert.equal(reopened.claim(entry.id,1,'batch'),null);
});

test('filename fallbacks remain distinguishable from explicit titles after import and reload',t=>{
  const {lib}=workspace(t);
  const unsigned=text.slice(text.indexOf('\n')+1);
  for (const extension of ['.txt','.md']) {
    const fileName='聊天摘录'+extension;
    const {entry}=importGroup(lib,[document(fileName,unsigned)]);
    const {state}=lib.load(entry.id);
    assert.equal(state.bundle.metadata.title,'聊天摘录');
    assert.equal(state.bundle.titlePlaceholder,state.bundle.metadata.title);
    const explicit=compileRecord(Buffer.from(text),fileName);
    assert.equal(explicit.metadata.title,'虚构纸片练习');
    assert.equal(explicit.titlePlaceholder,undefined);
  }
});

test('temporary, private, invalid and partially copied inputs never become drafts',async t=>{
  const {lib,inbox}=workspace(t);
  for (const name of ['~$纸片.docx','.隐藏.md','正在下载.crdownload','clipping.tmp','desktop.ini',
    'api.txt','base_url.txt','eln_password.txt','cookie.md','密钥.txt','错误.jpg','无效.docx']) {
    writeFileSync(path.join(inbox,name),text);
  }
  writeFileSync(path.join(inbox,'空白.md'),'');
  const copying=path.join(inbox,'未完成'),multiple=path.join(inbox,'混合文档');
  mkdirSync(copying);mkdirSync(multiple);
  writeFileSync(path.join(copying,'笔记.md'),text);
  writeFileSync(path.join(copying,'第二张.part'),photo);
  writeFileSync(path.join(multiple,'甲.md'),text);
  writeFileSync(path.join(multiple,'乙.txt'),text);
  const report=await scan(lib);
  assert.equal(report.added,0);
  assert.equal(report.pending,2);
  assert.ok(report.failed>0);
  assert.equal(lib.stats().total,0);
  assert.doesNotMatch(JSON.stringify(report),/沿对角线折纸/);
  renameSync(path.join(copying,'第二张.part'),path.join(copying,'第二张.png'));
  assert.equal((await scan(lib)).added,1);
  assert.equal(lib.load(lib.list()[0].id).state.photos.length,1);
  assert.throws(()=>importGroup(lib,Array.from({length:7},(_,i)=>image(i+'.png'))),LibraryError);
});

test('a paused image copy with an intact header waits for its missing trailer',async t=>{
  const {lib,inbox}=workspace(t);
  const dest=path.join(inbox,'纸片.png');
  writeFileSync(dest,photo.subarray(0,Math.floor(photo.length/2)));
  const partial=await scan(lib);
  assert.equal(partial.added,0);
  assert.equal(partial.pending,1);
  assert.equal(lib.stats().total,0);
  writeFileSync(dest,photo);
  assert.equal((await scan(lib)).added,1);
  assert.equal(lib.stats().photos,1);
  assert.equal(lib.list()[0].previous,null);
});

test('an embedded JPEG thumbnail does not complete a paused main image',async t=>{
  const {lib,inbox}=workspace(t);
  const dest=path.join(inbox,'虚构相机照片.jpg');
  const gray=Buffer.from('ffd8ffdb004300'+'01'.repeat(64)+'ffc0000b08006000a001011100'+
    'ffc400260001'+'00'.repeat(16)+'1001'+'00'.repeat(16)+
    'ffda0008010100003f00'+'00'.repeat(60)+'ffd9','hex');
  const app=Buffer.from([0xff,0xe1,0,0]);
  app.writeUInt16BE(gray.length+2,2);
  const complete=Buffer.concat([gray.subarray(0,2),app,gray,gray.subarray(2)]);
  writeFileSync(dest,complete.subarray(0,-2));
  const result=await scan(lib);
  assert.equal(result.added,0);
  assert.equal(result.pending,1);
  writeFileSync(dest,complete.subarray(0,6+gray.length));
  assert.equal((await scan(lib)).pending,1);
  writeFileSync(dest,complete);
  assert.equal((await scan(lib)).added,1);
  assert.equal(lib.list()[0].previous,null);
  const camera=Buffer.concat([complete,Buffer.alloc(21000,0x42)]);
  writeFileSync(path.join(inbox,'相机附加信息.jpeg'),camera);
  assert.equal((await scan(lib)).added,1);
  const entry=lib.list().find(e=>e.label.endsWith('.jpeg'));
  assert.deepEqual(lib.bytes(lib.load(entry.id).state.photos[0].hash),camera);
});

test('links, nested folders and hard-linked files are not valid inbox sources',async t=>{
  const {lib,dir,inbox,junction}=workspace(t);
  const outside=path.join(dir,'模拟其他文件夹');
  mkdirSync(outside);
  const file=path.join(outside,'资料.md');
  writeFileSync(file,text);
  junction(outside,path.join(inbox,'链接文件夹'));
  linkSync(file,path.join(inbox,'硬链接.md'));
  const nested=path.join(inbox,'嵌套');
  mkdirSync(path.join(nested,'子目录'),{recursive:true});
  writeFileSync(path.join(nested,'笔记.md'),text);
  const result=await scan(lib);
  assert.equal(result.failed,3);
  assert.equal(lib.stats().total,0);
  assert.equal(readFileSync(file,'utf8'),text);
});

test('natural photo order survives a restart and changing the document position never duplicates a group',async t=>{
  const {lib,inbox,close,open}=workspace(t);
  const folder=path.join(inbox,'图片组');
  mkdirSync(folder);
  for (const name of ['p10.png','p2.png','p1.png']) writeFileSync(path.join(folder,name),photo);
  assert.equal((await scan(lib)).added,1);
  const [initial]=lib.list();
  assert.equal(initial.stage,'photos');
  const {state}=lib.load(initial.id);
  assert.deepEqual(state.photos.map(f=>f.name),['p1.png','p2.png','p10.png']);
  assert.equal(lib.claim(initial.id,1,'batch'),null);
  const doc=path.join(folder,'01.md');
  writeFileSync(doc,text);
  assert.equal((await scan(lib)).added,1);
  close(lib);
  const reopened=open();
  renameSync(doc,path.join(folder,'zz.md'));
  const report=await scan(reopened);
  assert.equal(report.skipped,1);
  assert.equal(reopened.stats().total,2);
  const updated=reopened.list().find(r=>r.stage==='preview');
  assert.equal(updated.previous,initial.id);
  assert.deepEqual(reopened.load(updated.id).state.photos,state.photos);
});

test('local Markdown embeds determine photo order without becoming editor HTML or automatic attachments',t=>{
  const {lib}=workspace(t);
  const original=text+'![[p10.png|400]]\n![第二张](./p%202.png)\n![[p10.png]]\n';
  const {entry}=importGroup(lib,[document('卡片.md',original),image('p 2.png'),image('p5.png'),image('p10.png')]);
  const {state}=lib.load(entry.id);
  assert.deepEqual(state.photos.map(f=>f.name),['p10.png','p 2.png','p5.png']);
  assert.equal(lib.bytes(state.source.hash).toString(),original);
  assert.deepEqual(state.attachments,[]);
  assert.doesNotMatch(state.bundle.resultsHtml,/\.png|<img/);
  assert.ok(state.bundle.auditNotes.length);
  for(const ref of state.photos) assert.deepEqual(lib.bytes(ref.hash),photo);
  assert.deepEqual(readdirSync(lib.paths.inbox),[]);
  const only=importGroup(lib,[document('只有图.md','![[图.png]]'),image('图.png')]);
  assert.equal(only.entry.stage,'photos');
});

test('unresolved references are flagged without fetching outside files',t=>{
  const {lib}=workspace(t);
  const embeds='![[../未提供.png]]\n![远端](https://paper.invalid/image.png)\n![无效](./%XX.png)\n<img src="paper.png">';
  const {entry}=importGroup(lib,[document('链接.md',text+embeds)]);
  const {state}=lib.load(entry.id);
  assert.ok(state.bundle.auditNotes.some(note=>note.includes('配图未能导入')));
  assert.equal(state.photos.length,0);
  assert.deepEqual(state.attachments,[]);
  assert.deepEqual(state.bundle.media,[]);
  assert.equal(lib.bytes(state.source.hash).toString(),text+embeds);
});

test('a protected reference remains protected when seen again, even when protection was requested later',t=>{
  const {lib,open}=workspace(t);
  const ordinary=importGroup(lib,[document()]).entry;
  const second=open();
  const result=importGroup(second,[document('已下载.md')],{protect:true});
  assert.equal(result.duplicate,true);
  assert.equal(result.entry.id,ordinary.id);
  assert.equal(lib.list()[0].protected,true);
  importGroup(lib,[document()]);
  assert.equal(lib.history(ordinary.id).length,1);
  assert.equal(lib.beginPreparation(ordinary.id),false);
  for (const mode of ['batch','create','update']) assert.equal(second.claim(ordinary.id,1,mode),null);
});

test('a protected Word reference retains its exact bytes and its embedded figure in SQLite',t=>{
  const {lib,open,close}=workspace(t);
  const original=readFileSync(new URL('../examples/synthetic-record.docx',import.meta.url));
  const {entry}=importGroup(lib,[{name:'虚构复核导出.docx',data:original}],{protect:true,origin:'reference'});
  close(lib);
  const db=open();
  const {state}=db.load(entry.id);
  assert.deepEqual(db.bytes(state.source.hash),original);
  assert.equal(state.bundle.media.length,1);
  assert.deepEqual(mediaFlags(db,entry.id),[false,false]);
  assert.equal(state.bundle.materialsRows.length,4);
  const figure=Buffer.from(state.bundle.media[0].base64,'base64');
  assert.ok(figure.length);
  assert.deepEqual(db.bytes(digest(figure)),figure);
  assert.equal(db.claim(entry.id,1,'update'),null);
});

test('simultaneous scans keep one record and only one preparation claim',async t=>{
  const {lib,open,inbox}=workspace(t);
  const other=open();
  writeFileSync(path.join(inbox,'甲.md'),text);
  writeFileSync(path.join(inbox,'乙.md'),text);
  const prepared=[];
  const run=db=>scan(db,{quietMs:2,onImport:entry=>{if(db.beginPreparation(entry.id))prepared.push(entry.id);}});
  const reports=await Promise.all([run(lib),run(other)]);
  assert.equal(reports[0].added+reports[1].added,1);
  assert.equal(lib.stats().total,1);
  assert.deepEqual(prepared,[other.list()[0].id]);
});

test('fresh inbox results accept a first document or photo revision and still require the observed base',t=>{
  const {lib}=workspace(t);
  for(const input of [document(),image('虚构照片.png')]) {
    const {id,stage}=importGroup(lib,[input]).entry;
    const {state}=lib.load(id);
    assert.equal(lib.beginPreparation(id),true);
    state.notes='已核对虚构纸卡。';
    const update={id,base:1,stage:stage==='photos'?'review':'preview',reason:'核对完成',state,requireFreshInbox:true};
    assert.throws(()=>lib.save({...update,base:0}),conflict);
    assert.equal(lib.save(update).entry.head,2);
    assert.equal(lib.load(id,1).state.notes,undefined);
    assert.equal(lib.load(id).state.notes,state.notes);
    assert.throws(()=>lib.save({...update,base:2,force:true}),conflict);
    assert.equal(lib.save({...update,base:2,force:true,requireFreshInbox:false}).entry.head,3);
  }
});

test('fresh inbox results never create, adopt manual records or overwrite a review',t=>{
  const {lib}=workspace(t);
  const update={state:{name:'虚构纸卡'},stage:'preview',reason:'整理',base:1,requireFreshInbox:true};
  for(const id of [undefined,null,'','unknown-id']) assert.throws(()=>lib.save({...update,id}),conflict);
  assert.equal(lib.stats().total,0);
  for(const [origin,stage] of [['manual','preview'],['copy','preview'],['inbox','review']]) {
    const {id}=lib.save({origin,stage,state:{name:'纸片'},reason:'虚构原稿'}).entry;
    assert.throws(()=>lib.save({...update,id}),conflict);
    assert.equal(lib.record(id).head,1);
    assert.equal(lib.load(id).state.name,'纸片');
  }
});

test('intake claims serialize same-process connections, rotate failed jobs and do not expose leases',t=>{
  const {lib,open,close}=workspace(t);
  const db=open(), ids=['甲','乙','丙'].map(k=>importGroup(lib,[document(k+'.md',text+k)]).entry.id);
  const [a,b,c]=ids;
  const queue=()=>db.intakeQueue().map(row=>row.id);
  assert.deepEqual(queue(),ids);
  assert.deepEqual(db.intakeQueue(),db.list().reverse());
  const first=lib.claimIntake(a);
  assert.equal(typeof first,'string');
  assert.equal(db.claimIntake(a),null);
  assert.equal(db.beginPreparation(a),false);
  assert.equal(db.releaseIntake(a,first),false);
  assert.equal(lib.releaseIntake(a,'unrelated'),false);
  assert.ok(!JSON.stringify(lib.list()).includes(first));
  assert.deepEqual(queue(),[b,c]);
  assert.equal(lib.releaseIntake(a,first),true);
  assert.deepEqual(queue(),[b,c,a]);
  assert.equal(db.beginPreparation(b),true);
  assert.equal(db.releasePreparation(b),true);
  assert.deepEqual(queue(),[c,a,b]);
  assert.equal(lib.beginPreparation(c),true);
  close(lib);
  assert.deepEqual(queue(),[a,b,c]);
  assert.ok(db.claimIntake(c));
});

test('expired claims are recoverable and late completions cannot adopt or release a replacement lease',t=>{
  const {lib,open}=workspace(t), other=open();
  const {id}=importGroup(lib,[document()]).entry;
  const input={id,base:1,state:{...lib.load(id).state,notes:'新稿'},stage:'preview',reason:'整理',requireFreshInbox:true};
  const old=lib.claimIntake(id);
  assert.throws(()=>other.save(input),conflict);
  assert.throws(()=>other.save({...input,intakeLease:old}),conflict);
  const db=new DatabaseSync(path.join(lib.paths.data,'记录库.sqlite'));
  try {
    db.prepare('UPDATE intake_claims SET started=? WHERE id=?').run(Date.now()-31*60*1000,id);
    assert.throws(()=>lib.save({...input,intakeLease:old}),conflict);
    assert.equal(other.intakeQueue()[0].id,id);
    const fresh=other.claimIntake(id);
    assert.ok(fresh && fresh!==old);
    assert.throws(()=>lib.save({...input,intakeLease:old}),conflict);
    assert.equal(lib.releaseIntake(id,old),false);
    assert.equal(lib.claimIntake(id),null);
    assert.equal(other.save({...input,intakeLease:fresh}).entry.head,2);
    assert.equal(other.releaseIntake(id,fresh),false);
    assert.equal(db.prepare('SELECT count(*) AS n FROM intake_claims').get().n,0);
    assert.deepEqual(lib.intakeQueue(),[]);
    assert.equal(lib.claimIntake(id),null);
  } finally {db.close();}
});

test('unfinished legacy preparations and an abruptly stopped child process do not permanently lock a job',t=>{
  const {dir,lib}=workspace(t);
  const {id}=importGroup(lib,[document()]).entry;
  const db=new DatabaseSync(path.join(lib.paths.data,'记录库.sqlite'));
  try {
    db.prepare('INSERT INTO preparations VALUES(?,?)').run(id,Date.now());
  } finally {db.close();}
  assert.equal(lib.intakeQueue()[0].id,id);
  const code=[
    'const {openLibrary}=await import(process.argv[1]);',
    'const db=openLibrary(process.argv[2]);',
    'process.exit(db.beginPreparation(process.argv[3])?0:1);'
  ].join('\n');
  const child=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning','--input-type=module','-e',code,
    new URL('../src/library-store.mjs',import.meta.url).href,dir,id],
    {cwd:dir,timeout:10000,windowsHide:true,encoding:'utf8'});
  assert.equal(child.status,0,child.error?.message??child.stderr);
  assert.equal(lib.intakeQueue()[0].id,id);
  assert.equal(lib.beginPreparation(id),true);
  assert.equal(lib.releasePreparation(id),true);
});

test('review edits preserve stages and reject missing, stale, protected or superseded targets inside the transaction',t=>{
  const {lib,open}=workspace(t), other=open();
  const sourceKey=digest('同一份稿');
  const {id}=importGroup(lib,[document()],{sourceKey}).entry;
  const original=lib.load(id,1).state;
  const state=structuredClone(original);
  state.bundle.metadata.title='虚构纸片复测';
  state.incomplete=true;
  const request={id,base:1,reason:'对话修改',state,stage:'preview',requireReview:true};
  const named={...request,explicitOriginal:true};
  // A normal review is not permission to take over an unfinished original.
  // Test every other guard with that permission so it cannot mask a failure.
  assert.throws(()=>lib.save(request),conflict);
  for(const explicitOriginal of [false,'false','true',1,{}]) {
    assert.throws(()=>lib.save({...request,explicitOriginal}),conflict);
  }
  for(const patch of [{id:undefined},{id:'missing'},{base:0},{stage:'review'},{stage:'photos'}]) {
    assert.throws(()=>lib.save({...named,...patch}),conflict);
  }
  const lease=other.claimIntake(id);
  assert.ok(lease);
  assert.throws(()=>lib.save(request),conflict);
  assert.equal(lib.save(named).entry.head,2);
  assert.throws(()=>lib.save(named),conflict);
  assert.throws(()=>other.save({id,base:1,stage:'preview',state:original,reason:'迟到的整理',
    requireFreshInbox:true,intakeLease:lease,force:true}),conflict);
  assert.equal(other.releaseIntake(id,lease),false);
  assert.deepEqual(lib.load(id,1).state,original);
  assert.deepEqual(lib.load(id,2).state,state);
  assert.deepEqual(other.history(id).map(row=>row.v),[2,1]);
  importGroup(other,[document('改稿.md',text+'后续改稿')],{sourceKey});
  assert.throws(()=>lib.save({...request,base:2,force:true}),conflict);
  const locked=importGroup(other,[document('复核.md',text+'复核')],{protect:true}).entry;
  assert.throws(()=>lib.save({...named,id:locked.id}),conflict);
  const photos=importGroup(lib,[image('虚构.png')]).entry;
  assert.throws(()=>lib.save({...named,id:photos.id,stage:'photos'}),conflict);
  assert.throws(()=>lib.save({...named,id:photos.id}),conflict);
  const review=other.save({stage:'review',state:{name:'核对'},reason:'新稿'}).entry;
  assert.equal(lib.save({...request,id:review.id,stage:'review'}).entry.head,2);
  assert.equal(lib.record(id).head,2);
});

test('review edits cannot race a concurrent delivery claim or touch a verified revision',t=>{
  const {lib,open}=workspace(t), other=open();
  const {id}=importGroup(lib,[document()]).entry;
  const original=lib.load(id);
  const update={id,base:1,reason:'对话改稿',state:{...original.state,notes:'迟到的编辑'},stage:'preview',requireReview:true};
  const attempt=other.claim(id,1,'batch');
  assert.ok(attempt);
  assert.throws(()=>lib.save(update),conflict);
  assert.throws(()=>lib.save({...update,explicitOriginal:true}),conflict);
  other.outcome(attempt,'verified','mock-target');
  assert.throws(()=>lib.save(update),conflict);
  assert.throws(()=>lib.save({...update,explicitOriginal:true}),conflict);
  assert.deepEqual(lib.load(id).state,original.state);
  assert.equal(lib.record(id).sentVersion,1);
});

for(const change of ['protected','sending','verified','uncertain','previous','replaced','duplicate source']) {
  test('fresh inbox results reject a concurrent change without a head bump · '+change,t=>{
    const {lib,open}=workspace(t);
    const other=open(), sourceKey=digest('同一个文件名');
    if(change==='previous') importGroup(other,[document('初稿.md',text+'原有版本。')],{sourceKey});
    const {id}=importGroup(lib,[document()],{sourceKey}).entry;
    const {state}=lib.load(id);
    if(change==='protected') importGroup(other,[document()],{protect:true});
    if(change==='replaced') importGroup(other,[document('改稿.md',text+'另一个版本。')],{sourceKey});
    if(change==='duplicate source') {
      const copy=other.save({state,stage:'preview',reason:'此前手动导入'}).entry;
      other.outcome(other.claim(copy.id,1,'create'),'verified','mock-saved');
      assert.equal(lib.duplicateSource(id),true);
    }
    if(['sending','verified','uncertain'].includes(change)) {
      const attempt=other.claim(id,1,'batch');
      assert.ok(attempt);
      if(change!=='sending') other.outcome(attempt,change,'mock-page');
    }
    const before=lib.load(id);
    assert.equal(before.entry.head,1);
    state.notes='迟到的识别结果';
    assert.throws(()=>lib.save({id,base:1,stage:'preview',reason:'整理',state,
      force:true,requireFreshInbox:true}),conflict);
    assert.deepEqual(other.load(id),before);
    assert.equal(other.history(id).length,1);
  });
}

// Two independent event loops and SQLite connections both read the same
// snapshot. Neither may submit its transaction until both are ready.
async function race(dir,id,mode) {
  const code=[
    "import {parentPort,workerData as args} from 'node:worker_threads';",
    'const {openLibrary,LibraryError}=await import(args.url);',
    'const db=openLibrary(args.dir);',
    'const {state,v}=db.load(args.id);',
    'parentPort.once("message",()=>{',
    '  let result;',
    '  try {',
    '    if(args.mode==="claim") result=db.claim(args.id,v,"batch");',
    '    else {',
    '      state.history.push({role:"user",content:args.label});',
    '      result=db.save({id:args.id,base:v,state,stage:"preview",reason:"edit"}).entry.head;',
    '    }',
    '  } catch(error) { if(!(error instanceof LibraryError)) throw error; result=error.status; }',
    '  finally { db.close(); }',
    '  parentPort.postMessage(result);',
    '});',
    'parentPort.postMessage("ready");',
  ].join('\n');
  const url=new URL('../src/library-store.mjs',import.meta.url).href;
  const workers=['纸片甲','纸片乙'].map(label=>new Worker(new URL('data:text/javascript,'+encodeURIComponent(code)),
    {execArgv:[],workerData:{url,dir,id,mode,label}}));
  try {
    const ready=await Promise.all(workers.map(w=>once(w,'message')));
    assert.deepEqual(ready,[['ready'],['ready']]);
    const done=Promise.all(workers.map(w=>once(w,'message')));
    for (const w of workers) w.postMessage('go');
    return (await done).map(([status])=>status);
  } finally { await Promise.all(workers.map(w=>w.terminate())); }
}

test('concurrent writers preserve old versions, reject a stale edit and reserve a draft only once',async t=>{
  const {lib,dir}=workspace(t);
  const {id}=importGroup(lib,[document()]).entry;
  assert.deepEqual((await race(dir,id,'edit')).sort((a,b)=>a-b),[2,409]);
  assert.equal(lib.history(id).length,2);
  assert.deepEqual(lib.load(id,1).state.history,[]);
  const {state}=lib.load(id);
  assert.equal(state.history.length,1);
  assert.equal(lib.save({id,base:2,stage:'preview',state,reason:'重复保存'}).unchanged,true);
  assert.equal(lib.claim(id,1,'batch'),null);
  const attempts=await race(dir,id,'claim');
  assert.equal(attempts.filter(Boolean).length,1);
  assert.equal(attempts.filter(v=>v===null).length,1);
  assert.equal(lib.list()[0].uncertain,true);
});

test('a lost response leaves the new page ID recoverable across restart and blocks replay',t=>{
  const {lib,open,close}=workspace(t);
  const {id}=importGroup(lib,[document()]).entry;
  const receipt=lib.claim(id,1,'batch');
  lib.outcome(receipt,'sending','mock-417');
  close(lib);
  const reopened=open();
  assert.equal(reopened.claim(id,1,'batch'),null);
  reopened.outcome(receipt,'uncertain');
  assert.equal(reopened.list()[0].expId,'mock-417');
  assert.equal(reopened.stats().uncertain,1);
  assert.equal(reopened.stats().saved,0);
  for (const mode of ['batch','create','update']) assert.equal(reopened.claim(id,1,mode),null);
  assert.throws(()=>reopened.outcome(receipt,'verified','another-page'),conflict);
});

test('a verified receipt marks only its exact revision, and a login challenge leaves that receipt intact',t=>{
  const {lib,open}=workspace(t);
  const {id}=importGroup(lib,[document()]).entry;
  const first=lib.claim(id,1,'batch');
  lib.outcome(first,'login');
  assert.equal(lib.record(id).delivery,null);
  const second=lib.claim(id,1,'batch');
  const other=open();
  const {state}=other.load(id);
  state.history=[{role:'user',content:'加一句纸边平整'}];
  other.save({id,base:1,stage:'preview',state,reason:'保存后继续核对'});
  lib.outcome(second,'verified','mock-1');
  assert.equal(other.list()[0].saved,false);
  assert.equal(other.record(id).sentVersion,1);
  assert.equal(other.claim(id,2,'batch'),null);
  const correction=other.claim(id,2,'update');
  other.outcome(correction,'login');
  assert.equal(lib.record(id).expId,'mock-1');
  assert.equal(lib.record(id).sentVersion,1);
  const retry=lib.claim(id,2,'update');
  lib.outcome(retry,'unchanged','mock-1');
  assert.equal(other.list()[0].saved,true);
  assert.equal(other.stats().saved,1);
});

test('review snapshots retain the original, image bytes, questions, user edits and chat with fresh session IDs',t=>{
  const {lib,open,close}=workspace(t);
  const {id}=importGroup(lib,[image('纸片.png')]).entry;
  const {state}=lib.load(id);
  state.pictures={id:'old-window',version:2,pages:[picture],text:'纸片 A',original:'纸片 ?',
    questions:[{id:1,question:'这张卡片的编号是什么？',quote:'纸片 A'}],
    history:[{question:'具体编号？',answer:'A'}],notes:'虚构记录'};
  state.pictures.draft={text:'正在核对纸片 B',notes:'保留原图',answers:[{id:1,kind:'answer',answer:'B'}]};
  lib.save({id,base:1,stage:'review',state,reason:'记录问答'});
  close(lib);
  const reopened=open();
  const a=reopened.load(id),b=reopened.load(id);
  assert.equal(a.stage,'review');
  assert.equal(reopened.claim(id,2,'batch'),null);
  assert.notEqual(a.state.pictures.id,'old-window');
  assert.notEqual(a.state.pictures.id,b.state.pictures.id);
  assert.deepEqual({...a.state.pictures,id:'old-window'},state.pictures);
  assert.deepEqual(a.state.pictures.draft,state.pictures.draft);
  assert.equal(reopened.save({id,base:2,stage:'review',state:b.state,reason:'刷新'}).unchanged,true);
  assert.equal(b.state.pictures.draft.text,'正在核对纸片 B');
  const next=a.state;
  delete next.pictures.draft;
  next.bundle=compileRecord(Buffer.from(text),'卡片.md');
  next.bundle.media=[{fileName:'示例.png',mediaPath:'media/card.png',mimeType:'image/png',base64:photo.toString('base64')}];
  next.bundle.resultsHtml+='<p><img src="media/card.png"></p>';
  next.history=[{role:'user',content:'保留小数位'},{role:'assistant',content:'已保留。'}];
  reopened.save({id,base:2,stage:'preview',state:next,reason:'核对完毕'});
  const preview=reopened.load(id);
  assert.deepEqual(preview.state.bundle.media,next.bundle.media);
  assert.deepEqual(preview.state.history,next.history);
  assert.deepEqual(reopened.history(id).map(v=>v.stage),['preview','review','photos']);
  assert.deepEqual(reopened.load(id,2).state.pictures.draft,state.pictures.draft);
  assert.deepEqual(preview.state.pictures.pages,[picture]);
  assert.deepEqual(readdirSync(reopened.paths.inbox),[]);
  // Continuing from an older review appends a revision and keeps the sent
  // preview available for comparison without rerunning image recognition.
  const earlier=reopened.load(id,2);
  earlier.state.pictures.draft.text='重查后的纸片 C';
  reopened.save({id,base:earlier.entry.head,stage:'review',state:earlier.state,reason:'从 v2 继续'});
  assert.equal(reopened.load(id).v,4);
  assert.equal(reopened.load(id).state.pictures.draft.text,'重查后的纸片 C');
  assert.deepEqual(reopened.load(id,3).state.history,next.history);
  assert.deepEqual(reopened.load(id,2).state.pictures.draft,state.pictures.draft);
});

test('corrupted snapshot or media fails closed while a prior version remains available',t=>{
  const {lib,close,open}=workspace(t);
  const {id}=importGroup(lib,[document()]).entry;
  const {state}=lib.load(id);
  state.pictures={id:'test',pages:[picture],text:'虚构样图',questions:[]};
  lib.save({id,base:1,stage:'preview',state,reason:'增加参照'});
  state.history.push({role:'user',content:'更改标签'});
  lib.save({id,base:2,stage:'preview',state,reason:'修改标签'});
  const location=path.join(lib.paths.data,'记录库.sqlite');
  close(lib);
  const db=new DatabaseSync(location);
  try {
    db.prepare('UPDATE objects SET bytes=? WHERE hash=?').run(Buffer.from('damaged'),digest(photo));
    db.prepare('UPDATE versions SET checksum=? WHERE id=? AND v=3').run('0'.repeat(64),id);
  } finally { db.close(); }
  const reopened=open();
  assert.deepEqual(mediaFlags(reopened,id),[true,false]);
  assert.throws(()=>reopened.load(id,2),conflict);
  assert.throws(()=>reopened.load(id,3),conflict);
  assert.equal(reopened.load(id,1).state.bundle.metadata.title,'虚构纸片练习');
});

test('replacing an open library directory with a junction cannot read from or write into a different folder',async t=>{
  const {lib,dir,inbox,junction}=workspace(t);
  const {id}=importGroup(lib,[document()]).entry;
  const outside=path.join(dir,'独立目录');
  mkdirSync(outside);
  writeFileSync(path.join(outside,'其他.md'),'不会入库');
  renameSync(inbox,path.join(dir,'old-inbox'));
  junction(outside,inbox);
  assert.equal(inboxUnchanged(lib,id),false);
  await assert.rejects(scan(lib),LibraryError);
  assert.deepEqual(readdirSync(outside),['其他.md']);
  assert.equal(lib.stats().total,1);
});

test('hard links cannot substitute the SQLite database',t=>{
  const {lib,dir,open,close}=workspace(t);
  importGroup(lib,[document()]);
  const database=path.join(lib.paths.data,'记录库.sqlite');
  close(lib);
  linkSync(database,path.join(dir,'linked.sqlite'));
  assert.throws(open,LibraryError);
});
