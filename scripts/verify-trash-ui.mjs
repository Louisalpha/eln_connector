// The real sidebar and a disposable SQLite library. No desktop profile,
// credential store, remote connection, directory picker or publisher.
import assert from 'node:assert/strict';
import {mkdtemp,readFile,realpath,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {Socket} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {importGroup} from '../src/inbox.mjs';
import {openLibrary} from '../src/library-store.mjs';
import {startGuiServer} from '../src/local-gui-server.mjs';

if(process.platform!=='win32'||process.argv.length!==2)throw Error('仅使用 Windows 内置合成样本。');
const {chromium}=createRequire(import.meta.url)('playwright');
const base=await realpath(tmpdir());
const captures=process.env.INELN_TEST_CAPTURES==='1'?await mkdtemp(path.join(base,'ineln-trash-captures-')):undefined;
const root=await mkdtemp(path.join(base,'ineln-trash-edge-'));
const summary={captures,widths:[],externalRequests:0,remoteActions:0,blockedClicks:0,previews:0,
  moves:0,restores:0,conflicts:0,lostRequests:0,lostResponses:0};
const errors=[],writes=[];
const reject=action=>()=>{summary.remoteActions++;errors.push(action);throw Error('禁止调用 '+action);};
let library,browser,app,profile,page,drop;
const copyName='蓝色纸卡 · 工作副本';
const item=id=>page.locator('#'+id);
const row=id=>item('libraryList').locator('.lib-row[data-record-id="'+id+'"]');
const remove=id=>row(id).locator('.lib-name button.lib-delete');
const restore=id=>row(id).locator('button.lib-restore');
const record=id=>library.list().find(r=>r.id===id);
const recycled=id=>library.trashList().find(r=>r.id===id);

async function seed(){
  const paper=title=>({name:title+'.md',data:Buffer.from('# '+title+'\n## 实验操作\n对折纸卡。\n## 结果与讨论\n出现一道折痕。')});
  const ref=importGroup(library,[paper('蓝色纸卡')],{label:'纸卡复核参照',protect:true,origin:'reference'}).entry.id;
  function copy(title,withFile=false){
    const state=library.load(ref).state;
    state.reference={id:ref,v:1};
    state.bundle.metadata.title=title;
    if(withFile){
      const bytes=Buffer.from('仅用于本机恢复验收');
      state.attachments=[{name:'纸卡颜色.txt',hash:library.putBytes(bytes),size:bytes.length}];
    }
    return library.save({state,label:copyName,reason:'复制纸卡供核对',origin:'copy',stage:'preview'}).entry.id;
  }
  const a=copy('纸卡甲 · 左角折起'),b=copy('纸卡乙 · 右角折起',true);
  library.append.add(b,'待补文件.txt',Buffer.from('未发送的合成文件'));
  const png=await readFile(new URL('../examples/synthetic-photo.png',import.meta.url));
  const photo=importGroup(library,[{name:'折纸照片.png',data:png}]).entry.id;
  const review=library.load(photo).state;
  review.pictures={pages:['data:image/png;base64,'+png.toString('base64')],text:'蓝色纸卡',original:'蓝色纸卡',
    questions:[],history:[],draft:{text:'保留照片原图',answers:[]}};
  library.save({id:photo,base:1,state:review,stage:'review',reason:'核对纸卡照片'});
  // Only an edited inbox document is eligible for a real batch checkbox.
  const inbox=importGroup(library,[paper('可批选纸卡')]).entry.id;
  const edited=library.load(inbox).state;
  edited.bundle.metadata.title='纸卡投递 · 已整理';
  library.save({id:inbox,base:1,state:edited,stage:'preview',reason:'本机整理'});
  assert.equal(library.list().length,5);
  return {a,b,ref,photo,inbox};
}

async function launch(id,width){
  app=await startGuiServer({libraryRoot:root,workRoot:root,workbuddy:true,localAppData:null,onPresence(){},
    store:{has:()=>false,load:async()=>null,save:reject('credentials'),clear:reject('credentials')},
    connection:{fetchImpl:reject('ELN')},targets:reject('targets'),sessionFactory:reject('login'),
    aiFactory:reject('AI'),publish:reject('publish'),launchFolder:reject('folder')});
  const entry=app.issueEntry({id,context:{}});
  const {origin,hostname}=new URL(entry);
  assert.equal(hostname,'127.0.0.1');
  profile=await browser.newContext({locale:'zh-CN',viewport:{width,height:820},
    serviceWorkers:'block',acceptDownloads:false});
  await profile.routeWebSocket('**/*',socket=>{summary.externalRequests++;return socket.close();});
  await profile.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url()),pathname=url.pathname;
    if(url.origin!==origin){summary.externalRequests++;return route.abort();}
    if(request.method()==='GET')return route.continue();
    if(request.method()!=='POST'||!/^\/api\/(?:credentials\/status|ai-key\/status|library\/(?:list|events|open|leave|resume|disarm|copy|work-copy|trash-preview|trash|untrash))$/.test(pathname)){
      errors.push('禁止请求 '+pathname);return route.abort();
    }
    if(pathname==='/api/library/trash-preview')summary.previews++;
    if(pathname==='/api/library/trash'||pathname==='/api/library/untrash'){
      const {id,v,confirmed,token,life}=request.postDataJSON();
      const moving=pathname.endsWith('/trash');
      if(confirmed!==true||!(moving?token:life)){errors.push('缺少明示确认或有效凭据');return route.abort();}
      writes.push({id,v,moving});
      if(drop&&moving){
        const phase=drop;
        drop=undefined;
        if(phase==='request'){
          summary.lostRequests++;
          return route.abort('internetdisconnected');
        }
        const response=await route.fetch({maxRedirects:0});
        if(response.status()!==200)errors.push('模拟丢回执前移入失败');
        await response.dispose();
        summary.lostResponses++;
        return route.abort();
      }
    }
    return route.continue();
  });
  page=await profile.newPage();
  page.setDefaultTimeout(8500);
  page.on('pageerror',error=>errors.push(error.message.slice(0,100)));
  await page.goto(entry,{waitUntil:'domcontentloaded'});
  await item('openLibrary').waitFor();
  await current(id);
}
async function shutdown(){
  await profile?.close();
  profile=page=undefined;
  await app?.close();
  app=undefined;
}
async function current(id){
  await item('step2').waitFor();
  await page.waitForFunction(title=>document.getElementById('title').value===title,record(id).title);
}
async function idle(){
  await page.waitForFunction(()=>!document.querySelector('[aria-busy="true"]')&&!document.querySelector('#libraryPanel[inert]'));
}
async function fit(){
  const overflow=await page.evaluate(()=>{
    const visible='dialog[open], #libraryList, #libraryList .lib-row, #libraryNotice, #actionPrompt';
    return [document.documentElement,...document.querySelectorAll(visible)].filter(el=>{
      if(!el.getClientRects().length)return false;
      const {left,right}=el.getBoundingClientRect();
      return el.scrollWidth>el.clientWidth+1||left< -1||right>innerWidth+1;
    }).map(el=>el.id||el.className||el.tagName);
  });
  assert.deepEqual(overflow,[],'侧栏横向溢出 '+overflow.join('、'));
}
async function capture(name){
  await fit();
  if(captures)await page.screenshot({path:path.join(captures,name+'.png'),animations:'disabled'});
}
async function openList(){
  if(!await item('libraryPanel').isVisible())await item('openLibrary').click();
  await item('libraryPanel').waitFor();
  await idle();
  await filter('all');
}
async function filter(value,query=''){
  await item('librarySearch').fill(query);
  await item('libraryFilter').selectOption(value);
  await idle();
}
async function exactRows(ids){
  const actual=await item('libraryList').locator('.lib-row').evaluateAll(rows=>rows.map(el=>el.dataset.recordId));
  assert.deepEqual(actual.sort(),[...ids].sort());
}
async function scriptedClick(button){
  const before=writes.length,previews=summary.previews;
  await button.evaluate(el=>el.click());
  await delay(100);
  assert.equal(writes.length,before);
  assert.equal(summary.previews,previews);
  summary.blockedClicks++;
}
async function prompt(id){
  const {title,label,head}=record(id);
  const before=summary.previews;
  assert.equal((await remove(id).innerText()).trim(),'删除');
  await remove(id).click();
  await item('confirmAction').waitFor();
  assert.equal(summary.previews,before+1);
  assert.equal((await item('acceptAction').innerText()).trim(),'移入回收站');
  const message=await item('actionPrompt').innerText();
  assert.ok(message.includes('共 '+head+' 个版本'));
  if(title)assert.equal((await row(id).locator('.lib-name strong').textContent()).trim(),title);
  for(const field of [label,title,'v'+head,id.slice(-8)].filter(Boolean))
    assert.ok(message.includes(field),'确认框无法辨认所选稿件 '+field);
  if(record(id).hasAttachments)assert.ok(message.includes('1 个附件')&&message.includes('1 项待确认'));
  if(record(id).stage==='review')assert.ok(message.includes('1 张图片'));
  assert.equal(await page.evaluate(()=>document.activeElement?.id),'cancelAction');
  await page.locator('#acceptAction:enabled').waitFor();
  await delay(450);
  return head;
}
async function accept(id,v,{conflict=false,lost}={}){
  const before=writes.length;
  drop=lost;
  const [response]=await Promise.all([
    lost?null:page.waitForResponse(r=>new URL(r.url()).pathname==='/api/library/trash'),item('acceptAction').click(),
  ]);
  await item('confirmAction').waitFor({state:'hidden'});
  if(response)assert.equal(response.status(),conflict?409:200);
  await idle();
  await item('libraryNoticeText').waitFor();
  assert.ok((await item('libraryNoticeText').innerText()).trim());
  assert.deepEqual(writes.slice(before),[{id,v,moving:true}]);
  assert.ok(await item('libraryPanel').isVisible());
  if(lost){
    // Both network failures are indistinguishable to the client. A read
    // must find the real final state without replaying the POST.
    const where=lost==='request'?'记录库':'回收站';
    await item('libraryNoticeText').filter({hasText:id.slice(-8)}).filter({hasText:where}).waitFor();
    if(lost==='request'){
      assert.equal(record(id)?.head,v);
      assert.ok(!recycled(id)&&await row(id).isVisible());
      return;
    }
  }
  if(conflict){
    assert.equal(await item('libraryNotice').getAttribute('data-error'),'true');
    assert.ok(record(id)&&!recycled(id));
    summary.conflicts++;
    return;
  }
  // The refreshed list arrives asynchronously after the modal closes.
  await row(id).waitFor({state:'detached'});
  assert.ok(!record(id)&&recycled(id)?.head===v);
  if(!lost)await item('undoTrash').waitFor();
  summary.moves++;
}
async function undo(id,button){
  const before=writes.length,{head:v,life}=recycled(id);
  const [response]=await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname==='/api/library/untrash'),button.click()]);
  assert.equal(response.status(),200);
  await idle();
  assert.deepEqual(writes.slice(before),[{id,v,moving:false}]);
  assert.ok(record(id)?.head===v&&!recycled(id));
  assert.ok(record(id).life&&record(id).life!==life);
  summary.restores++;
}
async function onlyTrash(id){
  for(const value of ['all','todo','images','saved','shelved','uncertain']){
    await filter(value);
    assert.equal(await row(id).count(),0,'回收项误入 '+value);
  }
  await filter('trash');
  await exactRows(library.trashList().map(r=>r.id));
  assert.ok(!await item('batchPanel').isVisible());
  assert.equal((await restore(id).innerText()).trim(),'恢复');
  assert.equal(await row(id).locator('.lib-delete,.lib-main,input[type=checkbox]:enabled').count(),0);
}
async function openRecord(id){
  await filter('all');
  await row(id).locator('.lib-main').click();
  await item('libraryPanel').waitFor({state:'hidden'});
  await current(id);
  await idle();
}
async function copyButtons(choices,explicit){
  await item('chooseCopy').waitFor();
  assert.equal(await item('createAnotherCopy').isVisible(),explicit);
  const buttons=item('copyList').locator('button');
  assert.equal(await buttons.count(),choices.length);
  for(const choice of choices){
    const {head,title}=record(choice);
    const button=buttons.filter({hasText:choice.slice(-8)});
    assert.equal(await button.count(),1);
    const label=await button.innerText();
    assert.ok(label.includes(title)&&label.includes('v'+head));
  }
  return buttons;
}
async function fromReference(ref,id,choices){
  await openRecord(ref);
  const count=library.list().length;
  // Explicit "save a copy" always offers the choice, even with one match.
  await item('makeCopy').click();
  const offered=await copyButtons(choices,true);
  await capture('06-explicit-'+choices.length);
  if(choices.length===1){
    await item('cancelCopy').click();
    await idle();
    await current(ref);
    assert.ok(await item('makeCopy').isVisible());
  }else{
    await offered.filter({hasText:id.slice(-8)}).click();
    await idle();
    await current(id);
    assert.ok(!await item('step3').isVisible());
    await openList();
    await openRecord(ref);
  }
  assert.equal(library.list().length,count);
  // Saving the whole record goes directly to a unique existing draft.
  await item('saveRecord').click();
  if(choices.length>1){
    const buttons=await copyButtons(choices,false);
    await capture('06-copy-picker');
    await buttons.filter({hasText:id.slice(-8)}).click();
  }
  await item('step3').waitFor();
  await current(id);
  assert.ok(!await item('chooseCopy').isVisible());
  assert.equal(library.list().length,count);
  await item('step3').locator('[data-go="2"]').click();
  await idle();
  await openList();
}
async function anotherCopy(ref,choices){
  const before=library.list().map(r=>r.id);
  await openRecord(ref);
  await item('makeCopy').click();
  await copyButtons(choices,true);
  assert.equal((await item('createAnotherCopy').innerText()).trim(),'仍新建一份');
  const [response]=await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).pathname==='/api/library/copy'),item('createAnotherCopy').click(),
  ]);
  assert.equal(response.status(),200);
  const {createAnother,copyIds}=response.request().postDataJSON();
  assert.equal(createAnother,true);
  assert.deepEqual(copyIds.sort(),[...choices].sort());
  await idle();
  const created=library.list().filter(r=>!before.includes(r.id));
  assert.equal(created.length,1);
  const [copy]=created;
  await current(copy.id);
  assert.equal(copy.origin,'copy');
  assert.equal(copy.head,1);
  assert.ok(!copy.delivery&&!copy.protected&&!await item('makeCopy').isVisible());
  assert.deepEqual(library.load(copy.id).state.reference,{id:ref,v:1});
  assert.ok(!await item('step3').isVisible());
  summary.explicitCopy=true;
}

try{
  globalThis.fetch=reject('fetch');
  const connect=Socket.prototype.connect;
  Socket.prototype.connect=function(...args){
    const options=Array.isArray(args[0])?args[0][0]:args[0];
    if(!app?.port||options?.host!=='127.0.0.1'||Number(options.port)!==app.port)return reject('socket')();
    return connect.apply(this,args);
  };
  // Playwright creates a temporary Edge profile here. Set the application's
  // home separately, after channel discovery and before starting the server.
  Object.assign(process.env,{TEMP:root,TMP:root,TMPDIR:root});
  library=openLibrary(root);
  const {a,b,ref,photo,inbox}=await seed();
  const initial=library.load(ref),unchanged=library.load(a).state;
  const pending=library.append.list(b).files;
  browser=await chromium.launch({channel:'msedge',headless:true,args:[
    '--disable-background-networking','--disable-component-update','--disable-sync','--no-first-run',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  Object.assign(process.env,{HOME:root,USERPROFILE:root,APPDATA:root,LOCALAPPDATA:root});
  await launch(a,390);
  await openList();
  await exactRows([a,b,ref,photo,inbox]);
  assert.equal(await remove(ref).count(),0);
  assert.equal(await remove(photo).count(),1);
  await filter('all',copyName);
  await exactRows([a,b]);
  for(const id of [a,b]){
    const detail=await row(id).innerText();
    assert.ok(detail.includes(record(id).title)&&detail.includes(id.slice(-8)));
  }
  await filter('all','#'+b.slice(-8));
  await exactRows([b]);
  await filter('all',copyName);
  await scriptedClick(remove(b));
  assert.ok(!await item('confirmAction').isVisible());
  for(const width of [320,390,1280]){
    await page.setViewportSize({width,height:width===320?720:820});
    await capture('01-list-'+width);
    await prompt(b);
    await capture('02-confirm-'+width);
    await scriptedClick(item('acceptAction'));
    assert.ok(await item('confirmAction').isVisible());
    if(width===1280)await item('confirmAction').evaluate(dialog=>dialog.close('accept'));
    else if(width===390)await page.keyboard.press('Escape');
    else await item('cancelAction').click();
    await item('confirmAction').waitFor({state:'hidden'});
    await idle();
    assert.equal(writes.length,0);
    assert.equal(library.trashList().length,0);
    summary.widths.push(width);
  }

  // A second database connection changes the selected row while the modal
  // is open. Do not send an edition notification that would hide the race.
  await page.setViewportSize({width:390,height:820});
  const v=await prompt(b);
  const other=openLibrary(root);
  try{
    const {state}=other.load(b);
    state.bundle.metadata.title='纸卡乙 · 另一窗口刚更新';
    other.save({id:b,base:v,state,stage:'preview',reason:'另一个窗口本机保存'});
  }finally{other.close();}
  await accept(b,v,{conflict:true});
  assert.ok((await item('libraryNoticeText').innerText()).includes('未删除。此稿已更新至 v'+(v+1)));
  assert.equal(record(b).head,v+1);
  await row(b).filter({hasText:record(b).title}).waitFor();
  await capture('03-stale');
  const updated=library.load(b).state;
  await accept(b,await prompt(b));
  await exactRows([a]);
  await current(a);
  await capture('04-undo');
  await scriptedClick(item('undoTrash'));
  await undo(b,item('undoTrash'));
  await exactRows([a,b]);
  await openRecord(b);
  assert.deepEqual(library.load(b).state,updated);
  await openList();
  await accept(b,await prompt(b));
  await item('reviewHome').waitFor();
  assert.ok(!await item('step2').isVisible());
  await onlyTrash(b);
  await filter('trash','另一窗口');
  await exactRows([b]);
  await capture('05-trash');
  await scriptedClick(restore(b));
  assert.ok(recycled(b));

  // A fresh server and context must read the tombstone from disk.
  await shutdown();
  library.close();
  library=openLibrary(root);
  await launch(a,320);
  await openList();
  // The protected reference has just one live copy. Neither the picker
  // nor the shortcut may reopen the hidden one or create a third one.
  await fromReference(ref,a,[a]);
  assert.ok(recycled(b));
  await onlyTrash(b);
  await capture('06-reopened');
  await undo(b,restore(b));
  assert.equal(await item('libraryFilter').inputValue(),'trash');
  await exactRows([]);
  await fromReference(ref,b,[a,b]);
  summary.copySelection=true;
  assert.deepEqual(library.load(b).state,updated);
  assert.deepEqual(library.append.list(b).files,pending);
  assert.equal(library.history(b).length,2);
  await page.setViewportSize({width:1280,height:820});
  await item('batchPanel').locator('summary').click();
  await row(inbox).locator('input[type=checkbox]').check();
  await item('batchSelection').filter({hasText:'已选 1'}).waitFor();
  await accept(inbox,await prompt(inbox));
  assert.equal((await item('batchSelection').textContent()).trim(),'');
  assert.ok(!await item('confirmBatch').isVisible());
  await onlyTrash(inbox);
  await undo(inbox,restore(inbox));
  await filter('all');
  assert.ok(!await row(inbox).locator('input[type=checkbox]').isChecked());
  await current(b);
  summary.batchCleared=true;

  // A move and restore in a different window changes life even if v did
  // not change. The old preview must fail, and a fresh one must still work.
  await page.setViewportSize({width:390,height:820});
  await filter('images');
  await exactRows([photo]);
  const before=library.load(photo);
  const photoVersion=await prompt(photo);
  const second=openLibrary(root);
  try{
    const {stamp}=second.trashPreview(photo,photoVersion);
    const moved=second.trash(photo,photoVersion,stamp);
    second.untrash(photo,photoVersion,moved.life);
  }finally{second.close();}
  await accept(photo,photoVersion,{conflict:true});
  await accept(photo,await prompt(photo),{lost:'request'});
  await accept(photo,await prompt(photo),{lost:'response'});
  await capture('07-lost-response');
  await item('locateTrash').click();
  assert.equal(await item('libraryFilter').inputValue(),'trash');
  assert.equal(await item('librarySearch').inputValue(),'#'+photo.slice(-8));
  await exactRows([photo]);
  await onlyTrash(photo);
  await undo(photo,restore(photo));
  assert.equal(library.history(photo).length,2);
  assert.deepEqual(library.load(photo).state.photos,before.state.photos);
  assert.deepEqual(library.load(photo).state.pictures.pages,before.state.pictures.pages);
  await current(b);
  await filter('all');
  await exactRows([a,b,ref,photo,inbox]);
  await anotherCopy(ref,[a,b]);
  assert.deepEqual(library.load(ref),initial);
  assert.deepEqual(library.load(a).state,unchanged);
  assert.equal(library.trashList().length,0);
  assert.equal(summary.lostRequests,1);
  assert.equal(summary.lostResponses,1);
  assert.equal(writes.length,summary.moves+summary.conflicts+summary.restores+summary.lostRequests);
  assert.equal(summary.externalRequests,0);
  assert.equal(summary.remoteActions,0);
  assert.deepEqual(errors,[]);
  console.log('回收站验收完成',JSON.stringify(summary));
}catch(error){
  if(page&&captures)await page.screenshot({path:path.join(captures,'failed.png')}).catch(()=>{});
  const safe=text=>text.replace(/(?:open|token|proof)=[^\s"]+|[a-f0-9]{64}/gi,'redacted');
  console.error('回收站验收中止',JSON.stringify(summary),safe(JSON.stringify(errors)));
  console.error(safe(error.stack??error.message));
  process.exitCode=1;
}finally{
  await shutdown();
  await browser?.close();
  library?.close();
  assert.equal(path.dirname(root),base);
  assert.equal(await realpath(root),root);
  assert.match(path.basename(root),/^ineln-trash-edge-[a-z0-9]+$/i);
  await rm(root,{recursive:true,maxRetries:3});
}
