// Windows browser acceptance test, independent of the user's workbench.
// Use a locally installed Playwright via NODE_PATH, and Edge. Only the
// disposable loopback test server may receive browser requests. No saved
// credentials, AI providers, InELN clients or profile directories are used.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp, readFile, readdir, rm, mkdir, writeFile, realpath, lstat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {prepareWorkBuddy} from './prepare-workbuddy.mjs';
import {openLibrary, digest} from '../src/library-store.mjs';
import {importGroup} from '../src/inbox.mjs';
import {scanInbox} from '../src/inbox.mjs';
import {startGuiServer} from '../src/local-gui-server.mjs';
import {DEFAULT_ALLOWED_AI_BASE_URLS} from '../src/local-ai-assistant.mjs';

const {chromium}=createRequire(import.meta.url)('playwright');
const args=process.argv.slice(2), privateCase=args[0]==='--case';
if(args.length && (!privateCase || args.length!==2)) throw Error('参数为 --case <含一份 Word 和两张照片的文件夹>。');
const src=privateCase?path.resolve(args[1]):fileURLToPath(new URL('../examples',import.meta.url));
const screenDir=privateCase?null:process.env.INELN_TEST_CAPTURES==='1'
  ?await mkdtemp(path.join(await realpath(tmpdir()),'ineln-library-captures-')):process.env.INELN_TEST_CAPTURES;
if(screenDir)await mkdir(screenDir,{recursive:true});
const names=(privateCase?(await readdir(src)).filter(n=>/\.(docx|png|jpe?g|webp)$/i.test(n)).sort():
  ['synthetic-record.docx','synthetic-handwriting.png','synthetic-photo.png']);
assert.equal(names.length,3);
assert.equal(names.filter(n=>/\.docx$/i.test(n)).length,1);
const files=await Promise.all(names.map(async name=>{
  const file=path.join(src,name);
  assert.ok((await lstat(file)).isFile());
  return {name,data:await readFile(file)};
}));
const temp=await realpath(tmpdir()),root=await mkdtemp(path.join(temp,'ineln-ui-'));
const summary={reference:false,photos:0,attachments:0,ocr:false,questions:false,chat:false,versions:0,aiMocks:0,externalRequests:0};
let browser,server,page,reference,profile;
const failures=[];
const forbidden=()=>{summary.externalRequests++;throw Error('Unexpected network operation');};
const aiFactory=()=>({
  async structureDetailed(bundle) {
    if(privateCase)return forbidden();
    summary.aiMocks++;
    return {bundle,warnings:[],appliedCount:1};
  },
  async chatRevise(bundle) {
    if(privateCase)return forbidden();
    summary.aiMocks++;
    return {bundle,reply:'已保留示例数值。',appliedCount:0,warnings:[]};
  },
  async reviewImage({pages}) {
    if(privateCase)return forbidden();
    summary.aiMocks++;
    assert.equal(pages.length,2);
    return {text:'标题：虚构纸条读数\n操作：用直尺读数。\n结果\nA 12.40 mm\nB 15.60',
      questions:[{quote:'B 15.60',question:'单位是什么？'}]};
  }
});
const id=name=>page.locator('#'+name);
const click=async name=>id(name).click();
const wait=async name=>id(name).waitFor({state:'visible'});
async function checkpoint(label) {
  assert.equal(failures.length,0,'浏览器错误 '+JSON.stringify(failures));
  if(screenDir)await page.screenshot({path:path.join(screenDir,label+'.png'),fullPage:!await page.locator('dialog[open]').count(),animations:'disabled'});
  console.log('通过',label);
}
async function closeApp() {
  if(!server)return;
  await profile?.close();
  await server.close();
  server=null;
}
async function launch() {
  await closeApp();
  server=await startGuiServer({libraryRoot:root,workRoot:root,localAppData:null,scanOptions:{quietMs:0,minAgeMs:0},
    store:{has:async()=>false,load:forbidden},aiKeyStore:{has:async()=>true,temporary:true,
      load:async()=>({apiKey:'test-only-dummy-value',model:'deepseek-v4-flash',baseUrl:DEFAULT_ALLOWED_AI_BASE_URLS[0]})},
    publish:forbidden,sessionFactory:forbidden,targets:forbidden,aiFactory});
  profile=await browser.newContext({viewport:{width:1360,height:890},locale:'zh-CN',serviceWorkers:'block'});
  await profile.route('**/*',route=>{
    const u=new URL(route.request().url());
    if(u.origin===new URL(server.url).origin || u.protocol==='data:' || u.protocol==='blob:')return route.continue();
    summary.externalRequests++;
    return route.abort();
  });
  page=await profile.newPage();
  page.setDefaultTimeout(11000);
  page.on('pageerror',e=>failures.push(privateCase?e.name:e.message));
  page.on('response',res=>{if(res.status()>=400) failures.push(new URL(res.url()).pathname+' '+res.status());});
  page.on('dialog',d=>d.dismiss());
  await page.goto(server.url);
  await wait('openLibrary');
  if(!privateCase) {
    await click('openSettings');
    await page.locator('#networkSettings > summary').click();
    await click('useCustomApi');
    if(await id('settings').isVisible())await click('closeSettings');
  }
}
async function openRow(text) {
  await click('openLibrary');
  const hit=page.locator('#libraryList .lib-row').filter({hasText:text});
  await (text==='核对基准'?hit.filter({hasText:'复核参照'}):hit).first().locator('button.lib-main').click();
  await id('libraryPanel').waitFor({state:'hidden'});
}
async function stable() {
  await page.waitForFunction(()=>!document.getElementById('localSaveState').textContent.includes('待保存') &&
    !document.querySelector('[aria-busy=true]'));
}
async function verifyIsolation() {
  const duplicate=await profile.newPage();
  try {
    await duplicate.goto(server.url);
    await duplicate.locator('#otherWindow').waitFor({timeout:5000});
    assert.ok(await duplicate.locator('#openLibrary').isHidden());
  } finally {await duplicate.close();}
  await click('textTab');
  await id('rawNotes').fill('还没导入的纸卡');
  await click('openLibrary');
  await page.locator('.lib-row').filter({hasText:'纸卡.md'}).locator('button.lib-main').click();
  await stable();
  assert.ok(await id('libraryPanel').isVisible(),'拒绝放弃文字时应留在当前页');
  await click('closeLibrary');
  assert.equal(await id('rawNotes').inputValue(),'还没导入的纸卡');
  await id('rawNotes').fill('');
  await openRow('纸卡.md');
  await click('saveSnapshot');
  await stable();
  assert.match(await id('localSaveState').textContent(),/v1\b/);
  assert.equal(summary.aiMocks,0);
  summary.duplicateGuard=true;
  console.log('通过 重复标签页、未导入文字和无变更保存');
}
async function verifyEditsAndBackup() {
  const calls=summary.aiMocks;
  // Start editing a block while the title's delayed save is pending.
  await id('title').fill('修订中的纸卡');
  await click('openEditor');
  const edit=page.locator('#blockList button[aria-label$=" 编辑"]').first();
  await edit.locator('xpath=ancestor::details').locator('summary').click();
  await edit.click();
  await wait('blockText');
  await stable();
  await id('blockText').fill('纸卡平整，已核对。');
  await page.locator('#blockForm .primary').click();
  await id('blockEditor').waitFor({state:'hidden'});
  await click('closeEditor');
  await stable();
  assert.equal(await id('title').inputValue(),'修订中的纸卡');
  assert.ok((await id('recordBody').textContent()).includes('纸卡平整，已核对。'));
  const lib=openLibrary(root);
  let fileId;
  try {
    const entry=lib.list().find(r=>r.title==='修订中的纸卡');
    fileId=entry.id;
  } finally {lib.close();}
  await click('openChat');
  await id('chatInput').fill('核对图表标题。');
  await stable();
  assert.equal(await id('chatInput').inputValue(),'核对图表标题。');
  await click('closeChat');
  await click('openLibrary');
  await page.locator('.backup-box summary').click();
  await click('backupNow');
  await stable();
  const result=await id('backupState').textContent();
  assert.match(result,/已校验/);
  const name=result.match(/\d{4}-\d{2}-\d{2}-\d{6}-[0-9a-f]{8}/)?.[0];
  assert.ok(name);
  const copy=path.join(root,'本机数据','备份',name);
  const restored=openLibrary(copy);
  try {
    const {entry,state}=restored.load(fileId);
    assert.equal(state.chatDraft,'核对图表标题。');
    // The new head was continued from v1. Only the later original branch
    // had the attachment, which must still be recoverable byte-for-byte.
    assert.equal(state.attachments.length,0);
    const lastBeforeRestore=restored.load(fileId,summary.versions).state;
    assert.equal(lastBeforeRestore.attachments.length,1);
    assert.equal(restored.bytes(lastBeforeRestore.attachments[0].hash).toString(),'synthetic');
    assert.ok(entry.head>=summary.versions+4);
    assert.equal(restored.record(reference).protected,1);
    summary.backupRecords=restored.stats().total;
  } finally {restored.close();}
  assert.equal(summary.aiMocks,calls);
  await checkpoint('12-backup-restore');
}
async function inspectReference() {
  await openRow('核对基准');
  await wait('makeCopy');
  assert.equal(await id('title').isEditable(),false);
  assert.ok(await id('toUpload').isDisabled());
  assert.ok(await page.locator('[data-step="3"]').isDisabled());
  await click('sourceEvidenceLabel');
  await page.waitForFunction(()=>{const images=[...document.querySelectorAll('#sourceEvidenceImages img')];
    return images.length===2 && images.every(img=>img.complete && img.naturalWidth>0);});
  summary.photos=await page.locator('#sourceEvidenceImages img').count();
  await click('sourceEvidenceLabel');
  summary.reference=true;
  await checkpoint('03-reference');
}
async function verifyImages() {
  await click('photoCopy');
  await wait('photoAi');
  await page.waitForFunction(()=>document.getElementById('photoIndex').textContent.includes('/ 2'));
  await checkpoint('04-images');
  if(privateCase) {
    page.setDefaultTimeout(150000);
    await click('photoOffline');
    await wait('photoText');
    await stable();
    const lib=openLibrary(root);
    try {
      const row=lib.list().find(r=>r.stage==='review');
      const {state:{pictures}}=lib.load(row.id);
      assert.equal(pictures.method,'windows');
      assert.equal(pictures.pages.length,2);
      for(const data of pictures.pages) {
        const bytes=Buffer.from(data.split(',')[1],'base64');
        assert.equal(bytes.includes(Buffer.from('Exif\0\0')),false);
      }
      summary.ocr=true;
      summary.ocrHasText=Boolean(pictures.text.trim());
      summary.reviewVersion=row.head;
    } finally {lib.close();}
    await launch();
    await openRow('照片核对稿');
    await wait('photoText');
    assert.equal(await id('photoText').inputValue().then(t=>Boolean(t.trim())),summary.ocrHasText);
    await checkpoint('05-ocr-restart');
    // Compare a local working copy against the read-only reference without
    // retaining any identifying text in the log, a screenshot or a request.
    await openRow('核对基准');
    await wait('makeCopy');
    await click('makeCopy');
    await id('makeCopy').waitFor({state:'hidden'});
    await stable();
    await click('versionHistory');await wait('compareReference');
    await click('compareReference');await wait('changePreview');
    assert.ok((await id('changePreview').textContent()).includes('未发现内容变化'));
    await click('closeVersions');
    await id('title').fill('仅用于离线验证对比的临时标题');
    await stable();
    await click('versionHistory');await wait('compareReference');
    await click('compareReference');await wait('changePreview');
    assert.ok((await id('changePreview').textContent()).includes('仅用于离线验证对比的临时标题'));
    summary.compareReference=true;
    await checkpoint('08-private-reference');
    return;
  }
  await click('photoAi');
  await wait('photoText');
  const prompt='#photoQuestions input';
  await page.locator(prompt).first().fill('mm');
  await stable();
  await checkpoint('05-review');
  await launch();
  await openRow('照片核对稿');
  await page.locator(prompt).first().waitFor();
  assert.equal(await page.locator(prompt).first().inputValue(),'mm');
  summary.questions=true;
  for(const field of await page.locator(prompt).all()) if(!await field.inputValue())await field.fill('mm');
  await click('photoApply');
  await wait('photoVerified');
  await id('photoVerified').check();
  await click('photoApply');
  await wait('toUpload');
  await stable();
  await checkpoint('06-review-restart');
}
async function verifyChat() {
  await openRow('核对基准');
  await wait('makeCopy');
  await click('makeCopy');
  await id('makeCopy').waitFor({state:'hidden'});
  await id('title').fill('纸条与直尺 · 修订');
  await stable();
  assert.equal(await id('undo').isEnabled(),true);
  await click('toUpload');
  await id('extras').setInputFiles({name:'直尺.txt',mimeType:'text/plain',buffer:Buffer.from('synthetic')});
  await page.locator('#files li').waitFor();
  await stable();
  await page.locator('[data-step="2"]').click();
  await click('openChat');
  await id('chatInput').fill('保留示例数值。');
  await click('sendChat');
  await page.locator('#conversation .bubble').last().waitFor();
  await stable();
  await id('chatInput').fill('还没有发送的补充');
  await stable();
  const count=summary.aiMocks;
  await launch();
  await openRow('工作副本');
  await wait('chatInput');
  assert.equal(await id('chatInput').inputValue(),'还没有发送的补充');
  assert.equal(await page.locator('#conversation .bubble').count(),2);
  assert.equal(await id('title').inputValue(),'纸条与直尺 · 修订');
  assert.equal(summary.aiMocks,count);
  summary.chat=true;
  await checkpoint('07-chat-restart');
  await click('closeChat');
  await click('toUpload');
  const attachment=page.locator('#files input');
  assert.equal(await attachment.isChecked(),false);
  summary.attachments=await attachment.count();
  assert.equal(await id('expNum').inputValue(),'');
  await page.locator('[data-step="2"]').click();
  await click('versionHistory');
  await page.locator('.version-row').first().waitFor();
  summary.versions=await page.locator('.version-row').count();
  assert.ok(summary.versions>=5);
  await click('compareReference');
  await wait('changePreview');
  const ref=await id('changePreview').textContent();
  assert.ok(ref.includes('参照 v1') && ref.includes('纸条与直尺 · 修订'));
  assert.doesNotMatch(ref,/还没有发送的补充|保留示例数值/);
  await stable();
  await checkpoint('08-reference');
  const oldest=page.locator('.version-row').last();
  await oldest.getByText('对比最新').click();
  await stable();
  assert.ok(!(await id('changePreview').textContent()).includes('参照 v1'));
  assert.ok((await id('changePreview').textContent()).includes('纸条与直尺 · 修订'));
  assert.equal(summary.aiMocks,count);
  await checkpoint('08-history');
  await oldest.getByText('打开').click();
  await id('versionsPanel').waitFor({state:'hidden'});
  assert.notEqual(await id('title').inputValue(),'纸条与直尺 · 修订');
  await id('title').fill('从旧版本继续');
  await stable();
  await click('versionHistory');
  await page.locator('.version-row').first().waitFor();
  assert.equal(await page.locator('.version-row').count(),summary.versions+1);
  await click('closeVersions');
  await checkpoint('09-restore-edit');
}
async function inspectPlugin() {
  // Exercise the generated module with an isolated throwaway binding. Feed
  // pixel outputs back to the test only, never a chat or network provider.
  const workspace=path.join(root,'local-case');
  await mkdir(workspace);
  const db=openLibrary(workspace);
  const photos=files.filter(f=>!/\.docx$/i.test(f.name));
  let api;
  const originalFetch=globalThis.fetch;
  try {
    const original=importGroup(db,files,{origin:'reference',label:'复核基准',protect:true}).entry;
    const group=path.join(db.paths.inbox,'两页照片');
    await mkdir(group);
    for(const [i,f] of photos.entries())
      await writeFile(path.join(group,String(i+1)+path.extname(f.name)),f.data,{flag:'wx'});
    const {directory}=prepareWorkBuddy({workspace,output:path.join(root,'package')});
    globalThis.fetch=forbidden;
    const load=file=>import(pathToFileURL(path.join(directory,'scripts',file)));
    const {boundWorkspace}=await load('binding.mjs');
    assert.equal(boundWorkspace(),workspace);
    const {createWorkBuddy}=await load('src/workbuddy-mcp.mjs');
    const instance=()=>createWorkBuddy({workspace:boundWorkspace(),startPage:forbidden,scanOptions:{quietMs:0,minAgeMs:0}});
    api=instance();
    const {data:collection}=await api.call('eln_collect');
    assert.equal(collection.items.length,1);
    const {id,v}=collection.items[0];
    let bytes=0, details=0;
    for(let i=0;i<photos.length;i++){
      const result=await api.call('eln_prepare',{id,v,page:i+1});
      assert.equal(result.data.totalPages,2);
      assert.equal(result.images.length,1);
      const pixel=Buffer.from(result.images[0].data,'base64');
      assert.ok(pixel.length>100&&!pixel.includes(Buffer.from('Exif\0\0')));
      bytes+=pixel.length;
      const detail={x:500,y:500};
      const closeup=await api.call('eln_prepare',{id,v,page:i+1,detail});
      assert.deepEqual(closeup.data.detail,{...detail,available:true});
      assert.equal(closeup.images?.[0]?.mimeType,'image/png');
      const crop=Buffer.from(closeup.images[0].data,'base64');
      assert.ok(crop.length>100 && crop.subarray(0,8).toString('hex')==='89504e470d0a1a0a');
      assert.ok(!crop.includes(Buffer.from('eXIf'))&&!crop.includes(Buffer.from('Exif\0\0')));
      const [width,height]=[crop.readUInt32BE(16),crop.readUInt32BE(20)];
      assert.ok(width>0 && width<=1536 && height>0 && height<=1024);
      details++;
    }
    const {data:prepared}=await api.call('eln_transcribe',{id,v,windowsOcr:true});
    assert.ok(prepared.done&&prepared.stage==='review'&&prepared.method==='windows');
    const {data:report}=await api.call('eln_digest');
    assert.deepEqual([report.notify,report.prepared,report.pending,report.photos,report.errors],[true,1,1,1,0]);
    await api.close();
    api=instance();
    const {data:queue}=await api.call('eln_queue');
    assert.equal(queue.items[0]?.id,id);
    assert.equal(queue.pending,1);
    const {data:again}=await api.call('eln_collect');
    assert.ok(!again.items.length&&!again.summary.notify);
    const {entry,state}=db.load(id);
    assert.deepEqual([entry.head,entry.stage,entry.delivery,state.pictures.pages.length],[2,'review',null,2]);
    for(const [i,f] of photos.entries())assert.equal(digest(db.bytes(state.photos[i].hash)),digest(f.data));
    const ref=db.load(original.id);
    assert.ok(ref.entry.protected&&ref.entry.head===1&&!ref.entry.delivery);
    assert.equal(ref.state.bundle.media.length,summary.embeddedImages);
    assert.equal(db.stats().total,2);
    summary.plugin={images:photos.length,details,pixelBytes:bytes,resumed:true,duplicate:false,protected:true};
  } finally {
    globalThis.fetch=originalFetch;
    await api?.close();
    db.close();
  }
}
try {
  const lib=openLibrary(root);
  try {
    const {entry}=importGroup(lib,files,{label:'核对基准',origin:'reference',protect:true});
    reference=entry.id;
    const {state}=lib.load(reference);
    assert.equal(state.photos.length,2);
    assert.ok(state.source);
    summary.embeddedImages=state.bundle.media.length;
    if(!privateCase)await writeFile(path.join(lib.paths.inbox,'纸卡.md'),'标题：虚构纸卡\n操作：展开纸卡。\n结果\n纸面平整。');
    if(!privateCase)await scanInbox(lib,{quietMs:0,minAgeMs:0});
  } finally {lib.close();}
  browser=await chromium.launch({channel:'msedge',headless:true,args:['--disable-background-networking','--no-first-run']});
  await launch();
  assert.equal(await id('networkMode').count(),0);
  await checkpoint('01-home');
  await click('openLibrary');
  await page.locator('#libraryList .lib-row').first().waitFor();
  assert.equal(await page.locator('#libraryList .lib-row').count(),privateCase?1:2);
  await checkpoint('02-library');
  if(!privateCase) {
    await page.setViewportSize({width:410,height:850});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await checkpoint('02-narrow');
    await page.setViewportSize({width:1360,height:890});
  }
  await click('closeLibrary');
  if(!privateCase)await verifyIsolation();
  await inspectReference();
  await verifyImages();
  if(!privateCase){await verifyChat();await verifyEditsAndBackup();}
  await closeApp();
  const verify=openLibrary(root);
  try {
    const {entry,state}=verify.load(reference);
    assert.deepEqual([entry.head,entry.protected,entry.delivery],[1,1,null]);
    for(const ref of [state.source,...state.photos])assert.equal(digest(verify.bytes(ref.hash)),digest(files.find(f=>f.name===ref.name).data));
  } finally {verify.close();}
  if(privateCase)await inspectPlugin();
  for(const file of files)assert.equal(digest(await readFile(path.join(src,file.name))),digest(file.data));
  assert.equal(summary.externalRequests,0);
  assert.deepEqual(failures,[]);
  console.log('验收完成',JSON.stringify(summary));
} catch(error) {
  if(!privateCase && screenDir && page && !page.isClosed())await page.screenshot({path:path.join(screenDir,'failed.png')}).catch(()=>{});
  console.error('验收中止',error.name,JSON.stringify(failures));
  if(privateCase)console.error('位置',error.stack?.match(/[a-z-]+\.mjs:\d+:\d+/gi)?.slice(0,4));
  if(!privateCase)console.error(error.stack?.replace(/token=[^\s"]+/g,'token=hidden'));
  process.exitCode=1;
} finally {
  await closeApp();
  await browser?.close();
  const dir=await realpath(root);
  if(path.dirname(dir)===temp && /^ineln-ui-[a-z0-9]+$/i.test(path.basename(dir)) && (await lstat(root)).isDirectory())
    await rm(dir,{recursive:true,force:true});
}
