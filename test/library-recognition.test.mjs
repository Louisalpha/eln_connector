import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {gunzipSync} from 'node:zlib';
import {AiError} from '../src/ai-transport.mjs';
import {startGuiServer} from '../src/local-gui-server.mjs';
import {DEFAULT_ALLOWED_AI_BASE_URLS} from '../src/network-ai.mjs';

const pixel='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const pages=['data:image/png;base64,'+pixel];
const campus={enabled:true,campusOnly:true,baseUrl:DEFAULT_ALLOWED_AI_BASE_URLS[1],
  apiKey:'fictional-vision-campus-key',model:'deepseek-v4-flash'};
const external={enabled:true,provider:'external',baseUrl:'https://provider.invalid/v1',
  apiKey:'fictional-vision-external-key',model:'mock-text',visionModel:'mock-image'};
const withBackup={...campus,backup:external};
const vision={mode:'vision',pages,ai:withBackup,shareImages:true,fallback:external,shareFallback:true,localFallback:true};
const privateSession='fictional-recognition-session';
const password='fictional-recognition-password';
const paper='# 虚构纸卡\n## 实验操作\n沿对角线折叠纸卡。\n## 结果与讨论\n纸面平整。';
const answer={text:paper,questions:[]};
const failure=code=>new AiError('模拟服务未完成。',code);
const ref=({id,version,text})=>({id,version,text});

// Only the authenticated loopback API is real. Each response in the queue is
// consumed by exactly one simulated model call or Windows OCR invocation.
async function fixture(t) {
  const base=realpathSync.native(tmpdir());
  const root=mkdtempSync(path.join(base,'ineln-recognition-'));
  const servers=new Set(), replies=[], calls=[], sessions=[], unexpected=[];
  const secrets=[campus.apiKey,external.apiKey,privateSession,password,'fictional-user',path.basename(root)];
  const names=()=>calls.map(c=>c.method);
  const safe=(value,extra=[])=>{
    for (const field of [...secrets,...extra]) assert.ok(!value.includes(field),'unexpected private data');
  };
  t.after(async()=>{
    for (const app of servers) await app.close();
    assert.equal(realpathSync.native(root),root);
    assert.equal(path.dirname(root),base);
    assert.match(path.basename(root),/^ineln-recognition-[a-z0-9]+$/i);
    rmSync(root,{recursive:true,maxRetries:4});
    assert.deepEqual(unexpected,[]);
  });
  const unused=async()=>{unexpected.push('unexpected ELN access');throw Error('unused');};
  async function invoke(method,input,options,config) {
    const call={method,input:structuredClone(input),options,key:config?.apiKey};
    calls.push(call);
    if (!replies.length) {unexpected.push(method);throw Error('unplanned model call');}
    const reply=replies.shift();
    if (reply instanceof Error) throw reply;
    return typeof reply==='function'?reply(call):reply;
  }
  function aiFactory(config) {
    const provider=config.provider==='external'?'external':'campus';
    // Exercise the logger's boundary with deliberately untrusted metadata.
    config.onLog('warn','ai.retry',[config.apiKey,privateSession,root].join(' '),{operation:'image',root});
    return {
      reviewImage:(input,options)=>invoke(provider+(input.pages?'.image':'.check'),input,options,config),
      structureDetailed:(input,options)=>invoke(provider+'.structure',input,options,config),
      chatRevise:(input,options)=>invoke(provider+'.chat',input,options,config),
    };
  }
  async function start() {
    const app=await startGuiServer({
      libraryRoot:root,workRoot:root,localAppData:null,scanOptions:{quietMs:0,minAgeMs:0},
      store:{has:unused,load:unused,save:unused,clear:unused},publish:unused,
      targets:async()=>({books:[],drafts:[]}),
      sessionFactory:()=>({session:privateSession,login:async()=>({authenticated:true})}),
      localReader:(input,options)=>invoke('windows',input,options),aiFactory,
    });
    servers.add(app);
    const {origin,hostname,searchParams}=new URL(app.url);
    assert.equal(hostname,'127.0.0.1');
    const token=searchParams.get('token');
    secrets.push(token);
    async function request(route,body,status,headers={}) {
      const response=await fetch(origin+'/api/'+route,{
        method:body===undefined?'GET':'POST',redirect:'error',body:JSON.stringify(body),
        headers:{origin,'x-local-token':token,'content-type':'application/json',...headers},
      });
      const raw=await response.text();
      if(route==='library/list') {
        const {inbox,...details}=JSON.parse(raw);
        assert.equal(inbox,path.join(root,'投递'));
        safe(JSON.stringify(details));
      } else safe(raw);
      assert.equal(response.status,status,route+' HTTP '+response.status);
      return response.headers.get('content-type')?.includes('ndjson')?
        raw.trim().split('\n').map(line=>JSON.parse(line)):JSON.parse(raw);
    }
    const get=(route,headers,status=200)=>request(route,undefined,status,headers);
    const post=(route,body={},status=200)=>request(route,body,status);
    const lib=(route,body,status)=>post('library/'+route,body,status);
    const add=async(name='纸卡.png',data=Buffer.from(pixel,'base64'))=>{
      writeFileSync(path.join(root,'投递',name),data);
      const {scan}=await lib('scan');
      assert.equal(scan.added,1);
      return scan.imported[0];
    };
    async function inspect() {
      const {content}=await get('logs');
      assert.match(content,/gui\.request/);
      assert.doesNotMatch(content,/虚构纸卡|纸面平整|15\.60|核对说明|base64/);
      safe(content,sessions);
      const db=new DatabaseSync(path.join(root,'本机数据','工作台','记录库.sqlite'),{readOnly:true});
      let snapshots;
      try {
        snapshots=db.prepare('SELECT body FROM versions ORDER BY rowid').all().map(({body})=>{
          const text=gunzipSync(body).toString('utf8');
          safe(text,sessions);
          assert.doesNotMatch(text,/file:\/\/|[A-Za-z]:[\\/]|\/(?:Users|home|tmp)\//);
          const state=JSON.parse(text);
          assert.equal(state.pictures?.id,undefined);
          return state;
        });
      } finally {db.close();}
      assert.ok(snapshots.length);
      assert.ok(!readdirSync(path.join(root,'本机数据','工作台')).some(name=>name.endsWith('.md')));
      return {snapshots};
    }
    return {get,post,lib,add,inspect,replies,calls,sessions,names,
      async restart() {await app.close();servers.delete(app);return start();}};
  }
  return start();
}

test('campus failure uses the approved image provider once, and pending answers and notes survive two restarts',async t=>{
  const app=await fixture(t);
  assert.equal((await app.post('auth/test',{credentials:{account:'fictional-user',password}})).connected,true);
  const id=await app.add();
  await app.lib('prepare',{...vision,id,confirmed:true},409);
  await app.lib('prepare',{...vision,id,manual:true,confirmed:false},409);
  await app.lib('prepare',{...vision,id,manual:true,confirmed:true,shareFallback:false},400);
  assert.deepEqual(app.names(),[]);
  const text=paper+'\nA 15.60\n记号【看不清】\n颜色未记录';
  const questions=[
    {quote:'A 15.60',question:'这里的单位是什么？'},
    {quote:'记号【看不清】',question:'记号是什么？'},
    {quote:'颜色未记录',question:'颜色是什么？'},
  ];
  app.replies.push(failure('NETWORK'),{text,questions,understanding:'纸卡的记号待核对。'});
  const notes='保留纸卡编号。';
  const done=await app.lib('prepare',{...vision,id,manual:true,confirmed:true,notes,session:privateSession});
  assert.deepEqual(done,{stage:'review',method:'external'});
  assert.deepEqual(app.names(),['campus.image','external.image']);
  assert.deepEqual(app.calls.map(c=>c.key),[campus.apiKey,external.apiKey]);
  for (const {input} of app.calls) assert.deepEqual(input,{pages,notes});
  const {imageReview:first}=await app.lib('open',{id});
  app.sessions.push(first.id);
  assert.equal(first.method,'external');
  assert.match(first.notice,/备用/);
  assert.equal(first.questions.length,3);
  const draft={text:text.replace('【看不清】','橙色'),notes:'核对说明，保留两位小数。',answers:[
    {id:1,kind:'answer',answer:'mm'}, {id:2,kind:'corrected',answer:''}, {id:3,kind:'unknown',answer:''},
  ]};
  const edit={...ref(first),...draft,ai:withBackup,session:privateSession};
  await app.lib('save',{...edit,answers:[{id:1,kind:'answer',answer:'字'.repeat(501)}]},400);
  for(let i=0;i<2;i++) assert.equal((await app.lib('save',edit)).library.active.head,3);
  const before=await app.inspect();
  assert.equal(before.snapshots.length,3);
  assert.match(before.snapshots.at(-1).pictures.draft.text,/记号橙色/);
  const next=await app.restart();
  const {imageReview:review}=await next.lib('open',{id});
  assert.notEqual(review.id,first.id);
  next.sessions.push(review.id);
  assert.deepEqual(review,{...first,id:review.id,draft});
  await next.get('images/pages',{'x-picture-id':first.id},409);
  assert.deepEqual((await next.get('images/pages',{'x-picture-id':review.id})).pages,pages);
  await next.lib('save',edit,409);
  next.replies.push(failure('RATE_LIMIT'),{questions:[],text:'不能替换 999',understanding:'纸卡已核对。'});
  const {imageReview:checked}=await next.post('images/check',{...ref(review),text:draft.text,
    notes:draft.notes,responses:draft.answers,shareText:true,ai:withBackup});
  assert.deepEqual(next.names().slice(2),['campus.check','external.check']);
  for (const {input} of next.calls.slice(2)) {
    assert.deepEqual(Object.keys(input).sort(),['history','notes','text']);
    assert.equal(input.notes,draft.notes);
    assert.match(input.text,/15\.60 mm/);
  }
  assert.equal(checked.text,draft.text.replace('15.60','15.60 mm'));
  assert.equal(checked.reviewMethod,'external');
  assert.deepEqual(checked.history.map(q=>q.kind),['answer','corrected','unknown']);
  assert.deepEqual(checked.questions,[]);
  assert.equal(checked.draft,undefined);
  const preview=await next.post('images/confirm',{...ref(checked),confirmed:true});
  next.sessions.push(preview.sourceId);
  assert.equal(preview.notes,draft.notes);
  assert.doesNotMatch(JSON.stringify(preview.bundle),/999|核对说明/);
  const form={sourceId:preview.sourceId,revision:preview.revision,scope:'results',
    notes:'核对说明，另存预览。',chatDraft:'对照纸卡保留末尾零。'.repeat(1300)+'（末尾）'};
  await next.lib('save',form);
  await next.inspect();
  const last=await next.restart();
  const restored=await last.lib('open',{id});
  assert.notEqual(restored.sourceId,preview.sourceId);
  assert.deepEqual(restored.pictures,{...checked,id:restored.pictures.id});
  assert.deepEqual(restored.bundle,preview.bundle);
  for(const key of ['scope','notes','chatDraft']) assert.equal(restored[key],form[key]);
  assert.equal(last.names().length,4);
  await last.inspect();
});

test('image sharing never follows a text backup implicitly or uses a disabled destination',async t=>{
  const app=await fixture(t);
  await app.post('images/read',{...vision,shareFallback:false},400);
  await app.post('images/read',{...vision,shareImages:false},400);
  await app.post('images/read',{...vision,fallback:{...external,enabled:false}},400);
  assert.deepEqual(app.names(),[]);
  app.replies.push(failure('NETWORK'));
  await app.post('images/read',{mode:'vision',pages,shareImages:true,ai:withBackup},400);
  assert.deepEqual(app.names(),['campus.image']);
  assert.deepEqual((await app.lib('list')).records,[]);
});

test('both online readers failing retains the full Windows transcript and reports an unreadable page',async t=>{
  const app=await fixture(t);
  app.replies.push(failure('TIMEOUT'),{text:'',questions:[]},{text:paper,pages:[{text:paper,lines:5},{text:'',lines:0}]});
  const two=[...pages,...pages];
  const result=await app.post('images/read',{...vision,pages:two,resultsOnly:true});
  assert.deepEqual(app.names(),['campus.image','external.image','windows']);
  assert.deepEqual(app.calls.at(-1).input,two);
  const review=result.imageReview;
  assert.equal(review.method,'windows');
  assert.equal(review.requestedResultsOnly,true);
  assert.equal(review.resultsOnly,false);
  assert.match(review.notice,/本机 OCR.*1 页未读出.*整页/);
  assert.equal(review.text,paper);
  const next=await app.restart();
  const original=await next.lib('open',{id:result.library.active.id});
  assert.deepEqual(original.imageReview,{...review,id:original.imageReview.id});
  assert.deepEqual((await next.get('images/pages',{'x-picture-id':original.imageReview.id})).pages,two);
  await next.inspect();
});

test('unavailable Windows OCR preserves the photos for manual input and a failed retry keeps the draft',async t=>{
  const app=await fixture(t);
  app.replies.push(failure('NETWORK'),failure('TIMEOUT'),Error(privateSession));
  const {imageReview:review}=await app.post('images/read',vision);
  assert.deepEqual(app.names(),['campus.image','external.image','windows']);
  assert.equal(review.method,'manual');
  assert.equal(review.text,'');
  assert.match(review.notice,/原图已保留/);
  await app.post('images/confirm',{...ref(review),confirmed:true},400);
  const form={...ref(review),text:paper,notes:'核对说明，手动补录。',answers:[]};
  await app.lib('save',form);
  app.replies.push(failure('NETWORK'),failure('UPSTREAM'));
  await app.post('images/reread',{...vision,...ref(review)},400);
  assert.deepEqual(app.names().slice(3),['campus.image','external.image']);
  const {imageReview:after}=await app.get('workbench');
  assert.equal(after.id,review.id);
  assert.equal(after.draft.text,paper);
  const result=await app.post('images/confirm',{...form,confirmed:true});
  assert.equal(result.notes,form.notes);
  assert.match(result.bundle.resultsHtml,/纸面平整/);
  await app.inspect();
});

test('explicit manual entry on a queued photo uses no service and reopens its original page',async t=>{
  const app=await fixture(t);
  const id=await app.add();
  const {queued}=await app.lib('open',{id});
  app.sessions.push(queued.ticket);
  const {imageReview:r}=await app.post('images/read',{mode:'manual',ticket:queued.ticket,pages});
  assert.equal(r.method,'manual');
  const saved=await app.post('images/confirm',{...ref(r),text:paper,confirmed:true});
  assert.equal(saved.library.active.id,id);
  const next=await app.restart();
  const preview=await next.lib('open',{id});
  assert.match(preview.bundle.resultsHtml,/纸面平整/);
  assert.deepEqual((await next.get('images/pages',{'x-picture-id':preview.pictures.id})).pages,pages);
  assert.deepEqual(next.names(),[]);
  await next.inspect();
});

test('a successful reread uses only the saved pixels, rotates access and keeps a pending manual revision recoverable',async t=>{
  const app=await fixture(t);
  const first=await app.post('images/read',{mode:'manual',pages,resultsOnly:true});
  const prior=first.imageReview;
  const id=first.library.active.id;
  const draft={text:'手录的纸卡边注。',notes:'核对说明，先保留此稿。',answers:[]};
  await app.lib('save',{...ref(prior),...draft});
  app.replies.push(failure('TIMEOUT'),answer);
  const replacement=await app.post('images/reread',{...vision,...ref(prior),notes:draft.notes,
    pages:['invalid-replacement'],resultsOnly:prior.requestedResultsOnly});
  const {imageReview:review}=replacement;
  assert.deepEqual(app.names(),['campus.image','external.image']);
  for(const {input} of app.calls) assert.deepEqual(input,{pages,notes:draft.notes,resultsOnly:true});
  assert.notEqual(review.id,prior.id);
  assert.equal(review.method,'external');
  assert.equal(review.resultsOnly,true);
  assert.equal(review.text,paper);
  assert.equal(review.draft,undefined);
  assert.equal(replacement.library.active.id,id);
  await app.get('images/pages',{'x-picture-id':prior.id},409);
  await app.lib('save',{...ref(prior),...draft},409);
  const next=await app.restart();
  const earlier=await next.lib('open',{id,v:2});
  assert.deepEqual(earlier.imageReview.draft,draft);
  assert.equal(earlier.imageReview.method,'manual');
  const latest=await next.lib('open',{id});
  assert.deepEqual(latest.imageReview,{...review,id:latest.imageReview.id});
  assert.equal((await next.inspect()).snapshots.length,3);
  assert.equal(app.calls.length,2);
});

test('refusals and provider cancellation never fall through to another reader',async t=>{
  const app=await fixture(t);
  for(const error of [failure('FILTERED'),failure('ABORTED'),new DOMException('Stopped','AbortError')]) {
    app.replies.push(error);
    await app.post('images/read',vision,400);
  }
  app.replies.push(failure('NETWORK'),failure('FILTERED'));
  await app.post('images/read',vision,400);
  assert.deepEqual(app.names(),['campus.image','campus.image','campus.image','campus.image','external.image']);
  assert.deepEqual((await app.lib('list')).records,[]);
});

test('cancelling a live external request discards even a late successful answer without starting OCR', {timeout:8000},async t=>{
  const app=await fixture(t);
  const entered=Promise.withResolvers();
  app.replies.push(failure('NETWORK'),async({options})=>{
    entered.resolve(true);
    await once(options.signal,'abort');
    return answer;
  });
  const pending=app.post('images/read',vision,400);
  assert.equal(await Promise.race([pending,entered.promise]),true);
  assert.equal((await app.post('organize/cancel')).cancelled,true);
  assert.match((await pending).error,/已停止/);
  assert.deepEqual(app.names(),['campus.image','external.image']);
  assert.deepEqual((await app.lib('list')).records,[]);
});

test('a text backup may route an unprocessed document once, preserving the original and keeping both calls text-only',async t=>{
  const app=await fixture(t);
  const id=await app.add('卡片.md',paper);
  const body={id,confirmed:true,manual:true,shareText:true,ai:withBackup};
  app.replies.push(failure('UPSTREAM'),({input})=>({bundle:input,warnings:[]}));
  assert.equal((await app.lib('prepare',body)).stage,'preview');
  await app.lib('prepare',body,409);
  assert.deepEqual(app.names(),['campus.structure','external.structure']);
  assert.deepEqual(app.calls.map(c=>c.key),[campus.apiKey,external.apiKey]);
  assert.deepEqual(app.calls[1].input,app.calls[0].input);
  for(const {input,options} of app.calls) {
    assert.equal(options.routingOnly,true);
    assert.doesNotMatch(JSON.stringify(input),/data:image|fictional-vision|session/);
  }
  const {snapshots}=await app.inspect();
  assert.equal(snapshots.length,2);
  assert.deepEqual(snapshots[0].bundle,snapshots[1].bundle);
});

test('cancelling before the first text batch suppresses a late network error and never calls the backup', {timeout:8000},async t=>{
  const app=await fixture(t);
  const original=await app.post('import-text',{text:paper});
  const entered=Promise.withResolvers();
  app.replies.push(async({options})=>{
    entered.resolve(true);
    await once(options.signal,'abort');
    throw failure('NETWORK');
  });
  const stream=app.post('organize-stream',{mode:'structure',ai:withBackup,revision:original.revision});
  assert.equal(await Promise.race([stream,entered.promise]),true);
  assert.equal((await app.post('organize/cancel')).cancelled,true);
  const cancelled=(await stream).at(-1);
  assert.equal(cancelled.type,'cancelled');
  assert.deepEqual(cancelled.bundle,original.bundle);
  assert.deepEqual(app.names(),['campus.structure']);
  assert.equal((await app.inspect()).snapshots.length,1);
});

test('an applied batch, a resumed operation, a refusal and cancellation all prohibit switching text providers',async t=>{
  const app=await fixture(t);
  const original=await app.post('import-text',{text:paper});
  const id=original.library.active.id;
  app.sessions.push(original.sourceId);
  const job={mode:'structure',ai:withBackup,supplementalNotes:'核对说明，保留纸卡标题。'};
  app.replies.push(async({input,options})=>{
    const bundle=structuredClone(input);
    bundle.metadata.title='虚构纸卡已整理一批';
    options.onCheckpoint({next:1,totalBatches:2,session:privateSession});
    await options.onProgress({type:'batch_done',batch:1,totalBatches:2,bundle});
    throw failure('NETWORK');
  });
  const stream=async fields=>(await app.post('organize-stream',{...job,...fields})).at(-1);
  const failed=await stream({revision:original.revision});
  assert.equal(failed.type,'error');
  assert.equal(failed.resume.completedBatches,1);
  assert.equal(failed.bundle.metadata.title,'虚构纸卡已整理一批');
  assert.deepEqual(app.names(),['campus.structure']);
  app.replies.push(failure('TIMEOUT'));
  const resumed=await stream({retry:true,resume:true,revision:failed.revision});
  assert.equal(resumed.type,'error');
  assert.equal(app.calls.at(-1).options.resumeFrom.next,1);
  assert.deepEqual(resumed.bundle,failed.bundle);
  for(const code of ['FILTERED','ABORTED']) {
    app.replies.push(failure(code));
    const result=await stream({restart:true,revision:failed.revision});
    assert.equal(result.type,'error');
    assert.deepEqual(result.bundle,failed.bundle);
  }
  assert.deepEqual(app.names(),Array(4).fill('campus.structure'));
  const {snapshots}=await app.inspect();
  assert.equal(snapshots.length,2);
  assert.equal(snapshots.at(-1).incomplete,true);
  const next=await app.restart();
  const page=await next.lib('open',{id});
  assert.equal(page.incomplete,true);
  assert.equal(page.notes,job.supplementalNotes);
  assert.deepEqual(page.bundle,failed.bundle);
  assert.equal(page.resume,null);
  assert.equal(next.calls.length,4);
});

test('partial drafts stay flagged through chat, autosave, restart and undo without reusing a stale checkpoint',async t=>{
  const app=await fixture(t);
  const initial=await app.post('import-text',{text:paper});
  const id=initial.library.active.id;
  const partial=async({input,options})=>{
    const bundle=structuredClone(input);
    bundle.metadata.title='仅完成首批';
    options.onCheckpoint({next:1,totalBatches:2});
    await options.onProgress({type:'batch_done',batch:1,totalBatches:2,bundle});
    throw failure('NETWORK');
  };
  const job={mode:'structure',ai:campus};
  app.replies.push(partial);
  const first=(await app.post('organize-stream',{...job,revision:initial.revision})).at(-1);
  assert.equal(first.incomplete,true);
  assert.equal(first.resume.completedBatches,1);
  const reverted=await app.post('bundle/undo',{revision:first.revision});
  assert.equal(reverted.incomplete,false);
  assert.equal(reverted.resume,null);
  app.replies.push(partial,({input})=>{
    const bundle=structuredClone(input);
    bundle.metadata.title='对话修改过的部分稿';
    return {bundle,reply:'已改标题。',appliedCount:1};
  });
  const paused=(await app.post('organize-stream',{...job,revision:reverted.revision})).at(-1);
  const chat=(await app.post('ai/chat-stream',{revision:paused.revision,ai:campus,message:'改标题'})).at(-1);
  assert.equal(chat.type,'done');
  assert.equal(chat.incomplete,true);
  assert.equal(chat.resume,null);
  const saved=await app.lib('save',{sourceId:chat.sourceId,revision:chat.revision,
    edits:{title:'保留部分稿',keywords:'',rows:chat.bundle.materialsRows},chatDraft:'还没发送'});
  assert.equal(saved.incomplete,true);
  assert.equal(saved.resume,null);
  const next=await app.restart();
  const reopened=await next.lib('open',{id});
  assert.equal(reopened.incomplete,true);
  assert.equal(reopened.resume,null);
  assert.equal(reopened.chatDraft,'还没发送');
  assert.equal(reopened.history.length,2);
  next.replies.push(({input})=>{
    const bundle=structuredClone(input);
    bundle.metadata.title='完成的完整稿';
    return {bundle};
  });
  const complete=(await next.post('organize-stream',{...job,revision:reopened.revision})).at(-1);
  assert.equal(complete.incomplete,false);
  const undone=await next.post('bundle/undo',{revision:complete.revision});
  assert.equal(undone.incomplete,true);
  assert.equal(undone.resume,null);
  assert.equal(undone.bundle.metadata.title,'保留部分稿');
  assert.equal((await next.inspect()).snapshots.at(-1).incomplete,true);
});

test('image fallback refuses a manually entered campus key even without a saved key or text backup',async t=>{
  const app=await fixture(t);
  app.replies.push(failure('NETWORK'),answer);
  await app.post('images/read',{...vision,ai:campus,fallback:{...external,apiKey:campus.apiKey}},400);
  assert.ok(!app.names().includes('external.image'));
  assert.deepEqual((await app.lib('list')).records,[]);
});

test('whitespace around a campus key does not make it an independent external text key',async t=>{
  const app=await fixture(t);
  const id=await app.add('虚构.md',paper);
  app.replies.push(failure('NETWORK'),({input})=>({bundle:input,warnings:[]}));
  const ai={...campus,backup:{...external,apiKey:' '+campus.apiKey+' '}};
  await app.lib('prepare',{id,manual:true,confirmed:true,shareText:true,ai},400);
  assert.ok(!app.names().includes('external.structure'));
  assert.equal((await app.lib('history',{id})).versions.length,1);
});

test('resuming an external checkpoint skips campus and rejects changing or dropping the backup first',async t=>{
  const app=await fixture(t);
  const original=await app.post('import-text',{text:paper});
  const job={mode:'structure',ai:withBackup,routingOnly:true,supplementalNotes:'核对说明，按原文保留。'};
  const checkpoint={next:1,totalBatches:2,accepted:['first'],session:privateSession};
  app.replies.push(async({options})=>{
    await options.onProgress({type:'batch_start',batch:1,totalBatches:2});
    throw failure('TIMEOUT');
  },async({input:bundle,options})=>{
    bundle.metadata.title='虚构纸卡第一批';
    options.onCheckpoint(checkpoint);
    await options.onProgress({type:'batch_done',batch:1,totalBatches:2,bundle});
    await options.onProgress({type:'batch_start',batch:2,totalBatches:2});
    throw failure('NETWORK');
  });
  const initial=await app.post('organize-stream',{...job,revision:original.revision});
  assert.deepEqual(initial.map(e=>e.type),['batch_start','provider_fallback','batch_done','batch_start','error']);
  const failed=initial.at(-1);
  assert.equal(failed.resume.usedBackup,true);
  assert.equal(failed.resume.completedBatches,1);
  assert.equal(failed.resume.preferences.model,campus.model);
  assert.equal(failed.bundle.metadata.title,'虚构纸卡第一批');
  const resume={...job,revision:failed.revision,retry:true,resume:true};
  for(const backup of [undefined,{...external,model:'changed'},{...external,baseUrl:'https://another.invalid/v1'}]) {
    await app.post('organize-stream',{...resume,ai:{...campus,backup}},409);
  }
  assert.deepEqual(app.names(),['campus.structure','external.structure']);
  assert.deepEqual((await app.get('workbench')).resume,failed.resume);
  app.replies.push(async({input:bundle,options})=>{
    bundle.resultsHtml+='<p>第二批纸卡。</p>';
    options.onCheckpoint(null);
    await options.onProgress({type:'batch_done',batch:2,totalBatches:2,bundle});
    return {bundle};
  });
  const resumed=await app.post('organize-stream',resume);
  assert.deepEqual(app.names(),['campus.structure','external.structure','external.structure']);
  assert.deepEqual(resumed.map(e=>e.type),['provider_fallback','batch_done','done']);
  assert.equal(resumed[1].batch,2);
  assert.equal(app.calls.at(-1).key,external.apiKey);
  assert.deepEqual(app.calls.at(-1).options.resumeFrom,checkpoint);
  const done=resumed.at(-1);
  assert.equal(done.usedBackup,true);
  assert.equal(done.resume,null);
  assert.equal(done.bundle.metadata.title,'虚构纸卡第一批');
  assert.match(done.bundle.resultsHtml,/第二批纸卡/);
  const {snapshots}=await app.inspect();
  assert.equal(snapshots.length,3);
  assert.deepEqual(snapshots.map(s=>Boolean(s.incomplete)),[false,true,false]);
  assert.deepEqual(snapshots[1].bundle,failed.bundle);
  assert.deepEqual(snapshots[2].bundle,done.bundle);
});

for(const method of ['windows','campus']) {
  test(method+' transcription keeps its original results-only request and distinct external text reviewer after restart',async t=>{
    const app=await fixture(t);
    const text='# 虚构纸卡\nA 15.60';
    app.replies.push(method==='windows'?{text,pages:[{text,lines:2}]}:{text,questions:[]},
      failure('NETWORK'),{questions:[],understanding:'纸卡长度已补充。'});
    const source=method==='windows'?{mode:'offline',pages}:vision;
    const first=await app.post('images/read',{...source,resultsOnly:true});
    const id=first.library.active.id;
    const {imageReview:r}=first;
    assert.equal(r.method,method);
    assert.equal(r.requestedResultsOnly,true);
    assert.equal(r.resultsOnly,method==='campus');
    assert.equal(r.questions.length,1);
    const {imageReview:checked}=await app.post('images/check',{...ref(r),ai:withBackup,shareText:true,
      responses:[{id:r.questions[0].id,kind:'answer',answer:'mm'}]});
    assert.equal(checked.method,method);
    assert.equal(checked.reviewMethod,'external');
    assert.equal(checked.text,text+' mm');
    assert.deepEqual(app.names(),[method==='windows'?method:'campus.image','campus.check','external.check']);
    assert.ok(app.calls.slice(1).every(c=>!('pages' in c.input)));
    const next=await app.restart();
    const restored=(await next.lib('open',{id})).imageReview;
    assert.deepEqual(restored,{...checked,id:restored.id});
    const preview=await next.post('images/confirm',{...ref(restored),confirmed:true});
    assert.equal(preview.pictures.reviewMethod,'external');
    const {snapshots}=await next.inspect();
    for(const {pictures} of snapshots.slice(1)) {
      assert.equal(pictures.method,method);
      assert.equal(pictures.reviewMethod,'external');
      assert.equal(pictures.requestedResultsOnly,true);
      assert.equal(pictures.resultsOnly,method==='campus');
    }
  });
}
