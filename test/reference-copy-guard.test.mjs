import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {importGroup} from '../src/inbox.mjs';
import {openLibrary} from '../src/library-store.mjs';
import {startGuiServer} from '../src/local-gui-server.mjs';

const pixels=[
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGOwSbn1HwAE1AJ6dF94dQAAAABJRU5ErkJggg==',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMQSwn4DwADKAHKhkO9nAAAAABJRU5ErkJggg==',
];
const group=(order=[0,1])=>[
  {name:'纸卡.md',data:Buffer.from('# 合成纸卡\n## 实验操作\n平放纸卡。\n## 结果与讨论\n共 2 张。')},
  ...order.map((i,n)=>({name:(n+1)+'.png',data:Buffer.from(pixels[i],'base64')})),
];
const source=({sourceId,revision,library:{active}})=>({sourceId,revision,life:active.life,guardCopy:true});
const idOf=page=>page.queued?.id??page.library.active.id;
const another=(body,copyIds)=>({...body,createAnother:true,copyIds});

// Each author has a separate server, a local window and a SQLite connection.
// No account, OCR, model or remote publisher is available in these tests.
async function author(root,apps){
  const unexpected=()=>assert.fail('Only local library operations are allowed');
  const app=await startGuiServer({libraryRoot:root,workRoot:root,workbuddy:true,localAppData:null,
    store:{has:()=>false},aiFactory:unexpected,sessionFactory:unexpected,publish:unexpected,targets:unexpected});
  apps.push(app);
  const url=new URL(app.issueEntry({context:{}}));
  assert.equal(url.hostname,'127.0.0.1');
  function local(route,headers,body){
    return new Promise((resolve,reject)=>{
      const req=request({host:'127.0.0.1',port:app.port,path:route,headers,agent:false,
        method:body===undefined?'GET':'POST',signal:AbortSignal.timeout(8000)},res=>{
        let text='';
        res.setEncoding('utf8').on('data',chunk=>{text+=chunk;}).once('error',reject);
        res.once('end',()=>resolve({status:res.statusCode,text}));
      });
      req.once('error',reject).end(JSON.stringify(body));
    });
  }
  const page=await local(url.pathname+url.search,{'sec-fetch-mode':'navigate','sec-fetch-dest':'document'});
  const token=/<meta name="local-token" content="([a-f0-9]{64})">/.exec(page.text)?.[1];
  const owner=/<meta name="workbuddy-window" content="([a-f0-9-]{36})">/.exec(page.text)?.[1];
  assert.ok(token&&owner);
  const headers={origin:url.origin,'x-local-token':token,'x-workbench-window':owner,'content-type':'application/json'};
  assert.equal((await local('/api/workbench',{...headers,'x-open-window':'1'})).status,200);
  async function post(route,body={},expected=200){
    const {status,text}=await local('/api/library/'+route,headers,body);
    const data=JSON.parse(text);
    assert.ok([expected].flat().includes(status),route+' '+status+' '+(data.error??''));
    return data;
  }
  const open=({id,head,life},expected)=>post('open',{id,head,v:head,life,continueReview:true,userSelection:true},expected);
  return {post,open};
}

async function fixture(t){
  const base=realpathSync.native(tmpdir()),root=mkdtempSync(path.join(base,'ineln-guard-'));
  const db=openLibrary(root),apps=[];
  t.after(async()=>{
    for(const app of apps)await app.close();
    db.close();
    assert.equal(realpathSync.native(root),root);
    assert.equal(path.dirname(root),base);
    assert.match(path.basename(root),/^ineln-guard-[a-z0-9]+$/i);
    rmSync(root,{recursive:true,maxRetries:4});
  });
  const ref=importGroup(db,group(),{origin:'reference',protect:true}).entry;
  const other=()=>author(root,apps);
  return {ref,db,other,...await other()};
}

for(const route of ['photo-copy','copy']){
  test(route+' concurrent first clicks create one draft and return its ID to the other author',async t=>{
    const {db,ref,open,post,other}=await fixture(t),b=await other();
    const [left,right]=await Promise.all([open(ref),b.open(ref)]);
    const results=await Promise.all([post(route,source(left),[200,409]),b.post(route,source(right),[200,409])]);
    const created=results.filter(page=>!page.error),conflicts=results.filter(page=>page.error);
    assert.equal(created.length,1);
    assert.equal(conflicts.length,1);
    assert.deepEqual(conflicts[0].copyIds,[idOf(created[0])]);
    assert.equal(db.list().length,2);
  });

  test(route+' exposes only matching IDs, resumes the selected copy and requires explicit confirmation for another',async t=>{
    const {ref,db,post,open}=await fixture(t);
    const original=db.load(ref.id);
    const first=await post(route,source(await open(ref))),id=idOf(first);
    assert.notEqual(id,ref.id);
    assert.deepEqual(db.load(id).state.reference,{id:ref.id,v:1});
    if(route==='photo-copy'){
      assert.deepEqual(first.queued.pages.map(p=>p.base64),pixels.slice(0,2));
      assert.equal(db.load(id).state.source,null);
      assert.equal(db.load(id).state.bundle,undefined);
    }else assert.deepEqual(first.bundle,original.state.bundle);
    const body=source(await open(ref));
    const warning=await post(route,body,409);
    assert.deepEqual(Object.keys(warning).sort(),['copyIds','error']);
    assert.deepEqual(warning.copyIds,[id]);
    await post(route,{...body,copyIds:[id]},409);
    await post(route,{...body,createAnother:true},409);
    await post(route,another(body,[ref.id]),409);
    assert.equal(db.list().length,2);
    const chosen=(await post('list')).records.find(r=>r.id===id);
    const resumed=await open(chosen);
    assert.equal(idOf(resumed),id);
    if(first.queued)assert.notEqual(resumed.queued.ticket,first.queued.ticket);
    assert.equal(db.history(id).length,1);
    const next=source(await open(ref));
    const {copyIds}=await post(route,next,409);
    const second=idOf(await post(route,another(next,copyIds)));
    assert.notEqual(second,id);
    assert.deepEqual((await post(route,source(await open(ref)),409)).copyIds,[second,id]);
    assert.equal(db.list().length,3);
    assert.deepEqual(db.load(ref.id),original);
  });

  test(route+' rejects a stale choice when another author adds or removes a candidate',async t=>{
    const {db,ref,post,open,other}=await fixture(t),b=await other();
    const first=idOf(await post(route,source(await open(ref))));
    const body=source(await open(ref)),otherBody=source(await b.open(ref));
    const stale=another(body,(await post(route,body,409)).copyIds);
    const second=idOf(await b.post(route,another(otherBody,(await b.post(route,otherBody,409)).copyIds)));
    const conflict=await post(route,stale,409);
    assert.deepEqual(conflict.copyIds,[second,first]);
    await post(route,another(body,[first,second]),409);
    await post(route,another(body,[second,second]),409);
    assert.equal(db.list().length,3);
    const remove=async id=>{
      const {token}=await b.post('trash-preview',{id,v:1});
      await b.post('trash',{id,v:1,token,confirmed:true});
    };
    await remove(first);
    assert.deepEqual((await post(route,another(body,conflict.copyIds),409)).copyIds,[second]);
    await remove(second);
    await post(route,another(body,[second]),409);
    assert.deepEqual(db.list().map(r=>r.id),[ref.id]);
    assert.equal(db.trashList().length,2);
  });
}

test('a candidate claimed for delivery cannot authorize another full copy even after a one-for-one replacement',async t=>{
  const {db,ref,open,post,other}=await fixture(t),b=await other();
  const id=idOf(await post('copy',source(await open(ref))));
  const body=source(await open(ref)),{copyIds}=await post('copy',body,409);
  const attempt=db.claim(id,1,'manual');
  assert.ok(attempt);
  await post('copy',another(body,copyIds),409);
  db.outcome(attempt,'verified','synthetic-page');
  await post('copy',another(body,copyIds),409);
  assert.equal(db.list().length,2);
  const replacement=idOf(await b.post('copy',source(await b.open(ref))));
  assert.notEqual(replacement,id);
  assert.deepEqual((await post('copy',another(body,copyIds),409)).copyIds,[replacement]);
  assert.equal(db.list().length,3);
});

test('photo candidates require the exact page hashes in order, even under the same name and reference',async t=>{
  const {db,ref,open,post}=await fixture(t);
  const {photos}=db.load(ref.id).state;
  assert.notEqual(photos[0].hash,photos[1].hash);
  const different=importGroup(db,group([0,2]),{origin:'reference',protect:true}).entry;
  const alternate=db.load(different.id).state.photos;
  assert.deepEqual(alternate.map(p=>p.name),photos.map(p=>p.name));
  assert.notEqual(alternate[1].hash,photos[1].hash);
  const seed=(pages,reference={id:ref.id,v:1})=>db.save({origin:'copy',stage:'photos',reason:'合成对照稿',
    state:{name:ref.label+' · 照片核对稿',photos:pages,reference,source:null,attachments:[],history:[]}}).entry.id;
  seed(alternate);
  seed([...photos].reverse());
  seed(photos.slice(0,1));
  seed(photos,{id:different.id,v:1});
  seed(photos,{id:ref.id,v:2});
  const before=db.list().length;
  const right=idOf(await post('photo-copy',source(await open(ref))));
  assert.equal(db.list().length,before+1);
  assert.deepEqual((await post('photo-copy',source(await open(ref)),409)).copyIds,[right]);
  const other=idOf(await post('photo-copy',source(await open(different))));
  assert.notEqual(other,right);
  assert.deepEqual((await post('photo-copy',source(await open(different)),409)).copyIds,[other]);
});

test('a photo draft continues at review and preview without becoming a full-record copy',async t=>{
  const {db,ref,post,open}=await fixture(t);
  const original=db.load(ref.id);
  const photo=idOf(await post('photo-copy',source(await open(ref))));
  const {state}=db.load(photo);
  state.pictures={version:1,pages:pixels.slice(0,2).map(p=>'data:image/png;base64,'+p),
    text:'核对过的纸卡',original:'纸卡',questions:[],history:[],notes:'合成核对'};
  db.save({id:photo,base:1,stage:'review',state,reason:'核对照片'});
  const {copyIds}=await post('photo-copy',source(await open(ref)),409);
  assert.deepEqual(copyIds,[photo]);
  const choice=(await post('list')).records.find(r=>r.id===photo);
  assert.equal(choice.stage,'review');
  assert.ok(choice.actionable);
  const continued=await open(choice);
  assert.equal(continued.library.active.v,2);
  assert.equal(continued.imageReview.text,state.pictures.text);
  assert.equal(continued.imageReview.count,2);
  assert.equal(continued.queued,undefined);
  state.bundle=structuredClone(original.state.bundle);
  state.bundle.metadata.title='纸卡核对后的预览';
  db.save({id:photo,base:2,stage:'preview',state,reason:'核对结束'});
  const full=await post('copy',source(await open(ref)));
  const whole=idOf(full);
  assert.notEqual(whole,photo);
  assert.deepEqual(full.bundle,original.state.bundle);
  const {sourceId,revision,bundle}=full;
  await post('save',{sourceId,revision,edits:{title:'另存完整纸卡',keywords:'',rows:bundle.materialsRows},
    notes:'只修改整份工作副本',chatDraft:'',scope:'all'});
  const base=source(await open(ref));
  assert.deepEqual((await post('copy',base,409)).copyIds,[whole]);
  assert.deepEqual((await post('photo-copy',base,409)).copyIds,[photo]);
  const resumed=await open(db.record(photo));
  assert.equal(resumed.library.active.v,3);
  assert.equal(resumed.bundle.metadata.title,'纸卡核对后的预览');
  assert.equal((await open(db.record(whole))).bundle.metadata.title,'另存完整纸卡');
  const pending=source(await open(ref));
  const choices=(await post('photo-copy',pending,409)).copyIds;
  const attempt=db.claim(photo,3,'manual');
  assert.ok(attempt);
  db.outcome(attempt,'verified','synthetic-photo-page');
  await post('photo-copy',another(pending,choices),409);
  assert.deepEqual((await post('copy',pending,409)).copyIds,[whole]);
  assert.equal(db.list().length,3);
  assert.deepEqual(db.load(ref.id),original);
});

test('an unprotected preview deduplicates its own photos without borrowing a reference or another version',async t=>{
  const {db,post,open}=await fixture(t);
  const manual=importGroup(db,group([1,0]),{origin:'manual'}).entry;
  const {state}=db.load(manual.id);
  const first=idOf(await post('photo-copy',source(await open(manual))));
  const saved=db.load(first).state;
  assert.equal(saved.reference,undefined);
  assert.deepEqual(saved.copyOrigin,{id:manual.id,v:1});
  assert.deepEqual((await post('photo-copy',source(await open(manual)),409)).copyIds,[first]);
  state.bundle.metadata.title='第二版纸卡';
  const next=db.save({id:manual.id,base:1,state,stage:'preview',reason:'编辑标题'}).entry;
  const second=idOf(await post('photo-copy',source(await open(next))));
  assert.notEqual(first,second);
  assert.deepEqual(db.load(second).state.copyOrigin,{id:manual.id,v:2});
  assert.deepEqual((await post('photo-copy',source(await open(next)),409)).copyIds,[second]);
});
