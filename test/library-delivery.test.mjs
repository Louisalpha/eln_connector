import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {get} from 'node:http';
import {linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {importGroup, inboxUnchanged} from '../src/inbox.mjs';
import {openLibrary} from '../src/library-store.mjs';
import {createReviewTools} from '../src/workbuddy-records.mjs';
import {startGuiServer} from '../src/local-gui-server.mjs';
import {createIntake} from '../src/workbuddy-intake.mjs';

// Only the workbench HTTP server is real. Each test starts in an empty,
// isolated workspace, with no OS credential provider, campus AI or ELN client.
const bookId = 'book-1';
const account = {account:'fictional-account',password:'fictional-password'};
const ai = {campusOnly:true, enabled:true, apiKey:'fictional-key',
  baseUrl:'https://console.cfff.fudan.edu.cn/token/v1', model:'mock-text'};
const challenge = {mfaRequired:true, email:'x***@example.invalid', isVerifyCodeSend:true,
  codeInfo:{state:'fictional-verification-state'}};
const receipt = {saved:true,verified:true,receiptConfirmed:true,receiptRecovered:false};
const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const paper = title => '# ' + title + '\n## 实验操作\n沿对角线折纸。\n## 结果与讨论\n纸面平整，折痕清晰。\n';
const edits = page => ({title:page.bundle.metadata.title,keywords:page.bundle.metadata.keywords ?? '',
  rows:page.bundle.materialsRows});
const snapshot = page => ({sourceId:page.sourceId,revision:page.revision,edits:edits(page),
  notes:page.notes,chatDraft:page.chatDraft,scope:page.scope});
const manual = (page, type = 'number', value = 'TEST-001') => ({
  ...edits(page),revision:page.revision, target:{type,value},attachmentIds:[],useTestedSession:true,
});
function confirmedUpdate(body,preview) {
  assert.equal(preview.previewOnly,true);
  assert.equal(preview.report.saved,false);
  assert.equal(preview.ack,undefined);
  const {token,expId,title,account:hint}=preview.updateReview;
  assert.equal(expId,preview.report.expId);
  assert.equal(title,'纸卡');
  assert.ok(typeof hint==='string'&&hint&&!hint.includes(account.account));
  assert.ok(typeof token==='string'&&token);
  return {...body,useTestedSession:true,updateToken:token};
}
async function reviewUpdate(app,body) {
  return confirmedUpdate(body,await app.post('preview-target',body));
}

// Exercise the one-use local WorkBuddy navigation without launching a browser.
async function enter(app) {
  const url=new URL(app.issueEntry());
  assert.equal(url.hostname,'127.0.0.1');
  assert.equal(url.origin,app.origin);
  const html=await new Promise((resolve,reject)=>{
    const req=get(url,{headers:{'sec-fetch-mode':'navigate','sec-fetch-dest':'document'}},response=>{
      let body='';
      response.setEncoding('utf8');
      response.on('data',part=>{body+=part;});
      response.once('error',reject);
      response.once('end',()=>response.statusCode===200?resolve(body):reject(Error('local review entry rejected')));
    });
    req.once('error',reject);
    req.setTimeout(5000,()=>req.destroy(Error('local review timed out')));
  });
  const token=/<meta name="local-token" content="([a-f0-9]{64})">/.exec(html)?.[1];
  assert.ok(token && token!==url.searchParams.get('open'));
  return {origin:url.origin,'x-local-token':token};
}

async function fixture(t, {reference = false} = {}) {
  const base = realpathSync.native(tmpdir());
  const root = mkdtempSync(path.join(base, 'ineln-delivery-'));
  const servers = new Set();
  t.after(async () => {
    for (const app of servers) await app.close();
    const resolved = realpathSync.native(root);
    assert.equal(path.dirname(resolved), base);
    assert.match(path.basename(resolved), /^ineln-delivery-[a-z0-9]+$/i);
    rmSync(resolved,{recursive:true,maxRetries:4});
  });
  let saved = account;
  if (reference) {
    const seed = openLibrary(root);
    try {
      importGroup(seed,[{name:'参照.md',data:Buffer.from(paper('虚构纸卡复核参照'))}],
        {origin:'reference',protect:true});
    } finally { seed.close(); }
  }
  const store = {has:async()=>Boolean(saved), load:async()=>saved,
    save:async value=>{saved = value;}, clear:async()=>{saved = null;}};
  const sim = {
    sessions:[], logins:[], targets:[], publishes:[], writes:[], aiCalls:[], ocr:[], outcomes:[], warnings:[],openings:[],
    books:[{bookId,name:'虚构折纸本'}, {bookId:'book-2',name:'另一记录本'}],
    drafts:[{expId:'draft-1',status:'草稿'}, {expId:'locked-1',status:'已签署'}],
  };
  function sessionFactory({credentials}) {
    const session = {
      async login(input) {
        sim.logins.push(input);
        if (sim.mfa) {
          if (input?.mfaCodeInfo?.code !== '5612' || input.mfaCodeInfo.state !== challenge.codeInfo.state) return challenge;
          sim.mfa = false;
        }
        return {authenticated:true};
      },
      async resendMfa() { return challenge; },
    };
    sim.sessions.push({credentials, session});
    return session;
  }
  async function targets(options) {
    sim.targets.push(options);
    await sim.beforeTargets?.();
    if (sim.targetChallenge) return challenge;
    return {books:sim.books,drafts:sim.drafts};
  }
  async function publish(options) {
    sim.publishes.push(options);
    const expId = options.createNewPage ? 'new-' + sim.publishes.length : options.expId ?? sim.numberId ?? 'number-1';
    const observed={expId,fingerprint:sim.fingerprint??'a'.repeat(64),title:'纸卡'};
    if (options.previewOnly) {
      await options.onReviewTarget?.(observed);
      return {previewOnly:true, saved:false, expId};
    }
    const result = sim.outcomes.shift() ?? receipt;
    if (result === 'challenge') { sim.mfa = true; return challenge; }
    try {
      await options.onTargetResolved?.({expId});
      await options.onReviewTarget?.(observed);
    }
    catch (error) { await options.onNoWrite?.(); throw error; }
    // A publisher call can stop at inspection. Track the write boundary
    // separately so rejecting a changed remote page cannot look like a save.
    if(!result.unchanged)sim.writes.push(expId);
    await sim.beforeReceipt?.();
    if (result === 'disconnect') throw Error('fictional-private-error');
    return {expId,...result};
  }
  const aiFactory = () => ({
    async structureDetailed(bundle, options) {
      sim.aiCalls.push({bundle,options});
      await sim.beforePrepared?.();
      return {bundle:structuredClone(bundle),warnings:sim.warnings};
    },
    async reviewImage() { throw Error('unexpected simulated image service'); },
  });
  async function localReader(pages) {
    sim.ocr.push(pages);
    const text = paper('虚构纸片照片');
    return {text,pages:[{text,lines:5}]};
  }
  async function start() {
    const app = await startGuiServer({
      workbuddy:true,libraryRoot:root,workRoot:root,localAppData:null,store,scanOptions:{quietMs:0,minAgeMs:0},
      sessionFactory,targets,publish,aiFactory,localReader,
      launchFolder(file,args,options){
        sim.openings.push({file,args,options});
        const child=Object.assign(new EventEmitter(),{unref(){}});
        queueMicrotask(()=>child.emit('spawn'));
        return child;
      },
    });
    servers.add(app);
    const headers=await enter(app), {origin}=headers;
    async function request(route, body = {}, filename) {
      const content = filename ? {'x-file-name':encodeURIComponent(filename)} : {'content-type':'application/json'};
      const result = await fetch(origin + '/api/' + route, {
        method:'POST',redirect:'error',body:filename?body:JSON.stringify(body),
        headers:{...headers,...content},
      });
      const data = await result.json();
      assert.doesNotMatch(JSON.stringify(data), /fictional-(?:password|key|verification-state|private-error)/);
      return {status:result.status,data};
    }
    async function post(route, body, status = 200) {
      const result = await request(route, body);
      assert.equal(result.status, status, route + ' ' + JSON.stringify(result.data).slice(0,360));
      return result.data;
    }
    const lib = (route, body, status) => post('library/' + route, body, status);
    const list = async () => (await lib('list')).records;
    const open = id => lib('open',{id});
    const workbench = async owner => {
      const response = await fetch(origin+'/api/workbench',{headers:owner?
        {...headers,'x-open-window':'1','x-workbench-window':owner}:headers,redirect:'error'});
      assert.equal(response.status,200);
      return response.json();
    };
    const attach = async (name='纸片说明.txt',status=200) => {
      const result = await request('attachment',Buffer.from('虚构附件 '+name),name);
      assert.equal(result.status,status);
      return result.data;
    };
    const inbox = path.join(root,'投递');
    const stage = (name, body = paper(name)) => writeFileSync(path.join(inbox,name), body);
    const add = async (name, body) => {
      stage(name,body);
      const {scan} = await lib('scan');
      assert.equal(scan.added,1,JSON.stringify(scan));
      return scan.imported[0];
    };
    const connect = async () => {
      const result = await post('auth/test');
      assert.equal(result.connected, true);
      return lib('books');
    };
    const plan = async ids => {
      const rows=await list();
      return lib('plan',{bookId,choices:ids.map(id=>({id,v:rows.find(r=>r.id===id).head}))});
    };
    const deliver = token => lib('deliver',{token,confirmed:true});
    const prepare = (id, fields = {}) => lib('prepare',{id,manual:true,confirmed:true,ai,shareText:true,...fields});
    const switchOwner=value=>{headers['x-workbench-window']=value;};
    return {request,post,lib,list,open,workbench,attach,inbox,stage,add,connect,plan,deliver,prepare,switchOwner,
      close:async()=>{await app.close();servers.delete(app);}};
  }
  return {...await start(),start,sim,root};
}

for(const challengeRequired of [false,true]){
  test('an abandoned batch sign-in cannot leak a challenge or clear another active batch, MFA='+challengeRequired,async t=>{
    const app=await fixture(t);
    const id=await app.add('取消登录纸卡.md');
    app.sim.mfa=challengeRequired;
    const start=await app.post('auth/test',{forBatch:true,batchAttempt:41});
    assert.equal(Boolean(start.mfaRequired),challengeRequired);
    assert.deepEqual(await app.lib('disarm',{dismissBatch:41}),{cancelled:true});
    assert.equal((await app.workbench()).sessionActive,false);
    if(challengeRequired)await app.post('mfa',{code:'5612'},400);
    assert.equal(app.sim.publishes.length,0);
    app.sim.mfa=false;
    assert.equal((await app.post('auth/test',{forBatch:true,batchAttempt:42})).connected,true);
    const {token}=await app.plan([id]);
    assert.deepEqual(await app.lib('disarm',{dismissBatch:41}),{cancelled:false});
    assert.equal((await app.workbench()).sessionActive,true);
    assert.equal((await app.deliver(token)).results[0]?.status,'verified');
    assert.equal(app.sim.publishes.length,1);
  });
  test('batch login lists once, discards client-supplied books and still rechecks before saving, MFA='+challengeRequired,async t=>{
    const app=await fixture(t);
    const id=await app.add('批次纸卡.md');
    app.sim.mfa=challengeRequired;
    const request={forBatch:true,verifiedList:{books:[{bookId:'fake',name:'并非实际目标'}]}};
    let result=await app.post('auth/test',request);
    if(challengeRequired){
      assert.equal(result.mfaRequired,true);
      assert.equal(result.batchList,undefined);
      assert.equal(app.sim.targets.length,0);
      result=await app.post('mfa',{code:'5612'});
    }
    assert.equal(result.connected,true);
    assert.deepEqual(result.batchList.books,[{id:bookId,name:'虚构折纸本'},{id:'book-2',name:'另一记录本'}]);
    assert.ok(result.batchList.expiresAt>Date.now());
    assert.equal(app.sim.targets.length,1);
    const {token}=await app.plan([id]);
    assert.equal(app.sim.targets.length,1);
    assert.equal(app.sim.publishes.length,0);
    app.sim.books[0].name='用户切换后的另一记录本';
    const {results}=await app.deliver(token);
    assert.notEqual(results[0]?.status,'verified');
    assert.equal(app.sim.publishes.length,0);
    assert.equal(app.sim.targets.length,2);
  });
}

test('WorkBuddy opens only the selected inbox or backup directory and ignores supplied commands',{skip:process.platform!=='win32'},async t=>{
  const app=await fixture(t);
  const id=await app.add('纸卡 & 书签.md');
  const body={id,path:'other.md',url:'https://invalid.invalid/'};
  await app.lib('folder',{...body,location:'other'},400);
  for(const location of ['inbox','backups']) await app.lib('folder',{...body,location});
  const [inbox,backups]=app.sim.openings;
  assert.deepEqual(inbox.args,[app.inbox]);
  assert.deepEqual(backups.args,[path.join(app.root,'本机数据','备份')]);
  for(const call of app.sim.openings) {
    assert.match(call.file,/explorer\.exe$/i);
    assert.equal(call.options.windowsHide,false);
    assert.equal(call.options.shell,false);
  }
  assert.equal(app.sim.logins.length+app.sim.aiCalls.length+app.sim.publishes.length,0);
});

test('a confirmed folder switch updates two review windows without collecting or sending files',async t=>{
  const app=await fixture(t),other=await app.start();
  const base=realpathSync.native(tmpdir()), folder=mkdtempSync(path.join(base,'ineln-selected-'));
  t.after(()=>{
    assert.equal(realpathSync.native(folder),folder);
    assert.equal(path.dirname(folder),base);
    assert.match(path.basename(folder),/^ineln-selected-[a-z0-9]+$/i);
    rmSync(folder,{recursive:true,maxRetries:4});
  });
  writeFileSync(path.join(folder,'纸卡.md'),paper('另一个投递箱'));
  await app.lib('inbox',{folder},400);
  await app.lib('inbox',{folder:app.root,confirmed:true},409);
  assert.equal((await other.lib('list')).inbox,app.inbox);
  assert.equal((await app.lib('inbox',{folder,confirmed:true})).inbox,folder);
  assert.equal((await other.lib('list')).inbox,folder);
  assert.deepEqual(await other.list(),[]);
  assert.equal((await other.lib('scan')).scan.added,1);
  assert.equal((await app.lib('inbox',{folder:null,confirmed:true})).inbox,app.inbox);
  assert.equal((await other.list())[0].head,1);
  assert.deepEqual([app.sim.aiCalls,app.sim.publishes,app.sim.logins],[[],[],[]]);
});

test('listing and scanning stay offline; only an MFA-tested account can confirm the selected batch once', async t => {
  const app = await fixture(t);
  const {sim} = app;
  assert.deepEqual(await app.list(),[]);
  const id = await app.add('折纸记录.md');
  const {scan} = await app.lib('scan');
  assert.deepEqual(scan.imported,[]);
  await app.lib('books',{},409);
  await app.lib('prepare',{id,ai,shareText:true},409);
  assert.deepEqual([sim.sessions,sim.logins,sim.targets,sim.publishes,sim.aiCalls,sim.ocr],[[],[],[],[],[],[]]);
  sim.mfa = true;
  const started = await app.post('auth/test');
  assert.equal(started.mfaRequired,true);
  assert.equal(started.codeInfo,undefined);
  await app.lib('books',{},409);
  assert.equal((await app.post('mfa/resend')).mfaRequired,true);
  assert.equal((await app.post('mfa',{code:'2000'})).mfaRequired,true);
  assert.equal(sim.targets.length,0);
  assert.equal((await app.post('mfa',{code:'5612'})).connected,true);
  assert.equal(sim.sessions.length,1);
  assert.deepEqual(sim.sessions[0].credentials,account);
  const {books} = await app.lib('books');
  assert.deepEqual(books.map(b=>b.id),[bookId,'book-2']);
  await app.lib('plan',{bookId:'unknown',ids:[id]},409);
  await app.lib('plan',{bookId,ids:[id]},400);
  await app.lib('plan',{bookId,choices:[{id,v:1},{id,v:1}]},400);
  const {token,items} = await app.plan([id]);
  assert.equal(items[0].ok,true);
  await app.lib('deliver',{token},409);
  await app.lib('deliver',{token:'invalid',confirmed:true},409);
  assert.equal(sim.publishes.length,0);
  const {results} = await app.lib('deliver',{token,confirmed:true,bookId:'book-2',expId:'draft-1',
    verify:false,attachSource:true,ids:['unselected']});
  assert.deepEqual(results,[{id,status:'verified',expId:'new-1'}]);
  const [call] = sim.publishes;
  assert.equal(call.authSession,sim.sessions[0].session);
  assert.equal(call.bookId,bookId);
  assert.equal(call.createNewPage,true);
  assert.equal(call.verify,true);
  assert.deepEqual(call.extraAttachmentPaths,[]);
  assert.deepEqual([call.attachDocx,call.attachSource],[false,false]);
  for (const key of ['expId','expNum','credentials','originalDocxPath','originalSourcePath']) assert.ok(!(key in call));
  assert.match(call.bundle.resultsHtml,/折痕清晰/);
  const [row] = await app.list();
  assert.equal(row.saved,true);
  assert.equal(row.sentVersion,1);
  await app.lib('deliver',{token,confirmed:true},409);
  const next = await app.plan([id]);
  assert.equal(next.items[0].ok,false);
  await app.lib('deliver',{token:next.token,confirmed:true},409);
  assert.equal(sim.publishes.length,1);
});

test('a changed account, missing notebook or pre-write MFA cannot reuse a prior plan or claim a save', async t => {
  const app = await fixture(t);
  const id = await app.add('双色纸练习.md');
  await app.connect();
  const old = await app.plan([id]);
  await app.post('auth/test',{credentials:{...account,account:'another-synthetic-account'}});
  await app.lib('deliver',{token:old.token,confirmed:true},409);
  await app.lib('plan',{bookId,ids:[id]},409);
  await app.lib('books');
  const removed = await app.plan([id]);
  const {books} = app.sim;
  app.sim.books = [];
  assert.deepEqual((await app.deliver(removed.token)).results,[{id,status:'blocked'}]);
  app.sim.books = books;
  const pending = await app.plan([id]);
  app.sim.targetChallenge = true;
  assert.deepEqual((await app.deliver(pending.token)).results,[{id,status:'login'}]);
  assert.equal(app.sim.publishes.length,0);
  assert.equal((await app.list())[0].delivery,null);
  app.sim.targetChallenge = false;
  await app.connect();
  app.sim.outcomes.push('challenge');
  const ready = await app.plan([id]);
  assert.deepEqual((await app.deliver(ready.token)).results,[{id,status:'login'}]);
  assert.equal((await app.list())[0].delivery,null);
  assert.equal(app.sim.publishes.length,1);
  await app.lib('deliver',{token:ready.token,confirmed:true},409);
});

test('a batch stops at an ambiguous write, keeps the resolved page and never submits the next item', async t => {
  const app = await fixture(t);
  const a = await app.add('折纸记录一.md'), b = await app.add('折纸记录二.md'), c = await app.add('折纸记录三.md');
  await app.connect();
  app.sim.outcomes.push({...receipt,receiptConfirmed:false,receiptRecovered:true},'disconnect');
  const plan = await app.plan([a,b,c]);
  const {results} = await app.deliver(plan.token);
  assert.deepEqual(results,[{id:a,status:'verified',expId:'new-1'},{id:b,status:'uncertain',expId:'new-2'}]);
  const rows = new Map((await app.list()).map(row=>[row.id,row]));
  assert.equal(rows.get(a).saved,true);
  assert.equal(rows.get(b).uncertain,true);
  assert.equal(rows.get(b).expId,'new-2');
  assert.equal(rows.get(c).delivery,null);
  assert.equal(app.sim.publishes.length,2);
  await app.lib('deliver',{token:plan.token,confirmed:true},409);
  const next = await app.plan([a,b,c]);
  assert.deepEqual(next.items.map(item=>item.ok),[false,false,true]);
  assert.deepEqual((await app.deliver(next.token)).results,[{id:c,status:'verified',expId:'new-3'}]);
});

test('preparation never creates a draft, even with a tested account and a supplied target',async t=>{
  const app=await fixture(t);
  const prior=await app.add('启动前.md');
  await app.connect();
  await app.lib('prepare',{id:prior,confirmed:true,shareText:true,ai},409);
  const id=await app.add('新投递.md');
  await app.lib('prepare',{id,manual:true,confirmed:true,ai},409);
  await app.lib('prepare',{id,manual:true,confirmed:false,ai,shareText:true},409);
  assert.equal(app.sim.aiCalls.length,0);
  const done=await app.prepare(id,{bookId:'book-2',expId:'draft-1'});
  assert.deepEqual(done,{stage:'preview'});
  assert.equal(app.sim.aiCalls[0].options.routingOnly,true);
  assert.equal(app.sim.publishes.length,0);
  const row=(await app.list()).find(r=>r.id===id);
  assert.deepEqual([row.saved,row.head,row.sentVersion],[false,2,null]);
  assert.deepEqual((await app.lib('history',{id})).versions.map(v=>v.v),[2,1]);
  await app.lib('prepare',{id,manual:true,confirmed:true,shareText:true,ai},409);
  const pending=await app.add('不完整文档.md',paper('虚构缺项练习').replace('纸面平整','待核对'));
  await app.prepare(pending);
  app.sim.warnings=['虚构提示'];
  const flagged=await app.add('有提示的文档.md');
  await app.prepare(flagged);
  const selection=await app.plan([id,pending,flagged]);
  assert.deepEqual(selection.items.map(item=>item.ok),[true,false,false]);
  assert.match(selection.items[1].reasons.join(),/待确认/);
  assert.match(selection.items[2].reasons.join(),/尚未完成/);
  assert.equal(app.sim.publishes.length,0);
  app.sim.outcomes.push({...receipt,verified:false});
  assert.deepEqual((await app.deliver(selection.token)).results,[{id,status:'uncertain',expId:'new-1'}]);
  assert.equal(app.sim.publishes[0].bookId,bookId);
  assert.equal(app.sim.publishes.length,1);
});

test('revised inbox files, photos and OCR review drafts cannot enter a confirmed text-only batch', async t => {
  const app = await fixture(t);
  await app.connect();
  const first = await app.add('修订练习.md');
  const revised = await app.add('修订练习.md',paper('虚构修订新稿'));
  await app.lib('prepare',{id:first,manual:true,confirmed:true,shareText:true,ai},409);
  assert.equal((await app.prepare(revised)).stage,'preview');
  assert.equal(app.sim.aiCalls.length,1);
  const photo = await app.add('虚构卡片.png',Buffer.from(pixel,'base64'));
  const initial = await app.plan([first,revised,photo]);
  assert.deepEqual(initial.items.map(item=>item.ok),[false,false,false]);
  await app.lib('deliver',{confirmed:true,token:initial.token},409);
  await app.lib('prepare',{id:photo,manual:true,confirmed:true,mode:'offline',pages:[]},409);
  const read = await app.lib('prepare',{id:photo,manual:true,confirmed:true,mode:'offline',
    pages:['data:image/png;base64,'+pixel]});
  assert.deepEqual(read,{stage:'review',method:'windows'});
  assert.equal(app.sim.ocr.length,1);
  assert.equal((await app.plan([photo])).items[0].ok,false);
  const {imageReview:review} = await app.open(photo);
  const preview = await app.post('images/confirm',{id:review.id,version:review.version,text:review.text,confirmed:true});
  assert.equal(preview.library.active.stage,'preview');
  await app.connect();
  assert.match((await app.plan([photo])).items[0].reasons.join(),/图片/);
  assert.equal(app.sim.aiCalls.length,1);
  assert.deepEqual(app.sim.publishes,[]);
});

test('batch selection pins the version seen before planning, including when another window changes the title',async t=>{
  const app=await fixture(t);
  const id=await app.add('纸卡旧标题.md');
  await app.connect();
  const other=await app.start();
  const page=await other.open(id);
  const saved=await other.lib('save',{sourceId:page.sourceId,revision:page.revision,
    edits:{...edits(page),title:'纸卡新标题'}});
  assert.equal(saved.library.active.head,2);
  const stale=await app.lib('plan',{bookId,choices:[{id,v:1}]});
  assert.equal(stale.items[0].ok,false);
  assert.match(stale.items[0].reasons.join(),/v2.*重新勾选/);
  await app.lib('deliver',{token:stale.token,confirmed:true},409);
  const fresh=await app.plan([id]);
  assert.deepEqual([fresh.items[0].v,fresh.items[0].title,fresh.items[0].ok],[2,'纸卡新标题',true]);
  assert.equal(app.sim.publishes.length,0);
});

test('the HTTP batch cannot silently use an old plan after a second window saves a different revision', async t => {
  const app = await fixture(t);
  const first = await app.add('折纸甲.md'), second = await app.add('折纸乙.md');
  await app.connect();
  const plan = await app.plan([first,second]);
  assert.deepEqual(plan.items.map(item=>[item.id,item.v,item.ok]), [[first,1,true],[second,1,true]]);
  const other = await app.start();
  const page = await other.open(first);
  const saved = await other.lib('save',{sourceId:page.sourceId,revision:page.revision,
    edits:{...edits(page),title:'折纸甲的修订版'}});
  assert.equal(saved.library.active.head, 2);
  const {results} = await app.deliver(plan.token);
  assert.deepEqual(results,[{id:first,status:'blocked'}]);
  assert.equal(app.sim.publishes.length,0);
});

test('WorkBuddy reads the in-flight journal and a lost receipt without allowing another conversational write',async t=>{
  const app=await fixture(t);
  const id=await app.add('测试纸卡.md');
  const page=await app.open(id);
  await app.connect();
  const review=createReviewTools({workspace:app.root,openPage:()=>assert.fail('unexpected review navigation')});
  const read=async()=> (await review.call('eln_record',{id})).data;
  let during;
  try {
    app.sim.beforeReceipt=async()=>{during=await read();};
    app.sim.outcomes.push('disconnect');
    const result=await app.request('publish',await reviewUpdate(app,manual(page)));
    assert.ok(result.status>=400);
    assert.equal(during.status,'需核对回执');
    const after=await read();
    assert.equal(after.status,'需核对回执');
    assert.equal(after.v,during.v);
    assert.equal((await app.list())[0].delivery,'uncertain');
    await assert.rejects(review.call('eln_edit',{id,v:after.v,message:'修改标题为纸卡复核',
      patches:[{op:'update_metadata',title:'纸卡复核'}]}));
    assert.deepEqual(app.sim.publishes.map(call=>Boolean(call.previewOnly)),[true,false]);
  } finally {review.close();}
});

test('readback without a receipt does not report a successful manual save and survives restart', async t => {
  const app = await fixture(t);
  const id = await app.add('纸卡复核.md');
  const page = await app.open(id);
  await app.connect();
  app.sim.outcomes.push({verified:true,saved:null,receiptConfirmed:false});
  const reply = await app.request('publish',await reviewUpdate(app,manual(page)));
  const [row] = await app.list();
  assert.equal(row.uncertain,true);
  assert.equal(row.saved,false);
  assert.equal(row.expId,'number-1');
  assert.equal(reply.data.published,false);
  assert.equal(reply.data.uncertain,true);
  await app.close();
  const next = await app.start();
  const restored = await next.open(id);
  await next.connect();
  await next.post('publish',manual(restored),409);
  assert.deepEqual(app.sim.publishes.map(call=>Boolean(call.previewOnly)),[true,false]);
  app.sim.numberId = 'unrelated-page';
  const other = await next.post('preview-target',manual(restored));
  assert.equal(other.ack,undefined);
  assert.equal(other.updateReview,undefined);
  app.sim.numberId = row.expId;
  const check = await next.post('preview-target',manual(restored));
  assert.equal(check.previewOnly,true);
  assert.equal(check.updateReview,undefined);
  assert.ok(check.ack);
  const approval = {token:check.ack,revision:restored.revision,confirmed:true};
  await next.lib('acknowledge',{...approval,confirmed:false},409);
  await next.lib('acknowledge',{...approval,revision:0},409);
  const {library} = await next.lib('acknowledge',approval);
  assert.equal(library.active.delivery,'reviewed');
  assert.equal(library.active.saved,false);
  await next.lib('acknowledge',approval,409);
  await next.post('publish',manual(restored,'new',''));
  await next.post('publish',manual(restored,'new',bookId),409);
  app.sim.numberId = 'unrelated-page';
  await next.post('publish',await reviewUpdate(next,manual(restored)),409);
  assert.deepEqual(app.sim.writes,[row.expId]);
  assert.equal((await next.list())[0].delivery,'reviewed');
  app.sim.numberId = row.expId;
  const checked = await next.post('publish',await reviewUpdate(next,manual(restored)));
  assert.equal(checked.library.active.delivery,'verified');
  assert.equal(checked.library.active.expId,row.expId);
});

test('manual save validates the selected notebook, survives pre-write MFA, and never creates a duplicate', async t => {
  const app = await fixture(t);
  const id = await app.add('纸片手工新建.md');
  const page = await app.open(id);
  await app.connect();
  const select = manual(page,'new','');
  const create = manual(page,'new',bookId);
  await app.post('preview-target',create,400);
  await app.post('publish',create,400);
  await app.post('publish',{...create,revision:0},409);
  assert.equal((await app.post('publish',select)).selectTarget,true);
  await app.post('publish',{...create,target:{type:'new',value:'not-selected'}},400);
  await app.post('publish',select);
  app.sim.outcomes.push('challenge');
  const challenge = await app.post('publish',create);
  assert.equal(challenge.mfaRequired,true);
  assert.equal((await app.list())[0].delivery,null);
  const result = await app.post('mfa',{code:'5612'});
  assert.equal(result.published,true);
  assert.equal(result.library.active.saved,true);
  assert.equal(result.library.active.expId,'new-2');
  assert.equal(result.library.active.head,result.library.active.sentVersion);
  assert.equal(app.sim.publishes[1].bookId,bookId);
  assert.equal(app.sim.publishes[1].skipUnchanged,false);
  await app.post('mfa',{code:'5612'},400);
  await app.post('publish',select);
  await app.post('publish',create,409);
  assert.equal(app.sim.publishes.length,2);
  assert.equal((await app.plan([id])).items[0].ok,false);
});

async function revisedOriginal(t){
  const app=await fixture(t);
  const id=await app.add('同次登录修改纸卡.md');
  const first=await app.open(id);
  await app.connect();
  await app.post('publish',manual(first,'new',''));
  const saved=await app.post('publish',manual(first,'new',bookId));
  const expId=saved.library.active.expId;
  assert.equal(saved.library.active.canCompareOriginal,undefined);
  const reopened=await app.lib('open',{id,continueReview:true});
  const edit=snapshot(reopened);
  edit.edits.title='修改后的纸卡';
  const changed=await app.lib('save',edit);
  assert.equal(changed.library.active.canCompareOriginal,true);
  const page=await app.workbench();
  assert.equal(page.library.active.canCompareOriginal,true);
  return {app,id,expId,page,body:manual(page,'bound',expId)};
}
test('a verified full save can suggest its own page in the same login but never authorizes an update',async t=>{
  const {app,body,expId,page}=await revisedOriginal(t);
  for(const data of [
    manual(page,'bound','another-page'),{...body,useTestedSession:false},{...body,credentials:account},
    {...body,target:{...body.target,number:'other'}}
  ])await app.post('preview-target',data,409);
  await app.post('publish',body,409);
  assert.equal(app.sim.publishes.length,1);
  const compare=await reviewUpdate(app,body);
  assert.deepEqual(app.sim.writes,[expId]);
  assert.equal(app.sim.publishes.at(-1).expId,expId);
  assert.equal(app.sim.publishes.at(-1).expNum,undefined);
  const result=await app.post('publish',compare);
  assert.equal(result.library.active.saved,true);
  assert.equal(result.library.active.canCompareOriginal,undefined);
  assert.deepEqual(app.sim.writes,[expId,expId]);
  await app.post('publish',compare,409);
  assert.deepEqual(app.sim.writes,[expId,expId]);
});
test('the original-page hint cannot cross logins, even for the same account and page',async t=>{
  const {app,body,expId,page}=await revisedOriginal(t);
  const compare=await reviewUpdate(app,body);
  await app.connect();
  assert.equal((await app.workbench()).library.active.canCompareOriginal,undefined);
  await app.post('publish',compare,409);
  await app.post('preview-target',body,409);
  assert.equal(app.sim.publishes.length,2);
  assert.deepEqual(app.sim.writes,[expId]);
  app.sim.numberId=expId;
  assert.ok((await reviewUpdate(app,manual(page))).updateToken);
});
test('a remote edit invalidates the original-page confirmation without writing; a fresh comparison is required',async t=>{
  const {app,body,expId}=await revisedOriginal(t);
  const confirmed=await reviewUpdate(app,body);
  app.sim.fingerprint='b'.repeat(64);
  await app.post('publish',confirmed,409);
  assert.deepEqual(app.sim.writes,[expId]);
  const revised=await app.workbench();
  const fresh=await reviewUpdate(app,manual(revised,'bound',expId));
  assert.notEqual(fresh.updateToken,confirmed.updateToken);
  assert.deepEqual(app.sim.writes,[expId]);
});
test('manual existing-page selection excludes locked drafts and keeps read-only comparison separate from writes', async t => {
  const app = await fixture(t);
  const page = await app.open(await app.add('纸片手工更新.md'));
  await app.connect();
  const selection = manual(page,'draft','');
  const update = manual(page,'draft','draft-1');
  const {drafts} = await app.post('publish',selection);
  assert.deepEqual(drafts.map(row=>row.expId),['draft-1']);
  await app.post('publish',manual(page,'draft','locked-1'),400);
  assert.equal(app.sim.publishes.length,0);
  await app.post('publish',selection);
  const compared = await app.post('preview-target',update);
  assert.equal(compared.report.saved,false);
  assert.equal((await app.list())[0].delivery,null);
  assert.equal((await app.list())[0].head,1);
  app.sim.outcomes.push({saved:false,verified:true,unchanged:true});
  const result = await app.post('publish',confirmedUpdate(update,compared));
  assert.equal(result.published,false);
  assert.equal(result.unchanged,true);
  assert.equal(result.library.active.delivery,'unchanged');
  assert.equal(result.library.active.expId,'draft-1');
  assert.equal(result.library.active.sentVersion,result.library.active.head);
  const [preview,write] = app.sim.publishes;
  assert.equal(preview.previewOnly,true);
  assert.equal(write.expId,'draft-1');
  assert.equal(write.createNewPage,undefined);
  assert.equal(write.skipUnchanged,true);
  assert.equal(write.verify,true);
  assert.deepEqual(app.sim.writes,[]);
  await app.post('publish',update,400);
  assert.equal(app.sim.publishes.length,2);
});

for(const type of ['number','draft']){
  test('an existing '+type+' requires an exact comparison and permits only one confirmed write',async t=>{
    const app=await fixture(t);
    const page=await app.open(await app.add('核对折纸记录.md'));
    await app.connect();
    const body=manual(page,type,type==='draft'?'draft-1':'TEST-001');
    const select=async()=>{
      if(type==='draft')await app.post('publish',manual(page,'draft',''));
    };
    await select();
    await app.post('publish',body,409);
    assert.equal(app.sim.publishes.length,0);
    await select();
    const confirmed=await reviewUpdate(app,body);
    assert.deepEqual(app.sim.writes,[]);
    const saved=await app.post('publish',confirmed);
    const id=type==='draft'?'draft-1':'number-1';
    assert.deepEqual([saved.published,saved.library.active.expId],[true,id]);
    // Re-list so a stale draft picker cannot be the reason replay is denied.
    await select();
    await app.post('publish',confirmed,409);
    assert.deepEqual(app.sim.writes,[id]);
    assert.deepEqual(app.sim.publishes.map(call=>Boolean(call.previewOnly)),[true,false]);
  });
}

test('changing any submitted content, file list, target or rendering option invalidates the comparison',async t=>{
  const app=await fixture(t);
  const id=await app.add('纸卡及两份附件.md');
  await app.open(id);
  const a=await app.attach('纸卡正面.txt'),b=await app.attach('纸卡背面.txt');
  const page=await app.workbench();
  await app.connect();
  const body={...manual(page),attachmentIds:[a.id,b.id]};
  const before=await app.lib('history',{id});
  for(const change of [
    {title:'另一个纸卡标题'},{keywords:'纸张'},{rows:[['卡纸','','','','','']]},
    {revision:undefined},{revision:page.revision+1},{target:{type:'number',value:'TEST-002'}},
    {attachSource:true},{attachDocx:true},{attachmentIds:[b.id]},{attachmentIds:[b.id,a.id]},
    {attachmentRev:crypto.randomUUID()},{allowDuplicateAttachmentNames:true},
    {compactSections:true},{keepTargetMetadata:true},{reuseExistingImages:true},{updateToken:crypto.randomUUID()},
  ]){
    const confirmed=await reviewUpdate(app,body);
    await app.post('publish',{...confirmed,...change},409);
    // A rejected attempt cannot be repaired by replaying the old form.
    await app.post('publish',confirmed,409);
    assert.deepEqual(app.sim.writes,[],JSON.stringify(change));
  }
  assert.ok(app.sim.publishes.every(call=>call.previewOnly));
  assert.deepEqual(await app.lib('history',{id}),before);
  const refreshed=await reviewUpdate(app,body);
  assert.equal((await app.post('publish',refreshed)).published,true);
  assert.deepEqual(app.sim.writes,['number-1']);
  assert.deepEqual(app.sim.publishes.at(-1).extraAttachmentPaths.map(file=>path.basename(file)),[a.name,b.name]);
});

test('a comparison for an existing page cannot be redirected to a selected draft or a new notebook',async t=>{
  const app=await fixture(t);
  const page=await app.open(await app.add('目标类型切换.md'));
  await app.connect();
  for(const [type,value] of [['draft','draft-1'],['new',bookId]]){
    const confirmed=await reviewUpdate(app,manual(page));
    await app.post('publish',manual(page,type,''));
    await app.post('publish',{...confirmed,target:{type,value}},409);
    assert.deepEqual(app.sim.writes,[]);
  }
  assert.ok(app.sim.publishes.every(call=>call.previewOnly));
});

test('a comparison cannot start another lookup, preview or login instead of updating the reviewed page',async t=>{
  const app=await fixture(t);
  const page=await app.open(await app.add('核对结果用途.md'));
  await app.connect();
  for(const [route,change] of [
    ['publish',{target:{type:'new',value:''}}],
    ['publish',{target:{type:'draft',value:''}}],
    ['publish',{target:{type:'number',value:'  '}}],
    ['publish',{target:undefined}],
    ['publish',{useTestedSession:false}],
    ['publish',{credentials:{...account,account:'another-fictional-account'}}],
    ['preview-target',{}],
  ]){
    const confirmed=await reviewUpdate(app,manual(page));
    const counts=()=>[app.sim.logins.length,app.sim.targets.length,app.sim.publishes.length];
    const before=counts();
    await app.post(route,{...confirmed,...change},409);
    assert.deepEqual(counts(),before);
    await app.post('publish',confirmed,409);
  }
  assert.deepEqual(app.sim.writes,[]);
});

test('an ambiguous page ID or missing fingerprint cannot authorize an update',async t=>{
  const app=await fixture(t);
  const page=await app.open(await app.add('核对未获有效信息.md'));
  await app.connect();
  const body=manual(page);
  for(const change of [{numberId:'0'},{fingerprint:''}]){
    const prior=await reviewUpdate(app,body);
    Object.assign(app.sim,change);
    await app.post('preview-target',body,409);
    app.sim.numberId='number-1';
    app.sim.fingerprint='a'.repeat(64);
    await app.post('publish',prior,409);
    assert.deepEqual(app.sim.writes,[]);
  }
  assert.ok(app.sim.publishes.every(call=>call.previewOnly));
});

test('a newer comparison, a changed local edition or a different login retires an update token',async t=>{
  const app=await fixture(t);
  const id=await app.add('不同用户的纸卡.md');
  const page=await app.open(id);
  await app.connect();
  const compare=()=>reviewUpdate(app,manual(page));
  const old=await compare(),fresh=await compare();
  assert.notEqual(fresh.updateToken,old.updateToken);
  await app.post('publish',old,409);
  const beforeNote=await compare();
  const changed=await app.lib('save',{...snapshot(page),notes:'仅在本机保留的新备注'});
  assert.ok(changed.library.active.head>page.library.active.head);
  assert.equal(changed.revision,page.revision);
  await app.post('publish',beforeNote,409);
  const beforeAccount=await compare();
  await app.post('auth/test',{credentials:{...account,account:'other-fictional-user'}});
  await app.post('publish',beforeAccount,409);
  assert.ok(app.sim.publishes.every(call=>call.previewOnly));
  assert.deepEqual(app.sim.writes,[]);
  assert.equal((await app.list())[0].delivery,null);
});

test('an update comparison expires at its ten-minute boundary without writing',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const app=await fixture(t);
  const page=await app.open(await app.add('过期的纸卡核对.md'));
  await app.connect();
  const confirmed=await reviewUpdate(app,manual(page));
  t.mock.timers.tick(600000);
  await app.post('publish',confirmed,409);
  assert.deepEqual(app.sim.writes,[]);
  assert.equal(app.sim.publishes.length,1);
});

for(const change of ['resolved page','remote fingerprint']){
  test('a different '+change+' stops the update at inspection without leaving an uncertain write',async t=>{
    const app=await fixture(t);
    const page=await app.open(await app.add('核对前后页内容.md'));
    await app.connect();
    const confirmed=await reviewUpdate(app,manual(page));
    if(change==='resolved page')app.sim.numberId='different-id';
    else app.sim.fingerprint='b'.repeat(64);
    await app.post('publish',confirmed,409);
    assert.deepEqual(app.sim.publishes.map(call=>Boolean(call.previewOnly)),[true,false]);
    assert.deepEqual(app.sim.writes,[]);
    const [row]=await app.list();
    assert.deepEqual([row.delivery,row.expId,row.saved],[null,null,false]);
    app.sim.numberId='number-1';app.sim.fingerprint='a'.repeat(64);
    await app.post('publish',confirmed,409);
    assert.deepEqual(app.sim.writes,[]);
  });
}

for(const type of ['number','draft']){
  test('MFA resumes only a fresh '+type+' comparison, then requires another manual confirmation',async t=>{
    const app=await fixture(t);
    const page=await app.open(await app.add('验证码后的纸卡.md'));
    await app.connect();
    if(type==='draft')await app.post('publish',manual(page,'draft',''));
    const body=manual(page,type,type==='draft'?'draft-1':'TEST-001');
    const original=await reviewUpdate(app,body);
    app.sim.outcomes.push('challenge');
    assert.equal((await app.post('publish',original)).mfaRequired,true);
    app.sim.fingerprint='b'.repeat(64);
    const comparison=await app.post('mfa',{code:'5612',target:{type:'new',value:bookId}});
    const fresh=confirmedUpdate(body,comparison);
    assert.notEqual(original.updateToken,fresh.updateToken);
    assert.deepEqual(app.sim.publishes.map(call=>Boolean(call.previewOnly)),[true,false,true]);
    assert.deepEqual(app.sim.writes,[]);
    assert.equal((await app.list())[0].delivery,null);
    const saved=await app.post('publish',fresh);
    assert.equal(saved.published,true);
    assert.deepEqual(app.sim.writes,[type==='draft'?'draft-1':'number-1']);
  });
}

test('a protected reference cannot be delivered through any save path; a separate copy can be edited manually', async t => {
  const app = await fixture(t,{reference:true});
  const [reference] = await app.list();
  assert.equal(reference.protected,true);
  const page = await app.open(reference.id);
  await app.connect();
  assert.equal((await app.plan([reference.id])).items[0].ok,false);
  await app.post('publish',manual(page),409);
  await app.post('publish',manual(page,'new',''),409);
  await app.post('publish',manual(page,'new',bookId),409);
  assert.equal(app.sim.publishes.length,0);
  const copy = await app.lib('copy',{sourceId:page.sourceId,revision:page.revision});
  assert.equal(copy.library.active.origin,'copy');
  assert.notEqual(copy.library.active.id,reference.id);
  assert.equal(copy.library.active.protected,false);
  await app.connect();
  assert.equal((await app.plan([copy.library.active.id])).items[0].ok,false);
  const result = await app.post('publish',await reviewUpdate(app,{...manual(copy),title:'工作副本修订'}));
  assert.equal(result.published,true);
  const original = await app.open(reference.id);
  assert.equal(original.library.active.head,1);
  assert.equal(original.bundle.metadata.title,page.bundle.metadata.title);
  assert.equal(original.library.active.delivery,null);
});

for (const change of ['account switch','credential removal','local edit','edit in another window']) {
  test('the approval for an uncertain receipt expires after ' + change, async t => {
    const app = await fixture(t);
    const id = await app.add('核对中途变更.md');
    const page = await app.open(id);
    await app.connect();
    app.sim.outcomes.push({verified:true,saved:null,receiptConfirmed:false});
    assert.equal((await app.post('publish',await reviewUpdate(app,manual(page)))).uncertain,true);
    const {ack} = await app.post('preview-target',manual(page));
    assert.ok(ack);
    let revision = page.revision;
    if (change==='account switch') {
      await app.post('auth/test',{credentials:{...account,account:'another-synthetic-account'}});
    } else if (change==='credential removal') {
      await app.post('credentials/clear');
    } else {
      const editor = change==='local edit' ? app : await app.start();
      const draft = editor===app ? page : await editor.open(id);
      const later = await editor.lib('save',{revision:draft.revision,sourceId:draft.sourceId,
        edits:{...edits(draft),title:'核对后的新标题'}});
      assert.notEqual(later.revision,draft.revision);
      if (editor===app) revision=later.revision;
    }
    await app.lib('acknowledge',{token:ack,confirmed:true,revision},409);
    assert.equal((await app.list())[0].uncertain,true);
  });
}

test('a receipt for a different page cannot verify a batch or replace the resolved page', async t => {
  const app = await fixture(t);
  const id = await app.add('受理目标.md');
  await app.connect();
  app.sim.outcomes.push({...receipt,expId:'unrelated-page'});
  const plan = await app.plan([id]);
  const result = await app.deliver(plan.token);
  assert.deepEqual(result.results,[{id,status:'uncertain',expId:'new-1'}]);
  const [row] = await app.list();
  assert.deepEqual([row.saved,row.uncertain,row.expId],[false,true,'new-1']);
  assert.equal((await app.plan([id])).items[0].ok,false);
});

test('the manual batch limit is twenty and the next item needs a separate selection and confirmation',async t=>{
  const app=await fixture(t);
  await app.connect();
  for(let i=0;i<21;i++) app.stage('纸卡上限'+i+'.md');
  const {scan}=await app.lib('scan');
  assert.equal(scan.added,21);
  assert.equal(app.sim.publishes.length,0);
  await app.lib('plan',{bookId,choices:scan.imported.map(id=>({id,v:1}))},400);
  const first=scan.imported.slice(0,20), last=scan.imported[20];
  const plan=await app.plan(first);
  assert.ok(plan.items.every(item=>item.ok));
  await app.lib('deliver',{token:plan.token},409);
  assert.equal(app.sim.publishes.length,0);
  const {results}=await app.deliver(plan.token);
  assert.deepEqual(results,first.map((id,i)=>({id,status:'verified',expId:'new-'+(i+1)})));
  assert.equal((await app.list()).filter(row=>row.saved).length,20);
  assert.equal((await app.list()).find(row=>row.id===last).delivery,null);
  const again=await app.plan([last]);
  assert.equal(app.sim.publishes.length,20);
  assert.deepEqual((await app.deliver(again.token)).results,[{id:last,status:'verified',expId:'new-21'}]);
});

test('cancelling during target verification prevents a claim even after confirmation',{timeout:8000},async t=>{
  const app=await fixture(t);
  await app.connect();
  const id=await app.add('暂停前检查.md');
  const {token}=await app.plan([id]);
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  app.sim.beforeTargets=async()=>{entered.resolve(true);await release.promise;};
  const processing=app.deliver(token);
  try {
    assert.equal(await Promise.race([entered.promise,processing]),true);
    assert.deepEqual(await app.lib('disarm'),{cancelled:true});
  } finally {release.resolve();}
  assert.deepEqual((await processing).results,[{id,status:'blocked'}]);
  assert.equal((await app.list())[0].delivery,null);
  assert.equal(app.sim.publishes.length,0);
  await app.lib('deliver',{token,confirmed:true},409);
});

test('a WorkBuddy conversation editing during target verification invalidates the confirmed batch',{timeout:8000},async t=>{
  const app=await fixture(t);
  await app.connect();
  const id=await app.add('预检途中修订.md');
  await app.prepare(id);
  const {token}=await app.plan([id]);
  const chat=createReviewTools({workspace:app.root,openPage:()=>assert.fail('unexpected page')});
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  app.sim.beforeTargets=async()=>{entered.resolve(true);await release.promise;};
  const processing=app.deliver(token);
  try {
    assert.equal(await Promise.race([entered.promise,processing]),true);
    const {data}=await chat.call('eln_record',{id});
    assert.equal(data.v,2);
    const edit=await chat.call('eln_edit',{id,v:data.v,message:'把标题改成修订为新稿',
      patches:[{op:'update_metadata',title:'修订为新稿'}]});
    assert.equal(edit.data.v,3);
  } finally {chat.close();release.resolve();}
  assert.deepEqual((await processing).results,[{id,status:'blocked'}]);
  assert.equal((await app.list())[0].delivery,null);
  assert.equal(app.sim.publishes.length,0);
});

test('the final inbox check requires the exact stored observation and fails closed on a missing record or database error', async t => {
  const app = await fixture(t);
  const id = await app.add('待确认原件.md');
  const library = openLibrary(app.root);
  try {
    assert.equal(inboxUnchanged(library,id),true);
    assert.equal(inboxUnchanged(library,'missing'),false);
    assert.equal(inboxUnchanged({...library,seen:()=>undefined},id),false);
    assert.equal(inboxUnchanged({...library,seen:()=>'a'.repeat(64)},id),false);
    app.stage('待确认原件.md',paper('已修改的文档'));
    assert.equal(inboxUnchanged(library,id),false);
  } finally { library.close(); }
  assert.equal(inboxUnchanged(library,id),false);
});

for(const change of ['rewrite','rename','case-only rename','delete','hard link','extra photo','partial copy']) {
  test('WorkBuddy detects an inbox ' + change + ' before processing without a second scan', async t => {
    const app = await fixture(t);
    await app.connect();
    const folder = ['extra photo','partial copy'].includes(change) ? '折纸文件夹' : '';
    if(folder) mkdirSync(path.join(app.inbox,folder));
    const name = path.join(folder,'纸片.md');
    const file = path.join(app.inbox,name);
    const id = await app.add(name,paper('纸片甲'));
    const intake=createIntake({workspace:app.root,scanOptions:{quietMs:0,minAgeMs:0}});
    try {
      switch(change) {
        case 'rewrite': app.stage(name,paper('纸片乙')); break;
        case 'rename': renameSync(file,path.join(app.inbox,'更名.md')); break;
        case 'case-only rename': renameSync(file,path.join(app.inbox,'纸片.MD')); break;
        case 'delete': unlinkSync(file); break;
        case 'hard link': linkSync(file,path.join(app.inbox,'纸片副本.md')); break;
        case 'extra photo': app.stage(path.join(folder,'照片.png'),Buffer.from(pixel,'base64')); break;
        case 'partial copy': app.stage(path.join(folder,'照片.png.part'),Buffer.from(pixel,'base64').subarray(0,10)); break;
      }
      await assert.rejects(intake.call('eln_prepare',{id,v:1}),e=>e.status===409);
    } finally {await intake.close();}
    assert.equal(app.sim.publishes.length,0);
    assert.equal(app.sim.aiCalls.length,0);
    const [row]=await app.list();
    assert.deepEqual([row.id,row.delivery,row.head],[id,null,1]);
    if(change==='rewrite' || change==='extra photo') {
      const {scan} = await app.lib('scan');
      assert.equal(scan.added,1);
      assert.equal((await app.list()).find(entry=>entry.id===scan.imported[0]).previous,id);
    }
  });
}

test('a stable single document folder passes the same final check as a loose file', async t => {
  const app = await fixture(t);
  await app.connect();
  mkdirSync(path.join(app.inbox,'单份纸卡'));
  const id = await app.add(path.join('单份纸卡','笔记.md'),paper('纸卡'));
  const db=openLibrary(app.root);
  try {assert.equal(inboxUnchanged(db,id),true);} finally {db.close();}
  assert.deepEqual(await app.prepare(id),{stage:'preview'});
  assert.equal(app.sim.publishes.length,0);
  const plan=await app.plan([id]);
  assert.equal((await app.deliver(plan.token)).results[0].status,'verified');
  assert.equal(app.sim.publishes.length,1);
});

for(const name of ['手动原件.md','改名后再投递.md']) {
  test('a successfully saved manual import cannot re-enter batch delivery from ' + name, async t => {
    const app = await fixture(t);
    const bytes = Buffer.from(paper('手动保存过的纸张'));
    const {status,data:page} = await app.request('import',bytes,'手动原件.md');
    assert.equal(status,200);
    assert.equal(page.library.active.origin,'manual');
    await app.connect();
    const saved = await app.post('publish',await reviewUpdate(app,manual(page)));
    assert.equal(saved.library.active.saved,true);
    assert.deepEqual(app.sim.publishes.map(call=>Boolean(call.previewOnly)),[true,false]);
    app.stage(name,bytes);
    const {scan} = await app.lib('scan');
    assert.equal(scan.added+scan.skipped,1);
    if(scan.added) {
      const [id] = scan.imported;
      const plan = await app.plan([id]);
      await app.lib('prepare',{id,manual:true,confirmed:true,shareText:true,ai},409);
      await app.lib('deliver',{token:plan.token,confirmed:true},409);
      assert.equal(app.sim.publishes.length,2);
      assert.equal(app.sim.aiCalls.length,0);
      assert.equal(plan.items[0].ok,false);
    }
    assert.equal(app.sim.publishes.length,2);
    assert.deepEqual(app.sim.writes,['number-1']);
    assert.equal((await app.list()).filter(row=>row.saved).length,1);
  });
}

test('a concurrent window cannot acknowledge a live attempt or misapply its receipt to a newer version', {timeout:8000}, async t => {
  const app = await fixture(t);
  const id = await app.add('双窗口折纸练习.md');
  await app.connect();
  const plan = await app.plan([id]);
  const other = await app.start();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  app.sim.beforeReceipt = async () => { entered.resolve(true); await release.promise; };
  const publishing = app.deliver(plan.token);
  try {
    assert.equal(await Promise.race([entered.promise,publishing]),true);
    const page = await other.open(id);
    assert.equal(page.library.active.delivery,'sending');
    assert.equal(page.library.active.expId,'new-1');
    await other.connect();
    await other.post('publish',manual(page),409);
    app.sim.numberId = 'new-1';
    const {ack} = await other.post('preview-target',manual(page));
    await other.lib('acknowledge',{token:ack,revision:page.revision,confirmed:true},409);
    const later = await other.lib('save',{revision:page.revision,sourceId:page.sourceId,
      edits:{...edits(page),title:'双窗口第二稿'}});
    assert.equal(later.library.active.head,2);
  } finally { release.resolve(); }
  assert.equal((await publishing).results[0].status,'verified');
  const [current] = await other.list();
  assert.deepEqual([current.sentVersion,current.head,current.saved],[1,2,false]);
  assert.equal((await other.plan([id])).items[0].ok,false);
  assert.equal(app.sim.publishes.filter(call=>!call.previewOnly).length,1);
});

test('a failed manual preparation releases its job for WorkBuddy and a later explicit retry',async t=>{
  const app=await fixture(t);
  const id=await app.add('重试纸卡.md');
  app.sim.beforePrepared=async()=>{throw Error('synthetic service interruption');};
  const failed=await app.request('library/prepare',{id,manual:true,confirmed:true,shareText:true,ai});
  assert.ok(failed.status>=400);
  assert.equal((await app.list())[0].awaiting,true);
  const intake=createIntake({workspace:app.root,scanOptions:{quietMs:0,minAgeMs:0}});
  try {
    assert.deepEqual((await intake.call('eln_collect')).data.items.map(item=>item.id),[id]);
  } finally {await intake.close();}
  app.sim.beforePrepared=undefined;
  assert.deepEqual(await app.prepare(id),{stage:'preview'});
  assert.equal(app.sim.aiCalls.length,2);
  assert.equal(app.sim.publishes.length,0);
  assert.deepEqual((await app.lib('history',{id})).versions.map(item=>item.v),[2,1]);
});

test('WorkBuddy cannot collect the same first pass while a review window is preparing it',{timeout:8000},async t=>{
  const app=await fixture(t),other=await app.start();
  const id=await app.add('排队纸卡.md');
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  app.sim.beforePrepared=async()=>{entered.resolve(true);await release.promise;};
  const processing=app.prepare(id);
  const intake=createIntake({workspace:app.root,scanOptions:{quietMs:0,minAgeMs:0}});
  try {
    assert.equal(await Promise.race([entered.promise,processing]),true);
    assert.deepEqual((await intake.call('eln_collect')).data.items,[]);
    await assert.rejects(intake.call('eln_prepare',{id,v:1}),e=>e.status===409);
    await other.lib('prepare',{id,manual:true,confirmed:true,shareText:true,ai},409);
  } finally {release.resolve();await intake.close();}
  assert.deepEqual(await processing,{stage:'preview'});
  assert.equal(app.sim.aiCalls.length,1);
  assert.equal(app.sim.publishes.length,0);
});

test('a late manual preparation cannot replace a WorkBuddy chat revision made while the model was running',{timeout:8000},async t=>{
  const app=await fixture(t);
  const id=await app.add('对话优先.md');
  const chat=createReviewTools({workspace:app.root,openPage:()=>assert.fail('unexpected page')});
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  app.sim.beforePrepared=async()=>{entered.resolve(true);await release.promise;};
  const pending=app.lib('prepare',{id,manual:true,confirmed:true,shareText:true,ai},409);
  try {
    assert.equal(await Promise.race([entered.promise,pending]),true);
    const {data}=await chat.call('eln_record',{id});
    const edit=await chat.call('eln_edit',{id,v:data.v,message:'将标题改为纸卡复测',
      patches:[{op:'update_metadata',title:'纸卡复测'}]});
    assert.equal(edit.data.v,2);
  } finally {chat.close();release.resolve();}
  await pending;
  const history=await app.lib('history',{id});
  assert.deepEqual(history.versions.map(item=>item.v),[2,1]);
  assert.equal((await app.open(id)).bundle.metadata.title,'纸卡复测');
  assert.equal(app.sim.aiCalls.length,1);
  assert.equal(app.sim.publishes.length,0);
});

test('a superseded browser window cannot submit an attachment, chat draft or old confirmation to a different record',async t=>{
  const app=await fixture(t);
  const a=crypto.randomUUID(), b=crypto.randomUUID();
  await app.workbench(a);app.switchOwner(a);
  const first=await app.add('窗口甲.md'), second=await app.add('窗口乙.md');
  const old=await app.open(first);
  await app.attach();
  await app.connect();
  const shared=await app.workbench(b);
  assert.ok(shared.attachments[0].restored);
  app.switchOwner(b);
  await app.lib('books',{},409);
  const next=await app.open(second);
  app.switchOwner(a);
  await app.attach('串入的附件.txt',412);
  await app.lib('save',{...snapshot(old),chatDraft:'过期修改意见'},412);
  await app.lib('deliver',{confirmed:true},412);
  app.switchOwner(b);
  const after=await app.workbench();
  assert.deepEqual(after,{...next,logSummary:after.logSummary});
  assert.equal(app.sim.publishes.length,0);
});

test('connecting to a notebook does not collect, process or publish a file already in the folder',async t=>{
  const app=await fixture(t);
  app.stage('开启前已到达.md');
  assert.deepEqual(await app.list(),[]);
  await app.connect();
  assert.deepEqual(await app.list(),[]);
  const {scan}=await app.lib('scan');
  const [row]=await app.list();
  assert.deepEqual(scan.imported,[row.id]);
  assert.deepEqual([row.label,row.head,row.delivery],['开启前已到达.md',1,null]);
  assert.deepEqual((await app.lib('scan')).scan.imported,[]);
  await app.lib('prepare',{id:row.id,confirmed:true,ai,shareText:true},409);
  assert.deepEqual([app.sim.aiCalls,app.sim.publishes],[[],[]]);
  assert.deepEqual(await app.prepare(row.id),{stage:'preview'});
  assert.equal(app.sim.aiCalls.length,1);
  assert.equal(app.sim.publishes.length,0);
  assert.equal((await app.list())[0].head,2);
});

test('a WorkBuddy collection survives restart and permits only one explicit preparation', async t => {
  const app = await fixture(t);
  await app.close();
  app.stage('后台已收件.md');
  const intake=createIntake({workspace:app.root,scanOptions:{quietMs:0,minAgeMs:0}});
  try {
    const report=await intake.call('eln_collect');
    assert.equal(report.data.added,1);
    assert.equal(report.data.items.length,1);
  } finally {await intake.close();}
  const next = await app.start();
  const [row] = await next.list();
  assert.deepEqual((await next.lib('scan')).scan.imported,[]);
  const body = {id:row.id,confirmed:true,ai,shareText:true};
  await next.lib('prepare',body,409);
  assert.equal(app.sim.aiCalls.length,0);
  assert.equal((await next.prepare(row.id,{manual:true})).stage,'preview');
  await next.lib('prepare',{...body,manual:true},409);
  await next.close();
  const reopened = await app.start();
  await reopened.lib('prepare',{...body,manual:true},409);
  assert.deepEqual((await reopened.lib('history',{id:row.id})).versions.map(v=>v.v),[2,1]);
  assert.equal(app.sim.aiCalls.length,1);
  assert.deepEqual([app.sim.sessions,app.sim.targets,app.sim.publishes],[[],[],[]]);
});

test('disarming a live batch finishes the current readback and prevents any further writes', {timeout:8000}, async t => {
  const app = await fixture(t);
  const a = await app.add('首份折纸.md'), b = await app.add('第二份折纸.md'), c = await app.add('末份折纸.md');
  await app.connect();
  const plan = await app.plan([a,b,c]);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  app.sim.beforeReceipt = async () => { entered.resolve(true); await release.promise; };
  const pending = app.deliver(plan.token);
  let targetCalls,loginCalls;
  try {
    assert.equal(await Promise.race([entered.promise,pending]),true);
    assert.equal(app.sim.publishes[0].verify,true);
    assert.deepEqual(await app.lib('disarm'),{cancelled:true});
    targetCalls = app.sim.targets.length;
    loginCalls = app.sim.logins.length;
  } finally { release.resolve(); }
  const {results} = await pending;
  assert.deepEqual(results,[{id:a,status:'verified',expId:'new-1'},{id:b,status:'blocked'}]);
  const rows = new Map((await app.list()).map(row=>[row.id,row]));
  assert.deepEqual([rows.get(a).saved,rows.get(b).delivery,rows.get(c).delivery],[true,null,null]);
  assert.equal(app.sim.publishes.length,1);
  assert.deepEqual([app.sim.targets.length,app.sim.logins.length],[targetCalls,loginCalls]);
});

test('a fork rotates the workbench source and restored attachments and clears tested credentials and target selection', async t => {
  const app = await fixture(t);
  const original = await app.open(await app.add('分支前的纸卡.md'));
  const attachment = await app.attach();
  const page = await app.workbench();
  assert.equal(page.sourceId,original.sourceId);
  await app.connect();
  assert.equal((await app.post('publish',manual(page,'new',''))).selectTarget,true);
  const copy = await app.lib('fork',snapshot(page));
  assert.ok(copy.sourceId);
  assert.notEqual(copy.sourceId,page.sourceId);
  assert.notEqual(copy.library.active.id,page.library.active.id);
  assert.equal(copy.library.active.origin,'copy');
  assert.equal(copy.library.active.head,1);
  assert.deepEqual(copy.bundle,page.bundle);
  assert.equal(copy.attachments.length,1);
  assert.notEqual(copy.attachments[0].id,attachment.id);
  assert.equal(copy.attachments[0].name,attachment.name);
  assert.equal(copy.attachments[0].restored,true);
  assert.deepEqual((await app.workbench()).attachments,copy.attachments);
  await app.lib('books',{},409);
  await app.post('publish',manual(copy,'new',bookId),400);
  await app.post('publish',manual(copy),401);
  await app.lib('save',{...snapshot(copy),sourceId:page.sourceId},409);
  assert.equal(app.sim.publishes.length,0);
});

test('an attachment restored after restart does not increment history when saving identical form data', async t => {
  const app = await fixture(t);
  const id = await app.add('重开附件.md');
  await app.open(id);
  const attachment = await app.attach();
  const before = await app.lib('history',{id});
  await app.close();
  const next = await app.start();
  const page = await next.open(id);
  assert.equal(page.attachments.length,1);
  assert.notEqual(page.attachments[0].id,attachment.id);
  assert.equal(page.attachments[0].name,attachment.name);
  assert.equal(page.attachments[0].restored,true);
  const saved = await next.lib('save',snapshot(page));
  assert.equal(saved.library.active.head,page.library.active.head);
  assert.deepEqual(await next.lib('history',{id}),before);
  assert.deepEqual((await next.workbench()).attachments,page.attachments);
});

for(const change of ['attachment add','attachment removal','block edit']) {
  test('a stale window keeps its live draft and history intact after rejected ' + change, async t => {
    const app = await fixture(t);
    const id = await app.add('冲突中的纸卡.md');
    await app.open(id);
    const attachment = await app.attach();
    const other = await app.start();
    const current = await other.open(id);
    const edit = snapshot(current);
    edit.edits.title = '另一窗口的新标题';
    await other.lib('save',edit);
    const history = await other.lib('history',{id});
    const before = await app.workbench();
    await app.lib('save',snapshot(before),409);
    if(change==='attachment add') await app.attach('冲突中添加的图片说明.txt',409);
    if(change==='attachment removal') await app.post('attachment/remove',{id:attachment.id},409);
    if(change==='block edit') {
      const block = before.blocks.resultsBlocks.find(item=>item.kind==='paragraph');
      assert.ok(block?.id);
      await app.post('blocks/edit',{revision:before.revision,blockId:block.id,text:'未保存的纸卡变化'},409);
    }
    const after = await app.workbench();
    assert.deepEqual(after.attachments,before.attachments);
    assert.equal(after.revision,before.revision);
    assert.equal(after.sourceId,before.sourceId);
    assert.equal(after.canUndo,before.canUndo);
    assert.deepEqual(after.bundle,before.bundle);
    assert.deepEqual(after.blocks,before.blocks);
    assert.equal(after.library.active.head,before.library.active.head);
    assert.equal(after.library.active.v,before.library.active.v);
    assert.deepEqual(await other.lib('history',{id}),history);
    // The surviving attachment must still be readable, not just in the map.
    const fork = await app.lib('fork',snapshot(after));
    assert.deepEqual(fork.attachments.map(a=>[a.name,a.restored]),[[attachment.name,true]]);
    assert.deepEqual(await other.lib('history',{id}),history);
    assert.equal(app.sim.publishes.length,0);
  });
}

const receiptPreview = page => ({...manual(page),target:{type:'receipt'}});

// Allocate a known page, then simulate losing the definitive save receipt.
// This uses the same localhost API and isolated store as an ordinary review.
async function incompleteReceipt(app, name='纸卡回执.md') {
  const id = await app.add(name);
  const page = await app.open(id);
  await app.connect();
  await app.post('publish',manual(page,'new',''));
  app.sim.outcomes.push({verified:true,saved:null,receiptConfirmed:false});
  const reply = await app.post('publish',manual(page,'new',bookId));
  assert.equal(reply.uncertain,true);
  const sent = await app.workbench();
  const {expId,sentVersion,delivery} = sent.library.active;
  assert.ok(expId && sentVersion);
  assert.equal(delivery,'uncertain');
  return {id,sent,expId,sentVersion};
}

test('receipt preview takes only the journalled page, never a caller-supplied destination or write',async t=>{
  const app = await fixture(t);
  const untouched = await app.open(await app.add('尚未保存的纸卡.md'));
  await app.connect();
  await app.post('preview-target',receiptPreview(untouched),409);
  assert.equal(app.sim.publishes.length,0);

  const {sent,expId} = await incompleteReceipt(app);
  const check = receiptPreview(sent);
  await app.post('publish',check,409);
  await app.post('auth/test',check,409);
  await app.post('preview-target',{...check,revision:sent.revision-1},409);
  for(const extra of [{value:expId},{value:'foreign-page'},{expId:'foreign-page'},
      {bookId:'book-2'},{lastBook:{bookId,name:'虚构折纸本'}}]) {
    await app.post('preview-target',{...check,target:{type:'receipt',...extra}},409);
  }
  assert.equal(app.sim.publishes.length,1);
  const result = await app.post('preview-target',check);
  assert.equal(result.report.expId,expId);
  assert.equal(result.report.saved,false);
  assert.ok(result.ack);
  assert.equal(app.sim.publishes.length,2);
  await app.post('publish',manual(sent),409);
  assert.equal(app.sim.publishes.length,2);
  assert.equal((await app.workbench()).library.active.delivery,'uncertain');
});

test('receipt preview after restart compares the submitted text and version, without newer edits or attachments',async t=>{
  const app = await fixture(t);
  const {id,sent,sentVersion,expId} = await incompleteReceipt(app);
  const original = app.sim.publishes[0];
  const block = sent.blocks.resultsBlocks.find(row=>row.kind==='paragraph');
  assert.ok(block?.id);
  await app.post('blocks/edit',{revision:sent.revision,blockId:block.id,text:'第二天纸卡边缘卷起。'});
  const later = snapshot(await app.workbench());
  later.edits.title = '第二天的纸卡';
  later.edits.keywords = '蓝纸';
  await app.lib('save',later);
  await app.attach('第二天的说明.txt');
  await app.close();

  const next = await app.start();
  const page = await next.open(id);
  assert.ok(page.library.active.head>sentVersion);
  assert.equal(page.bundle.metadata.title,later.edits.title);
  assert.equal(page.attachments.length,1);
  const history = await next.lib('history',{id});
  const check = {...receiptPreview(page),title:'无关的输入框文字',keywords:'不可选取',
    attachSource:true,attachDocx:true,attachmentIds:[page.attachments[0].id]};
  await next.post('preview-target',check,401);
  await next.connect();
  const reply = await next.post('preview-target',check);
  assert.equal(reply.previewOnly,true);
  assert.equal(reply.submission,sentVersion);
  assert.equal(reply.report.expId,expId);
  assert.ok(reply.ack);
  const probe = app.sim.publishes.at(-1);
  assert.equal(probe.previewOnly,true);
  assert.equal(probe.expId,expId);
  assert.equal(probe.createNewPage,undefined);
  assert.equal(probe.onTargetResolved,undefined);
  assert.equal(probe.attachDocx,false);
  assert.equal(probe.attachSource,false);
  assert.equal(probe.originalSourcePath,undefined);
  assert.equal(probe.originalDocxPath,undefined);
  assert.deepEqual(probe.extraAttachmentPaths,[]);
  assert.deepEqual([probe.title,probe.keywords],[original.title,original.keywords]);
  assert.deepEqual(JSON.parse(JSON.stringify(probe.bundle)),JSON.parse(JSON.stringify(original.bundle)));
  assert.deepEqual(await next.lib('history',{id}),history);
  assert.deepEqual((await next.workbench()).bundle,page.bundle);
  assert.equal((await next.list())[0].delivery,'uncertain');

  const approval = {revision:page.revision,token:reply.ack,confirmed:true};
  await next.lib('acknowledge',{...approval,confirmed:false},409);
  await next.lib('acknowledge',{...approval,token:crypto.randomUUID()},409);
  await next.lib('acknowledge',{...approval,revision:page.revision-1},409);
  const reviewed = (await next.lib('acknowledge',approval)).library.active;
  assert.deepEqual([reviewed.delivery,reviewed.saved,reviewed.sentVersion,reviewed.head,reviewed.expId],
    ['reviewed',false,sentVersion,page.library.active.head,expId]);
  await next.lib('acknowledge',approval,409);
  await next.post('preview-target',check,409);
  await next.post('publish',manual(page,'new',''));
  await next.post('publish',manual(page,'new',bookId),409);
  assert.equal(app.sim.publishes.filter(call=>!call.previewOnly).length,1);

  app.sim.numberId = 'other-paper-card';
  await next.post('publish',await reviewUpdate(next,manual(page)),409);
  assert.deepEqual(app.sim.writes,[expId]);
  const [blocked] = await next.list();
  assert.deepEqual([blocked.delivery,blocked.expId,blocked.sentVersion],['reviewed',expId,sentVersion]);
  app.sim.numberId = expId;
  const saved = (await next.post('publish',await reviewUpdate(next,manual(page)))).library.active;
  assert.ok(saved.head>=page.library.active.head);
  assert.deepEqual([saved.delivery,saved.expId,saved.sentVersion,saved.saved],
    ['verified',expId,saved.head,true]);
  assert.equal(app.sim.publishes.at(-1).title,later.edits.title);
});

test('receipt approval is bound to the last comparison, account, active window and open record',async t=>{
  const app = await fixture(t);
  const a = crypto.randomUUID(), b = crypto.randomUUID();
  await app.workbench(a);
  app.switchOwner(a);
  const {sent,id} = await incompleteReceipt(app);
  const read = async page=>{
    const {ack} = await app.post('preview-target',receiptPreview(page));
    assert.ok(ack);
    return {token:ack,confirmed:true,revision:page.revision};
  };
  const first = await read(sent);
  const second = await read(sent);
  assert.notEqual(first.token,second.token);
  await app.lib('acknowledge',first,409);
  await app.post('auth/test',{credentials:{...account,account:'different-fictional-account'}});
  await app.lib('acknowledge',second,409);

  await app.connect();
  const beforeSwitch = await read(sent);
  const shared = await app.workbench(b);
  assert.equal(shared.library.active.id,id);
  await app.lib('acknowledge',beforeSwitch,412);
  app.switchOwner(b);
  await app.lib('acknowledge',beforeSwitch,409);
  await app.post('preview-target',receiptPreview(shared),401);
  await app.connect();
  const beforeClear = await read(shared);
  await app.post('credentials/clear');
  await app.lib('acknowledge',beforeClear,409);
  await app.post('credentials/save',account);
  await app.connect();
  const beforeOpen = await read(shared);
  const other = await app.open(await app.add('另一张待核对的纸卡.md'));
  await app.lib('acknowledge',{...beforeOpen,revision:other.revision},409);
  const reopened = await app.open(id);
  await app.connect();
  await app.lib('acknowledge',{...beforeOpen,revision:reopened.revision},409);
  await app.post('publish',manual(reopened),409);
  assert.equal(reopened.library.active.delivery,'uncertain');
  assert.equal(app.sim.publishes.filter(call=>!call.previewOnly).length,1);
});

test('receipt approval loses authority when a second review window saves a newer local draft',async t=>{
  const app = await fixture(t);
  const {sent,id,sentVersion,expId} = await incompleteReceipt(app);
  const {ack} = await app.post('preview-target',receiptPreview(sent));
  assert.ok(ack);
  const editor = await app.start();
  const later = snapshot(await editor.open(id));
  later.edits.title = '改过的纸卡说明';
  const saved = await editor.lib('save',later);
  assert.ok(saved.library.active.head>sentVersion);
  await app.lib('acknowledge',{token:ack,revision:sent.revision,confirmed:true},409);
  await app.post('publish',manual(sent),409);
  const [locked] = await editor.list();
  assert.deepEqual([locked.delivery,locked.expId,locked.sentVersion,locked.saved],
    ['uncertain',expId,sentVersion,false]);
  assert.equal(app.sim.publishes.filter(call=>!call.previewOnly).length,1);
});

test('receipt comparison survives pre-read MFA without turning the pending operation into a write',async t=>{
  const app = await fixture(t);
  const {sent,expId,sentVersion} = await incompleteReceipt(app);
  app.sim.mfa = true;
  const challenge = await app.post('preview-target',{...receiptPreview(sent),useTestedSession:false});
  assert.equal(challenge.mfaRequired,true);
  assert.equal(challenge.ack,undefined);
  assert.equal(app.sim.publishes.length,1);
  const read = await app.post('mfa',{code:'5612'});
  assert.deepEqual([read.previewOnly,read.report.expId,read.report.saved,read.submission],
    [true,expId,false,sentVersion]);
  assert.ok(read.ack);
  await app.post('mfa',{code:'5612'},400);
  assert.deepEqual(app.sim.publishes.map(call=>Boolean(call.previewOnly)),[false,true]);
  assert.equal((await app.list())[0].delivery,'uncertain');
});

test('receipt with an apparently verified but unrelated readback keeps the allocated page and prevents resending',async t=>{
  const app = await fixture(t);
  const id = await app.add('错页回执纸卡.md');
  const page = await app.open(id);
  await app.connect();
  await app.post('publish',manual(page,'new',''));
  app.sim.outcomes.push({...receipt,expId:'not-the-allocated-page',readbackRecovered:true});
  await app.post('publish',manual(page,'new',bookId),409);
  const [blocked] = await app.list();
  assert.deepEqual([blocked.delivery,blocked.saved,blocked.expId],['uncertain',false,'new-1']);
  const current = await app.workbench();
  await app.post('publish',manual(current),409);
  await app.post('publish',manual(current,'new',''));
  await app.post('publish',manual(current,'new',bookId),409);
  const read = await app.post('preview-target',receiptPreview(current));
  assert.equal(read.report.expId,'new-1');
  assert.equal(read.submission,blocked.sentVersion);
  assert.equal((await app.list())[0].delivery,'uncertain');
  assert.equal(app.sim.publishes.filter(call=>!call.previewOnly).length,1);
});

test('receipt approval cannot be issued from a stale window after another editor has already changed the draft',async t=>{
  const app = await fixture(t);
  const {sent,id} = await incompleteReceipt(app);
  const editor = await app.start();
  const latest = snapshot(await editor.open(id));
  latest.edits.title = '改过的纸张颜色';
  await editor.lib('save',latest);
  const probe = await app.post('preview-target',receiptPreview(sent),409);
  assert.equal(probe.ack,undefined);
  assert.equal(app.sim.publishes.length,1);
  assert.equal((await editor.list())[0].delivery,'uncertain');
  await app.post('publish',manual(sent),409);
  assert.equal(app.sim.publishes.filter(call=>!call.previewOnly).length,1);
});

// The ordinary fixture always mirrors the requested ID immediately on reads.
// Supply only the readback implementation in a second isolated review window.
async function withReceiptReader(app,id,publish,exercise) {
  const reader = await startGuiServer({
    workbuddy:true,libraryRoot:app.root,workRoot:app.root,localAppData:null,
    store:{has:async()=>true,load:async()=>account},
    sessionFactory:()=>({login:async()=>({authenticated:true})}),
    targets:async()=>assert.fail('receipt lookup must not search other targets'),
    publish,
  });
  try {
    const headers = await enter(reader);
    async function post(route,body,status=200) {
      const res = await fetch(reader.origin+'/api/'+route,{method:'POST',redirect:'error',
        headers:{...headers,'content-type':'application/json'},body:JSON.stringify(body)});
      const data = await res.json();
      assert.equal(res.status,status,route);
      assert.doesNotMatch(JSON.stringify(data),/fictional-(?:password|key|verification-state|private-error)/);
      return data;
    }
    await exercise(post,await post('library/open',{id}));
  } finally { await reader.close(); }
}

test('receipt preview rejects a contradictory readback and revokes prior approval before any retry',async t=>{
  const app = await fixture(t);
  const {id,expId,sentVersion} = await incompleteReceipt(app);
  let report;
  const calls = [];
  const publish = async options=>{calls.push(options);return report;};
  await withReceiptReader(app,id,publish,async (post,page)=>{
    const check = receiptPreview(page);
    for(const conflict of [{expId:'wrong-paper-card'},{saved:true},{previewOnly:false}]) {
      report = {expId,previewOnly:true,saved:false};
      const comparison = await post('preview-target',{...check,useTestedSession:false});
      assert.ok(comparison.ack);
      assert.equal(comparison.submission,sentVersion);
      report = {...report,...conflict};
      const rejected = await post('preview-target',check,409);
      assert.equal(rejected.ack,undefined);
      await post('library/acknowledge',{token:comparison.ack,revision:page.revision,confirmed:true},409);
      const [blocked] = await app.list();
      assert.deepEqual([blocked.delivery,blocked.expId,blocked.sentVersion],['uncertain',expId,sentVersion]);
      await post('publish',manual(page),409);
    }
    assert.equal(calls.length,6);
    assert.ok(calls.every(call=>call.previewOnly===true && call.expId===expId));
    assert.equal(app.sim.publishes.length,1);
  });
});

test('receipt readback cannot authorize an approval when another window edits the record during comparison',{timeout:8000},async t=>{
  const app = await fixture(t);
  const {sent,id,expId,sentVersion} = await incompleteReceipt(app);
  const calls = [];
  let edited;
  // Interleave the edit after the server has resolved the page and pinned
  // the old text, but before the same page returns a perfectly good report.
  async function publish(options) {
    calls.push(options);
    const next = snapshot(sent);
    next.edits.title = '回读期间补充的纸卡颜色';
    edited = (await app.lib('save',next)).library.active;
    return {previewOnly:true,saved:false,expId};
  }
  await withReceiptReader(app,id,publish,async (post,page)=>{
    const probe = await post('preview-target',{...receiptPreview(page),useTestedSession:false},409);
    assert.equal(probe.ack,undefined);
    assert.equal(calls.length,1);
    assert.deepEqual([calls[0].previewOnly,calls[0].expId,calls[0].title],
      [true,expId,sent.bundle.metadata.title]);
    assert.ok(edited.head>sentVersion);
    const [blocked] = await app.list();
    assert.deepEqual([blocked.delivery,blocked.expId,blocked.sentVersion,blocked.head],
      ['uncertain',expId,sentVersion,edited.head]);
    const current = await app.workbench();
    await app.post('publish',manual(current),409);
    assert.equal(app.sim.publishes.length,1);
    const fresh = await app.post('preview-target',receiptPreview(current));
    assert.equal(fresh.submission,sentVersion);
    assert.ok(fresh.ack);
    assert.equal((await app.list())[0].delivery,'uncertain');
  });
});

test('receipt approval checks the expected local head inside the journal transaction',async t=>{
  const app = await fixture(t);
  const {sent,id,expId,sentVersion} = await incompleteReceipt(app);
  const journal = openLibrary(app.root);
  try {
    const expected = journal.record(id).head;
    const later = snapshot(sent);
    later.edits.title = '核对签收前更新的纸卡';
    const latest = (await app.lib('save',later)).library.active.head;
    assert.ok(latest>expected);
    // The second connection must check the local head again even though the
    // sent version and the remote page are still exactly the ones inspected.
    assert.throws(()=>journal.acknowledge(id,sentVersion,expId,expected),{status:409});
    assert.throws(()=>journal.acknowledge(id,sentVersion,'other-paper-card',latest),{status:409});
    assert.throws(()=>journal.acknowledge(id,latest,expId,latest),{status:409});
    for(const mode of ['create','update','batch']) assert.equal(journal.claim(id,latest,mode),null);
    const locked = journal.record(id);
    assert.deepEqual([locked.head,locked.delivery,locked.sentVersion,locked.expId],
      [latest,'uncertain',sentVersion,expId]);
    const current = await app.workbench();
    const {ack} = await app.post('preview-target',receiptPreview(current));
    assert.ok(ack);
    await app.lib('acknowledge',{revision:current.revision,token:ack,confirmed:true});
    assert.equal(journal.record(id).delivery,'reviewed');
    assert.equal(app.sim.publishes.filter(call=>!call.previewOnly).length,1);
  } finally { journal.close(); }
});

for(const type of ['number','draft']) {
  test('receipt '+type+' comparison keeps the submitted edition and only issues approval for the journalled ID',async t=>{
    const app = await fixture(t);
    const {sent,sentVersion,expId} = await incompleteReceipt(app);
    const edit = snapshot(sent);
    edit.edits.title = '后来修订的纸卡';
    await app.lib('save',edit);
    const file = await app.attach('下一稿才附上的说明.txt');
    const page = await app.workbench();
    app.sim.drafts = [expId,'namesake'].map(id=>({expId:id,title:sent.name,status:'草稿'}));
    const compare = async id=>{
      if(type==='draft') await app.post('preview-target',manual(page,type,''));
      app.sim.numberId = id;
      const body = {...manual(page,type,type==='draft'?id:'CARD-001'),title:'错误的比较对象',
        attachmentIds:[file.id],attachSource:true,attachDocx:true,keepTargetMetadata:true};
      const result = await app.post('preview-target',body);
      const probe = app.sim.publishes.at(-1);
      assert.deepEqual([probe.previewOnly,probe.title,probe.keepTargetMetadata],[true,sent.bundle.metadata.title,false]);
      assert.deepEqual([probe.attachSource,probe.attachDocx,probe.originalSourcePath,probe.originalDocxPath],
        [false,false,undefined,undefined]);
      assert.deepEqual(probe.extraAttachmentPaths,[]);
      assert.equal(result.submission,sentVersion);
      assert.equal(result.report.expId,id);
      assert.equal(result.manualTarget,undefined);
      return result;
    };
    const first = await compare(expId);
    assert.ok(first.ack);
    const wrong = await compare('namesake');
    assert.equal(wrong.pageMismatch,true);
    assert.equal(wrong.ack,undefined);
    const approve = token=>({confirmed:true,revision:page.revision,token});
    await app.lib('acknowledge',approve(first.ack),409);
    assert.equal((await app.list())[0].delivery,'uncertain');
    const correct = await compare(expId);
    assert.ok(correct.ack);
    assert.equal(correct.pageMismatch,undefined);
    const {library} = await app.lib('acknowledge',approve(correct.ack));
    assert.deepEqual([library.active.delivery,library.active.expId,library.active.sentVersion,library.active.saved],
      ['reviewed',expId,sentVersion,false]);
    assert.equal((await app.workbench()).bundle.metadata.title,edit.edits.title);
    assert.equal(app.sim.publishes.filter(call=>!call.previewOnly).length,1);
  });
}

test('receipt without an allocated page needs explicit confirmation of the exact manually selected page',async t=>{
  const app = await fixture(t);
  const id = await app.add('没有页号的纸卡.md');
  const initial = await app.open(id);
  const version = initial.library.active.head;
  const journal = openLibrary(app.root);
  try {
    const attempt = journal.claim(id,version,'create');
    assert.ok(attempt);
    journal.outcome(attempt,'uncertain');
  } finally { journal.close(); }
  const edit = snapshot(initial);
  edit.edits.title = '第二稿的纸卡标题';
  await app.lib('save',edit);
  const page = await app.workbench();
  await app.connect();
  await app.post('preview-target',receiptPreview(page),409);
  await app.post('preview-target',manual(page,'number',''),400);
  await app.post('publish',manual(page),409);
  assert.equal(app.sim.publishes.length,0);
  const first = await app.post('preview-target',manual(page));
  assert.equal(first.manualTarget,true);
  assert.ok(first.ack);
  await app.post('preview-target',manual(page,'draft',''));
  const chosen = await app.post('preview-target',manual(page,'draft','draft-1'));
  assert.equal(chosen.manualTarget,true);
  assert.equal(chosen.report.expId,'draft-1');
  assert.equal(chosen.submission,version);
  assert.equal(app.sim.publishes.at(-1).title,initial.bundle.metadata.title);
  assert.ok(chosen.ack);
  const approval = {token:chosen.ack,revision:page.revision,confirmed:true};
  await app.lib('acknowledge',approval,409);
  await app.lib('acknowledge',{...approval,token:first.ack,confirmedTarget:first.report.expId},409);
  await app.lib('acknowledge',{...approval,confirmedTarget:first.report.expId},409);
  assert.equal((await app.list())[0].delivery,'uncertain');
  const confirmed = {...approval,confirmedTarget:chosen.report.expId};
  const {library} = await app.lib('acknowledge',confirmed);
  assert.deepEqual([library.active.delivery,library.active.expId,library.active.saved],['reviewed','draft-1',false]);
  await app.lib('acknowledge',confirmed,409);
  assert.ok(app.sim.publishes.every(call=>call.previewOnly));
  await app.post('publish',await reviewUpdate(app,manual(page)),409);
  assert.deepEqual(app.sim.writes,[]);
  assert.equal((await app.list())[0].expId,'draft-1');
});

for(const change of ['renamed','same name with different ID','removed','duplicate ID','unchanged']) {
  test('MFA rechecks the remembered notebook when it is '+change,async t=>{
    const app = await fixture(t);
    const first = await app.open(await app.add('记住色卡本.md'));
    await app.connect();
    await app.post('publish',manual(first,'new',''));
    const {reviewBook} = await app.post('publish',manual(first,'new',bookId));
    assert.equal(reviewBook.id,bookId);
    const id = await app.add('另一份色卡练习.md');
    const next = await app.lib('open',{id,continueReview:true});
    assert.equal(next.sessionActive,true);
    const create = {...manual(next),target:{type:'new',value:'',lastBook:reviewBook}};
    const before = app.sim.targets.length;
    app.sim.outcomes.push('challenge');
    assert.equal((await app.post('publish',create)).mfaRequired,true);
    assert.equal(app.sim.targets.length,before+1);
    assert.equal(app.sim.publishes.length,2);
    const original = app.sim.books[0];
    if(change==='renamed') original.name='改名的色卡本';
    if(change==='same name with different ID') app.sim.books=[{...original,bookId:'other-book'}];
    if(change==='removed') app.sim.books=[];
    if(change==='duplicate ID') app.sim.books.push({...original,name:'另一个同号本'});
    const result = await app.post('mfa',{code:'5612'});
    assert.equal(app.sim.targets.length,before+2);
    assert.equal(app.sim.targets.at(-1).authSession,app.sim.publishes[1].authSession);
    const row = (await app.list()).find(item=>item.id===id);
    if(change==='unchanged') {
      assert.equal(result.published,true);
      assert.equal(row.delivery,'verified');
      assert.equal(app.sim.publishes.length,3);
      assert.equal(app.sim.publishes.at(-1).bookId,reviewBook.id);
    } else {
      assert.deepEqual([result.selectTarget,result.reselect,result.published],[true,true,undefined]);
      assert.equal(app.sim.publishes.length,2);
      assert.equal(row.delivery,null);
      assert.equal(row.expId,null);
    }
    await app.post('mfa',{code:'5612'},400);
  });
}

for(const type of ['new','draft']) {
  test('MFA rejects a changed '+type+' selection and does not take a replacement target from the request',async t=>{
    const app = await fixture(t);
    const page = await app.open(await app.add('验证期间改变目标的纸片.md'));
    await app.connect();
    const choose = manual(page,type,'');
    const selected = manual(page,type,type==='new'?bookId:'draft-1');
    await app.post('publish',choose);
    await app.post('publish',{...selected,credentials:{...account,account:'other-fictional-account'}},409);
    assert.equal(app.sim.publishes.length,0);
    await app.post('publish',choose);
    const confirmed=type==='draft'?await reviewUpdate(app,selected):selected;
    app.sim.outcomes.push('challenge');
    assert.equal((await app.post('publish',confirmed)).mfaRequired,true);
    if(type==='new') app.sim.books[0].name='验证中改名的色卡本';
    else app.sim.drafts[0].status='已锁定';
    const before = app.sim.targets.length;
    const result = await app.post('mfa',{code:'5612',target:{type:'new',value:'book-2'}});
    assert.equal(result.reselect,true);
    assert.equal(result.selectTarget,true);
    if(type==='draft') assert.deepEqual(result.drafts,[]);
    assert.equal(app.sim.targets.length,before+1);
    assert.equal(app.sim.publishes.length,type==='draft'?2:1);
    assert.deepEqual(app.sim.writes,[]);
    assert.equal((await app.list())[0].delivery,null);
  });
}

test('MFA cannot redirect a page number that resolved before the login challenge',async t=>{
  const app = await fixture(t);
  const id = await app.add('验证期间编号指向了新页.md');
  const seen = [];
  const publish = async options=>{
    const expId = seen.length>=2?'unrelated-card':'paper-card';
    seen.push([expId,Boolean(options.previewOnly)]);
    try {
      await options.onTargetResolved?.({expId});
      await options.onReviewTarget?.({expId,fingerprint:'a'.repeat(64),title:'纸卡'});
    }catch(error) { await options.onNoWrite?.(); throw error; }
    if(options.previewOnly)return {previewOnly:true,saved:false,expId};
    assert.equal(seen.length,2,'MFA must not resume a write');
    return challenge;
  };
  await withReceiptReader(app,id,publish,async (post,page)=>{
    const body=manual(page);
    const preview=await post('preview-target',{...body,useTestedSession:false});
    const result = await post('publish',confirmedUpdate(body,preview));
    assert.equal(result.mfaRequired,true);
    await post('mfa',{code:'5612'},409);
    assert.deepEqual(seen,[['paper-card',true],['paper-card',false],['unrelated-card',true]]);
    const [record] = await app.list();
    assert.deepEqual([record.delivery,record.expId,record.saved],[null,null,false]);
  });
});

// Review choices are local metadata. The only remote-shaped component below is
// the fixture's in-memory publisher; even the account lives in this test.
async function attachmentDraft(t) {
  const app=await fixture(t);
  const previous=await app.open(await app.add('记住色纸本.md'));
  await app.connect();
  await app.post('publish',manual(previous,'new',''));
  const {reviewBook:lastBook}=await app.post('publish',manual(previous,'new',bookId));
  assert.deepEqual(lastBook,{id:bookId,name:app.sim.books[0].name});
  const id=await app.add('待审色纸.md');
  await app.prepare(id);
  const page=await app.lib('open',{id,continueReview:true});
  assert.equal(page.sessionActive,true);
  const selected=await app.attach('折线.txt');
  const other=await app.attach('色卡.txt');
  const pick=await chooseFiles(app,page,lastBook,{rev:null,attachSource:true,attachmentIds:[selected.id]});
  assert.ok(pick.available&&pick.rev);
  return {app,id,page,lastBook,pick,selected,other};
}
function chooseFiles(app,page,lastBook,choice,status) {
  return app.lib('attachment-choice',{sourceId:page.sourceId,revision:page.revision,lastBook,choice},status);
}
const saveFiles=(page,lastBook,pick)=>({...manual(page),target:{type:'new',value:'',lastBook},
  attachmentIds:pick.attachmentIds,attachSource:pick.attachSource,attachmentRev:pick.rev});

test('attachment choices survive edits, restart and new handles, then send only the files visible as checked',async t=>{
  const {app,id,page,lastBook,pick,selected,other}=await attachmentDraft(t);
  const before=await app.lib('history',{id});
  assert.deepEqual(await chooseFiles(app,page,lastBook),pick);
  assert.deepEqual(await app.lib('history',{id}),before);
  assert.doesNotMatch(JSON.stringify(pick),/fictional|\.txt|\.md|[a-f0-9]{64}|[a-z]:\\/i);
  const change=snapshot(page);
  change.edits.title='复核后的折线';
  await app.lib('save',change);
  await chooseFiles(app,page,lastBook,undefined,409);
  await app.close();
  const next=await app.start();
  const opened=await next.open(id);
  assert.equal(opened.bundle.metadata.title,change.edits.title);
  const [first,second]=opened.attachments;
  assert.notEqual(first.id,selected.id);
  assert.notEqual(second.id,other.id);
  const restored=await chooseFiles(next,opened,lastBook);
  assert.deepEqual(restored,{...pick,attachmentIds:[first.id]});
  assert.equal(app.sim.logins.length,1);
  assert.equal(app.sim.publishes.length,1);
  await next.post('publish',{...saveFiles(opened,lastBook,pick),useTestedSession:false},400);
  const result=await next.post('publish',{...saveFiles(opened,lastBook,restored),useTestedSession:false});
  assert.ok(result.published&&result.library.active.saved);
  assert.equal(app.sim.publishes.length,2);
  const call=app.sim.publishes.at(-1);
  assert.deepEqual([call.bookId,call.title,call.attachSource],[bookId,change.edits.title,true]);
  assert.equal(call.extraAttachmentPaths.length,1);
  const {readFileSync}=await import('node:fs');
  assert.equal(readFileSync(call.originalSourcePath,'utf8'),paper('待审色纸.md'));
  assert.equal(readFileSync(call.extraAttachmentPaths[0],'utf8'),'虚构附件 '+selected.name);
  await chooseFiles(next,opened,lastBook,undefined,409);
});

test('attachment choices allow a user to add and remove files after listing a first destination',async t=>{
  const app=await fixture(t);
  const page=await app.open(await app.add('初次选本.md'));
  const hint={id:bookId,name:app.sim.books[0].name};
  assert.deepEqual(await chooseFiles(app,page,hint),{available:false});
  await chooseFiles(app,page,hint,{rev:null,attachSource:true,attachmentIds:[]},409);
  await app.connect();
  assert.ok((await app.post('publish',manual(page,'new',''))).selectTarget);
  const keep=await app.attach('保留.txt');
  const remove=await app.attach('移除.txt');
  await app.post('attachment/remove',{id:remove.id});
  const result=await app.post('publish',{...manual(page,'new',bookId),attachmentIds:[keep.id]});
  assert.equal(result.published,true);
  assert.equal(app.sim.logins.length,1);
  assert.equal(app.sim.publishes.length,1);
  assert.deepEqual(app.sim.publishes[0].extraAttachmentPaths.map(p=>path.basename(p)),[keep.name]);
});

test('attachment choices reject forged revisions, wrong files, wrong target and stale source versions',async t=>{
  const {app,id,page,lastBook,pick,other}=await attachmentDraft(t);
  const raw=saveFiles(page,lastBook,pick);
  const before=await app.lib('history',{id});
  for(const attachmentRev of [null,crypto.randomUUID(),false,'unknown']){
    await app.post('publish',{...raw,attachmentRev},409);
    await chooseFiles(app,page,lastBook,{...pick,rev:attachmentRev},409);
  }
  for(const change of [{attachmentIds:[other.id]},{attachmentIds:[]},{attachSource:false}])
    await app.post('publish',{...raw,...change},409);
  for(const target of [{...lastBook,id:'book-2'},{...lastBook,name:'改过名字的本'}]) {
    assert.deepEqual(await chooseFiles(app,page,target),{available:false});
    await chooseFiles(app,page,target,pick,409);
  }
  await app.post('publish',manual(page,'new',''));
  await app.post('publish',{...raw,target:{type:'new',value:'book-2'}},409);
  assert.deepEqual(await app.lib('history',{id}),before);
  const second=await app.start();
  const current=await second.open(id);
  await second.lib('save',{...snapshot(current),notes:'修改后重读选择'});
  await chooseFiles(app,page,lastBook,undefined,409);
  await chooseFiles(app,page,lastBook,pick,409);
  await app.post('publish',raw,409);
  const old=await second.lib('open',{id,v:current.library.active.v});
  await chooseFiles(second,old,lastBook,undefined,409);
  assert.equal(app.sim.publishes.length,1);
});

for(const direct of [true,false]) {
  test('attachment choices cannot be bypassed by omitting the revision for '+(direct?'quick save':'the same selected book'),async t=>{
    const {app,page,lastBook,pick,other}=await attachmentDraft(t);
    const body=saveFiles(page,lastBook,pick);
    delete body.attachmentRev;
    body.attachmentIds=[other.id];
    if(!direct) {
      await app.post('publish',manual(page,'new',''));
      body.target={type:'new',value:bookId};
    }
    await app.post('publish',body,409);
    assert.equal(app.sim.publishes.length,1);
  });
}

for(const cleared of [false,true]) {
  test('attachment choices on a superseded inbox record require manual book selection, cleared='+cleared,async t=>{
    const {app,id,page,lastBook,pick,selected}=await attachmentDraft(t);
    const prior=cleared?await chooseFiles(app,page,lastBook,{rev:pick.rev,attachSource:false,attachmentIds:[]}):pick;
    const newer=await app.add('待审色纸.md',paper('同名新稿'));
    assert.equal((await app.open(newer)).library.active.previous,id);
    assert.equal((await app.request('attachment',Buffer.from('新稿的折线'),selected.name)).status,200);
    await app.close();

    const next=await app.start();
    const old=await next.open(id);
    assert.equal(old.library.active.replaced,true);
    const file=old.attachments.find(item=>item.name===selected.name);
    const expected={...prior,attachmentIds:cleared?[]:[file.id]};
    await next.connect();
    await chooseFiles(next,old,lastBook,undefined,409);
    await next.post('publish',saveFiles(old,lastBook,expected),409);
    const listBooks=async()=>{
      const {selectTarget,books}=await next.post('publish',manual(old,'new',''));
      assert.equal(selectTarget,true);
      const chosen=books.find(item=>item.bookId===bookId);
      return {id:chosen.bookId,name:chosen.name};
    };
    app.sim.books[0].name='改名后的记录本';
    await listBooks();
    await chooseFiles(next,old,lastBook,undefined,409);
    app.sim.books[0].name=lastBook.name;
    assert.deepEqual(await chooseFiles(next,old,await listBooks()),expected);
    await next.post('publish',manual(old,'new',bookId),409);
    assert.equal(app.sim.publishes.length,1);

    const chosen=await listBooks();
    const restored=await chooseFiles(next,old,chosen);
    assert.deepEqual(restored,expected);
    // Reverse the earlier choice so both clearing and reselecting are exercised.
    const revised=await chooseFiles(next,old,chosen,{
      rev:restored.rev,attachSource:cleared,attachmentIds:cleared?[file.id]:[],
    });
    assert.notEqual(revised.rev,prior.rev);
    const saved=await next.post('publish',{...saveFiles(old,chosen,revised),target:{type:'new',value:bookId}});
    assert.ok(saved.published&&saved.library.active.saved);
    assert.equal(app.sim.publishes.length,2);
    const call=app.sim.publishes.at(-1);
    assert.deepEqual([call.bookId,call.attachSource],[bookId,cleared]);
    const {readFileSync}=await import('node:fs');
    assert.equal(readFileSync(call.originalSourcePath,'utf8'),paper('待审色纸.md'));
    assert.deepEqual(call.extraAttachmentPaths.map(p=>readFileSync(p,'utf8')),cleared?['虚构附件 '+selected.name]:[]);
    assert.equal((await next.list()).find(row=>row.id===newer).delivery,null);
  });
}

test('attachment choices recheck a second window clearing the files during destination verification',async t=>{
  const {app,id,page,lastBook,pick}=await attachmentDraft(t);
  const second=await app.start();
  const opened=await second.open(id);
  const old=await chooseFiles(second,opened,lastBook);
  assert.equal(old.rev,pick.rev);
  assert.notDeepEqual(old.attachmentIds,pick.attachmentIds);
  let cleared;
  app.sim.beforeTargets=async()=>{
    cleared=await chooseFiles(second,opened,lastBook,{rev:old.rev,attachSource:false,attachmentIds:[]});
  };
  await app.post('publish',saveFiles(page,lastBook,pick),409);
  assert.ok(cleared&&cleared.rev!==old.rev);
  await chooseFiles(app,page,lastBook,pick,409);
  assert.deepEqual(await chooseFiles(app,page,lastBook),cleared);
  assert.equal(app.sim.publishes.length,1);
});

test('attachment choices refuse changed staged bytes after an MFA challenge, even with unchanged file size',async t=>{
  const {app,id,page,lastBook,pick,selected}=await attachmentDraft(t);
  const {readdirSync,statSync,utimesSync}=await import('node:fs');
  const dirs=readdirSync(app.root).filter(name=>/^\.ineln-work-[a-z0-9]+$/i.test(name));
  assert.equal(dirs.length,1);
  const staged=path.join(app.root,dirs[0],selected.id,selected.name);
  assert.equal(realpathSync.native(staged),staged);
  assert.ok(staged.startsWith(app.root+path.sep));
  const start=statSync(staged);
  assert.equal(start.nlink,1);
  app.sim.outcomes.push('challenge');
  assert.equal((await app.post('publish',saveFiles(page,lastBook,pick))).mfaRequired,true);
  assert.equal(app.sim.publishes.length,2);
  writeFileSync(staged,'变更附件 '+selected.name);
  utimesSync(staged,start.atime,start.mtime);
  assert.equal(statSync(staged).size,start.size);
  await app.post('mfa',{code:'5612'},409);
  assert.equal(app.sim.publishes.length,2);
  assert.equal((await app.list()).find(row=>row.id===id).delivery,null);
});

for(const mode of ['another window','switch and return']) {
  test('attachment choices cannot outlive an account change in '+mode,async t=>{
    const {app,page,lastBook,pick}=await attachmentDraft(t);
    const editor=mode==='another window'?await app.start():app;
    await editor.post('credentials/save',{...account,account:'second-fictional-account'});
    if(mode==='switch and return') await editor.post('credentials/save',account);
    const state=await app.request('library/attachment-choice',{
      sourceId:page.sourceId,revision:page.revision,lastBook});
    assert.ok(state.status===409 || state.status===200&&!state.data.attachSource&&!state.data.attachmentIds?.length);
    const attempt=await app.request('publish',{...saveFiles(page,lastBook,pick),useTestedSession:mode==='another window'});
    assert.ok(attempt.status===409 || attempt.status===200&&attempt.data.reselect);
    assert.equal(app.sim.publishes.length,1);
  });
}

test('attachment choices invalidate only the file replaced under the same name until the user chooses again',async t=>{
  const {app,page,lastBook,pick,selected,other}=await attachmentDraft(t);
  const all=await chooseFiles(app,page,lastBook,{...pick,attachmentIds:[selected.id,other.id]});
  await app.post('attachment/remove',{id:selected.id});
  const replacement=await app.request('attachment',Buffer.from('改动后的折线'),selected.name);
  assert.equal(replacement.status,200);
  const current=await chooseFiles(app,page,lastBook);
  assert.deepEqual(current,{...all,invalidated:1,attachmentIds:[other.id]});
  await app.post('publish',saveFiles(page,lastBook,current),409);
  const replacementPick={...current,attachmentIds:[replacement.data.id,other.id]};
  await app.post('publish',saveFiles(page,lastBook,replacementPick),409);
  assert.equal(app.sim.publishes.length,1);
  const approved=await chooseFiles(app,page,lastBook,replacementPick);
  assert.notEqual(approved.rev,all.rev);
  const saved=await app.post('publish',saveFiles(page,lastBook,approved));
  assert.ok(saved.published&&saved.library.active.saved);
  const [changed,unchanged]=app.sim.publishes.at(-1).extraAttachmentPaths;
  const {readFileSync}=await import('node:fs');
  assert.equal(readFileSync(changed,'utf8'),'改动后的折线');
  assert.equal(readFileSync(unchanged,'utf8'),'虚构附件 '+other.name);
});

test('attachment choices stay with the original working record and never follow a copied draft',async t=>{
  const {app,id,page,lastBook,pick}=await attachmentDraft(t);
  const copy=await app.lib('fork',snapshot(page));
  assert.notEqual(copy.library.active.id,id);
  assert.equal(copy.attachments.length,2);
  assert.deepEqual(await chooseFiles(app,copy,lastBook),
    {available:true,attachSource:false,attachmentIds:[],rev:null,invalidated:0});
  await chooseFiles(app,copy,lastBook,{...pick,attachmentIds:[copy.attachments[0].id]},409);
  await chooseFiles(app,page,lastBook,undefined,409);
  const original=await app.open(id);
  assert.deepEqual(await chooseFiles(app,original,lastBook),{...pick,attachmentIds:[original.attachments[0].id]});
  assert.equal(app.sim.publishes.length,1);
});

test('attachment choices restore a whole photo source and send its cleaned copy only on explicit save',async t=>{
  const {app,lastBook}=await attachmentDraft(t);
  const id=await app.add('折线示意图.png',Buffer.from(pixel,'base64'));
  await app.lib('prepare',{id,manual:true,confirmed:true,mode:'offline',pages:['data:image/png;base64,'+pixel]});
  const {imageReview:review}=await app.open(id);
  const page=await app.post('images/confirm',{id:review.id,version:review.version,text:review.text,confirmed:true});
  const selected=await chooseFiles(app,page,lastBook,{rev:null,attachSource:true,attachmentIds:[]});
  await app.close();
  const next=await app.start();
  const current=await next.open(id);
  assert.deepEqual(await chooseFiles(next,current,lastBook),selected);
  assert.equal(app.sim.publishes.length,1);
  const {readFileSync,existsSync}=await import('node:fs');
  let staged;
  app.sim.beforeReceipt=async()=>{
    const call=app.sim.publishes.at(-1);
    assert.equal(call.attachSource,false);
    assert.equal(call.extraAttachmentPaths.length,1);
    [staged]=call.extraAttachmentPaths;
    assert.match(path.basename(staged),/^记录图-1-[a-f0-9]{12}\.png$/);
    assert.equal(readFileSync(staged).toString('base64'),pixel);
  };
  const saved=await next.post('publish',{...saveFiles(current,lastBook,selected),useTestedSession:false});
  assert.ok(saved.published&&staged);
  assert.equal(existsSync(staged),false);
});

test('attachment choices do not reappear after the remembered notebook switches away and returns',async t=>{
  const {app,id,lastBook,pick}=await attachmentDraft(t);
  for(const target of ['book-2',bookId]){
    const note=await app.lib('open',{id:await app.add('切换色纸本-'+target+'.md'),continueReview:true});
    await app.post('publish',manual(note,'new',''));
    const next=await app.post('publish',manual(note,'new',target));
    assert.equal(next.reviewBook.id,target);
  }
  const original=await app.open(id);
  const current=await chooseFiles(app,original,lastBook);
  assert.ok(!current.attachSource&&!current.attachmentIds?.length&&current.rev!==pick.rev);
  const replay={...pick,attachmentIds:[original.attachments[0].id]};
  await app.post('publish',{...saveFiles(original,lastBook,replay),useTestedSession:false},409);
  assert.equal(app.sim.publishes.length,3);
});

test('attachment choices remain usable on another draft when the verified target is unchanged',async t=>{
  const {app,id,lastBook,pick}=await attachmentDraft(t);
  const next=await app.lib('open',{id:await app.add('同一本的下一张纸.md'),continueReview:true});
  await app.post('publish',manual(next,'new',''));
  const result=await app.post('publish',manual(next,'new',bookId));
  assert.deepEqual(result.reviewBook,lastBook);
  const original=await app.open(id);
  const restored=await chooseFiles(app,original,lastBook);
  assert.deepEqual(restored,{...pick,attachmentIds:[original.attachments[0].id]});
  assert.equal(app.sim.publishes.length,2);
});

test('attachment choices require an account remembered by the verified destination, not a transient sign-in',async t=>{
  const {app,page,lastBook,pick}=await attachmentDraft(t);
  await app.post('auth/test',{credentials:account});
  assert.deepEqual(await chooseFiles(app,page,lastBook),{available:false});
  await chooseFiles(app,page,lastBook,pick,409);
  await app.post('publish',manual(page,'new',''));
  await app.post('publish',{...saveFiles(page,lastBook,pick),target:{type:'new',value:bookId}},409);
  assert.equal(app.sim.publishes.length,1);
});
