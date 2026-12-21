// Exercise real import, storage, tab recovery and the review UI using only
// synthetic paper cards. No personal settings, host, API or ELN connection.
import assert from 'node:assert/strict';
import {mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {startDesktop} from '../src/desktop.mjs';
import {AiError} from '../src/ai-transport.mjs';
import {openLibrary} from '../src/library-store.mjs';

if(process.argv.length!==2)throw Error('只使用内置的合成材料。');
const {chromium}=createRequire(import.meta.url)('playwright');
const base=await realpath(tmpdir());
const workspace=await mkdtemp(path.join(base,'ineln-desktop-test-'));
const captures=process.env.INELN_TEST_CAPTURES==='1'?await mkdtemp(path.join(base,'ineln-desktop-ui-')):undefined;
const summary={captures,docs:0,models:0,chat:0,images:0,folder:0,external:0,writes:0,reopened:0,resumed:0,widths:[]};
const synthetic='desktop-synthetic-example-only';
const forbidden=()=>{summary.external++;throw Error('测试禁止访问外部服务');};
let provider,entry,app,page,context,browser,db,interrupt=false,rejectFolder=false;
const faults=[];
const element=id=>page.locator('#'+id);
const click=id=>element(id).click();
const visible=id=>element(id).waitFor({state:'visible'});
const hidden=id=>element(id).waitFor({state:'hidden'});
const shot=async name=>{
  await delay(240);
  if(captures)await page.screenshot({path:path.join(captures,name+'.png'),animations:'disabled'});
};
const paper=title=>({name:title+'.md',mimeType:'text/markdown',
  buffer:Buffer.from('# '+title+'\n\n## 摘要\n观察不同纸卡折叠后留下的痕迹。\n\n## 实验操作\n将两张纸卡分别沿中线对折，展开后平放。\n\n## 结果与讨论\n蓝色纸卡有一条清晰的折痕。')});
const input=paper('蓝色纸卡折叠观察');
const services={
  store:{has:async()=>false,load:forbidden,save:forbidden},localAppData:null,
  aiKeyStore:{async load(){return provider;},async save(value){provider=value;},async clear(){provider=undefined;}},
  sessionFactory:forbidden,targets:forbidden,publish:()=>{summary.writes++;return forbidden();},
  launchFolder:forbidden,localReader:forbidden,scanOptions:{quietMs:0,minAgeMs:0},
  aiFactory(options){
    assert.equal(options.apiKey,synthetic);
    assert.equal(options.baseUrl,'https://demo.example.com/v1');
    return {
      async listModels(){summary.models++;return ['synthetic-embedding','paper-vision'];},
      async structureDetailed(bundle,opts){
        assert.equal(options.model,'paper-vision');
        if(rejectFolder)throw new AiError('模拟服务额度不足。','QUOTA');
        if(interrupt){
          interrupt=false;
          opts.onCheckpoint({next:1,totalBatches:2});
          await opts.onProgress({type:'batch_done',batch:1,totalBatches:2,completed:1,total:2,
            bundle:{...bundle,metadata:{...bundle.metadata,title:'纸卡测试二 · 已核第一批'}}});
          throw Error('模拟第一批完成后中断');
        }
        if(opts.resumeFrom){
          assert.equal(opts.resumeFrom.next,1);
          assert.equal(bundle.metadata.title,'纸卡测试二 · 已核第一批');
          summary.resumed++;
          return {bundle:{...bundle,metadata:{...bundle.metadata,title:'纸卡测试二 · 已完成'}},warnings:[],appliedCount:1};
        }
        summary.docs++;return {bundle,warnings:[],appliedCount:1};
      },
      async chatRevise(bundle){
        summary.chat++;return {bundle,reply:'已保留原文。',appliedCount:0,warnings:[]};
      },
      async reviewImage({pages,text}){
        if(pages){assert.equal(pages.length,2);summary.images+=pages.length;}
        return {text:text||'标题：纸条长度记录\n目的：比较两张纸条的长度。\n材料：纸条、直尺\n操作：对齐零刻度，分别读数。\n结果：A 12.40 mm，B 15.60（原图未写单位）。',questions:[]};
      },
    };
  },
};

async function launch(){
  app=await startDesktop({workspace,services,launch:url=>{entry=url;return true;}});
  const {origin,hostname}=new URL(entry);
  assert.equal(hostname,'127.0.0.1');
  context=await browser.newContext({locale:'zh-CN',viewport:{width:1280,height:860},
    serviceWorkers:'block',acceptDownloads:false});
  await context.routeWebSocket('**/*',socket=>{summary.external++;return socket.close();});
  await context.route('**/*',route=>{
    const req=route.request(),url=new URL(req.url());
    if(url.origin!==origin||/^\/api\/(?:publish|auth|mfa|preview-target|library\/deliver|append\/confirm)/.test(url.pathname)){
      faults.push('Unexpected request');summary.external++;return route.abort();
    }
    if(url.pathname==='/api/library/prepare'){
      const body=req.postDataJSON();
      assert.equal(body.currentFolder,true);
      assert.equal(body.ai.useSavedKey,true);
      assert.equal(body.ai.apiKey,undefined);
      summary.folder++;
    }
    return route.continue();
  });
  page=await context.newPage();
  page.setDefaultTimeout(6500);
  page.on('pageerror',error=>faults.push(error.message));
  await page.goto(entry,{waitUntil:'domcontentloaded'});
  await visible('folderTab');
  await page.waitForFunction(()=>document.documentElement.dataset.view==='1');
  assert.equal(page.url(),origin+'/');
  assert.doesNotMatch(await page.locator('body').innerText(),/WorkBuddy|Obsidian|校内优先|仅校内/);
}
async function close(){
  await context?.close();context=undefined;
  await app?.close();app=undefined;
}
async function layout(width,height){
  await page.setViewportSize({width,height});
  await delay(200);
  const extra=await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth);
  assert.ok(extra<=1,'横向溢出 '+width+' / '+extra);
  if(!summary.widths.includes(width))summary.widths.push(width);
}
async function stage(n){
  await page.waitForFunction(n=>document.documentElement.dataset.view===String(n),n);
  const current=page.locator('nav [aria-current=step]');
  assert.equal(await current.getAttribute('data-step'),String(n));
  for(let i=1;i<=3;i++)assert.equal(await element('step'+i).isVisible(),i===n);
}
async function back(){
  await page.locator('nav [data-step="1"]').click();
  await stage(1);
  await page.locator('nav [data-step="1"][aria-busy]').waitFor({state:'hidden'});
}
async function openInput(){
  const [picker]=await Promise.all([page.waitForEvent('filechooser'),click('docx')]);
  await picker.setFiles(input);
  await page.locator('#dropArea[data-picked=true]').waitFor();
}
async function waitIdle(){
  await page.locator('[aria-busy=true]').first().waitFor({state:'hidden'});
  await delay(150);
}
try {
  browser=await chromium.launch({channel:process.platform==='win32'?'msedge':undefined,headless:true});
  await launch();
  await stage(1);await shot('01-import');
  for(const [w,h] of [[360,780],[768,900],[1280,860]])await layout(w,h);
  await click('folderTab');await click('checkNow');await waitIdle();
  assert.ok(!provider);
  assert.equal(await element('settings').isVisible(),false);
  await click('fileTab');
  const extrasToggle=page.locator('#extrasPanel > summary');
  await extrasToggle.click();await click('usePhotoExample');await visible('photoAi');
  assert.equal(summary.images,0);
  await hidden('usePhotoExample');
  await click('photoRemove');await visible('usePhotoExample');
  await extrasToggle.click();
  assert.match(await element('docx').getAttribute('accept'),/\.docx/);
  await openInput();
  await extrasToggle.click();await hidden('usePhotoExample');await extrasToggle.click();
  await click('preview');await visible('skipProvider');
  await shot('02-api');
  await click('skipProvider');
  await stage(2);await waitIdle();
  assert.equal(summary.docs,0);assert.equal(provider,undefined);
  await shot('03-review');
  assert.equal(await element('title').inputValue(),'蓝色纸卡折叠观察');
  assert.ok(await page.locator('nav [data-step="3"]').isDisabled());
  await click('quickSave');await stage(3);
  assert.equal(await element('saveTitle').textContent(),'蓝色纸卡折叠观察');
  assert.equal(await element('publish').textContent(),'登录并读取记录本');
  assert.equal(await element('testAuth').isVisible(),false);
  assert.equal(await element('targetType').inputValue(),'new');
  await shot('04-save');
  await element('extras').setInputFiles({name:'颜色.txt',mimeType:'text/plain',buffer:Buffer.from('蓝色')});
  await page.locator('#files li').first().waitFor();await waitIdle();
  assert.match(await element('files').innerText(),/颜色.txt/);
  await page.locator('#step3 [data-go="2"]').click();await stage(2);
  await element('title').fill('折叠后复查');
  await back();await visible('homeHistory');
  await shot('05-continue');
  await click('homeHistory');await stage(2);
  assert.equal(await element('title').inputValue(),'折叠后复查');
  await page.reload({waitUntil:'domcontentloaded'});await stage(2);
  assert.equal(await element('title').inputValue(),'折叠后复查');summary.reopened++;
  await click('quickSave');await stage(3);
  assert.match(await element('files').innerText(),/颜色.txt/);
  await back();
  await click('textTab');
  await element('rawNotes').fill('# 纸卡测试二\n## 实验操作\n翻转纸卡。\n## 结果与讨论\n背面有一道线。');
  await click('preview');await visible('aiKey');
  await element('aiBase').fill('https://demo.example.com/v1');
  await element('aiKey').fill(synthetic);
  await click('useCustomApi');await stage(2);await waitIdle();
  assert.equal(summary.models,1);assert.equal(summary.docs,1);
  assert.equal(provider.model,'paper-vision');
  assert.equal(await element('aiKey').inputValue(),'');
  await click('openChat');await element('chatInput').fill('保留原文。');await click('sendChat');await waitIdle();
  assert.equal(summary.chat,1);await click('closeChat');
  const originalTitle=await element('title').inputValue();
  interrupt=true;
  await click('apiReorganize');await visible('continueAi');await waitIdle();
  assert.equal(await element('title').inputValue(),'纸卡测试二 · 已核第一批');
  await page.reload({waitUntil:'domcontentloaded'});await stage(2);await visible('continueAi');
  assert.match(await element('continueAi').textContent(),/第 2 批/);
  await click('continueAi');await waitIdle();await hidden('continueAi');
  assert.equal(summary.resumed,1);assert.equal(await element('title').inputValue(),'纸卡测试二 · 已完成');
  await page.reload({waitUntil:'domcontentloaded'});await stage(2);await waitIdle();
  await click('undo');await waitIdle();
  assert.equal(await element('title').inputValue(),originalTitle);
  summary.reopened+=2;
  await back();await close();
  db=openLibrary(workspace);
  assert.equal(db.list().length,2);
  await writeFile(path.join(db.paths.inbox,'第三份.md'),paper('卡片三').buffer);
  await writeFile(path.join(db.paths.inbox,'第四份.md'),paper('卡片四').buffer);
  db.close();db=undefined;
  await launch();summary.reopened++;
  assert.match(await element('serviceButton').textContent(),/demo\.example\.com/);
  rejectFolder=true;
  await click('folderTab');await click('checkNow');await waitIdle();await stage(1);
  assert.equal(summary.folder,1);
  assert.match(await element('message').innerText(),/已暂停.*检查并整理/);
  rejectFolder=false;
  await click('checkNow');await stage(2);await waitIdle();
  assert.equal(summary.folder,3);assert.equal(summary.docs,3);
  await back();await click('folderTab');await click('checkNow');await waitIdle();
  assert.equal(summary.folder,3);
  await click('fileTab');
  const image=await readFile(new URL('../examples/synthetic-photo.png',import.meta.url));
  await element('docx').setInputFiles([1,2].map(i=>({name:'纸条'+i+'.png',buffer:image,mimeType:'image/png'})));
  await visible('photoAi');assert.equal(summary.images,0);
  for(const [w,h] of [[390,844],[820,740],[1280,860]])await layout(w,h);
  assert.ok(await page.locator('#photoReady #extrasPanel').isVisible());
  await click('photoLater');await shot('06-photos');
  await click('photoAi');await visible('photoText');await waitIdle();
  assert.equal(summary.images,2);
  for(const [w,h] of [[390,844],[820,740],[1280,860]])await layout(w,h);
  assert.ok(await page.locator('.import-sheet > #imageActions').isVisible());
  await visible('askAgain');
  assert.equal(await element('photoApply').textContent(),'仅本机预览');
  assert.equal(await element('photoAi').textContent(),'用 AI 整理并预览');
  await shot('07-proof');
  await click('photoApply');await stage(2);await waitIdle();
  for(const [w,h] of [[1024,740],[390,844],[1280,860]])await layout(w,h);
  await back();await click('serviceButton');
  await visible('forgetKey');await click('forgetKey');await waitIdle();
  assert.equal(provider,undefined);
  await click('closeSettings');
  await close();
  db=openLibrary(workspace);
  assert.equal(db.list().length,5);
  assert.equal(summary.writes,0);assert.equal(summary.external,0);
  assert.deepEqual(faults,[]);
  console.log(JSON.stringify(summary));
} catch(error){
  if(page&&!page.isClosed()){
    console.error('Stage',await page.locator('html').getAttribute('data-view'),faults);
    for(const key of ['message','apiNotice','scanResult','photoWarning','chatStatus','libraryAlert']){
      const hint=await element(key).textContent({timeout:350}).catch(()=>'');
      if(hint)console.error(key,hint.replaceAll(synthetic,'***').slice(0,110));
    }
    await shot('failure');
  }
  if(captures)console.error('Captures',captures);
  throw error;
} finally {
  try{await close();}finally{
    await browser?.close();db?.close();
    await rm(workspace,{recursive:true,force:true,maxRetries:5});
  }
}
