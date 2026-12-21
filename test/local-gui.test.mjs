import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { createHash } from 'node:crypto';
import { loadSessionStores } from '../src/credential-store.mjs';
import { cleanPages } from '../src/image-pages.mjs';
import { mkdtemp, mkdir, readFile, readdir, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { openWorkbench, reviewIssues, startGuiServer } from '../src/local-gui-server.mjs';
import { blocksToBundle, bundleToBlocks } from '../src/record-blocks.mjs';
import { AuthError } from '../src/ineln-auth.mjs';
import { dummyValue, makeBackupMock, makeMock, expId } from './fixtures/ineln-mock.mjs';
import { publishDocxHeadless } from '../src/ineln-headless-publisher.mjs';
import { createLocalAiAssistant } from '../src/local-ai-assistant.mjs';
import { syntheticAnnotatedPdf } from './fixtures/make-pdf.mjs';
import { paperBridgeDocx } from './fixtures/make-docx.mjs';

const word = new URL('../examples/synthetic-record.docx', import.meta.url);
const testDirectory = fileURLToPath(new URL('.', import.meta.url));
const fakeStore = () => {
  let saved;
  return { async has() { return !!saved; }, async load() { return saved; },
    async save(value) { saved = value; }, async clear() { saved = null; } };
};
async function gui(t, options = {}) {
  const workRoot = await mkdtemp(path.join(testDirectory, '.test-workbench-'));
  const store = fakeStore();
  const app = await startGuiServer({ workRoot, store, localAppData:null, ...options });
  t.after(async () => {
    try { await app.close(); assert.deepEqual(await readdir(workRoot), []); }
    finally { await rmdir(workRoot); }
  });
  const { origin, searchParams } = new URL(app.url);
  const headers = { 'x-local-token': searchParams.get('token'), origin };
  async function api(route, body = {}, fileName) {
    return fetch(origin + '/api/' + route, { method:'POST',
      headers: fileName ? {...headers,'x-file-name':encodeURIComponent(fileName)} : {...headers,'content-type':'application/json'},
      body: fileName ? body : JSON.stringify(body) });
  }
  async function ok(route, body, fileName) {
    const res = await api(route, body, fileName);
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    return data;
  }
  return {app, origin, api, ok, headers, store, workRoot};
}
const credentials = {account:'mock-gui-account', password:'mock-gui-password'};
const edit = {title:'本机合成标题',keywords:'fixture',rows:[['A','B','C','D','E','F']],
  target:{type:'number',value:'DEMO0001-001'},attachmentIds:[],attachDocx:false};

const photoData='data:image/png;base64,'+await readFile(new URL('../examples/synthetic-photo.png',import.meta.url),'base64');
const photoText='标题：纸条备份\n目的：比较纸条长度。\n材料：纸条、直尺\n操作：对齐刻度，分别读数。\n结果\nA 12.40 mm\nB 15.60';
const photoAi={enabled:true,campusOnly:true,baseUrl:'http://console.cfff.fudan.edu.cn/token/v1',model:'deepseek-v4-flash',apiKey:'fictional-image-key'};
const pictureRef=r=>({id:r.id,version:r.version,text:r.text});
const answerUnit=[{id:1,kind:'answer',answer:'mm'}];

const visionInput={mode:'vision',pages:[photoData],shareImages:true,ai:photoAi};
const photoFactory=()=>({reviewImage:async()=>({text:photoText,questions:[{quote:'B 15.60',question:'B 的单位是什么？'}]})});

test('unconfirmed images hold the previous draft, block stale writes and restore a pending review on refresh',async t=>{
  let remote=0;
  const {api,ok,headers,origin}=await gui(t,{aiFactory:photoFactory,publish:()=>{remote++;}});
  const get=(route,extra={})=>fetch(origin+'/api/'+route,{headers:{...headers,...extra}});
  const previous=await ok('import-text',{text:'原先的纸片记录'});
  assert.equal((await fetch(origin+'/api/images/example')).status,403);
  const example=await readFile(new URL('../examples/synthetic-handwriting.png',import.meta.url),'base64');
  assert.ok((await (await get('images/example')).json()).page==='data:image/png;base64,'+example);
  const {imageReview:r}=await ok('images/read',visionInput);
  assert.equal(r.questions.length,1);
  assert.equal(r.text,photoText);
  assert.equal(r.pages,undefined);
  const workbench=await (await get('workbench')).json();
  assert.equal(workbench.current,false);
  assert.deepEqual(workbench.imageReview,r);
  assert.equal((await get('images/pages')).status,409);
  assert.equal((await fetch(origin+'/api/images/pages',{headers:{'x-picture-id':r.id}})).status,403);
  const privateCopy=await get('images/pages',{'x-picture-id':r.id});
  assert.equal(privateCopy.headers.get('cache-control'),'no-store');
  assert.deepEqual((await privateCopy.json()).pages,cleanPages([photoData]));
  for (const route of ['publish','preview-target','mfa','import-text','workbench/reset','organize-stream']) {
    assert.equal((await api(route,{...edit,revision:previous.revision})).status,409);
  }
  assert.equal((await api('images/confirm',{...pictureRef(r),confirmed:true})).status,409);
  const discard=await ok('images/discard',pictureRef(r));
  assert.equal(discard.sourceId,previous.sourceId);
  assert.equal((await get('images/pages',{'x-picture-id':r.id})).status,409);
  assert.equal(remote,0);
});

test('vision requires scoped permission, tracks revisions and follows up with text only',async t=>{
  const calls=[];
  const {api,ok,origin,headers}=await gui(t,{
    aiFactory:()=>({reviewImage:async input=>{
      calls.push(input);
      if (calls.length===1) return {text:photoText,questions:[{quote:'B 15.60',question:'这个读数的单位是什么？'}],understanding:'纸条长度。'};
      if (calls.length===2) return {text:'不允许改写 999',questions:[{quote:'同前',question:'“同前”指的是哪一组？'}]};
      return {questions:[],understanding:'已经补充。'};
    }}),
  });
  const input={mode:'vision',pages:[photoData,photoData],ai:photoAi,notes:'虚构说明'};
  for (const bad of [input,{...input,mode:'local',shareImages:true},{...input,shareImages:true,ai:{...photoAi,campusOnly:false}},
    {...input,shareImages:true,ai:{...photoAi,baseUrl:'https://not-the-campus.invalid/v1'}},
    {...input,shareImages:true,pages:['https://external.invalid/a.png']}]) {
    assert.equal((await api('images/read',bad)).status,400);
  }
  assert.equal(calls.length,0);
  const {imageReview:r}=await ok('images/read',{...input,shareImages:true});
  assert.equal((await api('images/read',{...input,mode:'local'})).status,409);
  assert.equal(calls[0].pages.length,2);
  assert.deepEqual(Object.keys(calls[0]).sort(),['notes','pages']);
  const first={...pictureRef(r),ai:photoAi,shareText:true,responses:[{id:1,kind:'answer',answer:'同前'}]};
  const {imageReview:next}=await ok('images/check',first);
  assert.equal(next.text,photoText+'（补充：同前）');
  assert.equal(next.questions[0].quote,'同前');
  assert.equal((await api('images/check',first)).status,409);
  const {imageReview:last}=await ok('images/check',{...pictureRef(next),responses:[{id:1,kind:'answer',answer:'指 A 的 mm'}],ai:photoAi,shareText:true});
  assert.equal(last.questions.length,0);
  assert.equal(last.history.length,2);
  assert.doesNotMatch(JSON.stringify(calls.slice(1)),/base64|15\.68|fictional-image-key|pages|image_url/);
  assert.equal((await api('images/confirm',pictureRef(last))).status,409);
  const confirmed=await ok('images/confirm',{...pictureRef(last),confirmed:true});
  assert.match(confirmed.bundle.resultsHtml,/15\.60（补充：同前）（补充：指 A 的 mm）/);
  assert.doesNotMatch(JSON.stringify(confirmed.bundle),/999|已经补充|哪一组|虚构说明|base64/);
  assert.equal((await api('images/confirm',{...pictureRef(last),confirmed:true})).status,409);
  const logs=await (await fetch(origin+'/api/logs',{headers})).json();
  assert.doesNotMatch(logs.content,/虚构说明|纸条|15\.60|同前|base64|fictional-image-key|哪一组/);
  await ok('workbench/reset',{revision:confirmed.revision,sourceId:confirmed.sourceId});
  assert.equal((await fetch(origin+'/api/images/pages',{headers:{...headers,'x-picture-id':r.id}})).status,409);
});

test('results-only photos retain a blank corner and every data row without a Markdown divider',async t=>{
  const source='# 虚构纸卡读数\n\n|  | I240/I220 | I240 |\n| 甲 | 1.13 | 32.10 |\n| 乙 | 1.13 | 44.30 |\n\n记录日期：2024年3月7日';
  const seen=[];
  const {ok}=await gui(t,{aiFactory:()=>({reviewImage:async input=>{
    seen.push(input);
    return {text:source,questions:[]};
  }})});
  const {imageReview:review}=await ok('images/read',{...visionInput,resultsOnly:true});
  assert.equal(seen[0].resultsOnly,true);
  assert.equal(seen[0].pages.length,1);
  assert.equal(review.text,source);
  assert.equal(review.questions.length,1);
  assert.equal(review.questions[0].quote,'I240');
  assert.equal(review.questions[0].offset,review.questions[0].row.lastIndexOf('I240'));
  const responses=[{id:1,kind:'answer',answer:'纸面亮度，单位为 cd/m²'}];
  const {imageReview:next}=await ok('images/check',{...pictureRef(review),responses});
  assert.equal(next.questions.length,0);
  assert.match(next.text,/\| I240\/I220 \| I240（补充：纸面亮度，单位为 cd\/m²） \|/);
  const {bundle,pictures}=await ok('images/confirm',{...pictureRef(next),confirmed:true});
  assert.equal(pictures.original,source);
  assert.equal(bundle.metadata.title,'虚构纸卡读数');
  assert.equal(bundle.procedureHtml,'');
  assert.doesNotMatch(bundle.resultsHtml,/Components/);
  assert.match(bundle.resultsHtml,/<table[\s\S]+甲[\s\S]+32\.10[\s\S]+乙[\s\S]+44\.30[\s\S]+2024年3月7日/);
  assert.equal(bundle.resultsHtml.match(/1\.13/g)?.length,2);
  assert.equal(seen.length,1);
});

test('photo attachment is explicit, sanitized, read back and skipped on a duplicate save',async t=>{
  const content=Buffer.from(cleanPages([photoData])[0].split(',')[1],'base64');
  const tag=createHash('sha256').update(content).digest('hex').slice(0,12);
  const mock=makeBackupMock(content,'记录图-1-'+tag+'.png');
  const {ok,api,workRoot}=await gui(t,{
    aiFactory:photoFactory,
    sessionFactory:()=>({login:async()=>({authenticated:true})}),
    publish:opts=>publishDocxHeadless({bundle:opts.bundle,expId,title:opts.title,keywords:opts.keywords,
      baseUrl:'https://paper.invalid',cookieHeader:dummyValue,fetchImpl:mock.fetchImpl,attachSource:opts.attachSource,
      extraAttachmentPaths:opts.extraAttachmentPaths,verify:true,previewOnly:opts.previewOnly,skipUnchanged:opts.skipUnchanged}),
  });
  const {imageReview:r}=await ok('images/read',visionInput);
  const {imageReview:checked}=await ok('images/check',{...pictureRef(r),responses:answerUnit});
  assert.equal(checked.questions.length,0);
  const result=await ok('images/confirm',{...pictureRef(checked),confirmed:true});
  assert.equal(result.bundle.metadata.title,'纸条备份');
  assert.equal(result.bundle.media.length,0);
  assert.match(result.bundle.resultsHtml,/B 15\.60 mm/);
  assert.deepEqual(result.bundle.materialsRows.map(row=>row[0]),['纸条','直尺']);
  assert.deepEqual(await readdir(workRoot),[]);
  const job={...edit,credentials,revision:result.revision,title:result.bundle.metadata.title,
    keywords:result.bundle.metadata.keywords,rows:result.bundle.materialsRows};
  assert.equal((await api('publish',{...job,revision:result.revision-1})).status,409);
  const plan=await ok('preview-target',{...job,attachSource:true});
  assert.ok(plan.previewOnly);
  assert.equal(mock.uploaded.length,0);
  assert.equal(mock.state.draft,null);
  assert.ok((await ok('publish',job)).report.verified);
  assert.equal(mock.uploaded.length,0);
  const sent=await ok('publish',{...job,attachSource:true});
  assert.ok(sent.report.verified && sent.report.receiptConfirmed);
  assert.equal(mock.uploaded.length,1);
  assert.ok((await ok('publish',{...job,attachSource:true})).unchanged);
  assert.equal(mock.uploaded.length,1);
  assert.equal(mock.state.calls.filter(c=>c.route==='experiment/save-experiment').length,2);
  assert.equal((await readdir(workRoot,{recursive:true})).filter(f=>f.endsWith('.png')).length,0);
});

test('blank handwriting remains editable and provider errors cannot reveal private data',async t=>{
  const {ok,api}=await gui(t,{aiFactory:()=>({reviewImage:async input=>{if(input.pages)return {text:'',questions:[]};throw Error('fictional-image-key');}})});
  assert.equal((await api('images/read',{...visionInput,mode:'local'})).status,400);
  const {imageReview:r}=await ok('images/read',visionInput);
  assert.equal(r.text,'');
  assert.equal((await api('images/confirm',{...pictureRef(r),confirmed:true})).status,400);
  const failed=await api('images/check',{...pictureRef(r),text:photoText,responses:[],shareText:true,ai:photoAi});
  assert.equal(failed.status,400);
  assert.doesNotMatch(await failed.text(),/fictional-image-key/);
  const manual=await ok('images/confirm',{...pictureRef(r),text:'结果：字迹不清，未录入数字。',confirmed:true});
  assert.match(manual.bundle.resultsHtml,/字迹不清/);
});

test('stopping image inference prevents a late response from committing a new draft',async t=>{
  const started=Promise.withResolvers();
  const {api,ok,origin,headers}=await gui(t,{aiFactory:()=>({
    async reviewImage(input,{signal}) {
      started.resolve();
      await once(signal,'abort');
      return {text:photoText,questions:[]};
    },
  })});
  const work=api('images/read',{mode:'vision',pages:[photoData],shareImages:true,ai:photoAi});
  await started.promise;
  assert.deepEqual(await ok('organize/cancel'),{cancelled:true});
  const response=await work;
  assert.equal(response.status,400);
  assert.match((await response.json()).error,/已停止/);
  const state=await (await fetch(origin+'/api/workbench',{headers})).json();
  assert.equal(state.current,false);
  assert.equal(state.imageReview,undefined);
});

test('explicit folder launches use session-only credentials, fixed destinations and no disk changes',async t=>{
  const dir=await mkdtemp(path.join(testDirectory,'.test-credentials-'));
  const source={'api.txt':photoAi.apiKey,'base_url.txt':photoAi.baseUrl+'/','eln_password.txt':'账号：demo-account\r\n密码：p:ass$word!\r\n'};
  t.after(async()=>{for (const name of Object.keys(source)) await unlink(path.join(dir,name));await rmdir(dir);});
  for (const [name,value] of Object.entries(source)) await writeFile(path.join(dir,name),value);
  const session=await loadSessionStores(dir,[photoAi.baseUrl]);
  assert.equal((await session.store.load()).password,'p:ass$word!');
  const {ok,api}=await gui(t,session);
  assert.deepEqual(await ok('credentials/status'),{saved:true,temporary:true});
  const key=await ok('ai-key/status');
  assert.deepEqual(key,{saved:true,temporary:true,available:false,baseUrl:photoAi.baseUrl,model:''});
  assert.equal((await api('credentials/save',credentials)).status,400);
  assert.equal((await api('ai-key/save',photoAi)).status,400);
  await ok('credentials/clear');await ok('ai-key/clear');
  assert.equal(await session.store.has(),false);
  assert.equal(await session.aiKeyStore.has(),false);
  for (const [name,value] of Object.entries(source)) assert.equal(await readFile(path.join(dir,name),'utf8'),value);
  await writeFile(path.join(dir,'base_url.txt'),'https://outside.invalid');
  await assert.rejects(loadSessionStores(dir,[photoAi.baseUrl]),/本机配置/);
  const optional=()=>loadSessionStores(dir,[photoAi.baseUrl],{independent:true});
  const loginOnly=await optional();
  assert.equal(await loginOnly.store.has(),true);
  assert.equal(loginOnly.aiKeyStore,undefined);
  await writeFile(path.join(dir,'eln_password.txt'),'incomplete');
  assert.deepEqual(await optional(),{});
  await writeFile(path.join(dir,'base_url.txt'),photoAi.baseUrl);
  const providerOnly=await optional();
  assert.equal(await providerOnly.aiKeyStore.has(),true);
  assert.equal(providerOnly.store,undefined);
});

test('read-only planning is separate from publication and can reuse a selected draft session',async t=>{
  const calls=[];
  const {ok,api}=await gui(t,{
    sessionFactory:()=>({login:async()=>({authenticated:true})}),
    targets:async()=>({books:[],drafts:[{expId,status:'draft'}]}),
    publish:async options=>{
      calls.push(options);
      return options.previewOnly ? {previewOnly:true,saved:false,verified:false,add:['design']} : {verified:true};
    }
  });
  const {revision}=await ok('import',paperBridgeDocx(),'bridge.docx');
  const target={type:'draft',value:expId};
  const request={...edit,target,revision,keepTargetMetadata:true,reuseExistingImages:true};
  assert.equal((await api('preview-target',{...request,target:{type:'new',value:'2'}})).status,400);
  assert.equal((await api('preview-target',{...request,revision:revision+1})).status,409);
  assert.equal(calls.length,0);
  assert.ok((await ok('preview-target',{...request,credentials,target:{type:'draft'}})).selectTarget);
  const plan=await ok('preview-target',request);
  assert.ok(plan.previewOnly && !plan.published);
  assert.deepEqual(plan.report.add,['design']);
  assert.equal(calls[0].previewOnly,true);
  assert.equal(calls[0].keepTargetMetadata,true);
  assert.equal(calls[0].reuseExistingImages,true);
  const result=await ok('publish',request);
  assert.ok(result.published);
  assert.equal(calls.length,2);
  assert.equal(calls[1].skipUnchanged,true);
  assert.equal(calls[1].expId,calls[0].expId);
  assert.equal(calls[1].authSession,calls[0].authSession);
  assert.ok(!calls[1].previewOnly);
});

test('the workbench distinguishes matching readback without a save from a publication',async t=>{
  const {ok}=await gui(t,{sessionFactory:()=>({login:async()=>({authenticated:true})}),publish:async options=>{
    assert.equal(options.skipUnchanged,true);
    return {verified:true,saved:false,unchanged:true};
  }});
  const {revision}=await ok('import',paperBridgeDocx(),'bridge.docx');
  const result=await ok('publish',{...edit,credentials,revision});
  assert.equal(result.published,false);
  assert.equal(result.unchanged,true);
  assert.equal(result.report.saved,false);
});

test('manual heading moves include subordinate contents, support reordering and escape text and captions',async t=>{
  const {ok,api}=await gui(t);
  const original=await ok('import',paperBridgeDocx(),'bridge.docx');
  const moved=await ok('blocks/move',{blockId:'D1',section:'purpose',withChildren:true,revision:original.revision});
  assert.equal(moved.blocks.designBlocks.length,0);
  assert.deepEqual(moved.blocks.purposeBlocks.slice(-4).map(b=>b.id),['D1','D2','D3','D4']);
  const up=await ok('blocks/move',{blockId:'D3',section:'purpose',direction:'up',revision:moved.revision});
  assert.deepEqual(up.blocks.purposeBlocks.slice(-4).map(b=>b.id),['D1','D3','D2','D4']);
  const down=await ok('blocks/move',{blockId:'D3',section:'purpose',direction:'down',revision:up.revision});
  assert.deepEqual(down.blocks.purposeBlocks,moved.blocks.purposeBlocks);
  const edited=await ok('blocks/edit',{blockId:'D2',text:'<b>纸桥</b>\n第二段',revision:down.revision});
  assert.match(edited.bundle.purposeHtml,/&lt;b&gt;纸桥/);
  assert.doesNotMatch(edited.bundle.purposeHtml,/<b>纸桥/);
  const captioned=await ok('blocks/edit',{blockId:'D4',text:'原图 <纸桥>',revision:edited.revision});
  assert.match(captioned.bundle.purposeHtml,/&lt;纸桥&gt;/);
  assert.equal(captioned.blocks.purposeBlocks.at(-1).caption,'原图 <纸桥>');
  assert.equal((await api('blocks/edit',{blockId:'D2',text:'stale',revision:moved.revision})).status,409);
  const undo=await ok('bundle/undo',{revision:captioned.revision});
  assert.deepEqual(undo.bundle,edited.bundle);
});

test('stream interruption exposes only checkpoint progress and can resume matching batches without resending completed text',async t=>{
  const batches=[];
  const model=http.createServer(async(req,res)=>{
    const chunks=[];
    for await (const chunk of req) chunks.push(chunk);
    const input=JSON.parse(JSON.parse(Buffer.concat(chunks)).messages.at(-1).content);
    batches.push(input.batch);
    if (batches.length===2) return res.writeHead(400).end('private provider response');
    const answer={design:input.items.filter(i=>i.sourceId).map(i=>i.sourceId)};
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(answer)}}]}));
  });
  model.listen(0,'127.0.0.1');
  await once(model,'listening');
  t.after(()=>new Promise(resolve=>model.close(resolve)));
  const {ok,api,origin,headers}=await gui(t);
  const ai={baseUrl:'http://127.0.0.1:'+model.address().port,model:'paper',apiKey:'fictional-private-token'};
  const load=async()=> (await fetch(origin+'/api/workbench',{headers})).json();
  const run=async body=>{
    const events=[];
    for await(const event of ndjson(await api('organize-stream',{ai,mode:'structure',...body}))) events.push(event);
    return events;
  };
  const text=Array.from({length:90},(_,i)=>'纸桥标记 '+i+' 号。').join('\n');
  const initial=await ok('import-text',{text});
  const interrupted=await run({revision:initial.revision,progressOnly:true});
  assert.ok(interrupted.slice(0,-1).some(e=>e.type==='batch_done'));
  assert.doesNotMatch(JSON.stringify(interrupted.slice(0,-1)),/纸桥|bundle|resume|auditNotes|explanation|warnings/);
  assert.equal(interrupted.at(-1).type,'error');
  assert.match(interrupted.at(-1).message,/HTTP 400/);
  assert.doesNotMatch(JSON.stringify(interrupted),/private provider|fictional-private-token/);
  const state=await load();
  assert.deepEqual(state.resume,{mode:'structure',completedBatches:1,totalBatches:2});
  assert.equal(state.blocks.designBlocks.length+state.blocks.procedureBlocks.length,90);
  assert.equal(state.checkpoint,undefined);
  const retry={mode:'structure',revision:state.revision,retry:true,resume:true};
  for (const change of [{ai:{...ai,model:'different'}},{ai:{...ai,reasoningEffort:'high'}},{edits:edit},{supplementalNotes:'新要求'},{mode:'polish'},{routingOnly:true}]) {
    assert.equal((await api('organize-stream',{ai,...retry,...change})).status,409);
  }
  assert.deepEqual(batches,[1,2]);
  const done=(await run({...retry,progressOnly:true})).at(-1);
  assert.equal(done.type,'done');
  assert.equal(done.resume,null);
  assert.deepEqual(done.history,[]);
  assert.equal(done.explanation,undefined);
  assert.equal(done.warnings,undefined);
  assert.match(done.displayFields.abstractHtml,/纸桥/);
  assert.equal(done.blocks.designBlocks.length,90);
  assert.equal(done.blocks.procedureBlocks.length,0);
  assert.deepEqual(batches,[1,2,2]);
  assert.deepEqual((await ok('bundle/undo',{revision:done.revision})).bundle,initial.bundle);
  assert.equal((await api('organize-stream',{ai,...retry})).status,409);
});

test('stale move, undo and publish are rejected before any form edit or login across same-name imports', async t => {
  let logins = 0, writes = 0;
  const {api,ok,origin,headers} = await gui(t, {
    sessionFactory() { logins++; return {login:async()=>({authenticated:true})}; },
    publish:async () => { writes++; return {verified:true}; },
  });
  const first = await ok('import-text',{text:'折叠虚构红纸片。',fileName:'纸片.txt'});
  const second = await ok('import-text',{text:'折叠虚构蓝纸片。',fileName:'纸片.txt'});
  assert.ok(Number.isInteger(first.revision) && second.revision > first.revision);
  assert.notEqual(second.sourceId,first.sourceId);
  const blockId = second.blocks.procedureBlocks[0].id;
  for (const [route, body] of [['blocks/move',{blockId,section:'results',edits:edit}],
      ['bundle/undo',{edits:edit}], ['publish',{...edit,credentials}]]) {
    const response = await api(route,{...body,revision:first.revision});
    assert.equal(response.status,409);
    assert.deepEqual(await response.json(),{error:'预览内容已变更，请先核对最新预览后再操作。'});
  }
  assert.equal(logins+writes,0);
  const current = await (await fetch(origin+'/api/workbench',{headers})).json();
  assert.deepEqual(current.bundle,second.bundle);
  assert.equal(current.revision,second.revision);
  const moved = await ok('blocks/move',{blockId,section:'results',revision:current.revision});
  assert.ok(moved.revision > current.revision);
  const undone = await ok('bundle/undo',{revision:moved.revision});
  assert.ok(undone.revision > moved.revision);
  assert.deepEqual(undone.bundle,second.bundle);
});

test('a publish-time pre-write MFA challenge resumes the original session, source and duplicate policy', async t => {
  let sessions = 0, attempts = 0, writes = 0;
  const session = {async login(answer) {
    if (answer) assert.deepEqual(answer,{mfaCodeInfo:{attempt:'virtual',code:'1234'}});
    return {authenticated:true};
  }};
  const {ok,api} = await gui(t,{
    sessionFactory() { sessions++; return session; },
    async publish(options) {
      assert.equal(options.authSession,session);
      assert.equal(options.allowDuplicateAttachmentNames,true);
      assert.equal(options.attachSource,true);
      assert.equal(options.title,edit.title);
      assert.equal(await readFile(options.originalSourcePath,'utf8'),'核对虚构纸片折线。');
      if (++attempts === 1) return {mfaRequired:true,email:'f***@example.invalid',codeInfo:{attempt:'virtual'},isVerifyCodeSend:true};
      writes++;
      return {verified:true};
    },
  });
  const {revision} = await ok('import-text',{text:'核对虚构纸片折线。'});
  const challenge = await ok('publish',{...edit,revision,credentials,attachSource:true,allowDuplicateAttachmentNames:true});
  assert.deepEqual(challenge,{mfaRequired:true,email:'f***@example.invalid',isVerifyCodeSend:true});
  assert.equal(writes,0);
  const done = await ok('mfa',{code:'1234'});
  assert.equal(done.published,true);
  assert.ok(done.revision > revision);
  assert.deepEqual([attempts,sessions,writes],[2,1,1]);
  assert.equal((await api('mfa',{code:'1234'})).status,400);
});

test('removing a staged attachment forgets its ID across refreshes and only unlinks that file', async t => {
  const {origin, api, ok, headers, workRoot} = await gui(t);
  await ok('import-text',{text:'折叠虚构纸片。'});
  const first = await ok('attachment', Buffer.from('A'),'纸片甲.txt');
  const second = await ok('attachment', Buffer.from('B'),'纸片乙.txt');
  const [folder] = await readdir(workRoot);
  const staged = entry => path.join(workRoot,folder,entry.id,entry.name);
  assert.equal((await api('attachment/remove',{id:'../纸片乙.txt'})).status,400);
  assert.deepEqual(await ok('attachment/remove',{id:first.id}),{removed:true});
  await assert.rejects(readFile(staged(first)),{code:'ENOENT'});
  assert.equal(await readFile(staged(second),'utf8'),'B');
  const state = await (await fetch(origin+'/api/workbench',{headers})).json();
  assert.deepEqual(state.attachments,[{id:second.id,name:second.name}]);
});

test('workbench serves local assets and binds Host, Origin and token on each API request', async t => {
  const {app,origin,headers} = await gui(t);
  const index = await fetch(app.url);
  assert.equal(index.status,200);
  assert.match(index.headers.get('content-security-policy'), /default-src 'none'/);
  const html = await index.text();
  assert.match(html,/保存草稿/);
  assert.doesNotMatch(html,/只调整分栏|127\.0\.0\.1|localhost|AI 仅逐句润色|日志计数/);
  assert.doesNotMatch(html,/(?:href|src)="https?:|\s(onclick|onsubmit)=/i);
  assert.equal((await fetch(origin + '/')).status,403);
  for (const asset of ['/app.js','/style.css','/photo-review.css','/image-panel.js']) assert.equal((await fetch(origin + asset)).status,200);
  for (const overrides of [{'x-local-token':''},{'x-local-token':'x'.repeat(64)},{origin:'null'},{origin:'http://example.invalid'},{origin:''}]) {
    const r = await fetch(origin + '/api/credentials/status',{method:'POST',headers:{...headers,...overrides}});
    assert.equal(r.status,403);
  }
  const wrongHost = http.request(origin + '/api/credentials/status',{method:'POST',headers:{...headers,host:'outside.invalid'}});
  const received = once(wrongHost,'response'); wrongHost.end('{}');
  const [res] = await received; res.resume();
  assert.equal(res.statusCode,403);
  assert.equal((await fetch(origin + '/api/credentials/status')).status,405);
});

test('launcher entry emits exactly one ready handshake and exits on launcher stdin EOF', async () => {
  const entry = new Worker(new URL('../src/local-gui-server.mjs',import.meta.url), {
    stdin:true,stdout:true,stderr:true,argv:['--launcher'],env:{...process.env,LOCALAPPDATA:testDirectory},
  });
  try {
    const exit = once(entry,'exit');
    const [line] = await once(entry.stdout,'data');
    const ready = JSON.parse(line.toString());
    assert.deepEqual(Object.keys(ready),['ready','url','port']);
    assert.equal(ready.ready,true);
    assert.equal(new URL(ready.url).origin,'http://127.0.0.1:' + ready.port);
    assert.equal((await fetch(ready.url)).status,200);
    entry.stdin.end();
    assert.deepEqual(await exit,[0]);
  } finally { await entry.terminate(); }
});

test('GUI offline import, credential actions and optional blank AI make zero ELN calls; MFA retains original file choices', async t => {
  let logins = 0, publishes = 0;
  const source = await readFile(word);
  const {ok,api,store} = await gui(t, {
    sessionFactory(options) {
      let first = true;
      assert.deepEqual(options.credentials,credentials);
      return { async login(answer) {
        logins++;
        if (first) { first = false; return {mfaRequired:true,email:'f***@example.invalid',codeInfo:{attempt:'A'},isVerifyCodeSend:true}; }
        assert.deepEqual(answer,{mfaCodeInfo:{attempt:'A',code:'1234'}});
        await options.onMfaKey('fictional-device-key');
        return {authenticated:true};
      } };
    },
    async publish(options) {
      publishes++;
      assert.deepEqual(await readFile(options.originalDocxPath),source);
      assert.equal(await readFile(options.extraAttachmentPaths[0],'utf8'),'sample text');
      assert.deepEqual(options.bundle.materialsRows,edit.rows);
      assert.equal(options.bundle.metadata.title,edit.title);
      assert.equal(options.attachDocx,true);
      return {expId,verified:true,saved:true,readback:{materialRows:1,attachments:2}};
    },
  });
  assert.equal((await api('import',source,'../document.docx')).status,400);
  const imported = await ok('import',source,'虚构实验.docx');
  assert.match(imported.bundle.procedureHtml, /<table\b/);
  assert.match(imported.bundle.resultsHtml,/src="media\//);
  assert.ok(imported.bundle.media[0].base64);
  assert.deepEqual(await ok('organize',{ai:{enabled:true,baseUrl:''}}),{bundle:imported.bundle});
  assert.deepEqual(await ok('models',{ai:{enabled:false,baseUrl:'http://outside.invalid'}}),{models:[]});
  assert.deepEqual(await ok('credentials/save',credentials),{saved:true});
  assert.deepEqual(await ok('credentials/status'),{saved:true});
  const {id} = await ok('attachment',Buffer.from('sample text'),'synthetic.txt');
  assert.equal(logins,0);
  const challenge = await ok('publish',{...edit,attachDocx:true,attachmentIds:[id]});
  assert.deepEqual(challenge,{mfaRequired:true,email:'f***@example.invalid',isVerifyCodeSend:true});
  assert.equal(publishes,0);
  assert.equal((await api('mfa',{code:'12345'})).status,400);
  assert.equal((await ok('mfa',{code:'1234'})).published,true);
  assert.equal((await store.load()).mfaKey,'fictional-device-key');
  assert.equal(publishes,1);
  assert.equal((await api('mfa',{code:'1234'})).status,400);
  assert.deepEqual(await ok('credentials/clear'),{saved:false});
});

for (const type of ['draft','new']) test('GUI explicitly selects ' + type + ' after a read-only target list', async t => {
  const calls = [];
  const session = { async login() { calls.push('login'); } };
  const {ok,api} = await gui(t, { sessionFactory:() => session,
    async targets({authSession}) {
      assert.equal(authSession,session);
      calls.push('list');
      return {books:[{bookId:'17',name:'合成记录本'}],drafts:[{expId:'17',title:'草稿'}]};
    },
    async publish(options) {
      assert.equal(options.authSession,session);
      assert.equal(type === 'draft' ? options.expId : options.bookId,'17');
      assert.equal(options.createNewPage,type === 'new' ? true : undefined);
      calls.push('publish');
      return {verified:true,readback:{}};
    },
  });
  await ok('import',await readFile(word),'record.docx');
  const body = {...edit,credentials,target:{type,value:''}};
  assert.equal((await api('publish',{...body,target:{type,value:'17'}})).status,400);
  assert.deepEqual(calls,[]);
  assert.equal((await ok('publish',body)).selectTarget,true);
  assert.deepEqual(calls,['login','list']);
  assert.equal((await ok('publish',{...body,target:{type,value:'17'}})).published,true);
  assert.deepEqual(calls,['login','list','publish']);
});

test('GUI imports the on-disk Word and verifies a full publication through real Plug and ELN loopback HTTP', async t => {
  const mock = makeMock();
  const upstream = http.createServer(async (req,res) => {
    try {
      const url = new URL(req.url, 'http://' + req.headers.host);
      const route = url.searchParams.get('r') ?? url.pathname;
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      if (route === '/site/login-account') return res.writeHead(200,{'set-cookie':'ldap_check=0; Path=/'}).end('ok');
      if (route === '/site/login') return res.writeHead(200,{'set-cookie':'sims_u=fictional-plug; Path=/'}).end('{"status":1}');
      if (route === '/') return res.writeHead(200,{'set-cookie':'integle_session=fictional-session; Path=/'}).end('ok');
      if (route === 'site/is-login') return res.end('{"status":1}');
      if (route === 'experiment/get-exp-id-by-exp-num') return res.end(JSON.stringify({status:1,data:expId}));
      assert.match(req.headers.cookie,/integle_session=fictional-session/);
      const reply = await mock.handle(new Request(url,{method:req.method,headers:req.headers,body:chunks.length ? Buffer.concat(chunks) : undefined}));
      res.writeHead(reply.status,Object.fromEntries(reply.headers));
      res.end(Buffer.from(await reply.arrayBuffer()));
    } catch { res.writeHead(500).end(); }
  });
  upstream.listen(0,'127.0.0.1'); await once(upstream,'listening');
  t.after(() => new Promise(resolve => {upstream.close(resolve);upstream.closeAllConnections();}));
  const base = 'http://127.0.0.1:' + upstream.address().port;
  const {ok} = await gui(t,{connection:{authBase:base,elnBase:base}});
  await ok('import',await readFile(word),'synthetic.docx');
  const {report} = await ok('publish',{...edit,credentials});
  assert.equal(report.verified,true);
  assert.equal(report.readback.materialRows,1);
  assert.ok(report.readback.images >= 1 && report.readback.tables >= 1);
  assert.equal(mock.state.calls.filter(call => call.route === 'experiment/save-experiment').length,1);
});

test('connection test reports the MFA error, allows resending and counts targets after retrying the same session', async t => {
  const calls = [];
  const challenge = attempt => ({
    mfaRequired:true, isVerifyCodeSend:true, email:'f***@example.invalid', codeInfo:{attempt},
  });
  const {ok, api} = await gui(t, {
    sessionFactory({credentials: supplied}) {
      assert.deepEqual(supplied, credentials);
      calls.push('session');
      return {
        async login(answer) {
          if (!answer) return challenge('first');
          const {attempt, code} = answer.mfaCodeInfo;
          calls.push(attempt);
          if (code === '0000') throw new AuthError('邮箱验证码不正确，请重新输入。');
          assert.equal(code,'1234');
          return {authenticated:true};
        },
        async resendMfa() { calls.push('resend'); return challenge('second'); },
      };
    },
    async targets() {
      calls.push('list');
      return {books:[{bookId:'9'}], drafts:[{expId:'14',status:'草稿'}, {expId:'15',status:'已锁定'}]};
    },
    async publish() { assert.fail('read-only connection test tried to publish'); },
  });
  const publicMfa = {mfaRequired:true, email:'f***@example.invalid', isVerifyCodeSend:true};
  assert.deepEqual(await ok('auth/test',{credentials}), publicMfa);
  const bad = await api('mfa',{code:'0000'});
  assert.equal(bad.status,401);
  assert.deepEqual(await bad.json(),{error:'邮箱验证码不正确，请重新输入。'});
  assert.deepEqual(await ok('mfa/resend'), publicMfa);
  assert.deepEqual(await ok('mfa',{code:'1234'}),{connected:true,bookCount:1,draftCount:1});
  assert.deepEqual(calls,['session','first','resend','second','list']);
});

test('one-session Cookie connection lists targets on loopback and can be reused for the selected draft', async t => {
  const browserCookie = 'integle_session=fictional-browser-session';
  const routes = [], sentCookies = [];
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain request */ }
    const route = new URL(req.url,'http://127.0.0.1').searchParams.get('r');
    routes.push(route);
    sentCookies.push(req.headers.cookie);
    const data = route === 'selection/get-book-list-template'
      ? {bookListData:[{id:9,book_code:'N999001',name:'蛋白纯化虚构本'}],templateData:[]}
      : {tableHtml:'<table><tr data-exp-id="41" data-exp-num="N999001-001" data-status="草稿"><td>纸模型</td></tr></table>'};
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({status:1,data}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => new Promise(done => { server.close(done); server.closeAllConnections(); }));
  const base = 'http://127.0.0.1:' + server.address().port;
  const store = {load() { assert.fail('cookie fallback read the DPAPI store'); }, save() { assert.fail('cookie was persisted'); }};
  let published = 0;
  const {ok, api} = await gui(t, { store, connection:{elnBase:base,authBase:base},
    sessionFactory() { assert.fail('cookie fallback initiated Plug login'); },
    async publish({expId, client}) {
      assert.equal(expId,'41');
      await client.requestDraftRoute('experiment-list/my',{body:new URLSearchParams({page:'1',limit:'30'})});
      published++;
      return {verified:true, readback:{}};
    },
  });
  await ok('import',await readFile(word),'fixture.docx');
  const mixed = await api('auth/test',{credentials,cookieHeader:browserCookie});
  assert.equal(mixed.status,400);
  const message = await mixed.text();
  assert.ok(!message.includes(browserCookie) && !message.includes(credentials.password));
  assert.deepEqual(routes,[]);
  assert.deepEqual(await ok('auth/test',{cookieHeader:browserCookie}), {connected:true,bookCount:1,draftCount:1});
  const body = {...edit, useTestedSession:true, target:{type:'draft',value:''}};
  const list = await ok('publish',body);
  assert.equal(list.selectTarget,true);
  assert.ok(!JSON.stringify(list).includes(browserCookie));
  assert.equal(list.drafts[0].expId,'41');
  assert.equal((await ok('publish',{...body,target:{type:'draft',value:'41'}})).published,true);
  assert.equal(published,1);
  assert.deepEqual(routes,['selection/get-book-list-template','experiment-list/my','selection/get-book-list-template','experiment-list/my','experiment-list/my']);
  assert.ok(sentCookies.every(cookie => cookie === browserCookie));
});

async function* ndjson(response) {
  assert.match(response.headers.get('Content-Type'),/^application\/x-ndjson\b/);
  let fragment = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = (fragment + chunk).split('\n');
    fragment = lines.pop();
    for (const line of lines) if (line) yield JSON.parse(line);
  }
  assert.equal(fragment, '');
}

test('an empty model structure leaves the source visible; checking it is read-only and applying a suggestion updates only the cited block', async t => {
  let target;
  const model = http.createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(JSON.parse(Buffer.concat(chunks)).messages.at(-1).content);
    const answer = input.items ? {procedureBlocks:[],resultsBlocks:[],materials:[],explanation:'模拟模型漏掉正文'} :
      {reply:'建议将原纸片对齐再折叠。',patches:[{op:'replace_block',id:target,block:'将虚构纸片对齐并折叠。'},
        {op:'replace_section',section:'results',blocks:[]}]};
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(answer)}}]}));
  });
  model.listen(0,'127.0.0.1');
  await once(model,'listening');
  t.after(()=>new Promise(resolve=>model.close(resolve)));
  const {ok,api,origin,headers} = await gui(t);
  const ai = {baseUrl:'http://127.0.0.1:'+model.address().port,model:'虚构折纸模型'};
  const state = await ok('import-text',{text:'折叠虚构纸片。\n观察到虚构纸片有折痕。'});
  target = state.blocks.procedureBlocks.find(block=>block.text === '折叠虚构纸片。').id;
  assert.match(state.bundle.resultsHtml,/折痕/);
  const terminal = async (route,body) => {
    let final;
    for await (const event of ndjson(await api(route,{ai,...body}))) final = event;
    return final;
  };
  const empty = await terminal('organize-stream',{mode:'structure',revision:state.revision});
  assert.equal(empty.type,'error');
  assert.match(empty.message,/未返回有效的步骤或结果正文/);
  assert.deepEqual(empty.bundle,state.bundle);
  assert.equal(empty.revision,state.revision);
  const check = await terminal('ai/chat-stream',{message:'请检查步骤与结果的归类，并说明哪些区块需要移动。 @'+target});
  assert.equal(check.type,'done'); assert.equal(check.appliedCount,0);
  assert.deepEqual(check.bundle,state.bundle);
  const reload = await (await fetch(origin+'/api/workbench',{headers})).json();
  assert.equal(reload.revision,state.revision);
  assert.deepEqual(reload.bundle,state.bundle);
  const applied = await terminal('ai/chat-stream',{message:'应用修改',revision:reload.revision});
  assert.equal(applied.type,'done',applied.message);
  assert.equal(applied.appliedCount,1);
  assert.ok(applied.revision > reload.revision);
  assert.match(applied.bundle.procedureHtml,/对齐并折叠/);
  assert.deepEqual(applied.blocks.resultsBlocks,state.blocks.resultsBlocks);
});

test('agent rules use token-bound GET and an explicit per-user override, with independent in-memory changes', async t => {
  const localAppData = await mkdtemp(path.join(testDirectory,'.test-rules-'));
  t.after(async () => {
    const settings = path.join(localAppData,'InELNAssistant');
    await rm(path.join(settings,'agent-override.md'),{force:true});
    await rmdir(settings).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(localAppData);
  });
  const a = await gui(t,{localAppData});
  const get = (app,headers = app.headers) => fetch(app.origin+'/api/agent-rules',{headers});
  assert.equal((await get(a,{})).status,403);
  assert.equal((await get(a,{...a.headers,origin:'http://outside.invalid'})).status,403);
  const defaults = await (await get(a,{'x-local-token':a.headers['x-local-token']})).json();
  assert.equal(defaults.custom,false);
  assert.equal(defaults.rules,await readFile(new URL('../prompts/agent.md',import.meta.url),'utf8'));
  assert.equal((await a.ok('agent-rules',{rules:'会话内虚构排版规则'})).custom,true);
  assert.deepEqual(await readdir(localAppData),[]);
  const persistent = '始终标注纸模型原稿中的修改';
  await a.ok('agent-rules',{rules:persistent,saveLocal:true});
  const saved = path.join(localAppData,'InELNAssistant','agent-override.md');
  assert.equal(await readFile(saved,'utf8'),persistent);
  const b = await gui(t,{localAppData});
  assert.equal((await (await get(b)).json()).rules,persistent);
  assert.deepEqual(await b.ok('agent-rules',{reset:true}),defaults);
  assert.equal(await readFile(saved,'utf8'),persistent);
  await b.ok('agent-rules',{reset:true,saveLocal:true});
  await assert.rejects(readFile(saved),{code:'ENOENT'});
  const c = await gui(t);
  assert.equal((await c.api('agent-rules',{rules:persistent,saveLocal:true})).status,400);
});

test('text import, reference, structure, local moves, scoped chat and undo share one document while retaining the original attachment', async t => {
  const text = '材料：虚构纸片\n拿出纸片。\n观察到虚构纸片有折痕。';
  let sourceRead;
  const {ok,api,origin,headers} = await gui(t,{
    sessionFactory:() => ({async login() {return {authenticated:true};}}),
    async publish(options) {
      assert.equal(options.attachSource,true);
      sourceRead = await readFile(options.originalSourcePath,'utf8');
      return {verified:true};
    },
    aiFactory:() => ({
      async structureDetailed(bundle,options) {
        assert.equal(options.agentRules,'按虚构纸模型核对');
        assert.equal(options.supplementalNotes,'纸片标签已更新');
        assert.match(options.referenceTemplate,/三线表/);
        assert.doesNotMatch(options.referenceTemplate,/9876|旧样品名/);
        const doc = bundleToBlocks(bundle);
        doc.metadata.title = '虚构折纸观察';
        return {...blocksToBundle(doc,bundle),explanation:'按操作和观测区分。',notes:['待补纸片来源。']};
      },
      async chatRevise(bundle,{message,scope,targetBlockIds,history}) {
        if (message === '为什么这样分？') {
          assert.deepEqual(history,[]);
          return {bundle,reply:'这里记载观察。',appliedCount:0,warnings:[]};
        }
        assert.equal(scope,'results');
        assert.ok(history.some(h=>h.content === '为什么这样分？'));
        const doc = bundleToBlocks(bundle);
        doc.resultsBlocks.find(b=>b.id === targetBlockIds[0]).text = '虚构折痕清晰。';
        return {...blocksToBundle(doc,bundle),reply:'已更新所选观察段。',appliedCount:1};
      },
    }),
  });
  const getState = async () => (await fetch(origin+'/api/workbench',{headers})).json();
  const terminal = async (route,body) => {
    let last;
    for await (const event of ndjson(await api(route,body))) last = event;
    assert.equal(last.type,'done',JSON.stringify(last));
    return last;
  };
  assert.equal((await getState()).current,false);
  assert.equal((await api('import-text',{text:'  '})).status,400);
  assert.equal((await api('import-text',{text,fileName:'../bad.txt'})).status,400);
  const template = await ok('template',Buffer.from('## 实验步骤\n|组分|体积|\n|---|---|\n|旧样品名|9876|'),'旧记录.md');
  assert.equal(template.tableCount,1);
  assert.ok(template.headingCount > 0);
  await ok('agent-rules',{rules:'按虚构纸模型核对'});
  const imported = await ok('import-text',{text,fileName:'虚构流水账.txt'});
  assert.deepEqual(imported.template,template);
  assert.match(imported.bundle.resultsHtml,/折痕/);
  const structured = await terminal('organize-stream',{mode:'structure',supplementalNotes:'纸片标签已更新'});
  assert.equal(structured.bundle.metadata.title,'虚构折纸观察');
  const movedId = structured.blocks.procedureBlocks.find(b=>b.text === '拿出纸片。').id;
  const moved = await ok('blocks/move',{blockId:movedId,section:'results'});
  assert.equal(moved.blocks.resultsBlocks.at(-1).id,movedId);
  const ask = await terminal('ai/chat-stream',{message:'为什么这样分？'});
  assert.equal(ask.appliedCount,0);
  assert.deepEqual(ask.bundle,moved.bundle);
  const patched = await terminal('ai/chat-stream',{message:'重写选中的观察段。',scope:'results',targetBlockIds:[movedId]});
  assert.equal(patched.appliedCount,1);
  assert.match(patched.bundle.resultsHtml,/虚构折痕清晰/);
  assert.deepEqual((await getState()).history,patched.history);
  const undone = await ok('bundle/undo');
  assert.deepEqual(undone.bundle,ask.bundle);
  assert.deepEqual(undone.history,patched.history);
  assert.deepEqual((await ok('bundle/undo')).bundle,structured.bundle);
  assert.deepEqual((await ok('bundle/undo')).bundle,imported.bundle);
  assert.equal((await api('bundle/undo')).status,409);
  await ok('publish',{...edit,credentials,attachSource:true});
  assert.equal(sourceRead,text);
  await ok('template/clear');
  assert.equal((await getState()).template,null);
  const reset = await ok('import',Buffer.from('# 虚构新记录\n记录纸片。'),'纸片.md');
  assert.deepEqual(reset.history,[]);
  assert.equal(reset.canUndo,false);
});

test('cancelling a streamed chat discards its unfinished patch and preserves the imported draft', async t => {
  const {api,ok,origin,headers} = await gui(t,{aiFactory:()=>({
    async chatRevise(bundle,{signal,onProgress}) {
      await onProgress({type:'activity',phase:'writing'});
      if (!signal.aborted) await once(signal,'abort',{signal:AbortSignal.timeout(3000)});
      return {bundle:{...bundle,resultsHtml:'<p>unfinished</p>'},appliedCount:1,reply:'fixture',warnings:[]};
    },
  })});
  const original = await ok('import-text',{text:'折叠虚构纸片。'});
  const events = ndjson(await api('ai/chat-stream',{message:'核对纸片'}));
  assert.equal((await events.next()).value.type,'activity');
  assert.deepEqual(await ok('organize/cancel'),{cancelled:true});
  assert.equal((await events.next()).value.type,'cancelled');
  const state = await (await fetch(origin+'/api/workbench',{headers})).json();
  assert.deepEqual(state.bundle,original.bundle);
  assert.deepEqual(state.history,[]);
});

test('annotated PDF goes through the workbench and local model over HTTP, retaining its source attachment and image after a scoped patch', async t => {
  const pdf = syntheticAnnotatedPdf();
  let request, seenSource;
  const model = http.createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    request = JSON.parse(Buffer.concat(chunks));
    const {targetBlockIds} = JSON.parse(request.messages.at(-1).content);
    const reply = {reply:'按手工复核记录整理了纸带颜色。',patches:[{op:'replace_block',id:targetBlockIds[0],
      block:{kind:'paragraph',text:'人工复核后的虚构纸带颜色为蓝色。'}}]};
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.end('data: '+JSON.stringify({choices:[{delta:{content:JSON.stringify(reply)}}]})+'\n\ndata: [DONE]\n\n');
  });
  model.listen(0,'127.0.0.1'); await once(model,'listening');
  t.after(()=>new Promise(done=>{model.close(done);model.closeAllConnections();}));
  const {ok,api} = await gui(t,{
    sessionFactory:()=>({async login(){return {authenticated:true};}}),
    async publish(options) {
      assert.equal(options.attachSource,true);
      assert.equal(path.basename(options.originalSourcePath),'虚构批注.pdf');
      seenSource = await readFile(options.originalSourcePath);
      return {verified:true};
    },
  });
  const template = await ok('template',pdf,'虚构版式.pdf');
  assert.ok(template.headingCount && template.tableCount);
  assert.doesNotMatch(template.summary,/虚构用户|纸带修改为蓝色/);
  const imported = await ok('import',pdf,'虚构批注.pdf');
  const annotated = imported.blocks.resultsBlocks.find(b=>b.text?.includes('纸带修改为蓝色'));
  assert.ok(annotated);
  const ai = {baseUrl:'http://127.0.0.1:'+model.address().port,model:'虚构模型'};
  let result;
  for await (const event of ndjson(await api('ai/chat-stream',{ai,message:'请将 @'+annotated.id+' 中的手改意见写成观察记录。',
    scope:'results',targetBlockIds:[annotated.id]}))) result = event;
  assert.equal(result.type,'done');
  assert.equal(result.appliedCount,1);
  assert.equal(request.stream,true);
  assert.match(JSON.parse(request.messages.at(-1).content).outline,/纸带修改为蓝色/);
  assert.ok(result.blocks.resultsBlocks.some(b=>b.text==='人工复核后的虚构纸带颜色为蓝色。'));
  assert.match(result.bundle.resultsHtml,/media\/pdf-image-1\.png/);
  assert.deepEqual(result.bundle.media,imported.bundle.media);
  await ok('publish',{...edit,credentials,attachSource:true});
  assert.deepEqual(seenSource,pdf);
});

test('source browser entry tries app mode then uses a shell-free default browser fallback', async () => {
  const calls = [], url = 'http://127.0.0.1:1234/?token=fictional';
  const opened = await openWorkbench(url,{platform:'win32',env:{ProgramFiles:'fixture'},launch(file,args,opts) {
    calls.push([path.basename(file),args]);
    assert.equal(opts.windowsHide,true);
    const emitter = new EventEmitter();
    emitter.unref = () => {};
    queueMicrotask(() => file === 'rundll32.exe' ? emitter.emit('spawn') : emitter.emit('error',new Error('fixture missing')));
    return emitter;
  }});
  assert.ok(opened);
  assert.deepEqual(calls,[['msedge.exe',['--app='+url]],['chrome.exe',['--app='+url]],['rundll32.exe',['url.dll,FileProtocolHandler',url]]]);
});

test('macOS opens the local page only if LaunchServices accepts it',async()=>{
  const url='http://127.0.0.1:1234/?token=fixture';
  for(const outcome of [0,1,null,'missing']){
    let detached=false,command;
    const result=await openWorkbench(url,{platform:'darwin',launch(file,args,options){
      command={file,args,options};
      const proc=new EventEmitter();
      proc.unref=()=>{detached=true;};
      queueMicrotask(()=>{
        if(outcome==='missing')return proc.emit('error',Error('missing'));
        proc.emit('spawn');proc.emit('exit',outcome);
      });
      return proc;
    }});
    assert.equal(command.file,'/usr/bin/open');
    assert.deepEqual(command.args,[url]);assert.equal(command.options.stdio,'ignore');
    assert.equal(detached,true);
    assert.equal(result,outcome===0);
  }
});

test('NDJSON exposes completed batches before finishing, cancels a busy run, and retains the last completed edit', async t => {
  let runs = 0;
  const {ok,api,origin,headers} = await gui(t, { aiFactory:() => ({
    async organizeDetailed(bundle,{signal,onProgress}) {
      if (++runs === 2) {
        assert.equal(bundle.metadata.title,'折纸虚构记录');
        return {bundle,summary:{updated:0},changes:[]};
      }
      const change = {section:'标题与关键词',before:bundle.metadata.title,after:'折纸虚构记录',status:'updated'};
      const first = {...bundle,metadata:{...bundle.metadata,title:change.after}};
      await onProgress({type:'batch_done',batch:1,totalBatches:2,section:change.section,completed:1,total:2,changes:[change],bundle:first});
      const wait = AbortSignal.any([signal,AbortSignal.timeout(5000)]);
      if (!wait.aborted) await once(wait,'abort');
      if (!signal.aborted) throw new Error('test timed out waiting for cancellation');
      throw signal.reason;
    },
  }) });
  const {bundle} = await ok('import',await readFile(word),'fictional.docx');
  const reader = ndjson(await api('organize-stream',{ai:{enabled:true}}));
  const {value:first} = await reader.next();
  assert.equal(first.type,'batch_done');
  assert.equal(first.changes[0].before,bundle.metadata.title);
  assert.equal(first.bundle.metadata.title,first.changes[0].after);
  assert.equal((await api('credentials/status')).status,409);
  assert.equal((await fetch(origin+'/api/organize/cancel',{
    method:'POST', headers:{...headers,'x-local-token':'invalid','content-type':'application/json'},body:'{}',
  })).status,403);
  assert.deepEqual(await ok('organize/cancel'),{cancelled:true});
  assert.equal((await reader.next()).value.type,'cancelled');
  assert.equal((await reader.next()).done,true);
  const again = ndjson(await api('organize-stream',{ai:{enabled:true}}));
  assert.equal((await again.next()).value.type,'done');
  assert.equal((await again.next()).done,true);
  assert.deepEqual(await ok('organize/cancel'),{cancelled:false});
});

test('log export also responds during a blocked draft publication and never repeats rejected paths or file names', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const {ok,api,origin,headers} = await gui(t,{
    sessionFactory:() => ({login:async()=>({authenticated:true})}),
    async publish({onLog,rememberSecret}) {
      assert.equal(typeof onLog,'function');
      assert.equal(typeof rememberSecret,'function');
      entered.resolve();
      await release.promise;
      return {verified:true};
    },
  });
  const privateName = 'UNPUBLISHED_SECRET_PROTEIN_XYZ';
  await ok('import',Buffer.from('虚构纸卡内容'),'纸卡'+privateName+'.txt');
  await ok('attachment',Buffer.from('sample bytes'),'note.'+privateName);
  assert.equal((await api(privateName+'?file='+privateName)).status,404);
  const publish = ok('publish',{...edit,credentials});
  try {
    await Promise.race([entered.promise,publish.then(()=>assert.fail('publication did not enter the hold'))]);
    for (const scope of ['all','warn']) {
      const response = await fetch(origin+'/api/logs?scope='+scope,{headers,signal:AbortSignal.timeout(2000)});
      assert.equal(response.status,200);
      const data = await response.json();
      assert.ok(data.summary.warnCount > 0);
      assert.match(data.content,/\[gui\.reject\]/);
      assert.ok(!data.content.includes(privateName));
      if (scope === 'all') {
        assert.match(data.content,/\[gui\.attachment\].*"extension":"other"/);
        assert.match(data.content,/\[gui\.import\]/);
      }
    }
  } finally {
    release.resolve();
    await publish;
  }
});

test('a lost streaming client records an error immediately while the AI operation is still unwinding', {timeout:5000}, async t => {
  const aborted = Promise.withResolvers(), release = Promise.withResolvers();
  const {ok,origin,headers} = await gui(t,{aiFactory:() => ({
    async organizeDetailed(bundle,{signal,onProgress}) {
      signal.addEventListener('abort',aborted.resolve,{once:true});
      await onProgress({type:'batch_start'});
      await release.promise;
      return {bundle};
    },
  })});
  await ok('import-text',{text:'纸卡试写。'});
  const request = http.request(origin+'/api/organize-stream',{method:'POST',agent:false,
    headers:{...headers,'content-type':'application/json'}});
  try {
    const connected = once(request,'response');
    request.end('{}');
    const [response] = await connected;
    await once(response,'data');
    response.destroy();
    await aborted.promise;
    const logs = await (await fetch(origin+'/api/logs?scope=warn',{headers})).json();
    assert.equal(logs.summary.errorCount,1);
    assert.match(logs.content,/\[ERROR\] \[gui\.stream_error\]/);
    assert.doesNotMatch(logs.content,/纸卡试写/);
  } finally { request.destroy(); release.resolve(); }
});

test('AI allowlist enforces token auth, persists per-user JSON, recovers from broken config and blocks client bypass', async t => {
  const localAppData = await mkdtemp(path.join(testDirectory, '.test-allowlist-'));
  const settings = path.join(localAppData, 'InELNAssistant');
  const savedFile = path.join(settings, 'ai-allowlist.json');
  t.after(async () => {
    await rm(savedFile, {force:true});
    await rmdir(settings).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(localAppData);
  });

  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({data: [{id: 'school-model'}]}));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const loopbackPort = server.address().port;
  const customLoopbackUrl = 'http://127.0.0.1:' + loopbackPort + '/school/v1';

  const a = await gui(t, {localAppData});
  const getAllowlist = (app, headers = app.headers) => fetch(app.origin + '/api/ai-allowlist', {headers});
  assert.equal((await getAllowlist(a, {})).status, 403);
  assert.equal((await getAllowlist(a, {...a.headers, origin: 'http://outside.invalid'})).status, 403);

  const initial = await (await getAllowlist(a)).json();
  assert.equal(initial.custom, false);
  assert.ok(initial.allowedBaseUrls.includes('http://console.cfff.fudan.edu.cn/token/v1'));
  assert.ok(initial.allowedBaseUrls.includes('https://console.cfff.fudan.edu.cn/token/v1'));

  // Forging body.ai.allowedBaseUrls cannot bypass server-side allowlist.
  const forged = await a.api('models', {
    ai: {baseUrl: 'https://outside.invalid/v1', allowedBaseUrls: ['https://outside.invalid/v1']},
  });
  assert.equal(forged.status, 400);
  assert.match((await forged.json()).error, /白名单|局域网地址/);

  // Session-only update ignores comments and blank lines without writing disk.
  const sessionOnly = await a.ok('ai-allowlist', {text: '# school comment\n\n' + customLoopbackUrl + '/\n'});
  assert.equal(sessionOnly.custom, true);
  assert.deepEqual(sessionOnly.allowedBaseUrls, [customLoopbackUrl]);
  assert.deepEqual(await readdir(localAppData), []);

  // Invalid allowlist entry is rejected cleanly.
  assert.equal((await a.api('ai-allowlist', {text: 'https://*.fudan.edu.cn/v1'})).status, 400);

  // Save persistently and reload in a fresh GUI instance.
  await a.ok('ai-allowlist', {text: customLoopbackUrl, saveLocal: true});
  const written = JSON.parse(await readFile(savedFile, 'utf8'));
  assert.deepEqual(written, {version: 1, allowedBaseUrls: [customLoopbackUrl]});

  const b = await gui(t, {localAppData});
  const loaded = await (await getAllowlist(b)).json();
  assert.equal(loaded.custom, true);
  assert.deepEqual(loaded.allowedBaseUrls, [customLoopbackUrl]);
  assert.deepEqual(await b.ok('models', {ai: {baseUrl: customLoopbackUrl}}), {models: ['school-model']});
  assert.deepEqual(requests, ['/school/v1/models']);

  // Hand-edited plain JSON array format is also supported.
  await writeFile(savedFile, JSON.stringify(['https://console.cfff.fudan.edu.cn/token/v1']));
  const c = await gui(t, {localAppData});
  assert.deepEqual((await (await getAllowlist(c)).json()).allowedBaseUrls, ['https://console.cfff.fudan.edu.cn/token/v1']);

  // Corrupted file reports clear error, and reset+saveLocal recovers cleanly.
  await writeFile(savedFile, '{not valid json');
  const d = await gui(t, {localAppData});
  const broken = await getAllowlist(d);
  assert.equal(broken.status, 400);
  assert.match((await broken.json()).error, /ai-allowlist\.json/);
  const recovered = await d.ok('ai-allowlist', {reset: true, saveLocal: true});
  assert.equal(recovered.custom, false);
  assert.deepEqual(recovered.allowedBaseUrls, initial.defaultAllowedBaseUrls);
  await assert.rejects(readFile(savedFile), {code: 'ENOENT'});

  // Route is logged without leaking allowlist URLs.
  const logs = await (await fetch(d.origin + '/api/logs?scope=all', {headers: d.headers})).json();
  assert.match(logs.content, /\/api\/ai-allowlist/);
  assert.doesNotMatch(logs.content, /console\.cfff\.fudan\.edu\.cn/);
});

test('campus key is opt-in, survives a restart without disclosure and stays separate from ELN',async t=>{
  const aiKeyStore=fakeStore(),secret='demo-only-campus-k-p37';
  const endpoint='http://console.cfff.fudan.edu.cn/token/v1';
  const other=endpoint.replace('http:','https:');
  const model='glm-5.3-flash';
  const received=[];
  const options={aiKeyStore,aiFactory:config=>{
    received.push({secretMatches:config.apiKey===secret,url:config.baseUrl,model:config.model});
    return {listModels:async()=>[model]};
  }};
  const a=await gui(t,options);
  assert.deepEqual(await a.ok('ai-key/status'),{saved:false,available:true});
  const manual={baseUrl:endpoint,apiKey:secret,model,campusOnly:true};
  assert.deepEqual(await a.ok('models',{ai:manual}),{models:[model]});
  assert.equal(await aiKeyStore.has(),false);
  await a.ok('credentials/save',credentials);
  const saved=await a.ok('ai-key/save',{...manual,baseUrl:endpoint+'/'});
  assert.deepEqual(saved,{saved:true,available:true,baseUrl:endpoint,model});
  assert.equal(await a.store.has(),true);
  await a.ok('credentials/clear');
  const b=await gui(t,options);
  assert.deepEqual(await b.ok('ai-key/status'),saved);
  const remembered={baseUrl:endpoint,model,campusOnly:true,useSavedKey:true};
  assert.deepEqual(await b.ok('models',{ai:remembered}),{models:[model]});
  assert.deepEqual(received,[0,1].map(()=>({secretMatches:true,url:endpoint,model})));
  for(const bad of [other,endpoint+'/else','http://127.0.0.1:8000/v1',endpoint+'?source=other','https://outside.invalid/v1']) {
    assert.equal((await b.api('models',{ai:{...remembered,baseUrl:bad}})).status,400);
    if(bad!==other) {
      assert.equal((await b.api('models',{ai:{...manual,baseUrl:bad}})).status,400);
      assert.equal((await b.api('ai-key/save',{...manual,baseUrl:bad})).status,400);
    }
  }
  assert.equal((await b.api('models',{ai:{...remembered,apiKey:'another'}})).status,400);
  assert.equal((await b.api('ai-key/save',{...manual,apiKey:'  '})).status,400);
  assert.equal(received.length,2);
  assert.equal((await b.ok('ai-key/save',{...manual,model:'echo-'+secret})).model,'');
  assert.equal((await b.ok('ai-key/status')).model,'');
  await b.ok('credentials/save',credentials);
  assert.deepEqual(await b.ok('ai-key/clear'),{saved:false,available:true});
  assert.equal(await b.store.has(),true);
  assert.equal((await b.api('models',{ai:remembered})).status,400);
  for(const {origin,headers} of [a,b]) for (const route of ['workbench','logs?scope=all','logs?scope=warn']) {
    const text=await (await fetch(origin+'/api/'+route,{headers})).text();
    assert.ok(!text.includes(secret) && !text.includes(credentials.password));
  }
});

test('a missing or broken key store never writes a cleartext replacement or reflects its exception',async t=>{
  const secret='fictional-error-private',baseUrl='https://console.cfff.fudan.edu.cn/token/v1';
  const a=await gui(t);
  assert.deepEqual(await a.ok('ai-key/status'),{saved:false,available:false});
  assert.equal((await a.api('ai-key/save',{baseUrl,apiKey:secret})).status,400);
  const fail=async()=>{throw Error(secret);};
  const b=await gui(t,{aiKeyStore:{has:async()=>true,load:fail,save:fail,clear:fail}});
  for (const route of ['ai-key/save','ai-key/status','ai-key/clear','models']) {
    const res=await b.api(route,{apiKey:secret,baseUrl,ai:{baseUrl,useSavedKey:true}});
    assert.equal(res.status,400);
    assert.ok(!(await res.text()).includes(secret));
  }
  assert.ok(!(await (await fetch(b.origin+'/api/logs',{headers:b.headers})).text()).includes(secret));
});

test('new record clears the prior text, template and attachments and never resets a newer tab',async t=>{
  const {ok,api,origin,headers}=await gui(t);
  const state=async()=> (await fetch(origin+'/api/workbench',{headers})).json();
  const previous=await ok('import-text',{text:'# 一号纸卡\n实验操作\n折叠纸卡。\n结果与讨论\n末端齐平。'});
  await ok('template',Buffer.from('# 纸桥\n## 操作\n对折。'),'paper.md');
  await ok('attachment',Buffer.from('virtual note'),'note.txt');
  assert.equal((await state()).attachments.length,1);
  assert.equal((await api('workbench/reset',{revision:previous.revision,sourceId:'other-source'})).status,409);
  assert.equal((await state()).sourceId,previous.sourceId);
  const empty=await ok('workbench/reset',{revision:previous.revision,sourceId:previous.sourceId});
  assert.equal(empty.current,false);
  assert.equal(empty.template,null);
  assert.equal((await state()).current,false);
  const next=await ok('import-text',{text:'第二份纸桥记录。'});
  assert.ok(next.revision>previous.revision);
  assert.deepEqual(next.attachments,[]);
  assert.ok(!JSON.stringify(next).includes('一号纸卡'));
  assert.equal((await api('publish',{...edit,revision:previous.revision})).status,409);
});

test('review groups only actionable discrepancies and drops routine notes and duplicate details',()=>{
  const routine=['研究者待补','建议补充标题','已保留原稿','原有数字出现次数增加：2','建议检查组别','已按关键词将疑似实验结果归入结果区，请核对'];
  assert.deepEqual(reviewIssues({auditNotes:routine}),[]);
  const conflict='冲突：@P3 与 @R4 对同一张纸的颜色记录不同。';
  const groups=reviewIssues({auditNotes:[...routine,conflict,conflict,'图片无法读取','字形缺少','缺少 ToUnicode',
    '原记录数值减少或遗漏：5，范围待查','出现原记录未记载或重复的数值：18，原稿未找到这些数值。']});
  assert.deepEqual(groups.map(i=>i.title),['原稿中有不一致的记录','有图片未能导入','部分文字可能未识别','数字与原稿有差异']);
  assert.deepEqual(groups.map(i=>i.details.length),[1,1,1,2]);
});

test('one native overview presents a single copy and moves smoothly across old heading boundaries',async t=>{
  const {ok,api}=await gui(t);
  const preview=await ok('import-text',{text:'# 纸卡\n## 摘要\n已有概述。\n## 一、实验目的\n为什么做。\n## Experimental Design\n如何比较。\n## 操作步骤\n执行了折叠。\n## 结果与讨论\n观察到折痕。'});
  const initial=preview.displayFields.abstractHtml;
  assert.match(initial,/已有概述[\s\S]*为什么做[\s\S]*如何比较/);
  assert.doesNotMatch(initial,/实验目的|Experimental Design/);
  assert.equal(initial.split('为什么做').length,2);
  assert.equal(preview.displayLabels.O1,'');
  const moved=await ok('blocks/move',{revision:preview.revision,section:'abstract',nativeView:true,blockId:'O2',direction:'up'});
  assert.match(moved.displayFields.abstractHtml,/为什么做[\s\S]*已有概述[\s\S]*如何比较/);
  assert.equal(moved.bundle.procedureHtml,preview.bundle.procedureHtml);
  assert.equal((await api('blocks/move',{revision:moved.revision,section:'abstract',nativeView:true,blockId:'O2',direction:'up'})).status,400);
  const undo=await ok('bundle/undo',{revision:moved.revision});
  assert.equal(undo.displayFields.abstractHtml,initial);
});

test('campus requests use guarded effort and the two editable rules, without accepting client tool overrides',async t=>{
  const calls=[];
  const {origin,api,ok,headers}=await gui(t,{aiFactory:config=>({
    async structureDetailed(bundle,options){calls.push({config,options});return {bundle};},
  })});
  const state=await (await fetch(origin+'/api/agent-rules',{headers})).json();
  assert.ok(state.skill.startsWith('---'));
  assert.deepEqual(state.tools.map(t=>t.function.name),['place_record','inspect_table','check_layout']);
  assert.equal((await api('agent-rules',{target:'tools',rules:'不要接受'})).status,400);
  const replacement=await ok('agent-rules',{target:'skill',rules:'只使用纸样原始记录。'});
  assert.equal(replacement.rules,state.rules);
  assert.equal(replacement.customSkill,true);
  const preview=await ok('import-text',{text:'# 纸张\n测试折痕。'});
  const ai={enabled:true,campusOnly:true,baseUrl:'http://console.cfff.fudan.edu.cn/token/v1',
    model:'glm-5.3-flash',apiKey:'fictional-sample-key',reasoningEffort:'high',workflow:'arbitrary',tools:['save']};
  const run=config=>api('organize-stream',{revision:preview.revision,mode:'structure',ai:config,progressOnly:true});
  for(const choice of ['none','giant',2,{}])assert.equal((await run({...ai,reasoningEffort:choice})).status,400);
  const events=[];
  for await(const event of ndjson(await run(ai))) events.push(event);
  assert.equal(events.at(-1).type,'done');
  assert.equal(calls.length,1);
  const {config,options}=calls[0];
  assert.equal(config.reasoningEffort,'high');
  assert.ok(['hybrid','adaptive'].includes(config.workflow));
  assert.equal(config.tools,undefined);
  assert.equal(options.agentRules,state.rules);
  assert.equal(options.skillRules,replacement.skill);
  assert.doesNotMatch(JSON.stringify(events),/fictional-sample-key|只使用纸样原始记录/);
  assert.deepEqual(await ok('agent-rules',{target:'skill',reset:true}),state);
});

test('full desktop backup with a tool response preserves original DOCX, figure and native editors; repeat skips the write',async t=>{
  const file=paperBridgeDocx(),mock=makeBackupMock(file);
  const model=http.createServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const payload=JSON.parse(Buffer.concat(chunks));
    const input=JSON.parse(payload.messages.at(-1).content);
    assert.ok(payload.tools.some(tool=>tool.function.name==='place_record'));
    assert.deepEqual(payload.chat_template_kwargs,{thinking:true,reasoning_effort:'high'});
    assert.equal(input.blocks.length,16);
    assert.doesNotMatch(JSON.stringify(input),/mediaPath|base64|paper-bridge\.docx/);
    const placement={abstract:[1,2,3,4,5,6,7,8],procedure:[9,10],results:[11,12,13,14,15,16]};
    res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[
      {index:0,function:{name:'place_record',arguments:JSON.stringify(placement)}}]}}]}));
  });
  model.listen(0,'127.0.0.1');await once(model,'listening');
  t.after(()=>new Promise(resolve=>model.close(resolve)));
  const {ok,api}=await gui(t,{
    sessionFactory:()=>({login:async()=>({authenticated:true})}),
    aiFactory:config=>createLocalAiAssistant({...config,baseUrl:'http://127.0.0.1:'+model.address().port}),
    publish:opts=>publishDocxHeadless({bundle:opts.bundle,expId,title:opts.title,keywords:opts.keywords,
      baseUrl:'https://paper.invalid',cookieHeader:dummyValue,fetchImpl:mock.fetchImpl,attachSource:opts.attachSource,
      originalSourcePath:opts.originalSourcePath,reuseExistingImages:opts.reuseExistingImages,
      verify:true,previewOnly:opts.previewOnly,skipUnchanged:opts.skipUnchanged}),
  });
  const source=await ok('import',file,'paper-bridge.docx');
  const ai={enabled:true,campusOnly:true,baseUrl:'http://console.cfff.fudan.edu.cn/token/v1',
    model:'deepseek-v4-flash',reasoningEffort:'high',apiKey:'mock-paper-bridge-key'};
  const flow=[];
  for await (const event of ndjson(await api('organize-stream',{ai,mode:'structure',revision:source.revision,progressOnly:true})))flow.push(event);
  const last=flow.at(-1);
  assert.equal(last.type,'done');
  assert.ok(flow.some(event=>event.type==='record_tool'));
  assert.deepEqual(last.issues,[]);
  assert.doesNotMatch(JSON.stringify(flow.slice(0,-1)),/折叠|纸桥|bundle|resume|mock-paper-bridge-key/);
  const request={title:last.bundle.metadata.title,keywords:last.bundle.metadata.keywords,rows:last.bundle.materialsRows,
    revision:last.revision,target:{type:'number',value:'DEMO0001-001'},credentials,
    reuseExistingImages:true,attachSource:true,attachmentIds:[]};
  const plan=await ok('preview-target',request);
  assert.ok(plan.previewOnly);
  assert.equal(mock.uploaded.length,0);
  const write=await ok('publish',request);
  assert.ok(write.report.receiptConfirmed && write.report.verified);
  assert.equal(write.report.readback.editors.abstract.images,1);
  assert.equal(write.report.readback.editors.abstract.tables,1);
  assert.deepEqual(mock.state.draft.module_data.map(m=>m.info.name),['摘要','材料与仪器','实验操作','结果与讨论','上传文件']);
  assert.ok((await ok('publish',request)).unchanged);
  assert.equal(mock.uploaded.length,1);
  assert.equal(mock.state.calls.filter(c=>c.route==='experiment/save-experiment').length,1);
});
