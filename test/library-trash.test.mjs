import assert from 'node:assert/strict';
import {EventEmitter,once} from 'node:events';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {importGroup} from '../src/inbox.mjs';
import {openLibrary} from '../src/library-store.mjs';
import {createLibrarySession} from '../src/library-session.mjs';
import {startGuiServer} from '../src/local-gui-server.mjs';
import {destinationMemory} from '../src/review-destination.mjs';
import {DEFAULT_ELN_BASE} from '../src/ineln-auth.mjs';

const pixel=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
const paper=colour=>[{name:'纸卡.md',data:Buffer.from('# 纸卡记录\n## 实验操作\n折叠纸卡。\n## 结果与讨论\n颜色为'+colour+'。')}];
const pin=({id,head,life})=>({id,v:head,life});
const restore=row=>({...pin(row),confirmed:true});
const ids=rows=>rows.map(r=>r.id).sort();
const identity=page=>({sourceId:page.sourceId,revision:page.revision});

// Use the same one-use WorkBuddy navigation as the browser. Restrict HTTP
// to the ephemeral loopback port, including when a second window takes over.
function loopback(port,path,headers,body){
  return new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port,path,headers,agent:false,signal:AbortSignal.timeout(8000),
      method:body===undefined?'GET':'POST'},res=>{
      let text='';
      res.setEncoding('utf8').on('data',part=>{text+=part;}).once('error',reject);
      res.once('end',()=>resolve({status:res.statusCode,text}));
    });
    req.once('error',reject).end(JSON.stringify(body));
  });
}

async function windowFor(app,presence){
  const url=new URL(app.issueEntry({context:{}}));
  assert.equal(url.hostname,'127.0.0.1');
  const {status,text}=await loopback(app.port,url.pathname+url.search,
    {'sec-fetch-mode':'navigate','sec-fetch-dest':'document'});
  assert.equal(status,200);
  const token=/<meta name="local-token" content="([a-f0-9]{64})">/.exec(text)?.[1];
  const owner=/<meta name="workbuddy-window" content="([a-f0-9-]{36})">/.exec(text)?.[1];
  const proof=/<meta name="workbuddy-resume" content="([a-f0-9]{64})">/.exec(text)?.[1];
  assert.ok(token&&owner);
  const headers={origin:url.origin,'x-local-token':token,'x-workbench-window':owner,'content-type':'application/json'};
  async function api(route,body,expected=200,extra={}){
    const reply=await loopback(app.port,'/api/'+route,{...headers,...extra},body);
    const result=JSON.parse(reply.text);
    assert.equal(reply.status,expected,route+' '+(result.error??''));
    return result;
  }
  await api('workbench',undefined,200,{'x-open-window':'1'});
  const lib=(name,body={},expected)=>api('library/'+name,body,expected);
  const preview=(row,expected)=>lib('trash-preview',pin(row),expected);
  async function confirmation(row){
    const {token}=await preview(row);
    assert.ok(typeof token==='string'&&token);
    return {id:row.id,v:row.head,token,confirmed:true};
  }
  async function disconnect(){
    const signal=AbortSignal.timeout(8000);
    const lost=once(presence,'disconnected',{signal});
    const stream=await new Promise((resolve,reject)=>{
      request({host:'127.0.0.1',port:app.port,path:'/api/library/events',headers,agent:false,signal},resolve)
        .once('error',reject).end();
    });
    assert.equal(stream.statusCode,200);
    stream.destroy();
    await lost;
  }
  async function resume(expected=200){
    assert.ok(proof);
    const result=await api('library/resume',{},expected,{'sec-fetch-site':'same-origin','x-resume-proof':proof});
    const renewed={'x-local-token':result.token,'x-workbench-window':result.owner};
    return {...result,read:(route,body,status=200)=>api(route,body,status,renewed)};
  }
  return {api,lib,preview,confirmation,disconnect,resume,list:()=>lib('list'),state:()=>api('workbench'),
    open:(row,extra={},expected)=>lib('open',{...pin(row),head:row.head,...extra},expected)};
}

async function fixture(t,{load}={}){
  const base=realpathSync.native(tmpdir()),root=mkdtempSync(path.join(base,'ineln-trash-'));
  const db=openLibrary(root),unexpected=[],presence=new EventEmitter();
  let app;
  t.after(async()=>{
    await app?.close();
    db.close();
    assert.equal(realpathSync.native(root),root);
    assert.equal(path.dirname(root),base);
    assert.match(path.basename(root),/^ineln-trash-[a-z0-9]+$/i);
    rmSync(root,{recursive:true,maxRetries:4});
    assert.deepEqual(unexpected,[]);
  });
  const blocked=label=>()=>{unexpected.push(label);throw Error('Unexpected '+label);};
  t.mock.method(globalThis,'fetch',blocked('network'));
  app=await startGuiServer({libraryRoot:root,workRoot:root,workbuddy:true,localAppData:null,onPresence:event=>presence.emit(event),
    store:{has:()=>Boolean(load),load:load??blocked('credentials')},connection:{fetchImpl:blocked('ELN')},
    targets:blocked('targets'),sessionFactory:blocked('login'),publish:blocked('publish'),
    aiFactory:blocked('AI'),localReader:blocked('OCR'),launchFolder:blocked('system folder')});
  const add=(colour,options={})=>importGroup(db,paper(colour),{origin:'manual',...options}).entry;
  return {db,add,anotherWindow:()=>windowFor(app,presence),...await windowFor(app,presence)};
}

function recycle(db,row){
  const {stamp}=db.trashPreview(row.id,row.head,row.life);
  const removed=db.trash(row.id,row.head,stamp);
  return db.untrash(row.id,row.head,removed.life);
}

for(const mode of ['same','restored','removed']){
  test('a detached historical review resumes only the life it opened: '+mode,async t=>{
    const {db,add,open,lib,disconnect,resume}=await fixture(t);
    const {id}=add('浅青色');
    const first=recycle(db,db.save({id,base:1,state:db.load(id).state,stage:'preview',reason:'修改合成纸卡',force:true}).entry);
    await open(first,{v:1});
    await disconnect();
    const changed=mode!=='same';
    const removed=changed?db.trash(id,first.head,db.trashPreview(id,first.head,first.life).stamp):undefined;
    let now=mode==='restored'?db.untrash(id,first.head,removed.life):first;
    const next=await resume();
    assert.equal(next.id,changed?'':first.id);
    assert.equal(next.life,changed?undefined:first.life);
    assert.equal(next.history,changed?0:1);
    const workbench=await next.read('workbench');
    if(changed)assert.equal(workbench.library.active,null);
    else {
      assert.equal(workbench.library.active.life,first.life);
      assert.equal(workbench.library.active.v,1);
    }
    await resume(403);
    await lib('leave',pin(first),403);
    if(mode==='removed')now=db.untrash(id,first.head,removed.life);
    const page=await next.read('library/open',pin(now));
    assert.equal(page.library.active.life,now.life);
    if(changed)await next.read('library/leave',pin(first),409);
    await next.read('library/leave',{id:now.id,v:now.head},409);
    assert.equal((await next.read('workbench')).sourceId,page.sourceId);
    assert.equal((await next.read('library/leave',pin(now))).closed,true);
    assert.equal((await next.read('workbench')).library.active,null);
  });
}

test('a late attachment choice cannot cross a restore, and a fresh choice binds to the reopened source only',async t=>{
  const account='synthetic-paper-reviewer',lastBook={id:'paper',name:'纸卡本'};
  let whileLoading;
  const {db,add,open,lib,state,api}=await fixture(t,{load:async()=>{whileLoading?.();return {account};}});
  const memory=destinationMemory(db.paths.data,DEFAULT_ELN_BASE),session={};
  memory.attach(session,account);
  await memory.save(session,{bookId:lastBook.id,name:lastBook.name});
  const {id}=add('浅蓝色'),doc=db.load(id).state,bytes=Buffer.from('synthetic cards');
  doc.attachments=[{name:'纸卡清单.txt',hash:db.putBytes(bytes),size:bytes.length,mtime:0}];
  const first=recycle(db,db.save({id,base:1,state:doc,stage:'preview',reason:'添加合成文件'}).entry);
  const initial=await open(first);
  const choose=(page,choice,status)=>lib('attachment-choice',{...identity(page),lastBook,choice},status);
  const checks=page=>({rev:null,attachmentIds:page.attachments.map(f=>f.id),attachSource:true});
  const picked=await choose(initial,checks(initial));
  assert.ok(picked.available&&picked.attachSource&&picked.rev);
  assert.equal(picked.attachmentIds.length,1);
  const oldRequest={...identity(initial),target:{type:'new',value:'',lastBook},
    title:initial.bundle.metadata.title,keywords:'',rows:initial.bundle.materialsRows,attachSource:true,
    attachmentIds:picked.attachmentIds,attachmentRev:picked.rev};
  const waiting=recycle(db,first);
  await api('publish',oldRequest,409);
  const before=await open(waiting);
  assert.equal((await choose(before)).rev,null);
  let restored;
  // The account lookup yields after initial validation but before the choice
  // is committed. Both lives have the same head and a null choice revision.
  whileLoading=()=>{whileLoading=undefined;restored=recycle(db,waiting);};
  await choose(before,checks(before),409);
  assert.equal(restored.head,first.head);
  assert.throws(()=>db.saveAttachmentChoices(id,restored.head,null,{scope:'a'.repeat(64),source:doc.source.hash,
    selected:[doc.attachments[0].hash],rev:crypto.randomUUID()},waiting.life),{status:409});
  assert.equal(db.attachmentChoices(id),null);
  await choose(before,checks(before),409);
  const after=await open(restored);
  assert.notEqual(after.sourceId,before.sourceId);
  assert.notEqual(after.attachments[0].id,before.attachments[0].id);
  assert.deepEqual(await choose(after),{available:true,rev:null,attachSource:false,attachmentIds:[],invalidated:0});
  await choose(after,checks(before),409);
  const fresh=await choose(after,checks(after));
  assert.ok(fresh.rev&&fresh.rev!==picked.rev);
  await lib('leave',pin(waiting),409);
  await lib('leave',{id,v:first.head},409);
  await api('publish',oldRequest,409);
  await choose(before,{rev:fresh.rev,attachmentIds:[],attachSource:false},409);
  assert.equal((await state()).sourceId,after.sourceId);
  assert.deepEqual(await choose(after),fresh);
  assert.throws(()=>db.claim(id,restored.head,'create',fresh.rev,{life:waiting.life}),{status:409});
  assert.equal(db.claim(id,restored.head,'create',picked.rev,{life:restored.life}),null);
  assert.equal(db.record(id).delivery,null);
  const attempt=db.claim(id,restored.head,'create',fresh.rev,{life:restored.life});
  assert.ok(attempt);
  db.outcome(attempt,'login');
  const other=add('棕色'),otherPage=await open(other);
  await lib('leave',pin(restored),409);
  assert.equal((await state()).sourceId,otherPage.sourceId);
  assert.equal((await lib('leave',pin(other))).closed,true);
});

function stagedPlan(files){
  return {site:'https://synthetic.invalid',signature:'2'.repeat(64),summary:{
    expId:'paper-2',relayId:'123',tabName:'纸片',title:'颜色',existing:[],skipped:[],
    adding:files.map(f=>({fileName:f.name,fileSize:f.size}))}};
}

test('staged files survive recovery without allowing a previous life to remove or claim them',async t=>{
  const {db,add,open,api}=await fixture(t);
  const first=recycle(db,add('浅黄色')),{id}=first;
  const {files}=db.append.add(id,'纸卡.txt',Buffer.of(1,2),first.life);
  const before=await open(first);
  const restored=recycle(db,first),fresh=await open(restored);
  const fileId=files[0].id;
  assert.equal(fresh.append.files[0].id,fileId);
  await api('append/remove',{...identity(before),fileId},409);
  assert.throws(()=>db.append.remove(id,fileId,first.life),{status:409});
  const claim=life=>db.append.claim(id,[fileId],{plan:stagedPlan(files)},first.head,crypto.randomUUID(),life);
  assert.throws(()=>claim(first.life),{status:409});
  assert.deepEqual(db.append.list(id),{files});
  const attempt=claim(restored.life);
  db.append.result(id,attempt,{status:'cancelled',progress:{attempted:0,transferred:0,verified:0,fileIds:[]}});
  await api('append/remove',{...identity(fresh),fileId});
  assert.deepEqual(db.append.list(id).files,[]);
});

test('a checked batch cannot begin sending if the record is restored during the final notebook check',async t=>{
  const {db,add}=await fixture(t);
  const {id}=add('银蓝色',{origin:'inbox'});
  const entry=db.save({id,base:1,state:db.load(id).state,force:true,stage:'preview',reason:'纸卡预览'}).entry;
  const approved=recycle(db,entry);
  const book=createLibrarySession(db.paths.root);
  try{
    const [item]=book.plan([pin(approved)]);
    assert.ok(item.ok,JSON.stringify(item.reasons));
    let restored,writes=0;
    const result=await book.deliver([item],{
      bookId:'paper',authSession:{async login(){return {authenticated:true};}},
      async targets(){restored=recycle(db,approved);return {books:[{bookId:'paper'}]};},
      async publish(){writes++;throw Error('unexpected publish');}
    });
    assert.equal(result[0].status,'blocked');
    assert.equal(writes,0);
    assert.equal(restored.head,approved.head);
    assert.equal(db.record(id).delivery,null);
    assert.equal(book.plan([pin(approved)])[0].ok,false);
    assert.equal(book.plan([pin(restored)])[0].ok,true);
  }finally{await book.close();}
});

test('trash and restore a single matching snapshot, keeping versions, photos, attachments and staged bytes',async t=>{
  const {db,list,open,state,preview,lib,confirmation}=await fixture(t);
  const first=importGroup(db,[...paper('蓝色'),{name:'正面.png',data:pixel}],{origin:'manual'}).entry;
  const {id}=first,doc=db.load(id).state;
  doc.notes='只在正文显示的私有笔记';
  const file=Buffer.from('synthetic paper attachment');
  doc.attachments=[{name:'尺寸.txt',hash:db.putBytes(file),size:file.length,mtime:0}];
  const save=state=>({state,stage:'preview',reason:'修改纸卡尺寸'});
  db.save({...save(doc),id,base:1});
  const same=db.save(save(doc)).entry;
  const similar=db.save(save({...doc,notes:'同名但不同的笔记'})).entry;
  const pending=Buffer.from('synthetic pending bytes');
  const [picked]=db.append.add(id,'待补.txt',pending).files;
  db.saveAttachmentChoices(id,2,null,{scope:'c'.repeat(64),source:doc.source.hash,
    selected:[doc.attachments[0].hash],rev:crypto.randomUUID()});
  assert.ok(db.attachmentChoices(id));
  const initial=await list();
  assert.deepEqual(initial.trash,[]);
  assert.deepEqual(ids(initial.records),ids([first,same,similar]));
  assert.equal(new Set(initial.records.map(r=>r.label)).size,1);
  const row=initial.records.find(r=>r.id===id);
  assert.equal(row.head,2);
  assert.ok(Number.isSafeInteger(row.created)&&row.created>0);
  assert.equal(row.life,undefined);
  assert.equal(row.trashReason,undefined);
  const active=await open(row);
  const {versions}=await lib('history',{id});
  assert.deepEqual(versions.map(r=>r.v),[2,1]);
  const {summary,token}=await preview(row);
  assert.ok(token);
  assert.deepEqual(summary,{sourceName:'纸卡.md',photos:1,attachments:1,pending:1,
    created:row.created,updated:row.updated,lastReason:'修改纸卡尺寸',identicalCount:1});
  assert.equal((await state()).sourceId,active.sourceId);
  const command={id,v:row.head,token,confirmed:true};
  const removed=await lib('trash',command);
  assert.equal(removed.closed,true);
  const gone=removed.record;
  assert.equal(gone.id,id);
  assert.ok(Number.isSafeInteger(gone.removed)&&gone.removed>=row.created);
  assert.ok(typeof gone.life==='string'&&gone.life);
  const after=await list();
  assert.deepEqual(ids(after.records),ids([same,similar]));
  assert.deepEqual(after.trash,[gone]);
  assert.doesNotMatch(JSON.stringify(after.trash),/私有笔记|synthetic pending|待补\.txt/);
  const empty=await state();
  assert.equal(empty.current,false);
  assert.equal(empty.library.active,null);
  assert.equal(empty.library.stats.total,2);
  await open(gone,{},409);
  await lib('history',{id,life:gone.life},409);
  await lib('trash',command,409);
  await lib('save',identity(active),409);
  for(const change of [{confirmed:false},{v:1},{life:undefined},{life:'old'},{id:same.id}])
    await lib('untrash',{...restore(gone),...change},409);
  const {record:back}=await lib('untrash',restore(gone));
  assert.equal(back.id,id);
  assert.equal(back.head,row.head);
  assert.equal(back.created,row.created);
  assert.equal(back.removed,undefined);
  assert.ok(back.life&&back.life!==gone.life);
  const restored=await list();
  assert.deepEqual(restored.trash,[]);
  assert.deepEqual(ids(restored.records),ids(initial.records));
  assert.equal(restored.records.find(r=>r.id===id).life,back.life);
  assert.deepEqual((await lib('history',{id,life:back.life})).versions,versions);
  assert.deepEqual(db.load(id).state,doc);
  assert.deepEqual(db.bytes(doc.photos[0].hash),pixel);
  assert.deepEqual(db.bytes(doc.attachments[0].hash),file);
  assert.deepEqual(db.append.bytes(id,picked.id),pending);
  assert.equal(db.attachmentChoices(id),null,'恢复文件不得恢复旧的随稿发送授权');
  assert.equal((await open(back,{v:1})).notes,'');
  const reopened=await open(back);
  assert.equal(reopened.notes,doc.notes);
  assert.deepEqual(reopened.attachments.map(f=>f.name),['尺寸.txt']);
  assert.deepEqual(reopened.append.files.map(f=>f.name),['待补.txt']);
  assert.notEqual(reopened.sourceId,active.sourceId);
  // Matching id and version alone are insufficient after a round trip.
  await open(row,{},409);
  await open(gone,{},409);
  await preview(row,409);
  await lib('trash',command,409);
  const again=(await lib('trash',await confirmation(back))).record;
  assert.ok(again.life&&![gone.life,back.life].includes(again.life));
  await lib('untrash',restore(gone),409);
  assert.deepEqual((await list()).trash,[again]);
  await lib('untrash',restore(again));
});

for(const stage of ['review','photos']){
  test('trash counts pages and closes the open '+stage+' even without a document preview',async t=>{
    const {db,lib,open,preview,state}=await fixture(t);
    const page='data:image/png;base64,'+pixel.toString('base64');
    // Review images are packed into the version. An inbox group uses photo references.
    const row=stage==='review'?
      db.save({stage,reason:'图片核对',state:{name:'照片核对稿',photos:[],pictures:{pages:[page,page]}}}).entry:
      importGroup(db,['正面.png','背面.png'].map(name=>({name,data:pixel}))).entry;
    const opened=await open(row);
    assert.equal(stage==='review'?opened.imageReview.count:opened.queued.pages.length,2);
    const {summary,token}=await preview(row);
    assert.equal(summary.photos,2);
    assert.equal(summary.attachments,0);
    assert.equal(summary.pending,0);
    assert.doesNotMatch(JSON.stringify(summary),/base64|data:image/);
    const {closed}=await lib('trash',{id:row.id,v:row.head,token,confirmed:true});
    assert.equal(closed,true);
    assert.equal((await state()).imageReview,undefined);
    await lib('leave',pin(row),409);
  });
}

test('confirmation binds id, head and owner; trashing a replaced inbox record leaves its namesake open',async t=>{
  const {db,add,open,lib,list,confirmation,anotherWindow}=await fixture(t);
  const source={origin:'inbox',sourceKey:'a'.repeat(64)+':纸卡.md'};
  const a=add('黄色',source),b=add('绿色',source);
  assert.equal((await open(a)).library.active.replaced,true);
  assert.equal((await open(b)).library.active.previous,a.id);
  const original=db.load(b.id).state;
  for(const change of [{id:b.id},{v:a.head+1},{confirmed:false},{confirmed:undefined},{token:'invalid'},{token:undefined}]){
    const body=await confirmation(a);
    await lib('trash',{...body,...change},409);
  }
  assert.deepEqual((await list()).trash,[]);
  const old=await confirmation(a);
  const next=await anotherWindow();
  await lib('trash-preview',pin(a),412);
  await lib('trash',old,412);
  await next.lib('trash',old,409);
  const current=await next.open(b);
  const removed=await next.lib('trash',await next.confirmation(a));
  assert.equal(removed.closed,false);
  assert.equal(removed.record.id,a.id);
  assert.deepEqual(identity(await next.state()),identity(current));
  assert.equal((await next.state()).library.active.id,b.id);
  await lib('untrash',restore(removed.record),412);
  assert.deepEqual(ids((await next.list()).records),[b.id]);
  const {record:restored}=await next.lib('untrash',restore(removed.record));
  assert.deepEqual(identity(await next.state()),identity(current));
  assert.deepEqual(db.load(b.id).state,original);
  assert.equal((await next.open(restored)).library.active.id,a.id);
  assert.deepEqual(db.bytes(db.load(a.id).state.source.hash),paper('黄色')[0].data);
});

test('a later preview, switching the open source or reaching five minutes retires the confirmation',async t=>{
  const {add,open,lib,list,confirmation}=await fixture(t);
  const a=add('蓝色'),b=add('绿色');
  await open(a);
  const first=await confirmation(a);
  const second=await confirmation(a);
  assert.notEqual(first.token,second.token);
  await lib('trash',first,409);
  const switched=await confirmation(a);
  await open(b);
  await lib('trash',switched,409);
  const early=Date.now();
  const clock=t.mock.method(Date,'now',()=>early);
  try{
    const expired=await confirmation(a);
    clock.mock.mockImplementation(()=>early+5*60000);
    await lib('trash',expired,409);
  }finally{clock.mock.restore();}
  assert.deepEqual((await list()).trash,[]);
  assert.equal((await lib('trash',await confirmation(a))).record.id,a.id);
});

async function blockedRow(api,row){
  const {records,trash}=await api.list();
  assert.deepEqual(trash,[]);
  const item=records.find(r=>r.id===row.id);
  assert.ok(typeof item.trashReason==='string'&&item.trashReason.trim());
  await api.preview(item,409);
  return item;
}

test('protected review references cannot be trashed, even if protection starts after a preview',async t=>{
  const api=await fixture(t);
  const {db,add,lib,open,confirmation}=api;
  const original=add('红色');
  const stale=await confirmation(original);
  const ref=add('红色',{origin:'reference',protect:true});
  assert.equal(ref.id,original.id);
  await lib('trash',stale,409);
  assert.equal((await blockedRow(api,ref)).protected,true);
  const originalState=db.load(ref.id);
  const page=await open(ref);
  assert.equal(page.library.active.protected,true);
  const copy=(await lib('work-copy',identity(page))).library.active;
  assert.notEqual(copy.id,ref.id);
  assert.equal(copy.protected,false);
  await lib('trash',{...await confirmation(copy),id:ref.id},409);
  await lib('trash',await confirmation(copy));
  assert.deepEqual(db.load(ref.id),originalState);
  assert.deepEqual(ids((await api.list()).records),[ref.id]);
  // The reference shortcut may reuse an active work copy, never a removed one.
  const replacement=(await lib('work-copy',identity(await open(ref)))).library.active;
  assert.notEqual(replacement.id,copy.id);
  assert.equal(replacement.protected,false);
  assert.deepEqual(ids((await api.list()).trash),[copy.id]);
});

test('a concurrent edit or replacement of pending attachments invalidates an earlier preview',async t=>{
  const {db,add,lib,confirmation,preview,list}=await fixture(t);
  const row=add('橙色');
  const stale=await confirmation(row);
  const doc=db.load(row.id).state;
  const changed=db.save({id:row.id,base:row.head,state:{...doc,notes:'另一窗口的新笔记'},
    reason:'另存修改',stage:'preview'}).entry;
  await lib('trash',stale,409);
  await preview(row,409);
  const [before]=db.append.add(row.id,'纸卡.txt',Buffer.of(1)).files;
  const old=await confirmation(changed);
  db.append.remove(row.id,before.id);
  const [after]=db.append.add(row.id,before.name,Buffer.of(2)).files;
  await lib('trash',old,409);
  assert.deepEqual((await list()).trash,[]);
  assert.deepEqual(db.append.bytes(row.id,after.id),Buffer.of(2));
  assert.equal((await preview(changed)).summary.pending,1);
});

test('a different connection can recycle and restore the same head without reviving an unused token',async t=>{
  const {db,add,open,lib,list,confirmation,preview}=await fixture(t);
  const row=add('灰色');
  const original=db.load(row.id).state;
  const page=await open(row);
  const old=await confirmation(row);
  const {stamp}=db.trashPreview(row.id,row.head,row.life);
  const removed=db.trash(row.id,row.head,stamp);
  const restored=db.untrash(row.id,row.head,removed.life);
  assert.equal(restored.head,row.head);
  assert.notEqual(restored.life,removed.life);
  await lib('trash',old,409);
  await preview(row,409);
  await open(row,{},409);
  const {metadata,materialsRows}=page.bundle;
  const dirty={...identity(page),notes:'旧窗口尚未保存的笔记',
    edits:{title:metadata.title,keywords:metadata.keywords??'',rows:materialsRows}};
  await lib('save',dirty,409);
  await lib('fork',dirty,409);
  await lib('copy',identity(page),409);
  await lib('history',{id:row.id},409);
  assert.deepEqual(db.load(row.id).state,original);
  const {records,trash}=await list();
  assert.deepEqual(trash,[]);
  assert.deepEqual(ids(records),[row.id]);
  assert.equal(records[0].head,row.head);
  assert.equal(records[0].life,restored.life);
  const reopened=await open(records[0]);
  assert.equal(reopened.library.active.id,row.id);
  assert.equal(reopened.library.active.life,restored.life);
  assert.notEqual(reopened.sourceId,page.sourceId);
  await lib('save',dirty,409);
  const saved=await lib('save',{...dirty,...identity(reopened),notes:'重新打开后编辑'});
  assert.equal(saved.library.active.head,row.head+1);
  const fresh=db.load(row.id).state;
  assert.equal(fresh.notes,'重新打开后编辑');
  assert.deepEqual(fresh.source,original.source);
  assert.deepEqual(db.load(row.id,1).state,original);
});

test('active intake blocks a pending move until preparation has been released',async t=>{
  const api=await fixture(t);
  const {db,add,lib,confirmation}=api;
  const row=add('银色',{origin:'inbox'});
  const grant=await confirmation(row);
  const lease=db.claimIntake(row.id);
  assert.ok(lease);
  await lib('trash',grant,409);
  assert.equal((await blockedRow(api,row)).processing,true);
  assert.equal(db.releaseIntake(row.id,lease),true);
  const {record}=await lib('trash',await confirmation(row));
  assert.equal(record.id,row.id);
  assert.deepEqual(db.intakeQueue(),[]);
});

test('full-page writes and pending attachment receipts block trash, including checks begun before the write',async t=>{
  const api=await fixture(t);
  const {db,add,lib,confirmation}=api;
  const doc=add('紫色'),extra=add('白色');
  const planned=await confirmation(doc);
  const attempt=db.claim(doc.id,doc.head,'create');
  assert.ok(attempt);
  await lib('trash',planned,409);
  assert.equal((await blockedRow(api,doc)).delivery,'sending');
  db.outcome(attempt,'uncertain','paper-1');
  assert.equal((await blockedRow(api,doc)).delivery,'uncertain');

  const {files}=db.append.add(extra.id,'统计.txt',Buffer.of(1,2));
  const pending=await confirmation(extra);
  const plan=stagedPlan(files);
  const upload=db.append.claim(extra.id,files.map(f=>f.id),{plan},extra.head);
  await lib('trash',pending,409);
  await blockedRow(api,extra);
  db.append.result(extra.id,upload,{status:'uncertain',progress:{attempted:1,transferred:0,verified:0,fileIds:[]}});
  await blockedRow(api,extra);
  assert.equal(db.append.list(extra.id).receipt.status,'uncertain');
  assert.deepEqual(db.append.bytes(extra.id,files[0].id),Buffer.of(1,2));
});

test('a verified delivery can be moved locally without discarding its page binding or receipt',async t=>{
  const {db,add,lib,open,confirmation}=await fixture(t);
  const row=add('黑色');
  const attempt=db.claim(row.id,row.head,'create');
  db.outcome(attempt,'verified','paper-3');
  const {record:gone}=await lib('trash',await confirmation(row));
  const {record:back}=await lib('untrash',restore(gone));
  for(const item of [gone,back,(await open(back)).library.active]){
    assert.equal(item.delivery,'verified');
    assert.equal(item.expId,'paper-3');
    assert.equal(item.sentVersion,row.head);
    assert.equal(item.saved,true);
  }
});
