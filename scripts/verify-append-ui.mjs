// Real sidebar DOM and file chooser, a temporary local record and a separate
// loopback HTTP receiver. No real user profile, credentials or ELN.
import assert from 'node:assert/strict';
import {mkdtemp,readFile,realpath,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {importGroup} from '../src/inbox.mjs';
import {openLibrary} from '../src/library-store.mjs';
import {startGuiServer} from '../src/local-gui-server.mjs';
import {expId,makeAttachmentEcho,makeMock,transport} from '../test/fixtures/ineln-mock.mjs';

if(process.platform!=='win32'||process.argv.length!==2)throw Error('仅使用 Windows 内置合成样本。');
const {chromium}=createRequire(import.meta.url)('playwright');
const base=await realpath(tmpdir()),root=await mkdtemp(path.join(base,'ineln-append-edge-'));
const captures=process.env.INELN_TEST_CAPTURES==='1'?await mkdtemp(path.join(base,'ineln-append-captures-')):undefined;
const original={base_data:{title:'原页 · 蓝色纸卡',keywords:'folding'},module_data:[
  {info:{exp_module_relay_id:416},data:{html:'<p>旧稿正文</p>'}},
  {info:{exp_module_relay_id:952},data:{html:'<p>旧稿图示</p>'}},
]};
const first='纸卡正面 01.png',second='纸卡·手拍 (02).png',extra='纸卡核对-'+('长文件名'.repeat(14))+'.docx',conflict='Mock drawing.svg';
const fixture=name=>readFile(new URL('../examples/'+name,import.meta.url));
const files=new Map([
  [first,await fixture('synthetic-photo.png')],
  [second,await fixture('synthetic-handwriting.png')],
  [extra,await fixture('synthetic-record.docx')],
]);
const chooserFile=name=>({name,mimeType:name.endsWith('png')?'image/png':'application/octet-stream',
  buffer:files.get(name)??Buffer.from('synthetic name conflict')});
const mock=makeMock({existing:true,initialDraft:structuredClone(original)});
const relay=makeAttachmentEcho({files,handle:mock.handle});
const library=openLibrary(root);
const summary={externalRequests:0,bodyWrites:0,attachments:0,readbacks:0,captures,multipart:0,bytesOnWire:0};
const failures=[],calls=[],writes=[];
let browser,app,view,loseReadback=false,baseUrl,closeReceiver;
const fail=what=>{failures.push(what);throw Error('Blocked operation '+what);};
async function receive(req){
  const endpoint=new URL(req.url);
  const route=endpoint.searchParams.get('r');
  if(endpoint.origin!==new URL(baseUrl).origin)fail('origin');
  if(req.headers.get('cookie')!=='fiction=synthetic')fail('wrong synthetic session');
  calls.push(route);
  if(route==='experiment/get-exp-id-by-exp-num'){
    assert.equal(endpoint.searchParams.get('exp_num'),'P123456-005');
    return Response.json({status:1,data:expId});
  }
  if(route==='experiment/view-exp'){
    if(loseReadback&&relay.uploaded.includes(extra))return Response.json({status:0});
    summary.readbacks++;
  }else if(['upload/create-log','upload/upload-file'].includes(route)){
    if(req.method!=='POST'||!req.headers.get('content-type')?.startsWith('multipart/form-data; boundary='))
      fail('invalid multipart');
    summary.bytesOnWire+=Number(req.headers.get('content-length'));
    summary.multipart++;
    writes.push(route);
  }else fail('unapproved endpoint');
  return relay.handle(req);
}
const item=name=>view.locator('#'+name);
async function idle(){
  await view.waitForFunction(()=>!document.querySelector('[aria-busy="true"]')&&!document.querySelector('#appendDialog[inert]')&&
    !document.getElementById('targetType').disabled);
}
async function fit(){
  assert.ok(await view.evaluate(()=>{
    const d=document.getElementById('appendDialog');
    return document.documentElement.scrollWidth<=innerWidth&&(!d.open||d.scrollWidth<=d.clientWidth+1);
  }),'侧栏发生横向溢出。');
}
async function capture(name){
  await fit();
  if(captures)await view.screenshot({path:path.join(captures,name+'.png'),animations:'disabled'});
}
async function click(name){
  await idle();
  await item(name).click();
  await idle();await fit();
}
async function choose(button,names){
  const [dialog]=await Promise.all([view.waitForEvent('filechooser'),item(button).click()]);
  assert.ok(dialog.isMultiple());
  await dialog.setFiles(names.map(chooserFile));
  await idle();
}
async function confirm(){
  await item('confirmAppend').waitFor();
  await delay(500);
  await click('confirmAppend');
}
function unchanged(id,initial){
  assert.deepEqual(mock.state.draft,original);
  assert.deepEqual(library.load(id),initial);
  assert.equal(library.list().length,1);
  assert.equal(library.history(id).length,1);
}

try{
  const wire=await transport({after:fn=>{closeReceiver=fn;},diagnostic:()=>fail('loopback unavailable')},receive);
  baseUrl=wire.baseUrl+'/';
  assert.equal(new URL(baseUrl).hostname,'127.0.0.1');
  globalThis.fetch=()=>fail('external');
  const fetchImpl=(url,init)=>{
    if(new URL(url).origin!==wire.baseUrl)fail('external origin');
    return wire.fetchImpl(url,{...init,redirect:'error'});
  };
  const data=Buffer.from('# 纸卡复核稿\n## 实验操作\n查看纸卡。\n## 结果与讨论\n颜色清晰。\n\n上传文件');
  const id=importGroup(library,[{name:'P123456-005.md',data}],{label:'纸卡复核稿',origin:'reference',protect:true}).entry.id;
  const initial=library.load(id);
  app=await startGuiServer({libraryRoot:root,workRoot:root,workbuddy:true,localAppData:null,onPresence(){},
    store:{has:()=>true,load:async()=>({account:'test-193',password:'synthetic'})},
    aiFactory:()=>fail('AI'),publish:()=>{summary.bodyWrites++;fail('publisher');},
    targets:async()=>({books:[],drafts:[{expId,expNum:'P123456-005',title:original.base_data.title,status:'草稿'},{expId:'702',status:'已签署'}]}),
    connection:{baseUrl,elnBase:baseUrl,fetchImpl},
    sessionFactory:()=>({baseUrl,login:async()=>({authenticated:true}),headerFor:()=>'fiction=synthetic',
      ingest(){},assertSafeResult:value=>value,ensureLogin(){},renew:()=>fail('renew')})});
  const url=app.issueEntry({context:{}});
  const {origin,hostname}=new URL(url);
  assert.equal(hostname,'127.0.0.1');
  browser=await chromium.launch({channel:'msedge',headless:true,args:[
    '--disable-background-networking','--disable-component-update','--disable-sync','--no-first-run',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  const profile=await browser.newContext({viewport:{width:390,height:820},locale:'zh-CN',
    serviceWorkers:'block',acceptDownloads:false});
  let dropRemove=false,dropResponse=false,simulateSending=false;
  await profile.route('**/*',async route=>{
    const req=route.request(),u=new URL(req.url());
    if(u.origin!==origin){
      summary.externalRequests++;
      return route.abort();
    }
    if(req.method()==='POST'&&!/^\/api\/(?:import|append\/(?:status|add|remove|preview|confirm|cancel|acknowledge)|credentials\/status|ai-key\/status|library\/(?:list|open|events|resume|leave))$/.test(u.pathname)){
      failures.push('blocked POST '+u.pathname);return route.abort();
    }
    if(dropRemove&&u.pathname==='/api/append/remove'){
      dropRemove=false;
      return route.abort();
    }
    if(dropResponse&&u.pathname==='/api/append/confirm'){
      dropResponse=false;
      // The loopback server completed the upload but the view lost its ACK.
      const sent=await route.fetch({maxRedirects:0});
      assert.equal(sent.status(),200);
      await sent.dispose();
      simulateSending=true;
      return route.abort();
    }
    if(simulateSending&&u.pathname==='/api/append/status'){
      simulateSending=false;
      const response=await route.fetch({maxRedirects:0});
      const json=await response.json();
      Object.assign(json.append.receipt,{status:'sending',blocked:true,verified:0});
      await response.dispose();
      return route.fulfill({status:200,json});
    }
    return route.continue();
  });
  view=await profile.newPage();
  view.setDefaultTimeout(7500);
  view.on('pageerror',error=>failures.push(error.message.slice(0,160)));
  await view.goto(url,{waitUntil:'domcontentloaded'});
  await item('homeImport').waitFor();
  await capture('00-home');
  const pickDocument=async choices=>{
    const [chooser]=await Promise.all([view.waitForEvent('filechooser'),item('homeImport').click()]);
    assert.ok(!chooser.isMultiple());
    await chooser.setFiles(choices);
    await idle();
  };
  await pickDocument([]);
  await click('homeHistory');
  await item('appendFiles').waitFor();
  await capture('01-entry');
  await choose('appendFiles',[]);
  assert.ok(!await item('appendDialog').isVisible());
  assert.deepEqual(library.append.list(id).files,[]);
  await choose('appendFiles',[first,conflict]);
  await item('appendQueue').getByText(first).waitFor();
  assert.equal(calls.length,0);
  await item('appendNumber').fill('P123456-005');
  await click('checkAppend');
  await item('appendStatus').filter({hasText:'同名'}).waitFor();
  assert.ok(!await item('confirmAppend').isVisible());
  assert.ok(!await item('checkAppend').isVisible());
  assert.ok(await item('appendQueue').getByText('同名 ·').isVisible());
  await capture('02-conflict');
  await click('appendBrowse');
  await item('appendDrafts').selectOption(expId);
  await item('appendStatus').filter({hasText:'同名'}).waitFor();
  await item('appendQueue').getByRole('button',{name:'移除 '+conflict}).click();
  await idle();
  await click('checkAppend');
  await item('confirmAppend').waitFor();
  assert.ok((await item('confirmAppend').textContent()).includes('鹰谷 ID '+expId));
  dropRemove=true;
  await item('appendQueue').getByRole('button',{name:'移除 '+first,exact:true}).click();
  await item('appendStatus').filter({hasText:'恢复连接后请核对暂存列表'}).waitFor();
  assert.ok(!dropRemove&&!await item('confirmAppend').isVisible());
  assert.equal(library.append.list(id).files.length,1);
  assert.deepEqual(writes,[]);
  summary.droppedRemoval=true;
  await choose('appendMore',[second]);
  await item('appendQueue').getByText(second).waitFor();
  await click('closeAppend');
  await view.reload({waitUntil:'domcontentloaded'});
  await item('appendCaption').filter({hasText:/继续补附件.*2/}).waitFor();
  await click('appendFiles');
  await item('appendQueue').getByText(second).waitFor();
  await click('appendBrowse');
  assert.equal(await item('appendDrafts').locator('option').count(),2);
  assert.equal(await item('appendDrafts').inputValue(),'');
  await item('appendDrafts').selectOption(expId);
  await item('confirmAppend').waitFor();
  assert.ok((await item('confirmAppend').textContent()).includes('鹰谷 ID '+expId));
  await item('appendTitle').filter({hasText:'蓝色纸卡'}).waitFor();
  await view.locator('#confirmAppend:enabled').waitFor();
  await capture('03-ready');
  await item('confirmAppend').evaluate(element=>element.click());
  assert.deepEqual(writes,[]);
  unchanged(id,initial);
  dropResponse=true;
  await confirm();
  await item('appendResult').filter({hasText:'核对 2 个'}).waitFor();
  assert.ok(!dropResponse&&!simulateSending&&!await item('confirmAppend').isVisible());
  summary.lostAckRecovered=true;
  summary.autoReceipt=true;
  await capture('04-verified');
  assert.ok(!await item('appendLimits').isVisible());
  assert.deepEqual(relay.uploaded,[first,second]);
  assert.equal(library.append.list(id).files.length,0);
  await click('closeAppend');
  await click('appendReceipt');
  assert.ok(await item('appendResult').isVisible());
  await click('closeAppend');
  await view.setViewportSize({width:840,height:720});
  await choose('appendFiles',[extra]);
  await item('appendQueue').getByText(extra).waitFor();
  await item('appendNumber').fill('P123456-005');
  await click('checkAppend');
  await item('confirmAppend').waitFor();
  assert.ok((await item('confirmAppend').textContent()).includes('P123456-005'));
  loseReadback=true;
  await confirm();
  await item('appendResult').filter({hasText:'待核对'}).waitFor();
  await capture('05-uncertain');
  await view.setViewportSize({width:320,height:590});
  await capture('06-narrow-uncertain');
  await click('closeAppend');
  loseReadback=false;
  await view.reload({waitUntil:'domcontentloaded'});
  await item('appendCaption').filter({hasText:'核对附件回执'}).waitFor();
  await click('appendFiles');
  assert.ok(!await item('confirmAppend').isVisible());
  assert.ok(!await item('appendMore').isVisible());
  await click('checkAppend');
  await item('appendResult').filter({hasText:'核对 1 个'}).waitFor();
  await click('closeAppend');
  assert.deepEqual(relay.uploaded,[first,second,extra]);
  assert.deepEqual(writes,Array(3).fill(['upload/create-log','upload/upload-file']).flat());
  unchanged(id,initial);
  assert.equal(library.append.list(id).receipt.status,'verified');
  assert.equal(library.append.list(id).files.length,0);
  const beforeImport=calls.length;
  await click('backFromReference');
  await item('homeImport').waitFor();
  await view.setViewportSize({width:390,height:820});
  await pickDocument([{name:'另一份纸卡.md',mimeType:'text/markdown',buffer:Buffer.from('# 另一份纸卡\n## 结果与讨论\n三张纸。')}]);
  await item('quickSave').waitFor();
  await capture('07-local-document');
  assert.ok(await item('title').isEditable());
  assert.ok((await item('title').inputValue()).includes('另一份纸卡'));
  assert.equal(library.list().length,2);
  assert.deepEqual(library.load(id),initial);
  assert.equal(calls.length,beforeImport);
  summary.localDocument=true;
  assert.equal(summary.multipart,6);
  summary.verifiedBytes=[...files.values()].map(data=>data.length);
  assert.ok(summary.bytesOnWire>summary.verifiedBytes.reduce((a,b)=>a+b,0));
  assert.equal(summary.externalRequests,0);
  assert.deepEqual(failures,[]);
  Object.assign(summary,{attachments:3,recovered:1,referenceVersion:1,cancel:true,conflict:true,retained:true});
  console.log('附件验收完成',JSON.stringify(summary));
}catch(error){
  if(view){
    if(captures)await capture('failed').catch(()=>{});
    console.error((await view.locator('#appendDialog,#message').allTextContents()).join(' ').replace(/\s+/g,' ').slice(-540));
  }
  console.error('附件验收中止',JSON.stringify(summary),JSON.stringify(failures));
  console.error(error.stack?.replace(/(?:open|token|proof)=[^\s"]+|[a-f0-9]{64}/gi,'redacted'));
  process.exitCode=1;
}finally{
  await browser?.close();
  await app?.close();
  await closeReceiver?.();
  library.close();
  assert.equal(path.dirname(root),base);assert.equal(await realpath(root),root);
  assert.match(path.basename(root),/^ineln-append-edge-[a-z0-9]+$/i);
  await rm(root,{recursive:true,maxRetries:3});
}
