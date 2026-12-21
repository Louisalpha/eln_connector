// Windows / Edge acceptance. Run with a local Playwright installation on
// NODE_PATH. No arguments, persistent browser profiles or live services.
import assert from 'node:assert/strict';
import {lstat,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {publishDocxHeadless} from '../src/ineln-headless-publisher.mjs';
import {openLibrary} from '../src/library-store.mjs';
import {createWorkBuddy} from '../src/workbuddy-mcp.mjs';
import {startGuiServer} from '../src/local-gui-server.mjs';
import {expId,makeMock,makeAttachmentEcho} from '../test/fixtures/ineln-mock.mjs';
import {verifyReviewShell} from './verify-review-shell.mjs';

if(process.argv.length!==2) throw Error('此验收仅使用内置虚构样本，不接受外部工作区。');
const {chromium}=createRequire(import.meta.url)('playwright');
const captures=process.env.INELN_TEST_CAPTURES==='1'
  ?await mkdtemp(path.join(await realpath(tmpdir()),'ineln-delivery-captures-')):process.env.INELN_TEST_CAPTURES;
if(captures)await mkdir(captures,{recursive:true});
const temp=await realpath(tmpdir()),root=await mkdtemp(path.join(temp,'ineln-ui-delivery-'));
const inbox=path.join(root,'投递');
const sample=new URL('../examples/synthetic-handwriting.png',import.meta.url);
const old='01 白纸折痕.md',boundary='02 纸卡对照.md',fresh='03 蓝纸折痕.md',missing='04 黄纸折痕.md';
const photo='05 手写纸条.png',stopped='06 绿纸折痕.md',reopened='07 阅读卡.md',uncertain='08 橙纸折痕.md';
const title=name=>path.parse(name).name.slice(3);
const bookId='413',bookName='虚构纸卡记录本';
const account={account:'synthetic-ui-login',password:'synthetic-password'};
const summary={connections:0,text:0,photos:0,pages:0,saves:0,verified:0,uncertain:0,restarts:0,externalRequests:0};
const failures=[],published=[],savedPages=new Map();
const evidence='补充纸片.txt',evidenceBytes=Buffer.from('附录 · 白色卡片。');
let expectedFiles,manualBatch=false,bookRequests=0,answeredChallenges=0,loginGate;
let browser,server,profile,page,view,api,emptyBooks=false,loseReceipt=false,renamed=false;
const id=name=>view.locator('#'+name);
const row=name=>view.locator('#libraryList .lib-row').filter({hasText:name});
const choice=name=>row(name).getByRole('checkbox');
const forbidden=()=>{summary.externalRequests++;throw Error('测试禁止访问外部服务或系统配置。');};

async function stage(name) {
  const result=name===missing?'读数待确认。':'折痕长 15.60 mm。';
  const body=name===photo?await readFile(sample):
    '# '+title(name)+'\n## 实验操作\n沿中线折叠纸片。\n## 结果与讨论\n'+result+'\n';
  await writeFile(path.join(inbox,name),body,{flag:'wx'});
}
function records() {
  const library=openLibrary(root);
  try {return library.list();} finally {library.close();}
}
function sessionFactory({credentials}) {
  assert.deepEqual(credentials,account);
  summary.connections++;
  // Match createAuthSession: after verification, login() on the same
  // session is idempotent, including the publisher's mandatory recheck.
  let ready=!manualBatch;
  return {login:async answer=>{
    if(loginGate){loginGate.entered.resolve();await loginGate.release.promise;}
    if(!ready){
      if(answer?.mfaCodeInfo?.code!=='1234')
        return {mfaRequired:true,isVerifyCodeSend:true,email:'x***@example.invalid',codeInfo:{state:'synthetic'}};
      ready=true;answeredChallenges++;
    }
    return {authenticated:true};
  },headerFor:()=>'',ingest(){},assertSafeResult:v=>v};
}
async function targets({authSession}) {
  assert.ok(authSession);
  bookRequests++;
  return {books:emptyBooks?[]:[{bookId:'509',name:'其他记录本'},{bookId,name:renamed?'已改名':bookName}],drafts:[]};
}
// The real headless publisher builds the draft and reads back the result.
// Each mock page has its own module state and distinct synthetic ID.
async function publish(options) {
  if(options.previewOnly) {
    const page=savedPages.get(options.expId);
    assert.ok(page);
    assert.ok(!options.createNewPage&&!options.attachSource&&!options.attachDocx);
    assert.deepEqual(options.extraAttachmentPaths,[]);
    const result=await publishDocxHeadless({...options,elnBase:page.elnBase,fetchImpl:(url,init)=>{
      const route=new URL(url).searchParams.get('r');
      assert.ok(!/save|new-exp|upload|change/.test(route));
      return page.fetchImpl(url,init);
    }});
    assert.equal(result.previewOnly,true);
    assert.equal(result.expId,options.expId);
    assert.equal(result.saved,false);
    summary.readOnly=(summary.readOnly||0)+1;
    return result;
  }
  assert.equal(options.createNewPage,true);
  assert.equal(options.bookId,bookId);
  assert.equal(options.expId,undefined);
  assert.equal(options.verify,true);
  const files=expectedFiles??new Map();
  assert.deepEqual(options.extraAttachmentPaths.map(f=>path.basename(f)),files.has(evidence)?[evidence]:[]);
  assert.equal(options.attachSource===true,files.has(path.basename(options.originalSourcePath??'')));
  const pageId=String(Number(expId)+summary.pages);
  const mock=makeMock({viewedId:pageId});
  const echo=makeAttachmentEcho({files,handle:mock.handle});
  const elnBase='https://notebook.invalid';
  const lost=loseReceipt;
  loseReceipt=false;
  async function fetchImpl(url,init) {
    const target=new URL(url),route=target.searchParams.get('r');
    if(target.origin!==elnBase || !(route?.startsWith('experiment/')||files.size&&['upload/create-log','upload/upload-file'].includes(route))) return forbidden();
    const request=new Request(url,init);
    if(route==='experiment/new-exp') {
      assert.equal((await request.formData()).get('book_id'),bookId);
      summary.pages++;
      return Response.json({status:1,data:{id:pageId}});
    }
    const reply=await echo.handle(request);
    if(route!=='experiment/save-experiment' || !reply.ok) return reply;
    summary.saves++;
    if(lost)return new Response('synthetic lost receipt',{status:500});
    const body=await reply.json();
    body.data.exp_id=pageId;
    return Response.json(body);
  }
  const result=await publishDocxHeadless({...options,elnBase,fetchImpl});
  assert.equal(result.verified,true);
  assert.equal(result.expId,pageId);
  assert.equal(result.receiptConfirmed,!lost);
  assert.equal(result.saved,lost?null:true);
  assert.equal(result.readback.attachments,files.size);
  assert.deepEqual(echo.uploaded.slice().sort(),[...files.keys()].sort());
  if(files.size)summary.verifiedFiles=(summary.verifiedFiles||0)+files.size;
  assert.equal(mock.state.draft.base_data.title,options.bundle.metadata.title);
  savedPages.set(pageId,{elnBase,fetchImpl});
  published.push({title:mock.state.draft.base_data.title,pageId});
  summary[lost?'uncertain':'verified']++;
  return result;
}


async function closeApp() {
  try {await profile?.close();}
  finally {profile=undefined;await api?.close();server=api=undefined;}
}
const scanOptions={quietMs:0,minAgeMs:0};
let launches=0,paneContext;
function start() {
  summary.restarts=launches++;
  api=createWorkBuddy({workspace:root,scanOptions,localReader:forbidden,async startPage(){
    assert.ok(!server);
    return server=await startGuiServer({libraryRoot:root,workRoot:root,localAppData:null,
      workbuddy:true,scanOptions,connection:{fetchImpl:forbidden},
      store:{temporary:true,has:async()=>!manualBatch,load:async()=>manualBatch?null:{...account},save:forbidden,clear:forbidden},
      aiKeyStore:{has:async()=>false,load:async()=>null,save:forbidden,clear:forbidden},
      localReader:forbidden,aiFactory:forbidden,sessionFactory,targets,publish});
  }});
}
async function collect(...names){
  for(const item of names) {
    if(typeof item==='string')await stage(item);
    else await writeFile(path.join(inbox,item.name),item.body,{flag:'w'});
  }
  const {data}=await api.call('eln_collect');
  assert.equal(data.items.length,names.length);
  for(const item of data.items) {
    const {data:batch,images}=await api.call('eln_prepare',{id:item.id,v:item.v});
    if(item.stage==='photos') {
      assert.equal(images.length,1);
      const detail={x:450,y:785};
      const crop=await api.call('eln_prepare',{id:item.id,v:1,page:1,detail});
      assert.equal(crop.data.detail.available,true);
      const {data:answer}=await api.call('eln_transcribe',{id:item.id,v:1,
        text:'# 手写纸条\nA 12.40 mm\nB 15.60',questions:[{quote:'B 15.60',question:'单位是什么？',focus:{page:1,...detail}}]});
      assert.equal(answer.stage,'review');summary.photos++;
    }else{
      const layout={batchId:batch.batchId,abstract:[],procedure:[],results:[]};
      for(const block of batch.input.blocks){
        const group=/折痕长|读数|结果/.test(block.text)?'results':'procedure';
        layout[group].push(block.id);
      }
      const {data:result}=await api.call('place_record',layout);
      assert.equal(result.done,true);
      summary.text++;
    }
  }
  assert.equal((await api.call('eln_collect')).data.items.length,0);
  return data.items;
}
async function launch(mode='app',record,{home=false}={}) {
  const {data,meta}=await api.call('eln_review',record?{id:record}:{},{apps:mode==='app'});
  assert.equal(data.view,mode);
  paneContext=data.context;
  const endpoint=new URL(server.origin);
  assert.equal(endpoint.hostname,'127.0.0.1');
  profile=await browser.newContext({viewport:{width:970,height:910},locale:'zh-CN',
    serviceWorkers:'block',acceptDownloads:false});
  await profile.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.protocol==='data:' || (url.origin===endpoint.origin && url.pathname!=='/api/library/folder'))return route.continue();
    summary.externalRequests++;return route.abort();
  });
  if(profile.routeWebSocket)await profile.routeWebSocket('**/*',socket=>{summary.externalRequests++;return socket.close();});
  page=await profile.newPage();page.setDefaultTimeout(10000);
  page.on('pageerror',e=>failures.push(e.message));
  page.on('response',res=>{if(res.status()>=400)failures.push(new URL(res.url()).pathname+' '+res.status());});
  page.on('dialog',async d=>{failures.push('Unexpected dialog '+d.type());await d.dismiss();});
  if(mode==='app'){
    const resource=await api.resource();
    assert.deepEqual(resource._meta.ui.csp.frameDomains,[server.origin]);
    assert.ok(Buffer.byteLength(resource.text)<256*1024);
    assert.doesNotMatch(resource.text,/token=|local-token|synthetic-password/);
    assert.ok(meta?.['ineln/review']?.ticket&&!resource.text.includes(meta['ineln/review'].ticket));
    const mockHost='<script>window.intents=[];addEventListener("message",e=>{if(e.source!==window)return;'+
      'const {id,method,params}=e.data||{};if(method==="ui/initialize")window.postMessage({jsonrpc:"2.0",id,'+
      'result:{hostCapabilities:{message:{text:{}}}}},"*");if(method==="ui/message"){window.intents.push(params);'+
      'window.postMessage({jsonrpc:"2.0",id,result:{}},"*");}});</script>';
    await page.setContent(resource.text.replace('<head>','<head>'+mockHost));
    assert.equal(page.frames().filter(f=>f.url().startsWith(server.origin)).length,0);
    await page.evaluate(({data,meta,record})=>{
      const tell=(method,params)=>window.postMessage({jsonrpc:'2.0',method:'ui/notifications/'+method,params},'*');
      tell('tool-input',{arguments:record?{id:record}:{}});
      tell('tool-result',{structuredContent:data,_meta:meta});
      tell('tool-result',{structuredContent:{view:'sidebar'}});
    },{data,meta,record});
    await page.locator('iframe').waitFor({state:'visible'});
    view=page.frames().find(f=>f.url().startsWith(server.origin));
    assert.ok(view,'app did not embed the review pane');
  }else{
    assert.ok(data.url.startsWith(server.origin+'/?open='));
    await page.goto(data.url);view=page;
  }
  await id('openLibrary').waitFor();
  if(home)await id('reviewHome').waitFor();
  else await view.waitForFunction(()=>document.getElementById('libraryCurrent').hidden===false);
  assert.ok(await view.locator('meta[name="local-token"]').count()===0);
  assert.ok(!view.url().includes('open='));
  for(const name of ['autoPrepare','armDelivery','collectWhileOpen','viewNote','readSupplement','networkMode'])assert.equal(await id(name).count(),0);
  assert.ok(await id('toUpload').isHidden());
  assert.deepEqual(failures,[]);
}
async function click(name){
  await id(name).click();
  await view.waitForFunction(()=>!document.querySelector('[aria-busy="true"]'));
  assert.deepEqual(failures,[]);
}
async function settledFiles(){
  await view.waitForFunction(()=>!document.querySelector('[aria-busy="true"]')&&!document.querySelector('#saveSheet .attachments').inert);
  assert.deepEqual(failures,[]);
}
async function checkpoint(label) {
  assert.equal(summary.externalRequests,0);
  assert.deepEqual(failures,[]);
  assert.ok(await view.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'Horizontal page overflow');
  if(captures)await page.screenshot({path:path.join(captures,label+'.png'),animations:'disabled'});
  console.log('通过',label);
}
async function testArrival(){
  const resource=await api.resource('ui://ineln/arrival.html');
  const receipt={notify:true,added:2,prepared:2,pending:3,photos:1,uncertain:0,errors:0,recovered:false,at:Date.now()-86400000};
  for(const mode of ['ok','unsupported','fail','silent','text']){
    // Use a separate, empty origin here. Playwright's serviceWorkers:block
    // init script itself throws inside an opaque sandboxed iframe.
    const host=await browser.newPage({locale:'zh-CN'});
    await host.route('**/*',route=>{summary.externalRequests++;return route.abort();});
    await host.routeWebSocket('**/*',socket=>{summary.externalRequests++;return socket.close();});
    host.on('pageerror',e=>failures.push(e.message));
    host.setDefaultTimeout(4000);
    await host.setViewportSize({width:410,height:230});
    const fake=server.origin+'/test-card-host';
    await host.route(fake,route=>route.fulfill({contentType:'text/html',body:'<!doctype html><body></body>'}));
    await host.goto(fake);
    await host.evaluate(({html,mode,receipt})=>{
      document.body.style='background:#f2f6f7;margin:12px';
      const shell=document.createElement('iframe');
      shell.style='border:0;width:100%;height:200px;border-radius:12px;background:white';
      shell.setAttribute('sandbox','allow-scripts');
      window.events=[];
      const send=(payload)=>shell.contentWindow.postMessage({jsonrpc:'2.0',...payload},'*');
      addEventListener('message',e=>{
        if(e.source!==shell.contentWindow)return;
        const {method,id,params}=e.data;
        if(method==='ui/initialize'){
          send({id,result:{hostCapabilities:mode==='unsupported'?{}:{message:{text:{}}}}});
        }else if(method==='ui/notifications/initialized'){
          send({method:'ui/notifications/tool-result',params:mode==='text'?{content:[{type:'text',text:JSON.stringify(receipt)}]}:{structuredContent:{...receipt,notify:mode!=='silent'}}});
        }else if(method==='ui/message'){
          window.events.push(params);
          send(mode==='fail'?{id,error:{code:-32601,message:'unsupported'}}:{id,result:{}});
        }else if(method==='ui/notifications/size-changed')shell.style.height=params.height+'px';
      });
      shell.srcdoc=html;document.body.appendChild(shell);
    },{html:resource.text,mode,receipt});
    const frame=host.frameLocator('iframe');
    const button=frame.locator('button');
    await button.waitFor({state:'attached'});
    if(mode==='silent') {
      assert.ok(await frame.locator('main').isHidden());
    } else {
      await frame.getByText('3 份记录待审').waitFor();
      assert.match(await frame.locator('#details').innerText(),/新收 2 份.*需看原图 1 份/);
      await button.evaluate(el=>el.click());
      if(mode==='unsupported') {
        assert.ok(await button.isHidden());
        assert.match(await frame.locator('#hint').innerText(),/回复“打开鹰谷待审”/);
      }else{
        if(captures&&mode==='ok')await host.screenshot({path:path.join(captures,'10-arrival.png')});
        await button.click();
        await frame.locator('#hint').filter({hasText:mode==='fail'?'若未打开':'请在对话中'}).waitFor();
        await button.evaluate(el=>el.click());
      }
    }
    assert.deepEqual(await host.evaluate(()=>window.events),['ok','fail','text'].includes(mode)?
      [{role:'user',content:[{type:'text',text:'打开鹰谷待审'}]}]:[]);
    await host.close();
  }
  summary.receipts=5;
}
async function waitTitle(value) {
  await view.waitForFunction(v=>document.getElementById('title').value===v,value);
}

try {
  await mkdir(inbox,{recursive:true});
  browser=await chromium.launch({channel:'msedge',headless:true,args:[
    '--disable-background-networking','--disable-component-update','--disable-sync','--no-first-run',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  start();
  await launch('app',undefined,{home:true});
  assert.match(await id('queueHeadline').innerText(),/投递文件夹/);
  assert.ok(await id('libraryCount').isHidden());
  assert.ok(await id('homeHistory').isHidden());
  assert.ok(await id('firstUse').isVisible());
  assert.equal(await id('homePath').innerText(),path.basename(inbox));
  assert.equal(await id('homePath').getAttribute('title'),inbox);
  await id('checkNow').waitFor();
  assert.match(await id('homeChecked').textContent(),/尚未检查/);
  await checkpoint('00-start');
  await id('firstUse').locator('summary').click();
  assert.match(await id('schedulePhrase').textContent(),/本地定时任务.*已有.*禁止登录/);
  const setupText=await id('schedulePhrase').textContent();
  assert.ok((await readFile(new URL('../integrations/workbuddy/ineln/README.md',import.meta.url),'utf8')).includes(setupText));
  assert.ok(await id('schedulePhrase').isHidden());
  assert.equal(await id('copyPhrase').textContent(),'发送设置请求');
  await checkpoint('00-setup');
  await id('checkNow').evaluate(el=>el.click());
  await id('copyPhrase').evaluate(el=>el.click());
  assert.deepEqual(await page.evaluate(()=>window.intents),[]);
  await click('checkNow');
  await id('checkHint').filter({hasText:'收件结果'}).waitFor();
  assert.deepEqual(await page.evaluate(()=>window.intents),[{role:'user',content:[{type:'text',text:'整理鹰谷记录'}]}]);
  // Only this in-memory, synthetic host ever receives a test setup message.
  await click('copyPhrase');
  await id('setupHint').filter({hasText:'请在 WorkBuddy 查看并确认'}).waitFor();
  assert.ok(await id('copyPhrase').isHidden());
  assert.deepEqual(await page.evaluate(()=>window.intents.slice(1)),[{role:'user',content:[{type:'text',text:setupText}]}]);
  assert.deepEqual(records(),[]);
  await testArrival();
  await id('checkNow').waitFor();
  assert.equal(await page.evaluate(()=>window.intents.length),2);
  await click('checkNow');
  await page.waitForFunction(()=>window.intents.length===3);
  assert.deepEqual(await page.evaluate(()=>window.intents[2]),{role:'user',content:[{type:'text',text:'整理鹰谷记录'}]});
  const first=await collect(old,boundary,fresh);
  await id('queueHeadline').filter({hasText:'3 份记录待审'}).waitFor();
  assert.ok(await id('checkNow').isHidden()&&await id('checkHint').isHidden());
  assert.ok(await id('reviewHome').isVisible());
  assert.equal(await id('homeHistory').textContent(),'继续审阅');
  await checkpoint('00-arrived');
  await click('homeHistory');
  await id('quickSave').waitFor();
  assert.ok(await id('libraryPanel').isHidden()&&await id('reviewHome').isHidden());
  const current=(await api.call('eln_record',{context:paneContext})).data;
  assert.ok(first.some(item=>item.id===current.id));
  summary.receivedInPlace=true;
  await closeApp();
  start();
  assert.equal(server,undefined);
  assert.deepEqual([summary.connections,summary.pages,summary.saves],[0,0,0]);
  await api.call('eln_review',{id:first[0].id},{apps:true});
  await verifyReviewShell({browser,api,server,summary,items:first});
  assert.deepEqual([summary.connections,summary.pages,summary.saves],[0,0,0]);
  await closeApp();
  start();
  const active=first.find(i=>i.label.includes(title(old)));
  assert.ok(active);
  await launch('app',active.id);
  await waitTitle(title(old));
  await id('quickSave').waitFor();
  assert.deepEqual([summary.connections,summary.saves],[0,0]);
  await checkpoint('01-workbuddy-review');
  await page.setViewportSize({width:390,height:800});
  await checkpoint('02-workbuddy-narrow');
  await page.setViewportSize({width:970,height:910});
  const {data:info}=await api.call('eln_record',{context:paneContext});
  assert.equal(info.id,active.id);
  const revised='白纸折痕 · 已核对';
  const {data:edited}=await api.call('eln_edit',{id:active.id,v:info.v,context:paneContext,turn:info.turn,message:'将标题改成白纸折痕 · 已核对',
    patches:[{op:'update_metadata',title:revised}]});
  assert.equal(edited.changed,true);
  await waitTitle(revised);
  await checkpoint('03-native-conversation');
  await click('quickSave');
  await id('targetList').waitFor();
  assert.ok(await id('step2').isVisible()&&await id('step3').isVisible());
  await checkpoint('03-position');
  assert.equal(await id('targetType').inputValue(),'new');
  assert.equal(summary.saves,0);
  await id('targetList').selectOption(bookId);
  await click('publish');
  assert.equal(summary.verified,1);
  assert.equal(published[0].title,revised);
  await id('receiptStrip').waitFor();
  assert.match(await id('quickSave').textContent(),/虚构纸卡记录本/);
  await click('viewReceipt');await id('lastReport').waitFor();
  await click('closeLastReport');
  await view.waitForFunction(()=>!document.getElementById('quickSave').disabled);
  assert.match(await id('receiptText').textContent(),/上一份.*鹰谷/);
  assert.match(await id('localSaveState').textContent(),/仅存本机/);
  await checkpoint('04-next-review');
  const {data:nextFocus}=await api.call('eln_record',{context:paneContext});
  assert.notEqual(nextFocus.id,active.id);
  assert.notEqual(nextFocus.turn,info.turn);
  assert.ok(nextFocus.text.includes(await id('title').inputValue()));
  await id('quickSave').evaluate(el=>el.click());
  assert.equal(summary.saves,1);
  // No per-record authentication, selection or double-confirm prompt.
  await click('quickSave');
  assert.equal(summary.verified,2);
  await click('quickSave');
  assert.equal(summary.verified,3);
  assert.equal(summary.connections,1);
  await id('reviewHome').waitFor();
  assert.match(await id('receiptText').innerText(),/已保存并回读 3 份/);
  await assert.rejects(api.call('eln_record',{context:paneContext}));
  assert.ok(await id('report').isHidden());
  assert.equal(await id('lastReportBody').locator('details').count(),3);
  assert.equal(records().filter(r=>r.saved).length,3);
  assert.equal(new Set(published.map(x=>x.pageId)).size,3);
  await checkpoint('05-verified');
  await closeApp();
  start();
  await launch('sidebar',undefined,{home:true});
  assert.match(await id('queueHeadline').innerText(),/待审已清空/);
  assert.match(await id('homeChecked').textContent(),/上次检查/);
  assert.ok(await id('checkNow').isHidden());
  assert.ok(await id('firstUse').isHidden());
  await checkpoint('05-all-done');
  await closeApp();start();
  const [again]=await collect(reopened);
  await launch('sidebar',again.id);
  await waitTitle(title(reopened));
  assert.equal(summary.connections,1);
  assert.match(await id('quickSave').textContent(),/虚构纸卡记录本/);
  await click('changeDestination');
  assert.equal(await id('targetList').inputValue(),bookId);
  await id('attachWord').check();await settledFiles();
  await id('extras').setInputFiles({name:evidence,mimeType:'text/plain',buffer:evidenceBytes});
  await view.locator('#files input:checked').waitFor();
  await settledFiles();
  assert.equal(summary.saves,3);
  await closeApp();start();
  await launch('app',again.id);
  await id('saveContext').filter({hasText:'附件 1/1'}).waitFor();
  assert.match(await id('saveContext').textContent(),/附原稿/);
  assert.equal(summary.connections,2);
  await click('changeDestination');
  assert.deepEqual([await id('attachWord').isChecked(),await view.locator('#files input').isChecked()],[true,true]);
  await id('targetList').selectOption('509');
  await settledFiles();
  await id('targetList').selectOption(bookId);
  await settledFiles();
  assert.deepEqual([await id('attachWord').isChecked(),await view.locator('#files input').isChecked()],[false,false]);
  assert.ok(await id('attachmentWarning').isVisible()&&await id('publish').isDisabled());
  await click('acceptFiles');
  assert.ok(await id('publish').isEnabled());
  await view.locator('#files input').check();await settledFiles();
  await id('attachWord').check();await settledFiles();
  assert.equal(summary.saves,3);
  await closeApp();start();
  await launch('sidebar',again.id);
  await id('saveContext').filter({hasText:'附件 1/1'}).waitFor();
  assert.match(await id('saveContext').textContent(),/附原稿/);
  await checkpoint('04-restored-attachments');
  expectedFiles=new Map([[reopened,await readFile(path.join(inbox,reopened))],[evidence,evidenceBytes]]);
  const beforeSave=summary.connections;
  await click('quickSave');
  expectedFiles=undefined;
  assert.equal(summary.verifiedFiles,2);
  assert.equal(summary.connections,beforeSave+1);
  assert.equal(summary.verified,4);
  await closeApp();
  start();
  const [renamedTarget]=await collect(uncertain);
  await launch('sidebar',renamedTarget.id);
  await waitTitle(title(uncertain));
  renamed=true;
  await click('quickSave');
  assert.equal(summary.saves,4);
  assert.equal(await id('targetList').inputValue(),'');
  await id('targetList').selectOption(bookId);
  loseReceipt=true;
  await click('publish');
  assert.equal(summary.saves,5);
  assert.equal(summary.uncertain,1);
  assert.ok(records().some(r=>r.uncertain&&!r.saved));
  assert.equal(await id('publish').isDisabled()||await id('targetLabel').isHidden(),true);
  assert.ok(await id('targetControls').isHidden());
  assert.ok(await id('publish').isHidden());
  assert.match(await id('receiptHint').textContent(),/写入版本 v3/);
  await checkpoint('06-uncertain');
  const connections=summary.connections;
  await click('checkTarget');
  assert.equal(summary.connections,connections);
  assert.equal(summary.readOnly,1);
  assert.equal(summary.saves,5);
  assert.equal(summary.pages,5);
  await id('confirmReadback').waitFor();
  assert.match(await id('targetPreview').innerText(),/仅查看，未写入/);
  await checkpoint('06-receipt');
  renamed=false;
  await closeApp();
  manualBatch=true;
  start();
  const more=await collect(stopped,missing,photo);
  const photoItem=more.find(x=>x.stage==='photos');
  await launch('app',photoItem.id);
  await id('photoText').waitFor();
  assert.ok(await id('photoAi').isHidden());
  assert.ok(await id('photoApply').isVisible());
  await checkpoint('07-photo-questions');
  await view.locator('#photoQuestions .photo-quote').first().click();
  await id('pixelMark').waitFor();
  assert.match(await id('pixelNotice').textContent(),/像素.*疑点/);
  await checkpoint('07-photo-detail');
  await click('closePixels');
  await page.setViewportSize({width:390,height:800});
  await checkpoint('07-photo-narrow');
  await click('photoJump');
  assert.ok(await view.locator('#photoQuestions input').first().evaluate(el=>{
    const rect=el.getBoundingClientRect();
    return document.activeElement===el&&rect.top>=0&&rect.bottom<=innerHeight;
  }));
  assert.ok(await id('pixelDialog').isHidden());
  await page.setViewportSize({width:970,height:910});
  for(const field of await view.locator('#photoQuestions input').all())await field.fill('mm');
  assert.ok(await id('photoJump').isHidden());
  assert.match(await id('photoApply').innerText(),/应用回答并预览/);
  await click('photoApply');
  await id('quickSave').waitFor();
  assert.equal(summary.saves,5);
  await click('openLibrary');
  assert.equal(await view.locator('#libraryList input:visible').count(),0);
  await view.locator('#batchPanel > summary').click();
  assert.equal(await row(photo).getByRole('checkbox').count(),0);
  await choice(stopped).check();
  await choice(missing).check();
  assert.ok(await id('planBatch').isHidden());
  const priorLists=bookRequests;
  await view.locator('#batchPanel #account').waitFor();
  assert.equal(await view.locator('#accountPanel').count(),1);
  assert.ok(await id('testAuth').isHidden());
  // A delayed challenge must not pop back over a closed login. The helper
  // must leave the selection intact and allow a fresh, explicit sign-in.
  await id('account').fill(account.account);
  await id('password').fill(account.password);
  loginGate={entered:Promise.withResolvers(),release:Promise.withResolvers()};
  const gate=loginGate;
  try{
    await id('loadBooks').click();
    let timer;
    try{
      await Promise.race([gate.entered.promise,new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error('模拟登录未开始。')),5000);
      })]);
    }finally{clearTimeout(timer);}
    assert.ok(await id('accountPanel').evaluate(el=>el.inert));
    await view.locator('#batchPanel > summary').click();
    await view.waitForFunction(()=>!!document.querySelector('#saveSheet #accountPanel'));
  }finally{loginGate=undefined;gate.release.resolve();}
  await view.waitForFunction(()=>!document.querySelector('[aria-busy="true"]'));
  assert.ok(await id('mfa').isHidden());
  assert.equal(bookRequests,priorLists);
  await view.locator('#batchPanel > summary').click();
  await view.locator('#batchPanel #account').waitFor();
  assert.ok(await choice(stopped).isChecked()&&await choice(missing).isChecked());
  assert.equal(await id('password').inputValue(),'');
  const beforeBatch=summary.connections;
  await id('account').fill(account.account);
  await id('password').fill(account.password);
  await click('loadBooks');
  await id('mfa').waitFor();
  assert.equal(bookRequests,priorLists);
  await id('code').fill('1234');
  await view.locator('#mfaForm button.primary').click();
  await id('bookPicker').waitFor();
  assert.ok(await choice(stopped).isChecked()&&await choice(missing).isChecked());
  assert.equal(bookRequests,priorLists+1);
  assert.equal(summary.connections,beforeBatch+1);
  assert.equal(await id('password').inputValue(),'');
  assert.equal(await id('bookPicker').inputValue(),'');
  await id('bookPicker').selectOption(bookId);
  await id('confirmBatch').waitFor();
  assert.equal(bookRequests,priorLists+1);
  assert.match(await id('batchSummary').innerText(),/可保存 1 份，1 份留待核对/);
  await id('confirmBatch').evaluate(el=>el.click());
  assert.equal(summary.saves,5);
  assert.ok((await id('confirmBatch').textContent()).includes('1 份'));
  await checkpoint('08-human-batch');
  await click('confirmBatch');
  assert.equal(bookRequests,priorLists+2);
  assert.equal(summary.connections,beforeBatch+1);
  assert.equal(answeredChallenges,1);
  summary.batchLogin={mfa:true,cancelledLateChallenge:true,preserved:2,initialListings:1,rechecked:true};
  assert.equal(summary.saves,6);
  assert.equal(summary.verified,5);
  assert.ok(records().some(r=>r.label.includes(title(missing))&&!r.saved));
  assert.equal(summary.externalRequests,0);
  assert.deepEqual(failures,[]);
  await closeApp();

  // A legible, multi-page transcript needs no second conversion, API or
  // confirmation checkbox. The operator still sees both original pages.
  manualBatch=false;
  start();
  const group=path.join(inbox,'09 两张色卡');
  await mkdir(group);
  for(const name of ['10.png','2.png'])await writeFile(path.join(group,name),await readFile(sample),{flag:'wx'});
  const {data:{items:[pair]}}=await api.call('eln_collect');
  for(const nth of [1,2]){
    const seen=await api.call('eln_prepare',{id:pair.id,v:1,page:nth});
    assert.equal(seen.data.nextPage,nth===1?2:null);
    assert.ok(seen.images[0].data);
  }
  const quotes=['蓝色纸片的折线平直。','白色纸片有两道折痕。'];
  const clean=await api.call('eln_transcribe',{id:pair.id,v:1,
    text:'# 两张色卡\n'+quotes.join('\n'),pageQuotes:quotes});
  assert.equal(clean.data.stage,'preview');
  assert.equal(clean.data.reviewed,false);
  summary.photos++;
  await closeApp();
  start();
  await launch('app',pair.id);
  await waitTitle('两张色卡');
  await id('pictureEvidenceTitle').filter({hasText:'未人工核对'}).waitFor();
  assert.ok(await id('pictureCopies').isHidden());
  assert.ok(await id('quickSave').isVisible());
  assert.ok(await id('photoApply').isHidden());
  await checkpoint('09-photo-pair');
  await page.setViewportSize({width:390,height:830});
  await checkpoint('09-photo-pair-narrow');
  await click('pictureEvidenceTitle');
  await view.waitForFunction(()=>document.querySelectorAll('#pictureCopies img').length===2&&
    [...document.querySelectorAll('#pictureCopies img')].every(img=>img.complete&&img.naturalWidth>0));
  await view.locator('#pictureCopies img').last().click();
  await id('pixelNotice').filter({hasText:'像素'}).waitFor();
  assert.ok(await id('pixelMark').isHidden());
  assert.match(await id('pixelTitle').textContent(),/第 2 页/);
  await checkpoint('09-photo-detail-narrow');
  await view.locator('body').press('Escape');
  await id('pixelDialog').waitFor({state:'hidden'});
  await click('backToPaper');
  assert.ok(await id('pictureCopies').isHidden());
  await closeApp();
  start();
  const same='10 同名纸片.md';
  const [firstSame]=await collect(same);
  await launch('sidebar',firstSame.id);
  await waitTitle('同名纸片');
  await click('openSettings');
  assert.ok(await id('apiChat').isHidden());
  await click('addReviewNotes');
  await id('reviewNotes').fill('这条只属于第一稿的未发意见');
  await click('versionHistory');
  await click('closeVersions');
  await closeApp();

  start();
  const [secondSame]=await collect({name:same,body:'# 青色纸片\n## 实验操作\n将色卡摊平。\n## 结果与讨论\n折痕长 12.00 mm。'});
  assert.notEqual(firstSame.id,secondSame.id);
  assert.equal(records().filter(r=>r.label===same&&r.actionable).length,2);
  await launch();
  await waitTitle('同名纸片');
  assert.equal(await id('reviewNotes').inputValue(),'这条只属于第一稿的未发意见');
  await click('compareNamesake');
  await id('changePreview').waitFor();
  assert.match(await id('changePreview').innerText(),/青色纸片/);
  assert.doesNotMatch(await id('changePreview').innerText(),/未发意见/);
  await checkpoint('12-namesakes');
  await click('closeVersions');
  await click('openSettings');await click('shelfDraft');
  const shelved=records().find(r=>r.id===firstSame.id);
  assert.ok(shelved.shelved&&!shelved.saved&&!shelved.actionable);
  assert.ok(await id('quickSave').isHidden());
  await click('openSettings');await click('shelfDraft');
  assert.equal(records().filter(r=>r.label===same&&r.actionable).length,2);
  assert.ok(await id('quickSave').isVisible());
  await closeApp();
  start();
  await launch('app',secondSame.id);
  await waitTitle('青色纸片');
  assert.equal(await id('reviewNotes').inputValue(),'');
  assert.ok(await id('reviewNotesPanel').isHidden());
  assert.equal(summary.saves,6);
  await click('quickSave');
  if(await id('targetList').isVisible()){
    await id('targetList').selectOption(bookId);await click('publish');
  }
  assert.equal(summary.saves,7);
  assert.equal(summary.verified,6);
  assert.equal(records().find(r=>r.id===firstSame.id).actionable,true);
  assert.notEqual(await id('title').inputValue(),'同名纸片');

  // Record a local choice at the already verified destination, then replace
  // the inbox file. Keep A's original bytes for the mock upload comparison.
  await closeApp();start();
  const filename='11 同名原稿.md',before=summary.saves;
  const [original]=await collect(filename);
  const originalBytes=await readFile(path.join(inbox,filename));
  await launch('sidebar',original.id);
  await waitTitle(title(filename));
  await click('changeDestination');
  assert.equal(await id('targetList').inputValue(),bookId);
  await id('attachWord').check();await settledFiles();
  await closeApp();start();
  const [replacement]=await collect({name:filename,body:'# 同名新版\n## 实验操作\n展开卡片。\n## 结果与讨论\n折痕长 19.50 mm。'});
  assert.notEqual(replacement.id,original.id);
  // Check B before publishing A so a save cannot mask leaked selections.
  async function checkNamesake(item,heading,selected) {
    await launch('app',item.id);
    await waitTitle(heading);
    await click('quickSave');
    await id('targetList').waitFor();
    assert.equal(await id('targetList').inputValue(),'');
    assert.ok(await id('publish').isDisabled());
    assert.equal(await id('attachWord').isChecked(),false);
    await id('targetList').selectOption(bookId);await settledFiles();
    assert.equal(await id('attachWord').isChecked(),selected);
    assert.ok(await id('publish').isEnabled());
    assert.equal(summary.saves,before);
  }
  await checkNamesake(replacement,'同名新版',false);
  await closeApp();start();
  await checkNamesake(original,title(filename),true);
  expectedFiles=new Map([[filename,originalBytes]]);
  await click('publish');
  expectedFiles=undefined;
  assert.equal(summary.saves,before+1);
  assert.ok(records().find(r=>r.id===original.id).saved);
  assert.ok(records().find(r=>r.id===replacement.id).actionable);
  summary.namesakeAttachment={manualDestination:true,restored:true,isolated:true};
  assert.equal(summary.externalRequests,0);
  assert.deepEqual(failures,[]);
  console.log('验收完成',JSON.stringify(summary));
} catch(error) {
  if(captures && page && !page.isClosed())await page.screenshot({path:path.join(captures,'11-delivery-failed.png')}).catch(()=>{});
  console.error('验收中止',JSON.stringify(failures),JSON.stringify(summary));
  console.error(error.stack?.replace(/(?:token|open)=[^\s"]+/g,'token=hidden'));
  if(view)console.error('UI',await view.locator('#message,#libraryAlert').allTextContents().catch(()=>[]));
  process.exitCode=1;
} finally {
  try {await closeApp();} finally {
    try {await browser?.close();} finally {
      assert.equal(await realpath(root),root);
      assert.equal(path.dirname(root),temp);
      assert.match(path.basename(root),/^ineln-ui-delivery-[a-z0-9]+$/i);
      assert.ok((await lstat(root)).isDirectory());
      await rm(root,{recursive:true,maxRetries:4});
    }
  }
}
