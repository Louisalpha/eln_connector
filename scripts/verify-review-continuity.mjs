// Windows / Edge acceptance. Use Playwright from NODE_PATH, never a user
// profile or a supplied workspace. Exercise the actual detached review worker.
import assert from 'node:assert/strict';
import {subscribe,unsubscribe} from 'node:diagnostics_channel';
import {copyFile,lstat,mkdir,mkdtemp,readdir,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {importGroup} from '../src/inbox.mjs';
import {openLibrary} from '../src/library-store.mjs';
import {workbuddyFiles} from './runtime-files.mjs';

if(process.platform!=='win32'||process.argv.length!==2)throw Error('仅支持 Windows 上的内置合成样本。');
const {chromium}=createRequire(import.meta.url)('playwright');
const base=await realpath(tmpdir()),root=await mkdtemp(path.join(base,'ineln-continuity-'));
const home=path.join(root,'home'),temp=path.join(root,'tmp');
const panelTiming={grace:5000,unopened:12000};
const label='虚构纸卡参照',revised='纸卡副本 · 已核对';
const failures=[],summary={windows:0,navigations:0,streams:0,externalRequests:0};
let browser,api,workerPid,reference,offline=false;

// The Windows desktop launches the worker independently of this process.
// Instrument only the disposable application copy, never the installed app.
async function isolatedClient(){
  const runtime=path.join(root,'runtime'),src=path.join(runtime,'src');
  assert.ok(path.isAbsolute(temp)&&path.dirname(temp)===root);
  assert.equal(await realpath(temp),temp);
  for(const file of workbuddyFiles){
    assert.match(file,/^(?:launcher\/keychain\.js|(?:src|ui|prompts|examples)\/[a-z0-9./-]+)$/i);
    assert.ok(!file.includes('..'));
    const original=new URL('../'+file,import.meta.url),target=path.join(runtime,file);
    assert.ok((await lstat(original)).isFile());
    await mkdir(path.dirname(target),{recursive:true});
    if(file==='src/workbuddy-session.mjs'){
      await writeFile(target,"import './offline-test-guard.mjs';\n"+await readFile(original,'utf8'),{flag:'wx'});
    }else await copyFile(original,target);
  }
  // A normal module import by the harness must leave its sockets untouched.
  // The worker has not yet restored TEMP when the guard runs. Write only
  // inside the checked directory, and fail closed if the test home is lost.
  const guard=[
    "import {Socket} from 'node:net';",
    "import {writeFileSync,realpathSync} from 'node:fs';",
    "import {dirname,join} from 'node:path';",
    "if(process.argv.length===3){",
    "const temp="+JSON.stringify(temp)+";",
    "if(process.argv[1]!==join(import.meta.dirname,'workbuddy-session.mjs')||dirname(process.argv[2])!==temp||realpathSync.native(temp)!==temp)throw Error('Wrong test directory');",
    "delete process.env.LOCALAPPDATA;",
    "writeFileSync(join(temp,'guard.pid'),String(process.pid),{flag:'wx'});",
    "const connect=Socket.prototype.connect,prefix="+JSON.stringify('\\\\.\\pipe\\ineln-')+";",
    "const deny=()=>{writeFileSync(join(temp,'blocked'),'');throw Error('External request blocked');};",
    "globalThis.fetch=deny;",
    "Socket.prototype.connect=function(...args){",
    "const options=Array.isArray(args[0])?args[0][0]:args[0];",
    "const name=typeof options==='string'?options:options?.path;",
    "if(!name?.startsWith(prefix)||!/^[a-f0-9]{40}$/.test(name.slice(prefix.length)))return deny();",
    "return connect.apply(this,args);};",
    "}",
  ].join('\n');
  await writeFile(path.join(src,'offline-test-guard.mjs'),guard,{flag:'wx'});
  return import(pathToFileURL(path.join(src,'workbuddy-mcp.mjs')).href);
}
function observe({pid}){
  if(workerPid||!Number.isSafeInteger(pid)||pid<=0||pid===process.pid)failures.push('unexpected worker');
  else workerPid=pid;
}
const keys=async()=>(await readdir(temp)).filter(name=>/^ineln-(?:view|open)-.*\.key$/.test(name));
function alive(){
  try{process.kill(workerPid,0);return true;} // Signal zero only tests existence.
  catch(error){if(error.code==='ESRCH')return false;throw error;}
}
async function waitForExit(){
  if(!workerPid)return;
  const deadline=performance.now()+panelTiming.unopened+5000;
  while(alive()||(await keys()).length){
    assert.ok(performance.now()<deadline,'审阅进程未退出或临时密钥未清除。');
    await delay(80);
  }
  summary.workerReleased=true;
}
function checkCopy(title,version){
  const check=openLibrary(root);
  try{
    const rows=check.list();
    assert.equal(rows.length,2);
    assert.ok(rows.every(item=>!item.delivery));
    assert.ok(rows.some(r=>r.id===reference&&r.protected&&r.head===1));
    const copy=rows.find(r=>r.id!==reference&&!r.protected&&r.title===title&&r.head===version);
    assert.ok(copy);
    return copy.id;
  }finally{check.close();}
}

try {
  await mkdir(home);await mkdir(temp);
  Object.assign(process.env,{TEMP:temp,TMP:temp,TMPDIR:temp});
  const db=openLibrary(root);
  try{
    const observations=Array.from({length:56},(_,i)=>'第 '+(i+1)+' 张纸卡平整。').join('\n\n');
    const data=Buffer.from('# 虚构纸卡\n## 实验操作\n展开纸卡。\n## 结果与讨论\n'+observations);
    reference=importGroup(db,[{name:'纸卡.md',data}],{label,origin:'reference',protect:true}).entry.id;
    assert.equal(db.list().length,1);
  }finally{db.close();}
  browser=await chromium.launch({channel:'msedge',headless:true,args:[
    '--disable-background-networking','--disable-component-update','--disable-sync','--no-first-run',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  Object.assign(process.env,{HOME:home,USERPROFILE:home,LOCALAPPDATA:home,APPDATA:home});
  const {createWorkBuddy}=await isolatedClient();
  api=createWorkBuddy({workspace:root,panelTiming});
  subscribe('ineln.review.started',observe);
  const {data}=await api.call('eln_review',{sidebar:true});
  assert.ok(workerPid&&alive());
  assert.equal(await readFile(path.join(temp,'guard.pid'),'utf8'),String(workerPid));
  assert.match((await keys()).join(','),/^ineln-view-[a-f0-9]{64}\.key$/);
  assert.equal(data.record,null);
  const {origin,hostname}=new URL(data.url);
  assert.equal(hostname,'127.0.0.1');
  const profile=await browser.newContext({viewport:{width:390,height:820},locale:'zh-CN',
    serviceWorkers:'block',acceptDownloads:false});
  profile.on('page',()=>summary.windows++);
  await profile.route('**/*',route=>{
    const request=route.request(),url=new URL(request.url());
    const allowed=/^\/api\/(?:credentials\/status|ai-key\/status|workbench|library\/(?:list|open|events|leave|copy|save|resume))$/;
    const recordAction=summary.emptyTabIsolated&&request.method()==='POST'&&
      ['/api/library/work-copy','/api/attachment'].includes(url.pathname);
    if(url.origin!==origin||!(recordAction||allowed.test(url.pathname)||
        request.method()==='GET'&&/^\/(?:[\w-]+\.(?:css|js))?$/.test(url.pathname))){
      summary.externalRequests++;
      failures.push('blocked route');
      return route.abort();
    }
    if(request.isNavigationRequest())summary.navigations++;
    if(offline)return route.abort('internetdisconnected');
    return route.continue();
  });
  await profile.routeWebSocket('**/*',socket=>{summary.externalRequests++;return socket.close();});
  const page=await profile.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror',error=>failures.push(error.name));
  page.on('dialog',async dialog=>{failures.push(dialog.type());await dialog.dismiss();});
  page.on('response',response=>{
    const route=new URL(response.url()).pathname;
    if(response.status()>=400&&!(route==='/api/library/resume'&&response.status()===409))
      failures.push(route+' '+response.status());
    if(route==='/api/library/events'&&response.request().method()==='GET'&&response.ok())summary.streams++;
  });
  // Optional synthetic screenshots for release review. No caller-supplied
  // workspace or destination is accepted, and no private data is captured.
  if(process.env.INELN_TEST_CAPTURES==='1')summary.captures=await mkdtemp(path.join(base,'ineln-captures-'));
  const capture=name=>summary.captures&&page.screenshot({path:path.join(summary.captures,name+'.png'),animations:'disabled'});
  const id=name=>page.locator('#'+name);
  const responseFor=route=>page.waitForResponse(r=>new URL(r.url()).pathname==='/api/library/'+route&&r.ok()&&
    (route!=='events'||r.request().method()==='GET'));
  const interrupted=route=>page.waitForEvent('requestfailed',r=>new URL(r.url()).pathname==='/api/library/'+route);
  const idle=()=>page.waitForFunction(()=>!document.querySelector('[aria-busy="true"]'));
  const row=page.locator('#libraryList .lib-row').filter({hasText:label}).locator('button.lib-main');
  async function checkReference(destination){
    await id('backFromReference').waitFor();
    await idle();
    assert.equal(await id('referenceDestination').textContent(),destination);
    assert.equal(await id('title').isEditable(),false);
    assert.ok(await id('openEditor').isHidden()&&await id('addRow').isHidden());
    assert.ok(await id('quickSave').isHidden());
    assert.ok(await id('backFromReference').evaluate(button=>{
      const r=button.getBoundingClientRect();
      return r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight&&document.documentElement.scrollWidth<=390&&
        button.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
    }),'返回按钮应位于 390px 视口内');
  }
  async function checkHome(){
    await id('reviewHome').waitFor();
    assert.ok(await id('libraryCurrent').isHidden()&&await id('step2').isHidden()&&await id('libraryPanel').isHidden());
    assert.ok(await id('homeHistory').evaluate(button=>button===document.activeElement));
  }
  await Promise.all([responseFor('events'),page.goto(data.url)]);
  await id('homeHistory').waitFor();
  assert.equal(await id('homeHistory').textContent(),'查看参照或补附件');
  await id('homeHistory').click();
  await checkReference('返回首页');
  await capture('from-home');
  await page.evaluate(()=>scrollTo({top:document.documentElement.scrollHeight,behavior:'instant'}));
  await page.waitForFunction(()=>scrollY>innerHeight&&scrollY+innerHeight>=document.documentElement.scrollHeight-1);
  await checkReference('返回首页');
  await capture('scrolled');
  summary.longReference=true;
  await Promise.all([responseFor('leave'),id('backFromReference').click()]);
  await checkHome();
  summary.home=true;

  // A visible stream keeps the panel alive even beyond a closed MCP's grace.
  await api.close();
  await delay(panelTiming.grace+200);
  await Promise.all([responseFor('list'),id('openLibrary').click()]);
  await id('librarySearch').fill('纸卡');
  await row.click();
  await checkReference('返回记录库');
  await capture('from-library');
  await Promise.all([responseFor('list'),id('backFromReference').click()]);
  await row.waitFor();
  assert.equal(await id('librarySearch').inputValue(),'纸卡');
  assert.ok(await id('libraryCurrent').isHidden());
  await id('closeLibrary').click();
  summary.searchAfterClose=true;

  // Drop the local connection while viewing a reference. The return action
  // must not wait for the server. On waking, only the pending exit is retried.
  await id('homeHistory').click();
  await checkReference('返回首页');
  offline=true;
  await profile.setOffline(true);
  await Promise.all([interrupted('leave'),id('backFromReference').click()]);
  await checkHome();
  offline=false;
  await Promise.all([responseFor('leave'),responseFor('list'),profile.setOffline(false)]);
  await checkHome();
  summary.offlineReturn=true;

  await id('openLibrary').click();
  await row.click();
  await checkReference('返回记录库');
  await id('makeCopy').click();
  await id('backFromReference').waitFor({state:'hidden'});
  assert.ok(await id('title').isEditable());
  assert.ok(await id('openEditor').isVisible()&&await id('addRow').isVisible());

  // Simulate a webview's persisted lifecycle events without leaving this
  // origin or consuming a second entry ticket. The stream itself is real.
  const transition=type=>page.evaluate(name=>dispatchEvent(new PageTransitionEvent(name,{persisted:true})),type);
  const streams=summary.streams;
  await Promise.all([interrupted('events'),transition('pagehide')]);
  await Promise.all([responseFor('events'),responseFor('list'),transition('pageshow')]);
  assert.equal(summary.streams,streams+1);
  assert.ok(await id('otherWindow').isHidden()&&await id('title').isEditable());
  summary.resumed=true;

  offline=true;
  await profile.setOffline(true);
  await Promise.all([interrupted('save'),id('title').fill(revised)]);
  await id('localSaveState').filter({hasText:'正在重试本机保存'}).waitFor();
  assert.equal(await id('title').inputValue(),revised);
  offline=false;
  await Promise.all([responseFor('save'),profile.setOffline(false)]);
  await id('localSaveState').filter({hasText:/仅存本机.*v2\b/}).waitFor();
  checkCopy(revised,2);
  summary.localEdit=true;

  // Let one local save commit, then drop its successful response. Do not
  // type or wake the page again. The automatic replay must not create v4.
  const finalTitle='纸卡副本 · 已复查';
  let committed=false;
  await page.route(origin+'/api/library/save',async route=>{
    try{
      const receipt=await route.fetch({maxRedirects:0,maxRetries:0});
      committed=receipt.ok();
      await receipt.dispose();
    }catch{failures.push('local save interception');}
    await route.abort('connectionclosed');
  },{times:1});
  const [lost]=await Promise.all([interrupted('save'),id('title').fill(finalTitle)]);
  assert.ok(committed);
  checkCopy(finalTitle,3);
  await id('localSaveState').filter({hasText:'正在重试本机保存'}).waitFor();
  const replay=await responseFor('save');
  assert.ok(lost.postData()===replay.request().postData());
  await id('localSaveState').filter({hasText:/仅存本机.*v3\b/}).waitFor();
  assert.equal(await id('title').inputValue(),finalTitle);
  const copyId=checkCopy(finalTitle,3);
  summary.lostSaveResponse=true;
  assert.deepEqual([summary.windows,summary.navigations,summary.externalRequests],[1,1,0]);
  assert.deepEqual(failures,[]);
  summary.beforeReload={windows:summary.windows,navigations:summary.navigations,streams:summary.streams};

  // Only the original tab may resume its saved copy at the bare origin.
  // Do not extract a proof or log any request or response credentials.
  assert.ok(page.url()===origin+'/');
  // The first exchange never reaches the local worker. A single reload
  // must recover on its own, without replaying the previous save.
  await page.route(origin+'/api/library/resume',route=>route.abort('internetdisconnected'),{times:1});
  await page.route(origin+'/api/library/open',route=>route.abort('connectionreset'),{times:1});
  const noReplay=r=>{if(new URL(r.url()).pathname==='/api/library/save')failures.push('save after reload');};
  page.on('request',noReplay);
  const [resumed]=await Promise.all([responseFor('resume'),responseFor('events'),interrupted('resume'),
    interrupted('open'),responseFor('open'),page.reload()]);
  assert.equal(resumed.request().method(),'POST');
  await id('localSaveState').filter({hasText:/仅存本机.*v3\b/}).waitFor();
  assert.ok(await page.evaluate(expected=>document.querySelector('meta[name="workbuddy-entry"]')?.content===expected,copyId));
  assert.equal(await id('title').inputValue(),finalTitle);
  assert.ok(await id('title').isEditable());
  assert.ok(await page.evaluate(()=>['account','password','cookieHeader'].every(name=>!document.getElementById(name).value)));
  assert.deepEqual([summary.windows,summary.navigations],[1,2]);
  summary.resumeRetry=true;
  summary.openRetry=true;
  summary.reloadedVersion=3;

  // This tab shares the browser context and origin but has no opener and
  // no tab-specific proof. The public shell must not fetch library data.
  const fresh=await profile.newPage();
  let apiRequests=0;
  fresh.setDefaultTimeout(10000);
  fresh.on('pageerror',error=>failures.push(error.name));
  fresh.on('request',r=>{if(new URL(r.url()).pathname.startsWith('/api/'))apiRequests++;});
  const shell=await fresh.goto(origin+'/');
  assert.ok(shell.ok());
  const html=await shell.text();
  assert.ok(!/local-token|workbuddy-(?:entry|window|resume)/.test(html)&&![finalTitle,label,copyId].some(text=>html.includes(text)));
  await fresh.getByRole('status').filter({hasText:'打开鹰谷待审'}).waitFor();
  assert.ok(await fresh.locator('#openLibrary').isHidden()&&await fresh.locator('#title').isHidden());
  assert.equal(apiRequests,0);
  await fresh.close();
  await page.bringToFront();
  await Promise.all([responseFor('list'),id('openLibrary').click()]);
  await page.locator('#libraryList .lib-row').filter({hasText:finalTitle}).waitFor();
  await id('closeLibrary').click();
  assert.ok(await id('title').isEditable()&&checkCopy(finalTitle,3)===copyId);
  assert.deepEqual([summary.windows,summary.navigations,summary.externalRequests],[2,3,0]);
  assert.deepEqual(failures,[]);
  summary.emptyTabIsolated=true;
  page.off('request',noReplay);

  // Start with a separate reference so the explicit Make Copy case above
  // cannot accidentally satisfy the first-use branch of Save Record.
  const sourceLabel='青色纸卡参照',editedTitle='青色纸卡 · 保留我的修改';
  const sourceBytes=Buffer.from('# 青色纸卡\n## 实验操作\n把纸卡对折。\n## 结果与讨论\n有一道折痕。');
  const extra={name:'青色纸卡补充.txt',mimeType:'text/plain',buffer:Buffer.from('来自本机的合成附件。')};
  const seed=openLibrary(root);
  let sourceId,original;
  try{
    sourceId=importGroup(seed,[{name:'青色纸卡.md',data:sourceBytes}],
      {label:sourceLabel,origin:'reference',protect:true}).entry.id;
    original=seed.load(sourceId).state;
    assert.equal(seed.list().length,3);
  }finally{seed.close();}

  async function openSaveRecord(){
    await id('openLibrary').click();
    await idle();
    await id('librarySearch').fill(sourceLabel);
    await page.locator('#libraryList .lib-row').filter({has:page.getByText(sourceLabel,{exact:true})})
      .locator('button.lib-main').click();
    await checkReference('返回记录库');
    for(const name of ['appendFiles','saveRecord']){
      const button=id(name);
      await button.waitFor();
      assert.ok(await button.evaluate(el=>{
        const r=el.getBoundingClientRect();
        return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight&&
          el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
      }),name+' 应在 390px 窄屏内可见并能点击');
    }
    const [opened]=await Promise.all([responseFor('work-copy'),id('saveRecord').click()]);
    await id('step3').waitFor();
    await idle();
    assert.ok(await id('title').isEditable()&&await id('extras').isVisible());
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    return (await opened.json()).library.active.id;
  }
  const localId=await openSaveRecord();
  assert.match(await id('copyNotice').textContent(),/本机工作副本 v1/);
  function checkLocalRecord(head,withFile=false){
    const lib=openLibrary(root);
    try{
      const rows=lib.list();
      assert.equal(rows.length,4,'只应创建一个新的工作副本');
      assert.ok(rows.every(r=>!r.delivery&&!r.expId&&!r.sentVersion));
      const source=lib.load(sourceId),copy=lib.load(localId);
      assert.ok(source.entry.protected&&source.entry.head===1);
      assert.deepEqual(source.state,original);
      assert.deepEqual(lib.bytes(source.state.source.hash),sourceBytes);
      assert.ok(!copy.entry.protected&&copy.entry.origin==='copy');
      assert.equal(copy.entry.head,head);
      assert.deepEqual(copy.state.reference,{id:sourceId,v:1});
      assert.equal(copy.state.bundle.metadata.title,head===1?original.bundle.metadata.title:editedTitle);
      assert.equal(copy.state.attachments.length,withFile?1:0);
      assert.equal(lib.attachmentChoices(localId),null);
      if(withFile){
        const [file]=copy.state.attachments;
        assert.equal(file.name,extra.name);
        assert.deepEqual(lib.bytes(file.hash),extra.buffer);
      }
    }finally{lib.close();}
  }
  // Dismissing the sheet leaves an editable local copy. Return through the
  // original reference after an edit and require the very same copy.
  await id('extras').setInputFiles([]);
  await idle();
  assert.equal(await id('files').locator('li').count(),0);
  await page.locator('#step3 [data-go="2"]').click();
  await id('step3').waitFor({state:'hidden'});
  checkLocalRecord(1);
  await Promise.all([responseFor('save'),id('title').fill(editedTitle)]);
  await id('localSaveState').filter({hasText:/仅存本机.*v2\b/}).waitFor();
  assert.equal(await openSaveRecord(),localId);
  assert.match(await id('copyNotice').textContent(),/修改过的工作副本 v2/);
  assert.ok((await id('copyNotice').textContent()).includes(editedTitle));
  assert.equal(await id('title').inputValue(),editedTitle);
  checkLocalRecord(2);
  const fileRow=id('files').locator('li').filter({hasText:extra.name});
  await id('extras').setInputFiles(extra);
  await fileRow.waitFor();
  await idle();
  assert.ok(await fileRow.getByRole('checkbox').isChecked());
  checkLocalRecord(3,true);
  await capture('save-record-file');

  // The bytes survive refresh. With no verified account and destination,
  // neither file is selected for upload and no save may be replayed.
  page.on('request',noReplay);
  await Promise.all([responseFor('resume'),responseFor('open'),responseFor('events'),page.reload()]);
  await id('localSaveState').filter({hasText:/仅存本机.*v3\b/}).waitFor();
  assert.ok(await page.evaluate(expected=>document.querySelector('meta[name="workbuddy-entry"]')?.content===expected,localId));
  assert.equal(await id('title').inputValue(),editedTitle);
  if(await id('step3').isHidden())await id('quickSave').click();
  await fileRow.waitFor();
  await idle();
  assert.equal(await id('files').locator('li').count(),1);
  assert.ok(!await fileRow.getByRole('checkbox').isChecked()&&!await id('attachWord').isChecked());
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  checkLocalRecord(3,true);
  assert.deepEqual([summary.windows,summary.navigations,summary.externalRequests],[2,4,0]);
  assert.deepEqual(failures,[]);
  summary.saveRecord={narrow:true,cancelled:true,reused:true,retainedFile:true,selectedAfterReload:false,referenceVersion:1};
}catch(error){
  console.error('验收中止',JSON.stringify(summary),JSON.stringify(failures));
  console.error(error.stack?.replace(/(?:open|token|proof)=[^\s"]+|[a-f0-9]{64}/gi,'redacted'));
  process.exitCode=1;
}finally{
  unsubscribe('ineln.review.started',observe);
  await browser?.close();
  await api?.close();
  await waitForExit();
  const blocked=(await readdir(temp)).includes('blocked');
  assert.equal(await realpath(root),root);
  assert.equal(path.dirname(root),base);
  assert.match(path.basename(root),/^ineln-continuity-[a-z0-9]+$/i);
  assert.ok((await lstat(root)).isDirectory());
  await rm(root,{recursive:true,maxRetries:4});
  assert.equal(blocked,false,'审阅进程尝试访问外部网络。');
}
if(!process.exitCode)console.log('验收完成',JSON.stringify(summary));
