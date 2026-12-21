// Headless Windows acceptance with a disposable desktop, synthetic login and
// in-memory ELN. Only the disposable desktop's loopback origin is reachable.
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {startDesktop} from '../src/desktop.mjs';
import {publishDocxHeadless} from '../src/ineln-headless-publisher.mjs';
import {openLibrary} from '../src/library-store.mjs';
import {expId,makeMock,makeAttachmentEcho} from '../test/fixtures/ineln-mock.mjs';

if(process.argv.length!==2)throw Error('只使用内置的虚构材料与临时工作区。');
const {chromium}=createRequire(import.meta.url)('playwright');
const base=realpathSync.native(tmpdir()),root=mkdtempSync(path.join(base,'ineln-desktop-save-'));
const workspace=path.join(root,'个人记录'),profile=path.join(root,'临时浏览器');
const elnBase='https://notebook.invalid',account={account:'synthetic-ui-login',password:'synthetic-password'};
const bookId='413',bookName='虚构纸卡记录本';
const blue='蓝纸卡折痕观察',red='红纸卡折痕观察',revised=blue+'（复核）';
const evidence='随稿纸卡.txt',extra='补充纸卡.txt';
const files=new Map([[evidence,Buffer.from('蓝纸卡，正面。')],[extra,Buffer.from('蓝纸卡，背面。')]]);
const attachment=name=>({name,mimeType:'text/plain',buffer:files.get(name)});
const paper=title=>({name:title+'.md',mimeType:'text/markdown',
  buffer:Buffer.from('# '+title+'\n\n## 实验操作\n将'+title[0]+'色纸卡对折后展开。\n\n## 结果与讨论\n纸卡沿中线留下一道折痕。\n')});
const summary={connections:0,bookLists:0,created:0,saved:0,receipts:0,previews:0,appends:0,external:0};
const pages=new Map(),faults=[],confirmations=[];
let browser,context,page,app,entry,db,permission,phase='启动';
const forbidden=()=>{summary.external++;throw Error('禁止访问外部服务、系统配置或个人资料。');};
const nativeFetch=globalThis.fetch;
const guard=fn=>async(...args)=>{
  try{return await fn(...args);}
  catch(error){faults.push(error.message);throw error;}
};
function sessionFactory({credentials}){
  assert.deepEqual(credentials,account);
  summary.connections++;
  return {baseUrl:elnBase+'/',login:async()=>({authenticated:true}),headerFor:()=>'fiction=synthetic',
    ingest(){},ensureLogin(){},assertSafeResult:v=>v,renew:forbidden};
}
async function targets({authSession}){
  assert.ok(authSession);
  summary.bookLists++;
  return {books:[{bookId:'509',name:'其他记录本'},{bookId,name:bookName}],
    drafts:[...pages.values()].map(({id,number,mock})=>({
      expId:id,expNum:number,title:mock.state.draft.base_data.title,status:'草稿'}))};
}

// The only mutation window starts at the final, trusted click. Previews
// may read the mock page, but can never add modules, write or upload.
async function transport(record,url,init,append=false){
  const u=new URL(url),route=u.searchParams.get('r');
  if(u.origin!==elnBase)return forbidden();
  const request=new Request(url,init);
  assert.notEqual(route,'experiment/get-exp-id-by-exp-num','已绑定的原页不应再次按页码查询');
  if(route==='experiment/view-exp'){
    assert.equal((await request.clone().formData()).get('id'),record.id);
  }else if(route!=='experiment/reload-module'){
    assert.equal(permission?.id,record.id,'缺少本人确认或页码不符');
    assert.equal(permission.kind==='append',append);
    if(route==='experiment/new-exp'){
      assert.equal(permission.kind,'new');
      assert.equal((await request.formData()).get('book_id'),bookId);
      assert.equal(++summary.created,pages.size);
      return Response.json({status:1,data:{id:record.id}});
    }
    if(!['upload/create-log','upload/upload-file'].includes(route)){
      assert.ok(!append&&['experiment/add-module','experiment/save-experiment'].includes(route),route);
    }
  }
  const response=await record.echo.handle(request);
  if(route!=='experiment/save-experiment')return response;
  const body=await response.json();
  assert.equal(body.status,1);
  body.data.exp_id=record.id;
  summary.saved++;
  return Response.json(body);
}

async function publish(options){
  const {previewOnly,createNewPage,verify}=options;
  assert.equal(verify,true);
  assert.ok(!options.attachSource&&!options.attachDocx);
  const names=options.extraAttachmentPaths.map(f=>path.basename(f));
  assert.deepEqual(names,createNewPage&&!pages.size?[evidence]:[]);
  const id=createNewPage?String(Number(expId)+pages.size):expId;
  if(previewOnly){
    assert.ok(!permission&&!createNewPage);
    // The preview request is still in flight. The page must already be in
    // step 3, with no usable confirmation or stale comparison.
    assert.equal(await page.locator('html').getAttribute('data-view'),'3');
    assert.ok(await el('publish').isHidden()||await el('publish').isDisabled());
    assert.ok(await el('targetPreview').isHidden());
    summary.previews++;
  }else{
    assert.equal(permission?.kind,createNewPage?'new':'update');
    assert.equal(permission.id,id);
    assert.equal(permission.title,options.bundle.metadata.title);
    assert.equal(permission.accepted,false);
    permission.accepted=true;
  }
  if(createNewPage){
    assert.equal(options.bookId,bookId);
    assert.equal(options.expId,undefined);
    const mock=makeMock({viewedId:id});
    const echo=makeAttachmentEcho({files:pages.size?new Map():files,handle:mock.handle});
    pages.set(id,{id,mock,echo,number:pages.size?'P123456-006':'P123456-005'});
  }else{
    assert.equal(options.expId,id);
    assert.equal(options.expNum,undefined);
  }
  const record=pages.get(id);
  const result=await publishDocxHeadless({...options,elnBase,
    fetchImpl:guard((url,init)=>transport(record,url,init))});
  assert.equal(result.expId,id);
  if(previewOnly){
    assert.equal(result.previewOnly,true);
    assert.equal(result.saved,false);
  }else{
    assert.ok(result.verified&&result.receiptConfirmed&&result.saved);
    assert.equal(result.readback.attachments,record.echo.uploaded.length);
    assert.equal(record.mock.state.draft.base_data.title,permission.title);
  }
  return result;
}
const services={
  store:{has:async()=>false,load:forbidden,save:forbidden,clear:forbidden},localAppData:null,
  aiKeyStore:null,aiFactory:forbidden,launchFolder:forbidden,localReader:forbidden,
  sessionFactory,targets:guard(targets),publish:guard(publish),
  connection:{baseUrl:elnBase,elnBase,fetchImpl:guard((url,init)=>transport(pages.get(expId),url,init,true))},
};

const el=id=>page.locator('#'+id);
async function launch(){
  mkdirSync(workspace);
  for(const name of ['Local','Roaming'])mkdirSync(path.join(profile,'AppData',name),{recursive:true});
  app=await startDesktop({workspace,services,launch:url=>{entry=url;return true;}});
  const {origin,hostname}=new URL(entry);
  assert.equal(hostname,'127.0.0.1');
  db=openLibrary(workspace);
  browser=await chromium.launch({channel:'msedge',headless:true,env:{
    SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot,
    USERPROFILE:profile,HOME:profile,LOCALAPPDATA:path.join(profile,'AppData','Local'),
    APPDATA:path.join(profile,'AppData','Roaming'),TEMP:root,TMP:root,PATH:path.join(root,'empty'),
  },args:['--disable-background-networking','--disable-component-update','--disable-sync','--no-first-run',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--proxy-server=http://127.0.0.1:9','--proxy-bypass-list=127.0.0.1']});
  context=await browser.newContext({locale:'zh-CN',viewport:{width:1280,height:860},serviceWorkers:'block',acceptDownloads:false});
  await context.routeWebSocket('**/*',socket=>{summary.external++;return socket.close();});
  await context.route('**/*',route=>{
    const u=new URL(route.request().url());
    if(u.origin!==origin){summary.external++;return route.abort();}
    if(['/api/publish','/api/append/confirm'].includes(u.pathname))confirmations.push(u.pathname);
    return route.continue();
  });
  page=await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror',error=>faults.push(error.message));
  page.on('response',r=>{if(r.status()>=400)faults.push(new URL(r.url()).pathname+' '+r.status());});
  await page.goto(entry,{waitUntil:'domcontentloaded'});
}
async function idle(){
  await page.waitForFunction(()=>!document.querySelector('[aria-busy="true"],#appendDialog[inert]')&&
    !document.getElementById('targetType').disabled);
  assert.deepEqual(faults,[]);
}
async function click(id){
  await idle();await el(id).click();await idle();
}
async function stage(n){
  await page.waitForFunction(n=>document.documentElement.dataset.view===String(n),n);
  await idle();
  assert.equal(await page.locator('nav [aria-current=step]').getAttribute('data-step'),String(n));
  for(let i=1;i<=3;i++)assert.equal(await el('step'+i).isVisible(),i===n);
}
async function withReply(id,api){
  const [response]=await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).pathname==='/api/'+api),click(id),
  ]);
  assert.equal(response.status(),200);
  return {request:response.request().postDataJSON(),result:await response.json()};
}
async function requireClick(id){
  await page.locator('#'+id+':enabled').waitFor();
  const count=confirmations.length;
  await el(id).evaluate(button=>button.click());
  await idle();
  assert.equal(confirmations.length,count,'脚本触发的点击不应产生确认请求');
}
async function openPaper(title){
  phase='导入 '+title;
  await stage(1);
  await el('docx').setInputFiles(paper(title));
  await page.locator('#dropArea[data-picked=true]').waitFor();
  await click('localPreview');
  await stage(2);
  assert.equal(await el('title').inputValue(),title);
  assert.equal(await el('files').locator('li').count(),0);
  assert.equal(await el('attachWord').isChecked(),false);
}
async function save(id,title,button,attachments,token){
  phase='本人确认 '+title;
  await requireClick(button);
  const before=summary.saved;
  permission={kind:token?'update':'new',id,title,accepted:false};
  const {request,result}=await withReply(button,'publish');
  assert.ok(permission.accepted);
  permission=null;
  assert.equal(summary.saved,before+1);
  assert.ok(request.useTestedSession&&!request.credentials&&!request.cookieHeader);
  assert.ok(result.published&&result.report.verified&&result.report.receiptConfirmed);
  assert.equal(result.report.expId,id);
  assert.ok(result.library.active.saved);
  const {entry,v}=db.load(result.library.active.id);
  assert.equal(entry.expId,id);
  assert.equal(entry.sentVersion,v);
  assert.equal(entry.delivery,'verified');
  assert.deepEqual(pages.get(id).echo.uploaded,attachments);
  if(token){
    assert.equal(request.updateToken,token);
    assert.deepEqual(request.target,{type:'bound',value:id});
  }else if(button==='quickSave'){
    assert.equal(request.target.lastBook.id,bookId);
    assert.equal(request.target.lastBook.name,bookName);
  }else assert.equal(request.target.value,bookId);
  phase='回执 '+title;
  await stage(1);
  await el('receiptStrip').waitFor();
  await click('viewReceipt');
  await el('lastReport').waitFor();
  const receipt=await el('lastReportBody').locator('details').first().innerText();
  for(const text of [title,'已保存并回读','ID '+id,'已确认','共 '+attachments.length+' 个',...attachments])
    assert.ok(receipt.includes(text),'回执未显示 '+text);
  await click('closeLastReport');
  summary.receipts++;
  return result.library.active.id;
}

async function createPages(){
  await openPaper(blue);
  phase='首次读取记录本';
  await click('quickSave');await stage(3);
  assert.equal(await el('targetType').inputValue(),'new');
  assert.equal(await el('publish').textContent(),'登录并读取记录本');
  await el('account').fill(account.account);
  await el('password').fill(account.password);
  const {request,result}=await withReply('publish','publish');
  assert.deepEqual(request.credentials,account);
  assert.equal(await el('password').inputValue(),'');
  assert.ok(result.selectTarget&&!result.published);
  await el('targetList').waitFor();
  assert.equal(await el('targetList').inputValue(),'');
  assert.equal(summary.connections,1);
  assert.equal(summary.created,0);
  phase='选择第二个记录本并随稿加附件';
  await el('targetList').selectOption(bookId);
  await idle();
  await el('extras').setInputFiles(attachment(evidence));
  await el('files').locator('li').filter({hasText:evidence}).waitFor();
  await idle();
  assert.equal(await el('attachWord').isChecked(),false);
  assert.equal(await el('publish').textContent(),'确认并保存草稿');
  assert.equal(summary.saved,0);
  const localId=await save(expId,blue,'publish',[evidence]);
  await openPaper(red);
  phase='复用已核对的记录本';
  assert.equal(await el('quickSave').textContent(),'确认并保存到「'+bookName+'」');
  assert.ok((await el('saveContext').innerText()).includes('记录本 '+bookId));
  const second=await save(String(Number(expId)+1),red,'quickSave',[]);
  assert.notEqual(localId,second);
  assert.equal(summary.connections,1);
  assert.equal(summary.created,2);
  assert.equal(db.list().length,2);
  return localId;
}

async function appendOnly(localId){
  phase='从记录库重开已保存的第一份';
  await click('openLibrary');
  const row=el('libraryList').locator('.lib-row').filter({hasText:blue});
  await row.locator('button.lib-main').click();
  await stage(2);
  assert.equal(await el('title').inputValue(),blue);
  assert.ok((await el('localSaveState').innerText()).includes('鹰谷 ID '+expId));
  const record=pages.get(expId);
  const original=structuredClone(record.mock.state.draft),state=db.load(localId).state,history=db.history(localId);
  phase='只读核对现有附件';
  const [picker]=await Promise.all([page.waitForEvent('filechooser'),el('appendFiles').click()]);
  await picker.setFiles(attachment(extra));
  await el('appendQueue').getByText(extra).waitFor();
  await idle();
  assert.ok(await el('appendNumber').isHidden(),'已保存稿件应自动定位原页');
  const {request,result}=await withReply('checkAppend','append/preview');
  assert.deepEqual(request.target,{type:'bound',value:expId});
  assert.equal(result.appendPreview.expId,expId);
  assert.deepEqual(result.appendPreview.existing,[evidence]);
  assert.ok((await el('appendTitle').innerText()).includes(blue));
  assert.ok((await el('confirmAppend').innerText()).includes(expId));
  await requireClick('confirmAppend');
  assert.deepEqual(record.echo.uploaded,[evidence]);
  phase='单独补附件并核对正文、版本与原附件';
  permission={kind:'append',id:expId};
  const confirmation=await withReply('confirmAppend','append/confirm');
  permission=null;
  assert.equal(confirmation.request.token,result.appendPreview.token);
  assert.equal(confirmation.result.append.receipt.status,'verified');
  assert.equal(confirmation.result.append.receipt.verified,1);
  await el('appendResult').filter({hasText:'已添加并核对 1 个附件'}).waitFor();
  assert.ok((await el('appendResults').innerText()).includes(extra));
  await click('closeAppend');
  assert.deepEqual(record.echo.uploaded,[evidence,extra]);
  assert.deepEqual(record.mock.state.draft,original);
  assert.deepEqual(db.load(localId).state,state);
  assert.deepEqual(db.history(localId),history);
  assert.equal(summary.saved,2);
  summary.appends++;
}

async function updatePage(localId){
  phase='改本机标题后核对原页';
  const previous=db.load(localId).v;
  await el('title').fill(revised);
  await el('localSaveState').filter({hasText:'v'+(previous+1)}).waitFor();
  await page.locator('#quickSave:enabled').waitFor();
  assert.equal(await el('quickSave').textContent(),'查看原页改动');
  const record=pages.get(expId),original=structuredClone(record.mock.state.draft);
  const history=db.history(localId),before=confirmations.length;
  const {request,result}=await withReply('quickSave','preview-target');
  await stage(3);
  assert.equal(await el('targetType').inputValue(),'bound');
  assert.ok(await el('expNum').isHidden());
  assert.ok(await el('targetType').locator('option[value="new"]').isDisabled());
  assert.deepEqual(request.target,{type:'bound',value:expId});
  assert.ok(request.useTestedSession&&!request.credentials&&!request.cookieHeader&&!request.updateToken);
  assert.ok(result.previewOnly&&!result.report.saved&&result.updateReview.token);
  assert.equal(result.updateReview.expId,expId);
  assert.equal(result.updateReview.title,blue);
  assert.ok(result.updateReview.account.includes(account.account.slice(-3)));
  assert.ok(!result.updateReview.account.includes(account.account));
  assert.ok(result.report.metadata.includes('title'));
  await el('targetPreview').waitFor();
  const comparison=await el('targetPreview').innerText();
  for(const value of ['ID '+expId,'登录身份','原页标题','更新'])
    assert.ok(comparison.includes(value),'预览未显示 '+value);
  for(const value of [blue,result.updateReview.account])
    assert.ok(await el('targetPreview').getByText(value,{exact:true}).isVisible());
  assert.ok(await el('saveTitle').isVisible());
  assert.equal(await el('saveTitle').innerText(),revised);
  await page.locator('#publish:enabled').waitFor();
  assert.ok((await el('publish').innerText()).includes('ID '+expId));
  assert.equal(confirmations.length,before);
  assert.equal(summary.saved,2);
  assert.equal(record.mock.state.draft.base_data.title,blue);
  assert.deepEqual(record.mock.state.draft,original);
  assert.deepEqual(record.echo.uploaded,[evidence,extra]);
  assert.deepEqual(db.history(localId),history);
  assert.equal(await save(expId,revised,'publish',[evidence,extra],result.updateReview.token),localId);
  assert.equal(summary.created,2);
  assert.equal(summary.saved,3);
  assert.equal(summary.previews,1);
  assert.equal(record.mock.state.draft.base_data.title,revised);
  assert.equal(db.list().length,2);
}

try{
  globalThis.fetch=forbidden;
  await launch();
  const localId=await createPages();
  const unaffected=pages.get(String(Number(expId)+1));
  const original=structuredClone(unaffected.mock.state.draft);
  await appendOnly(localId);
  await updatePage(localId);
  assert.deepEqual(unaffected.echo.uploaded,[]);
  assert.deepEqual(unaffected.mock.state.draft,original);
  assert.equal(summary.connections,1);
  assert.equal(summary.receipts,3);
  // Listing and saving share /publish. One login, two creates, a file-only
  // confirmation and an update must be the entire sequence.
  assert.deepEqual(confirmations,['/api/publish','/api/publish','/api/publish','/api/append/confirm','/api/publish']);
}catch(error){
  console.error('阶段',phase,faults);
  throw error;
}finally{
  try{
    await context?.close();
  }finally{
    await Promise.all([browser?.close(),app?.close()]);
    db?.close();
    globalThis.fetch=nativeFetch;
    assert.equal(realpathSync.native(root),root);
    assert.equal(path.dirname(root),base);
    assert.match(path.basename(root),/^ineln-desktop-save-[a-z0-9]+$/i);
    rmSync(root,{recursive:true,maxRetries:5});
  }
}
assert.deepEqual(faults,[]);
assert.equal(summary.external,0);
console.log(JSON.stringify(summary));
