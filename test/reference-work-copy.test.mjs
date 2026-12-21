import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {get} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {Worker} from 'node:worker_threads';
import {importGroup} from '../src/inbox.mjs';
import {openLibrary} from '../src/library-store.mjs';
import {startGuiServer} from '../src/local-gui-server.mjs';

const view=({sourceId,revision})=>({sourceId,revision});
const save=(page,title)=>({...view(page),edits:{title,keywords:'',rows:page.bundle.materialsRows},
  notes:'纸卡复核说明',chatDraft:'保留这段手改',scope:'all'});
const files=title=>[{name:'纸卡.md',data:Buffer.from('# '+title+'\n## 实验操作\n平铺纸卡。\n## 结果与讨论\n共 3 张。')}];

function fixture(t) {
  const base=realpathSync.native(tmpdir()),root=mkdtempSync(path.join(base,'ineln-copy-'));
  const db=openLibrary(root),apps=[];
  t.after(async()=>{
    for(const app of apps)await app.close();
    db.close();
    assert.equal(realpathSync.native(root),root);
    assert.equal(path.dirname(root),base);
    assert.match(path.basename(root),/^ineln-copy-[a-z0-9]+$/i);
    rmSync(root,{recursive:true,maxRetries:4});
  });
  const ref=importGroup(db,files('蓝卡原件'),{origin:'reference',protect:true}).entry;
  async function window(){
    const unexpected=()=>assert.fail('Only local review operations are allowed');
    const app=await startGuiServer({libraryRoot:root,workRoot:root,workbuddy:true,localAppData:null,
      store:{has:()=>false},aiFactory:unexpected,sessionFactory:unexpected,publish:unexpected,targets:unexpected});
    apps.push(app);
    const url=new URL(app.issueEntry());
    assert.equal(url.hostname,'127.0.0.1');
    const token=await new Promise((resolve,reject)=>{
      get(url,{headers:{'sec-fetch-mode':'navigate','sec-fetch-dest':'document'}},response=>{
        let text='';
        response.setEncoding('utf8').on('data',chunk=>{text+=chunk;}).once('error',reject);
        response.once('end',()=>resolve(/<meta name="local-token" content="([a-f0-9]{64})">/.exec(text)?.[1]));
      }).once('error',reject);
    });
    assert.ok(token);
    async function post(route,body,status=200){
      const file=Buffer.isBuffer(body);
      const result=await fetch(url.origin+'/api/'+(file?'attachment':'library/'+route),{method:'POST',
        redirect:'error',headers:{origin:url.origin,'x-local-token':token,...(file?
          {'x-file-name':'note.txt'}:{'content-type':'application/json'})},body:file?body:JSON.stringify(body)});
      const data=await result.json();
      assert.equal(result.status,status,route+' '+(data.error??''));
      return data;
    }
    return {post,open:(id=ref.id,v)=>post('open',{id,v}),work:(page,status)=>post('work-copy',view(page),status)};
  }
  return {root,db,ref,window};
}

test('opening a reference twice resumes edits and attachments without changing the original',async t=>{
  const {db,ref,window}=fixture(t),a=await window(),b=await window();
  const original=db.load(ref.id),left=await a.open(),right=await b.open();
  await a.post('work-copy',{},409);
  await a.work({...left,revision:left.revision+1},409);
  assert.equal(db.list().length,1);
  const [copy,same]=await Promise.all([a.work(left),b.work(right)]);
  const {id}=copy.library.active;
  assert.equal(same.library.active.id,id);
  assert.notEqual(id,ref.id);
  assert.equal(copy.library.active.protected,false);
  assert.equal(copy.library.active.hasReference,true);
  assert.equal(copy.library.active.origin,'copy');
  assert.deepEqual(copy.bundle,left.bundle);
  await a.work(left,409);
  await a.work(copy,409);
  await a.post('save',save(copy,'手改蓝卡'));
  await b.post('save',save(same,'过期修改'),409);
  const attachment=await a.post('attachment',Buffer.from('synthetic card'));
  const edited=db.load(id);
  const reopened=await b.work(await b.open());
  assert.equal(reopened.library.active.id,id);
  assert.equal(reopened.library.active.v,edited.v);
  assert.equal(reopened.bundle.metadata.title,'手改蓝卡');
  assert.equal(reopened.chatDraft,'保留这段手改');
  assert.equal(reopened.notes,'纸卡复核说明');
  assert.equal(reopened.attachments[0].name,attachment.name);
  assert.equal(reopened.attachments[0].restored,true);
  assert.notEqual(reopened.attachments[0].id,attachment.id);
  assert.deepEqual(db.load(id).state,edited.state);
  assert.deepEqual(edited.state.reference,{id:ref.id,v:1});
  assert.equal(db.list().length,2);
  assert.equal(db.list().find(row=>row.focused)?.id,id);
  assert.deepEqual(db.load(ref.id),original);
});

test('a later protection keeps two reference versions and their copies distinct',async t=>{
  const {db,window}=fixture(t),a=await window();
  const source=files('折纸原件');
  const {entry:{id}}=importGroup(db,source,{origin:'manual'});
  const {state}=db.load(id);
  state.bundle.metadata.title='第二版折纸';
  db.save({id,base:1,state,stage:'preview',reason:'修改标题'});
  await a.work(await a.open(id),409);
  importGroup(db,source,{origin:'reference',protect:true});
  const earlier=await a.work(await a.open(id,1));
  const later=await a.work(await a.open(id,2));
  assert.notEqual(earlier.library.active.id,later.library.active.id);
  assert.equal(earlier.bundle.metadata.title,'折纸原件');
  assert.equal(later.bundle.metadata.title,'第二版折纸');
  assert.equal((await a.work(await a.open(id,1))).library.active.id,earlier.library.active.id);
  assert.equal((await a.work(await a.open(id,2))).library.active.id,later.library.active.id);
  assert.equal(db.history(id).length,2);
  assert.equal(db.record(id).protected,1);
});

test('explicit copies stay separate and ambiguity returns only viable IDs without switching drafts',async t=>{
  const {db,window}=fixture(t),a=await window();
  const copy=async()=>(await a.post('copy',view(await a.open()))).library.active.id;
  const first=await copy(),second=await copy();
  assert.notEqual(first,second);
  const source=await a.open();
  const conflict=await a.work(source,409);
  assert.deepEqual(Object.keys(conflict).sort(),['copyIds','error']);
  assert.deepEqual(conflict.copyIds,[second,first]);
  assert.equal(db.list().length,3);
  const attempt=db.claim(second,1,'manual');
  assert.ok(attempt);
  assert.equal((await a.work(source)).library.active.id,first);
  db.outcome(attempt,'verified','synthetic');
  assert.equal((await a.work(await a.open())).library.active.id,first);
  assert.equal(db.record(second).delivery,'verified');
});

test('an unrelated, archived, protected or photo-derived copy cannot be resumed',async t=>{
  const {db,ref,window}=fixture(t),a=await window();
  const state=db.load(ref.id).state;
  state.reference={id:ref.id,v:1};
  const make=extra=>db.save({state,stage:'preview',reason:'合成测试',origin:'copy',...extra}).entry.id;
  make({origin:'manual'});
  make({protect:true});
  make({state:{...state,reference:{id:ref.id,v:2}}});
  const other=importGroup(db,files('绿卡原件'),{origin:'reference',protect:true}).entry;
  make({state:{...state,reference:{id:other.id,v:1}}});
  const photo=make({stage:'photos'});
  make({id:photo,base:1});
  const archived=make({sourceKey:'paper'});
  make({sourceKey:'paper',origin:'manual'});
  db.shelf(archived,1,true);
  const before=db.list().map(row=>row.id);
  const result=await a.work(await a.open());
  assert.ok(!before.includes(result.library.active.id));
  assert.equal(db.list().length,before.length+1);
  assert.equal((await a.work(await a.open())).library.active.id,result.library.active.id);
});

test('independent SQLite writers agree on one new work copy',async t=>{
  const {root,db,ref}=fixture(t);
  const source=new URL('data:text/javascript,'+encodeURIComponent(`
    import {workerData,parentPort} from 'node:worker_threads';
    const {openLibrary}=await import(workerData.module);
    const db=openLibrary(workerData.root);
    try{
      const {state,v}=db.load(workerData.id);
      state.reference={id:workerData.id,v};
      const gate=new Int32Array(workerData.gate);
      if(Atomics.add(gate,0,1)===0)Atomics.wait(gate,0,1,5000);
      else Atomics.notify(gate,0);
      const {entry}=db.save({state,origin:'copy',reason:'并发复制',stage:'preview',reuseReference:true});
      parentPort.postMessage(entry.id);
    }finally{db.close();}
  `));
  const workerData={root,id:ref.id,module:new URL('../src/library-store.mjs',import.meta.url).href,gate:new SharedArrayBuffer(4)};
  const write=()=>new Promise((resolve,reject)=>{
    const worker=new Worker(source,{workerData});
    let id;
    worker.once('message',result=>{id=result;});
    worker.once('error',reject);
    worker.once('exit',code=>code===0&&id?resolve(id):reject(Error('Missing work copy')));
  });
  const [a,b]=await Promise.all([write(),write()]);
  assert.equal(a,b);
  assert.equal(db.list().length,2);
  assert.equal(db.history(a).length,1);
});
