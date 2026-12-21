// Real WorkBuddy controls in an isolated Edge profile. All records, account
// sessions and publisher replies are synthetic. Playwright comes from NODE_PATH.
import assert from 'node:assert/strict';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {openLibrary} from '../src/library-store.mjs';
import {startGuiServer} from '../src/local-gui-server.mjs';

if(process.platform!=='win32'||process.argv.length!==2)throw Error('仅使用 Windows 内置合成样本。');
const {chromium}=createRequire(import.meta.url)('playwright');
const base=await realpath(tmpdir()),root=await mkdtemp(path.join(base,'ineln-update-edge-'));
const captures=process.env.INELN_TEST_CAPTURES==='1'?await mkdtemp(path.join(base,'ineln-update-captures-')):undefined;
const library=openLibrary(root),baseUrl='https://synthetic.invalid/';
const stored='paper-a-481',temporary='paper-b-592',password='synthetic-form-only';
const blue={expId:'2947',expNum:'P123456-005',title:'蓝色纸卡原页',status:'草稿'};
const red={expId:'6123',expNum:'P123456-022',title:'红色纸卡原页',status:'草稿'};
const identical={expId:'8534',expNum:'P123456-036',title:'内容一致的纸卡',status:'草稿'};
const draftList=[blue,red,{expId:'702',title:'封存纸卡',status:'已签署'}];
const sessions=new WeakMap(),previews=[],writes=[],failures=[];
const summary={externalRequests:0,expired:0,submitted:0,captures};
let browser,app,view,permission;
const fail=reason=>{failures.push(reason);throw Error('Blocked operation '+reason);};
globalThis.fetch=()=>fail('external fetch');

function sessionFactory({credentials}){
  assert.ok([stored,temporary].includes(credentials.account));
  const session={baseUrl,login:async()=>({authenticated:true}),headerFor:()=>'fiction='+credentials.account,
    ingest(){},ensureLogin(){},assertSafeResult:value=>value,renew:()=>fail('login renewal')};
  sessions.set(session,credentials.account);
  return session;
}

// The only simulated attachment-only call is a read on B's expired session.
async function fetchImpl(url,init){
  const endpoint=new URL(url),route=endpoint.searchParams.get('r');
  if(endpoint.origin!==new URL(baseUrl).origin)fail('unexpected origin');
  const req=new Request(url,init);
  if(req.headers.get('cookie')!=='fiction='+temporary)fail('wrong attachment account');
  if(route==='experiment/get-exp-id-by-exp-num'&&endpoint.searchParams.get('exp_num')===red.expNum)
    return Response.json({status:1,data:red.expId});
  if(route!=='experiment/view-exp'||(await req.formData()).get('id')!==red.expId)fail('unexpected attachment route');
  summary.expired++;
  return new Response(null,{status:401});
}

async function publish(options){
  const account=sessions.get(options.authSession);
  const target=[blue,red,identical].find(d=>options.expId?d.expId===options.expId:d.expNum===options.expNum);
  if(!account||!target||options.createNewPage||options.attachSource||options.attachDocx||options.extraAttachmentPaths.length)
    fail('wrong page, account or attachments');
  const {expId,title}=target;
  const report={expId,tabName:'纸卡记录本'};
  await options.onTargetResolved?.({expId});
  await options.onReviewTarget?.({expId,fingerprint:'a'.repeat(64),title});
  if(options.previewOnly){
    previews.push({account,expId});
    return {...report,previewOnly:true,saved:false,verified:false,
      changed:target===identical?[]:['procedure','results'],imagesToUpload:0,attachmentsToUpload:0};
  }
  // Inspecting a target never provides permission. Only the test's final,
  // trusted click can arm a single update to the expected page and account.
  if(permission?.expId!==expId||permission.account!==account||permission.used)fail('unconfirmed write');
  permission.used=true;
  writes.push({account,expId});
  return {...report,saved:true,verified:true,receiptConfirmed:true,modulesAdded:0,imagesUploaded:0,
    attachmentsUploaded:0,attachmentsSkipped:[],readback:{tables:0,images:0,attachments:0,materialRows:0,editors:{}}};
}

const item=id=>view.locator('#'+id);
async function idle(){
  await view.waitForFunction(()=>!document.querySelector('[aria-busy="true"],#appendDialog[inert]')&&
    !document.getElementById('targetType').disabled);
}
async function click(id){
  await idle();
  await item(id).click();
  await idle();
}
async function capture(name,button){
  if(!captures)return;
  await item(button).evaluate(el=>el.scrollIntoView({block:'end',behavior:'instant'}));
  await view.screenshot({path:path.join(captures,name+'.png'),animations:'disabled'});
}
async function choose(id,file){
  const [dialog]=await Promise.all([view.waitForEvent('filechooser'),item(id).click()]);
  await dialog.setFiles(file);
  await idle();
}
async function openRecord(title){
  await item('homeImport').waitFor();
  await choose('homeImport',{name:title+'.md',mimeType:'text/markdown',
    buffer:Buffer.from('# '+title+'\n## 实验操作\n沿纸卡中线折叠。\n## 结果与讨论\n纸边对齐。')});
  await item('quickSave').waitFor();
  assert.ok(await item('title').isEditable());
  assert.ok((await item('title').inputValue()).includes(title));
  await click('quickSave');
  await item('targetType').waitFor();
  await idle();
}
async function enterAccount(account){
  if(!await item('account').isVisible())await item('accountPanel').locator(':scope > summary').click();
  await item('account').fill(account);
  await item('password').fill(password);
  await idle();
}
async function unreviewed(reason){
  await idle();
  assert.ok(await item('checkTarget').isVisible(),reason+'：未提供核对入口');
  assert.ok(await item('publish').isHidden()||await item('publish').isDisabled(),reason+'：旧确认仍可写入');
  assert.ok(await item('targetPreview').isHidden(),reason+'：仍显示旧核对结果');
}
async function comparison(target,account,action){
  const count=previews.length,prior=writes.length;
  const [response]=await Promise.all([
    view.waitForResponse(r=>new URL(r.url()).pathname==='/api/preview-target'),action(),
  ]);
  assert.equal(response.status(),200);
  const {previewOnly,report,updateReview}=await response.json();
  assert.ok(previewOnly&&!report.saved&&report.expId===target.expId);
  assert.ok(updateReview?.token&&updateReview.expId===target.expId&&updateReview.title===target.title);
  assert.ok(updateReview.account.includes(account.slice(-3)));
  await item('targetPreview').waitFor();
  await idle();
  assert.deepEqual(previews.slice(count),[{expId:target.expId,account}]);
  assert.equal(writes.length,prior);
  const preview=await item('targetPreview').innerText();
  for(const field of [target.title,target.expId,updateReview.account])assert.ok(preview.includes(field));
  assert.ok(await view.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'侧栏发生横向溢出');
  if(target===identical){
    assert.match(preview,/一致|无需/);
    await delay(500);
    assert.ok(await item('publish').isHidden(),'无改动时仍提供写入按钮');
    return;
  }
  await item('publish').waitFor();
  await view.waitForFunction(()=>!document.getElementById('publish').disabled);
  const caption=await item('publish').innerText();
  assert.ok(caption.includes(target.expId)||caption.includes(target.expNum),'确认按钮未标明已核对的页码或 ID');
  return updateReview.token;
}
async function reviewNumber(target,account){
  const before=previews.length;
  await item('expNum').fill(target.expNum);
  await unreviewed('填写或更换页码');
  assert.equal(previews.length,before);
  return comparison(target,account,()=>click('checkTarget'));
}
async function confirmUpdate(target,account,token,type){
  const before=writes.length;
  await item('publish').evaluate(button=>button.click());
  await idle();
  assert.equal(writes.length,before);
  permission={expId:target.expId,account,token,type,value:type==='number'?target.expNum:target.expId};
  const [response]=await Promise.all([
    view.waitForResponse(r=>new URL(r.url()).pathname==='/api/publish'),click('publish'),
  ]);
  assert.equal(response.status(),200);
  const result=await response.json();
  assert.ok(result.published&&result.report.verified&&result.report.expId===target.expId);
  assert.ok(permission.used);
  permission=undefined;
  assert.deepEqual(writes.slice(before),[{expId:target.expId,account}]);
  await item('receiptStrip').waitFor();
  await item('homeImport').waitFor();
  assert.ok(library.list().some(row=>row.expId===target.expId&&row.delivery==='verified'));
}

try{
  app=await startGuiServer({libraryRoot:root,workRoot:root,workbuddy:true,localAppData:null,onPresence(){},
    store:{has:()=>true,load:async()=>({account:stored,password})},
    aiFactory:()=>fail('AI'),localReader:()=>fail('local reader'),publish,sessionFactory,
    targets:async()=>({books:[{bookId:'413',name:'纸卡记录本'}],drafts:draftList}),
    connection:{baseUrl,elnBase:baseUrl,fetchImpl}});
  const url=app.issueEntry({context:{}});
  const {origin,hostname}=new URL(url);
  assert.equal(hostname,'127.0.0.1');
  browser=await chromium.launch({channel:'msedge',headless:true,args:[
    '--disable-background-networking','--disable-component-update','--disable-sync','--no-first-run',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--proxy-server=http://127.0.0.1:9',
    '--proxy-bypass-list=127.0.0.1',
  ]});
  const profile=await browser.newContext({viewport:{width:390,height:820},locale:'zh-CN',
    serviceWorkers:'block',acceptDownloads:false});
  await profile.route('**/*',async route=>{
    const req=route.request(),u=new URL(req.url());
    if(u.origin!==origin){summary.externalRequests++;return route.abort();}
    if(req.method()==='POST'&&!/^\/api\/(?:import|preview-target|publish|append\/(?:status|add|preview|cancel)|credentials\/status|ai-key\/status|library\/(?:list|open|events|resume|leave|disarm|save))$/.test(u.pathname)){
      failures.push('blocked POST '+u.pathname);return route.abort();
    }
    if(u.pathname==='/api/publish'){
      const body=req.postDataJSON();
      // Empty values for new/draft list requests never grant a write.
      if(body.target?.value||body.target?.lastBook){
        if(!permission||permission.sent||body.target.type!==permission.type||body.target.value!==permission.value||
            !body.useTestedSession||body.credentials||body.cookieHeader||body.updateToken!==permission.token){
          failures.push('unexpected update submission');return route.abort();
        }
        permission.sent=true;
        summary.submitted++;
      }
    }
    return route.continue();
  });
  view=await profile.newPage();
  view.setDefaultTimeout(7500);
  view.on('pageerror',error=>failures.push(error.message.slice(0,160)));
  await view.goto(url,{waitUntil:'domcontentloaded'});
  await openRecord('蓝纸卡更新');
  await item('targetType').selectOption('number');
  await unreviewed('首次按页码定位');
  await reviewNumber(identical,stored);
  const initial=await reviewNumber(blue,stored);
  const changed=await reviewNumber(red,stored);
  assert.ok(initial!==changed);
  await enterAccount(temporary);
  await unreviewed('切换账号');
  const old=await reviewNumber(blue,temporary);
  assert.ok(old!==changed);

  // The number comparison is under temporary B. An expired attachment
  // lookup must never let that comparison fall back to remembered A.
  await item('step3').locator('[data-go="2"]').click();
  await item('appendFiles').waitFor();
  await choose('appendFiles',{name:'另行补充.txt',mimeType:'text/plain',buffer:Buffer.from('synthetic file only')});
  await item('appendQueue').getByText('另行补充.txt').waitFor();
  await item('appendNumber').fill(red.expNum);
  const [expired]=await Promise.all([
    view.waitForResponse(r=>new URL(r.url()).pathname==='/api/append/preview'),click('checkAppend'),
  ]);
  assert.equal(expired.status(),401);
  assert.equal(summary.expired,1);
  await click('closeAppend');
  await click('quickSave');
  assert.equal(await item('expNum').inputValue(),'','登录过期后仍沿用旧页码');
  assert.ok(await item('account').isVisible(),'登录过期后未提示重新输入账号');
  await unreviewed('补附件登录过期后返回整稿');
  await capture('update-expired','checkTarget');
  assert.equal(await item('attachWord').isChecked(),false);
  assert.equal(await item('files').locator('li').count(),0);
  assert.equal(summary.submitted,0);
  assert.deepEqual(writes,[]);
  await enterAccount(stored);
  const renewed=await reviewNumber(blue,stored);
  assert.ok(renewed!==old);
  await confirmUpdate(blue,stored,renewed,'number');

  await view.setViewportSize({width:360,height:720});
  await openRecord('红纸卡更新');
  await item('targetType').selectOption('draft');
  await idle();
  if(await item('targetList').isHidden()){
    await view.getByRole('button',{name:'读取草稿',exact:true}).click();
    await idle();
  }
  await item('targetList').waitFor();
  assert.equal(await item('targetList').inputValue(),'');
  assert.equal(await item('targetList').locator('option[value="702"]').count(),0);
  assert.ok(await item('publish').isHidden()||await item('publish').isDisabled());
  const draft=await comparison(red,stored,()=>item('targetList').selectOption(red.expId));
  await capture('update-reviewed','publish');
  assert.equal(summary.submitted,1);
  await confirmUpdate(red,stored,draft,'draft');
  assert.deepEqual(writes,[{account:stored,expId:blue.expId},{account:stored,expId:red.expId}]);
  assert.equal(summary.externalRequests,0);
  assert.equal(summary.submitted,2);
  assert.deepEqual(failures,[]);
  console.log('整稿更新验收完成',JSON.stringify({...summary,comparisons:previews.length,confirmed:writes.length}));
}catch(error){
  console.error('整稿更新验收中止',JSON.stringify({...summary,comparisons:previews.length,confirmed:writes.length}),JSON.stringify(failures));
  if(view)console.error(await view.locator('#message,#appendStatus').allTextContents().catch(()=>[]));
  console.error(error.stack?.replace(/(?:open|token|proof)=[^\s"]+|[a-f0-9]{64}/gi,'redacted'));
  process.exitCode=1;
}finally{
  await browser?.close();
  await app?.close();
  library.close();
  assert.equal(path.dirname(root),base);
  assert.equal(await realpath(root),root);
  assert.match(path.basename(root),/^ineln-update-edge-[a-z0-9]+$/i);
  await rm(root,{recursive:true,maxRetries:3});
}
