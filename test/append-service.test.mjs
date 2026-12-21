import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {request as httpRequest} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {importGroup} from '../src/inbox.mjs';
import {openLibrary} from '../src/library-store.mjs';
import {startGuiServer} from '../src/local-gui-server.mjs';
import {expId,makeAttachmentEcho,makeMock} from './fixtures/ineln-mock.mjs';

const baseUrl='https://fiction.invalid/';
const original={base_data:{title:'Paper models',keywords:'folding'},module_data:[
  {info:{exp_module_relay_id:416},data:{html:'<p>Private procedure.</p>'}},
  {info:{exp_module_relay_id:952},data:{html:'<p>Private result.</p>'}},
]};
const number={type:'number',value:'CARD-29'},bound={type:'bound',value:expId};
const lookup='experiment/get-exp-id-by-exp-num',view='experiment/view-exp';
const writes=['upload/create-log','upload/upload-file'];
const bytes=name=>Buffer.from('paper model '+name);
const source=name=>[{name:name+'.md',data:Buffer.from('# '+name+'\n## 实验操作\n平铺纸卡。\n## 结果与讨论\n共 3 张。')}];
const ids=queue=>queue.files.map(f=>f.id);
const names=queue=>queue.files.map(f=>f.name);
const confirmation=(queue,{token,expId})=>({fileIds:ids(queue),token,expId,confirmed:true});

// Never resolve a host, inherit a proxy or follow a redirect.
function loopback(port,path,headers,body){
  return new Promise((resolve,reject)=>{
    const req=httpRequest({host:'127.0.0.1',port,path,headers,agent:false,signal:AbortSignal.timeout(8000),
      method:body===undefined?'GET':'POST'},res=>{
      let text='';
      res.setEncoding('utf8').on('data',chunk=>{text+=chunk;}).once('error',reject);
      res.once('end',()=>resolve({status:res.statusCode,text}));
    });
    req.once('error',reject).end(body);
  });
}

// Only the GUI uses loopback. The real protocol client must stay on the
// injected Request handler, even if an error path attempts to reauthenticate.
function fixture(t) {
  const base=realpathSync.native(tmpdir()),root=mkdtempSync(path.join(base,'ineln-append-'));
  const db=openLibrary(root),apps=new Set(),unexpected=[];
  const ref=importGroup(db,source('纸卡参照'),{origin:'reference',protect:true}).entry;
  const initial=db.load(ref.id);
  const mock=makeMock({existing:true,initialDraft:original});
  const files=new Map(['纸卡.txt','fold.txt','extra.txt'].map(n=>[n,bytes(n)]));
  const relay=makeAttachmentEcho({files,handle:mock.handle});
  const sim={db,ref,window,account:'paper-137',target:expId,calls:[],writes:[],uploaded:relay.uploaded};
  function forbidden(label){unexpected.push(label);throw Error('Unexpected operation');}
  t.mock.method(globalThis,'fetch',()=>forbidden('network'));
  t.after(async()=>{
    for(const app of apps)await app.close();
    try {
      assert.deepEqual(unexpected,[]);
      assert.deepEqual(mock.state.draft,original);
      assert.deepEqual(db.load(ref.id),initial);
      assert.equal(db.history(ref.id).length,1);
    } finally {
      db.close();
      assert.equal(realpathSync.native(root),root);
      assert.equal(path.dirname(root),base);
      assert.match(path.basename(root),/^ineln-append-[a-z0-9]+$/i);
      rmSync(root,{recursive:true,maxRetries:4});
    }
  });
  async function fetchImpl(url,init){
    const req=new Request(url,init),endpoint=new URL(req.url);
    const route=endpoint.searchParams.get('r');
    if(endpoint.origin!==new URL(baseUrl).origin||![lookup,view,...writes].includes(route))forbidden(route);
    sim.calls.push(route);
    if(writes.includes(route))sim.writes.push(route);
    if(route===view&&(await req.clone().formData()).get('id')!==expId)forbidden('wrong page');
    await sim.before?.(route);
    if(route===lookup)return Response.json({status:1,data:sim.target});
    const reply=await relay.handle(req);
    await sim.after?.(route);
    return reply;
  }
  async function window(id=ref.id,app){
    app??=await startGuiServer({libraryRoot:root,workRoot:root,workbuddy:true,localAppData:null,
      store:{has:()=>true,load:async()=>({account:sim.account,password:'synthetic'})},
      aiFactory:()=>forbidden('AI'),publish:()=>forbidden('publish'),
      targets:async()=>({books:[],drafts:[{expId,status:'草稿'},{expId:'701',status:'已归档'}]}),
      connection:{baseUrl,elnBase:baseUrl,fetchImpl},
      sessionFactory:({credentials})=>({baseUrl,login:async answer=>sim.challenge&&!answer?.mfaCodeInfo?.code?
        {mfaRequired:true,isVerifyCodeSend:true,codeInfo:{nonce:'synthetic challenge'}}:{authenticated:true},
        headerFor:()=>'fiction='+credentials.account,ingest(){},assertSafeResult:value=>value,ensureLogin(){},
        renew:()=>forbidden('renew')})});
    apps.add(app);
    const url=new URL(app.issueEntry({id,context:{}}));
    assert.equal(url.hostname,'127.0.0.1');
    const {text:html,status}=await loopback(app.port,url.pathname+url.search,
      {'sec-fetch-mode':'navigate','sec-fetch-dest':'document'});
    assert.equal(status,200);
    const token=/<meta name="local-token" content="([a-f0-9]{64})">/.exec(html)?.[1];
    const owner=/<meta name="workbuddy-window" content="([a-f0-9-]{36})">/.exec(html)?.[1];
    assert.ok(token&&owner);
    const headers={origin:url.origin,'x-local-token':token,'x-workbench-window':owner};
    async function request(route,body,status=200,extra={}){
      const binary=Buffer.isBuffer(body);
      const result=await loopback(app.port,'/api/'+route,
        {...headers,...(binary?{}:{'content-type':'application/json'}),...extra},binary?body:JSON.stringify(body));
      const data=JSON.parse(result.text);
      assert.equal(result.status,status,route+' '+(data.error??''));
      assert.doesNotMatch(JSON.stringify(data),/Private procedure|Private result|paper-137|fiction=|fixture_cookie|synthetic (failure|challenge)/i);
      return data;
    }
    await request('workbench',undefined,200,{'x-open-window':'1'});
    const page=await request('library/open',{id});
    const {sourceId,revision}=page;
    const post=(route,body,status)=>request('append/'+route,{sourceId,revision,...body},status);
    const add=async(name,status,custom={})=>(await request('append/add',bytes(name),status,
      {'x-source-id':sourceId,'x-source-revision':String(revision),'x-file-name':encodeURIComponent(name),...custom})).append;
    const preview=(queue,target=number,status)=>post('preview',{target,fileIds:ids(queue)},status);
    async function check(queue,target){
      const {appendPreview}=await preview(queue,target);
      assert.equal(appendPreview.expId,expId);
      assert.ok(appendPreview.token);
      return confirmation(queue,appendPreview);
    }
    return {app,page,post,add,preview,check,request,status:async()=>(await post('status')).append,
      close:async()=>{await app.close();apps.delete(app);}};
  }
  return sim;
}

test('a protected reference keeps its original v1 and a separate, restartable attachment queue and receipt',async t=>{
  const sim=fixture(t),a=await sim.window();
  assert.equal(a.page.library.active.protected,true);
  assert.deepEqual(await a.status(),{files:[]});
  await a.add('fold.txt',409,{'x-source-id':'other'});
  await a.add('fold.txt',409,{'x-source-revision':String(a.page.revision+1)});
  await a.add('../bad.txt',400);
  const first=await a.add('纸卡.txt');
  await a.add('纸卡.TXT',409);
  const both=await a.add('fold.txt');
  await a.post('remove',{fileId:'other'},409);
  assert.deepEqual((await a.post('remove',{fileId:ids(both)[1]})).append,first);
  assert.deepEqual(sim.calls,[]);
  const stale=await a.check(first);
  await a.close();
  const b=await sim.window();
  assert.deepEqual(b.page.append,first);
  await b.post('confirm',stale,409);
  const {appendPreview}=await b.preview(first);
  assert.deepEqual(appendPreview.existing,['Mock drawing.svg']);
  assert.equal(appendPreview.title,'Paper models');
  assert.match(appendPreview.account,/137$/);
  assert.deepEqual(await b.status(),first);
  assert.deepEqual(sim.writes,[]);
  const body=confirmation(first,appendPreview);
  const {append}=await b.post('confirm',body);
  assert.deepEqual(append.files,[]);
  assert.equal(append.receipt.status,'verified');
  assert.equal(append.receipt.verified,1);
  assert.equal(append.receipt.blocked,false);
  await b.post('confirm',body,409);
  await b.close();
  const c=await sim.window();
  assert.deepEqual(await c.status(),append);
  assert.deepEqual(sim.writes,writes);
  assert.deepEqual(sim.uploaded,['纸卡.txt']);
});

test('confirmation binds the full ordered file set, exact page, source and single-use grant',async t=>{
  const sim=fixture(t),a=await sim.window();
  await a.add('fold.txt');
  const queue=await a.add('extra.txt');
  const reversed=ids(queue).reverse();
  await a.post('preview',{target:number,fileIds:reversed},409);
  for(const bad of [{confirmed:false},{token:'invalid'},{expId:'701'},{sourceId:'other'},
    {revision:a.page.revision+1},{fileIds:reversed},{fileIds:ids(queue).slice(1)}]){
    const body=await a.check(queue);
    await a.post('confirm',{...body,...bad},409);
    await a.post('confirm',body,409);
  }
  const dismissed=await a.check(queue);
  assert.deepEqual((await a.post('cancel')).append,queue);
  await a.post('confirm',dismissed,409);
  const stale=await a.check(queue);
  const now=Date.now();
  const clock=t.mock.method(Date,'now',()=>now+600001);
  try {await a.post('confirm',stale,409);} finally {clock.mock.restore();}
  const prior=await a.check(queue);
  sim.target='701';
  await a.post('confirm',prior,409);
  const {receipt,files}=await a.status();
  assert.equal(receipt.status,'cancelled');
  assert.equal(receipt.attempted,0);
  assert.deepEqual(files,queue.files);
  assert.deepEqual(sim.writes,[]);
});

test('the saved account and current WorkBuddy window cannot inherit an old confirmation',async t=>{
  const sim=fixture(t),a=await sim.window();
  const queue=await a.add('fold.txt');
  const body=await a.check(queue);
  sim.account='fold-813';
  const count=sim.calls.length;
  await a.post('confirm',body,409);
  assert.equal(sim.calls.length,count);
  const again=await a.check(queue);
  await a.request('auth/test',{});
  await a.post('confirm',again,409);
  const replaced=await a.check(queue);
  const b=await sim.window(sim.ref.id,a.app);
  await a.post('confirm',replaced,412);
  await b.post('confirm',replaced,409);
  assert.deepEqual(await b.status(),queue);
  const current=await b.check(queue);
  const other=await sim.window();
  await other.post('confirm',current,409);
  await other.add('extra.txt');
  await b.post('confirm',current,409);
  assert.deepEqual(sim.writes,[]);
});

test('only the original verified page is selectable for an already delivered record',async t=>{
  const sim=fixture(t),{db}=sim;
  const {id}=importGroup(db,source('折纸原件'),{origin:'manual'}).entry;
  db.outcome(db.claim(id,1,'manual'),'verified',expId);
  const original=db.load(id),a=await sim.window(id);
  const queue=await a.add('fold.txt');
  for(const target of [number,{type:'draft',value:expId},{type:'bound',value:'701'}])
    await a.preview(queue,target,409);
  assert.deepEqual(sim.calls,[]);
  const body=await a.check(queue,bound);
  assert.deepEqual(sim.calls,[view]);
  const {append}=await a.post('confirm',body);
  assert.equal(append.receipt.expId,expId);
  assert.equal(append.receipt.status,'verified');
  assert.ok(!sim.calls.includes(lookup));
  assert.deepEqual(sim.writes,writes);
  assert.deepEqual(db.load(id),original);
});

test('a concurrent body edit or whole-page receipt invalidates the previously checked target',async t=>{
  const sim=fixture(t),{db}=sim;
  const {id}=importGroup(db,source('纸卡修改'),{origin:'manual'}).entry;
  const a=await sim.window(id),queue=await a.add('fold.txt');
  const stale=await a.check(queue);
  const {state}=db.load(id);
  state.bundle.metadata.title='纸卡修改第二版';
  db.save({id,base:1,state,stage:'preview',reason:'修改标题'});
  await a.post('confirm',stale,409);
  await a.post('status',{},409);
  const b=await sim.window(id);
  assert.deepEqual(await b.status(),queue);
  const fresh=await b.check(queue);
  const attempt=db.claim(id,2,'manual');
  await b.post('status',{},409);
  db.outcome(attempt,'verified','701');
  const count=sim.calls.length;
  await b.post('confirm',fresh,409);
  assert.equal(sim.calls.length,count);
  assert.deepEqual(sim.writes,[]);
  assert.deepEqual(await b.status(),queue);
});

test('MFA resumes only the read-only preview and cancellation invalidates the pending challenge',async t=>{
  const sim=fixture(t),a=await sim.window();
  sim.challenge=true;
  const queue=await a.add('fold.txt');
  assert.equal((await a.preview(queue)).mfaRequired,true);
  await a.post('cancel');
  await a.request('mfa',{code:'1234'},400);
  assert.equal((await a.preview(queue)).mfaRequired,true);
  assert.deepEqual(sim.calls,[]);
  const {appendPreview}=await a.request('mfa',{code:'1234'});
  assert.ok(appendPreview.token);
  const {appendPreview:latest}=await a.post('preview',{target:number,fileIds:ids(queue),useTestedSession:true});
  assert.notEqual(latest.token,appendPreview.token);
  assert.deepEqual(sim.writes,[]);
  await a.post('confirm',confirmation(queue,latest));
  assert.deepEqual(sim.uploaded,['fold.txt']);
});

test('draft selection needs a fresh listing and remote namesakes block the entire upload',async t=>{
  const sim=fixture(t),a=await sim.window();
  const list={type:'draft',value:''},chosen={type:'draft',value:expId};
  await a.add('fold.txt');
  const queue=await a.add('MOCK DRAWING.SVG');
  await a.preview(queue,chosen,409);
  const {appendDrafts}=await a.preview(queue,list);
  assert.deepEqual(appendDrafts.map(d=>d.expId),[expId]);
  await a.preview(queue,{type:'draft',value:'701'},409);
  await a.preview(queue,list);
  await a.post('cancel');
  await a.preview(queue,chosen,409);
  assert.deepEqual(sim.calls,[]);
  await a.preview(queue,list);
  const {appendPreview}=await a.preview(queue,chosen);
  assert.deepEqual(appendPreview.conflicts,['MOCK DRAWING.SVG']);
  assert.equal(appendPreview.token,undefined);
  await a.post('confirm',confirmation(queue,appendPreview),409);
  assert.deepEqual(sim.calls,[view]);
  assert.deepEqual(await a.status(),queue);
  const {append}=await a.post('remove',{fileId:ids(queue)[1]});
  await a.preview(append,list);
  const body=await a.check(append,chosen);
  assert.deepEqual(sim.writes,[]);
  await a.post('confirm',body);
  assert.deepEqual(sim.uploaded,['fold.txt']);
});

test('a slow upload locks the record and destination even in another server or another local record',async t=>{
  const sim=fixture(t),a=await sim.window(),b=await sim.window();
  const {id}=importGroup(sim.db,source('另一张卡'),{origin:'manual'}).entry;
  const c=await sim.window(id);
  const queue=await a.add('fold.txt');
  const first=await a.check(queue),same=await b.check(queue),other=await c.check(await c.add('extra.txt'));
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  sim.before=async route=>{
    if(route===writes[0]){started.resolve();await release.promise;}
  };
  const pending=a.post('confirm',first);
  try{
    await Promise.race([started.promise,pending.then(()=>assert.fail('Expected a pending upload'))]);
    const {receipt}=await b.status();
    assert.equal(receipt.status,'sending');
    assert.equal(receipt.blocked,true);
    await a.post('confirm',first,409);
    await b.post('confirm',same,409);
    await c.post('confirm',other,409);
    await b.post('preview',{attempt:receipt.attempt},409);
    await b.post('acknowledge',{attempt:receipt.attempt,expId,confirmed:true},409);
    await b.post('remove',{fileId:ids(queue)[0]},409);
    assert.deepEqual(sim.writes,[writes[0]]);
  }finally{
    release.resolve();
    await pending;
  }
  assert.equal((await b.status()).receipt.status,'verified');
  assert.deepEqual(names(await c.status()),['extra.txt']);
  assert.deepEqual(sim.writes,writes);
  assert.deepEqual(sim.uploaded,['fold.txt']);
});

test('a partial readback reopens under the original account and verifies without a second upload',async t=>{
  const sim=fixture(t),a=await sim.window();
  await a.add('fold.txt');
  const queue=await a.add('纸卡.txt');
  sim.before=route=>{
    if(route===view&&sim.uploaded.length===2)throw Error('synthetic failure');
  };
  const {append}=await a.post('confirm',await a.check(queue));
  const {attempt,status,attempted,verified,blocked}=append.receipt;
  assert.deepEqual({status,attempted,verified,blocked},{status:'partial',attempted:2,verified:1,blocked:true});
  assert.deepEqual(names(append),['纸卡.txt']);
  await a.close();
  const b=await sim.window();
  assert.deepEqual(await b.status(),append);
  await b.add('extra.txt',409);
  await b.preview(append,number,409);
  const count=sim.calls.length;
  await b.post('preview',{attempt:'other'},409);
  sim.account='fold-813';
  await b.post('preview',{attempt},409);
  assert.equal(sim.calls.length,count);
  assert.deepEqual(await b.status(),append);
  sim.account='paper-137';
  sim.before=null;
  const verifiedQueue=(await b.post('preview',{attempt})).append;
  assert.deepEqual(sim.calls.slice(count),[view]);
  assert.equal(verifiedQueue.receipt.status,'verified');
  assert.equal(verifiedQueue.receipt.verified,2);
  assert.deepEqual(verifiedQueue.files,[]);
  await b.post('preview',{attempt},409);
  assert.deepEqual(sim.writes,[...writes,...writes]);
  assert.deepEqual(sim.uploaded,['fold.txt','纸卡.txt']);
});

test('a lost upload reply never retries automatically and explicit review preserves unattempted files',async t=>{
  const sim=fixture(t),a=await sim.window();
  await a.add('fold.txt');
  const queue=await a.add('extra.txt');
  sim.after=route=>{
    if(route===writes[1])throw Error('synthetic failure');
  };
  const body=await a.check(queue);
  const {append}=await a.post('confirm',body);
  assert.equal(append.receipt.status,'uncertain');
  assert.equal(append.receipt.attempted,1);
  assert.equal(append.receipt.verified,0);
  assert.equal(append.receipt.blocked,true);
  assert.deepEqual(append.files,queue.files);
  await a.post('confirm',body,409);
  const {attempt}=append.receipt;
  const reread=await a.post('preview',{attempt});
  assert.deepEqual(reread.append,append);
  const approval={attempt,expId,confirmed:true};
  for(const bad of [{attempt:'other'},{expId:'701'},{confirmed:false}]){
    await a.post('acknowledge',{...approval,...bad},409);
    assert.deepEqual(await a.status(),append);
  }
  const reviewed=(await a.post('acknowledge',approval)).append;
  assert.equal(reviewed.receipt.status,'reviewed');
  assert.equal(reviewed.receipt.blocked,false);
  assert.deepEqual(reviewed.files,queue.files.slice(1));
  await a.post('acknowledge',approval,409);
  assert.deepEqual(sim.writes,writes);
  assert.deepEqual(sim.uploaded,['fold.txt']);
});

test('a cookie-only receipt requires the same session and keeps its secret out of the receipt and UI',async t=>{
  const sim=fixture(t),a=await sim.window();
  const queue=await a.add('fold.txt');
  const cookieHeader='fixture_cookie=paper_session_one';
  const {appendPreview}=await a.post('preview',{cookieHeader,target:number,fileIds:ids(queue)});
  assert.ok(appendPreview.token);
  assert.doesNotMatch(appendPreview.account,/paper|one/i);
  sim.before=route=>{
    if(route===view&&sim.uploaded.length)throw Error('synthetic failure');
  };
  const {append}=await a.post('confirm',confirmation(queue,appendPreview));
  assert.equal(append.receipt.status,'uncertain');
  const {attempt}=append.receipt;
  const proof=sim.db.append.list(sim.ref.id).receipt;
  assert.match(proof.target.scope,/^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(proof),/fixture_cookie|paper_session_one|\.ineln-work-/);
  await a.close();
  sim.before=null;
  const b=await sim.window(),count=sim.calls.length;
  await b.post('preview',{attempt,cookieHeader:'fixture_cookie=paper_session_two'},409);
  await b.post('preview',{attempt},409);
  assert.equal(sim.calls.length,count);
  assert.deepEqual(await b.status(),append);
  await b.request('auth/test',{cookieHeader});
  const result=await b.post('preview',{attempt,useTestedSession:true});
  assert.equal(result.append.receipt.status,'verified');
  assert.deepEqual(result.append.files,[]);
  assert.deepEqual(sim.calls.slice(count),[view]);
  assert.deepEqual(sim.writes,writes);
});
