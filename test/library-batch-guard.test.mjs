import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {importGroup} from '../src/inbox.mjs';
import {createLibraryActions} from '../src/library-actions.mjs';
import {createLibrarySession} from '../src/library-session.mjs';

const minute=60_000;
const bookId='cards-1',name='虚构色卡本';
const reload={status:409,message:/重新读取记录本/};
const select=id=>({id,v:1});

// Real immutable local versions and delivery journal, with in-memory
// authentication, notebook listing and publication. No HTTP or OS account.
function fixture(t) {
  const base=realpathSync.native(tmpdir());
  const root=mkdtempSync(path.join(base,'ineln-batch-guard-'));
  const book=createLibrarySession(root);
  t.after(async()=>{
    await book.close();
    const actual=realpathSync.native(root);
    assert.equal(path.dirname(actual),base);
    assert.match(path.basename(actual),/^ineln-batch-guard-[a-z0-9]+$/i);
    rmSync(actual,{recursive:true,maxRetries:4});
  });
  const state={clock:1800000000000,account:true,listed:0,logins:0,writes:[],
    books:[{bookId,name}],session:{async login(){state.logins++;return {authenticated:true};}}};
  t.mock.method(Date,'now',()=>state.clock);
  const {handle,disarm}=createLibraryActions(book,{
    session:()=>state.session,
    checkSession:async()=>{if(!state.account)throw Error('private-account-marker');},
    async targets({authSession}) {
      assert.equal(authSession,state.session);
      const books=structuredClone(state.books);
      state.listed++;
      await state.duringList?.(state.listed);
      return state.challenge?{mfaRequired:true}:{books,drafts:[]};
    },
    async publish(options) {
      const expId='paper-'+(state.writes.length+1);
      state.writes.push(options);
      await options.onTargetResolved({expId});
      await state.duringWrite?.();
      return {expId,saved:true,verified:true,receiptConfirmed:true};
    },
  });
  const add=title=>importGroup(book.library,[{name:title+'.md',data:Buffer.from(
    '# '+title+'\n## 实验操作\n沿对角线折纸。\n## 结果与讨论\n纸面平整，折痕清晰。\n')}]).entry.id;
  const first=add('蓝色纸卡'),second=add('绿色纸卡');
  const list=signal=>handle('books',{},{signal});
  const plan=(ids=[first],target=bookId)=>handle('plan',{bookId:target,choices:ids.map(select)});
  const send=token=>handle('deliver',{confirmed:true,token});
  return {book,state,first,second,handle,disarm,list,plan,send};
}

test('the server can reuse the current login list once, but the final write and later refresh inspect live targets',async t=>{
  const f=fixture(t);
  const verifiedList={authSession:f.state.session,books:[{bookId,name,private:'do-not-return'}]};
  const result=f.handle('books',{},{verifiedList});
  verifiedList.books[0].name='后来改动的对象';
  assert.deepEqual(await result,{books:[{id:bookId,name}],expiresAt:f.state.clock+15*minute});
  assert.equal(f.state.listed,0);
  const plan=await f.plan();
  assert.equal(plan.bookName,name);
  assert.equal((await f.send(plan.token)).results[0].status,'verified');
  assert.equal(f.state.listed,1);
  assert.equal(f.state.writes.length,1);
  f.state.books=[{bookId:'new-3',name:'另一本'}];
  assert.deepEqual((await f.list()).books,[{id:'new-3',name:'另一本'}]);
  assert.equal(f.state.listed,2);
  await assert.rejects(f.plan([f.second],bookId),reload);
});

test('body fields cannot supply a batch notebook list even with an otherwise valid session',async t=>{
  const f=fixture(t);
  const fake={authSession:f.state.session,books:[{bookId:'invented',name:'自填记录本'}]};
  const result=await f.handle('books',{...fake,verifiedList:fake});
  assert.deepEqual(result.books,[{id:bookId,name}]);
  assert.equal(f.state.listed,1);
  await assert.rejects(f.plan([f.first],'invented'),reload);
  assert.equal(f.state.writes.length,0);
});

test('a supplied login list still requires session identity, a live account and unique notebook IDs',async t=>{
  const f=fixture(t);
  const authSession=f.state.session;
  const books=f.state.books;
  for(const verifiedList of [null,{authSession:{...authSession},books},{authSession,books:null},
    {authSession,books,mfaRequired:true},{authSession,books:[...books,...books]}]) {
    await assert.rejects(f.handle('books',{},{verifiedList}),{status:409});
    await assert.rejects(f.plan(),reload);
  }
  const pending=f.handle('books',{},{verifiedList:{authSession,books}});
  f.disarm();
  await assert.rejects(pending,reload);
  f.state.account=false;
  await assert.rejects(f.handle('books',{},{verifiedList:{authSession,books}}),{status:409,message:/重新连接/});
  assert.equal(f.state.listed,0);
  assert.equal(f.state.writes.length,0);
});

test('a notebook removed after a successful sign-in still blocks a confirmed batch before any write',async t=>{
  const f=fixture(t);
  await f.handle('books',{},{verifiedList:{authSession:f.state.session,books:f.state.books}});
  const plan=await f.plan();
  f.state.books=[];
  const {results}=await f.send(plan.token);
  assert.equal(results[0].status,'blocked');
  assert.equal(f.state.listed,1);
  assert.equal(f.state.writes.length,0);
});

for(const change of ['disarm','abort','session change','stored account change']) {
  test('a late notebook list cannot issue a plan after '+change,async t=>{
    const f=fixture(t),controller=new AbortController();
    f.state.duringList=async()=>{
      if(change==='disarm')f.disarm();
      if(change==='abort')controller.abort();
      if(change==='session change')f.state.session={...f.state.session};
      if(change==='stored account change')f.state.account=false;
    };
    const expected=change==='stored account change'?{status:409,message:'账号已变化，请重新连接鹰谷并读取记录本。'}:reload;
    await assert.rejects(f.list(controller.signal),expected);
    f.state.account=true;
    await assert.rejects(f.plan(),reload);
    assert.equal(f.state.writes.length,0);
  });
}

test('a slower previous list cannot replace or revoke a more recent choice',{timeout:6000},async t=>{
  const f=fixture(t);
  const entered=Promise.withResolvers(),resume=Promise.withResolvers();
  f.state.duringList=async n=>{if(n===1){entered.resolve();await resume.promise;}};
  const older=f.list();
  let fresh;
  try {
    await entered.promise;
    f.state.books=[{bookId:'fresh-2',name:'新色卡本'}];
    fresh=await f.list();
  } finally {resume.resolve();}
  await assert.rejects(older,reload);
  assert.equal(fresh.books[0].id,'fresh-2');
  fresh.books[0].id='incorrect-target';
  const plan=await f.plan([f.first],'fresh-2');
  assert.equal(plan.bookId,'fresh-2');
  assert.equal(plan.bookName,'新色卡本');
  plan.items[0].id=f.second;
  const {results}=await f.send(plan.token);
  assert.deepEqual(results,[{id:f.first,status:'verified',expId:'paper-1'}]);
  assert.equal(f.state.writes[0].bookId,'fresh-2');
});

test('a batch plan expires at the earlier of five minutes and the exact notebook-list deadline',async t=>{
  const f=fixture(t);
  const listed=await f.list();
  assert.equal(listed.expiresAt,f.state.clock+15*minute);
  const first=await f.plan();
  assert.equal(first.expiresAt,f.state.clock+5*minute);
  assert.equal(first.bookId,bookId);
  assert.doesNotMatch(JSON.stringify([listed,first]),/authSession|private-account-marker/);
  f.state.clock=first.expiresAt;
  await assert.rejects(f.send(first.token),{status:409,message:/预检/});
  f.state.clock=listed.expiresAt-1;
  const last=await f.plan();
  assert.equal(last.expiresAt,listed.expiresAt);
  f.state.clock++;
  await assert.rejects(f.send(last.token),reload);
  await assert.rejects(f.plan(),reload);
  assert.equal(f.state.logins,0);
  assert.equal(f.state.listed,1);
  assert.equal(f.state.writes.length,0);
});

for(const change of ['deadline','stored account','renamed notebook','duplicate ID']) {
  test('the final batch target check refuses a change of '+change,async t=>{
    const f=fixture(t);
    await f.list();
    const plan=await f.plan();
    if(change==='renamed notebook')f.state.books[0].name='已改名';
    if(change==='duplicate ID')f.state.books.push({bookId,name:'同号的另一本'});
    f.state.duringList=async()=>{
      if(change==='deadline')f.state.clock=plan.expiresAt;
      if(change==='stored account')f.state.account=false;
    };
    const {results}=await f.send(plan.token);
    assert.deepEqual(results.map(({id,status,expId})=>[id,status,expId]),[[f.first,'blocked',undefined]]);
    assert.equal(f.state.writes.length,0);
    assert.equal(f.book.library.record(f.first).delivery,null);
    await assert.rejects(f.send(plan.token),{status:409});
  });
}

test('a stale second choice stops the batch before the first login or write',async t=>{
  const f=fixture(t);
  await f.list();
  const plan=await f.plan([f.first,f.second]);
  const {state}=f.book.load(f.second);
  state.bundle.metadata.title='另一窗口更新的标题';
  f.book.library.save({id:f.second,base:1,stage:'preview',state,reason:'另存改稿'});
  assert.deepEqual((await f.send(plan.token)).results,[{id:f.second,status:'blocked'}]);
  assert.equal(f.state.logins,0);
  assert.equal(f.state.writes.length,0);
  assert.equal(f.book.library.record(f.first).delivery,null);
});

test('expiry lets an in-flight receipt finish but makes the next write and token replay impossible',async t=>{
  const f=fixture(t);
  await f.list();
  const plan=await f.plan([f.first,f.second]);
  f.state.duringWrite=async()=>{f.state.clock=plan.expiresAt;};
  const [sent,replay]=await Promise.allSettled([f.send(plan.token),f.send(plan.token)]);
  assert.equal(replay.status,'rejected');
  assert.equal(replay.reason.status,409);
  assert.deepEqual(sent.value.results,[{id:f.first,status:'verified',expId:'paper-1'},{id:f.second,status:'blocked'}]);
  assert.equal(f.state.logins,1);
  assert.equal(f.state.writes.length,1);
  assert.equal(f.book.library.record(f.second).delivery,null);
});

test('a missing receipt freezes only that write and never retries or advances automatically',async t=>{
  const f=fixture(t);
  await f.list();
  const plan=await f.plan([f.first,f.second]);
  f.state.duringWrite=async()=>{throw Error('fictional disconnect');};
  const {results}=await f.send(plan.token);
  assert.deepEqual(results,[{id:f.first,status:'uncertain',expId:'paper-1'}]);
  await assert.rejects(f.send(plan.token),{status:409});
  const next=await f.plan([f.first,f.second]);
  assert.deepEqual(next.items.map(item=>item.ok),[false,true]);
  assert.equal(f.state.writes.length,1);
  assert.equal(f.book.library.record(f.second).delivery,null);
});

test('refresh and failed login revoke earlier batch authorizations without retrying',async t=>{
  const f=fixture(t);
  await f.list();
  const first=await f.plan();
  f.state.challenge=true;
  await assert.rejects(f.list(),{status:409,message:/验证/});
  await assert.rejects(f.send(first.token),{status:409});
  await assert.rejects(f.plan(),reload);
  f.state.challenge=false;
  await f.list();
  const next=await f.plan();
  f.state.challenge=true;
  const {results}=await f.send(next.token);
  assert.equal(results[0].status,'login');
  await assert.rejects(f.send(next.token),{status:409});
  await assert.rejects(f.plan(),reload);
  assert.equal(f.state.writes.length,0);
});

function chooseAttachment(f,role) {
  const {library}=f.book;
  const {state}=f.book.load(f.first);
  const rev=library.attachmentChoices(f.first)?.rev??null;
  library.saveAttachmentChoices(f.first,1,rev,{scope:'c'.repeat(64),rev:randomUUID(),
    source:role==='source'?state.source.hash:null,selected:role==='extra'?['d'.repeat(64)]:[]});
}

for(const role of ['source','extra']) {
  test('a text-only preflight excludes selected '+role+' files even after invalidation until explicitly cleared',async t=>{
    const f=fixture(t);
    await f.list();
    chooseAttachment(f,role);
    const first=await f.plan();
    assert.equal(first.items[0].ok,false);
    assert.match(first.items[0].reasons.join(''),/原件|附件/);
    await assert.rejects(f.send(first.token),{status:409});
    f.book.library.invalidateAttachmentChoices();
    assert.equal((await f.plan()).items[0].ok,false);
    assert.equal(f.book.library.record(f.first).head,1);
    chooseAttachment(f,'none');
    const cleared=await f.plan();
    assert.equal(cleared.items[0].ok,true);
    assert.equal((await f.send(cleared.token)).results[0].status,'verified');
    assert.equal(f.state.writes.length,1);
    assert.equal(f.state.writes[0].attachSource,false);
    assert.deepEqual(f.state.writes[0].extraAttachmentPaths,[]);
  });
}

for(const moment of ['before delivery','during target lookup']) {
  test('an original added '+moment+' prevents the batch claim without increasing the body version',async t=>{
    const f=fixture(t);
    await f.list();
    const plan=await f.plan();
    if(moment==='before delivery')chooseAttachment(f,'source');
    else f.state.duringList=()=>chooseAttachment(f,'source');
    const {results}=await f.send(plan.token);
    assert.equal(results[0].status,'blocked');
    const row=f.book.library.record(f.first);
    assert.deepEqual([row.delivery,row.head],[null,1]);
    assert.equal(f.state.logins,moment==='before delivery'?0:1);
    assert.equal(f.state.writes.length,0);
  });
}
