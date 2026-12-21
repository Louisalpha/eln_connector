// Windows acceptance for an actual distribution. Only run a byte-matched
// release. The temporary host supplies a synthetic profile, a denied service
// boundary and headless Edge in place of the interactive browser handoff.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,unlinkSync,writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {buildWindowsLauncher,windowsLauncherCompiler} from './build-windows-launcher.mjs';
import {inspectZipBuffer} from './release-zip.mjs';
import {desktopFiles} from './runtime-files.mjs';

const source=fileURLToPath(new URL('..',import.meta.url));
const manifest=JSON.parse(readFileSync(new URL('./node-runtimes.json',import.meta.url)));
const runtime=manifest.platforms['win-x64'];
const rootName='鹰谷记录',exeName=rootName+'.exe',instructions='桌面版使用说明.txt';
const hash=buf=>createHash('sha256').update(buf).digest('hex');
const title='纸卡复核 · 已保存';
let stage='检查参数';

// Bound every inflation before the shared ZIP parser validates local headers,
// permissions, paths and CRCs. Do not write a single archive entry until its
// complete file set, program, runtime and all shipped sources are verified.
function extract(zip,work) {
  const info=lstatSync(zip);
  assert.ok(info.isFile()&&info.nlink===1&&info.size>22&&info.size<=128*1024*1024&&!path.relative(zip,realpathSync.native(zip)));
  assert.ok(['sdk','msbuild'].includes(windowsLauncherCompiler()),'需要 Roslyn 重建并核对启动器。');
  const expected=new Map();
  function pin(name,file) {
    const raw=readFileSync(path.join(source,file));
    const bytes=file.endsWith('.png')?raw:Buffer.from(raw.toString('utf8').replaceAll('\r\n','\n'));
    expected.set(rootName+'/'+name,hash(bytes));
  }
  pin(instructions,'docs/'+instructions);
  const mac=new Set(['src/macos-imaging.js','src/macos-imaging-check.mjs','src/workbuddy-images.mjs','launcher/keychain.js']);
  for(const name of desktopFiles)if(!mac.has(name))pin('resources/app/'+name,name);
  expected.set(rootName+'/'+exeName,hash(readFileSync(buildWindowsLauncher(path.join(work,'对照编译')))));
  expected.set(rootName+'/resources/runtime/node.exe',runtime.sha256);
  expected.set(rootName+'/resources/runtime/LICENSE',manifest.licenseSha256);
  const archive=readFileSync(zip),end=archive.length-22;
  assert.equal(archive.length,info.size);
  assert.equal(archive.readUInt16LE(end+10),expected.size);
  let offset=archive.readUInt32LE(end+16),budget=runtime.size+24*1024*1024;
  for(let n=0;n<expected.size;n++){
    assert.equal(archive.readUInt32LE(offset),0x02014b50);
    budget-=archive.readUInt32LE(offset+24);
    assert.ok(budget>=0);
    offset+=46+archive.readUInt16LE(offset+28);
  }
  assert.equal(offset,end);
  const entries=new Map();
  inspectZipBuffer(archive,{distribution:true,onEntry({name,mode},bytes){
    assert.ok(expected.has(name),'含未获准的归档文件。');
    assert.equal(mode,name.endsWith('.exe')?0o100755:0o100644);
    assert.equal(hash(bytes),expected.get(name),'与当前源文件或固定运行时不符 '+name);
    expected.delete(name);
    entries.set(name,bytes);
  }});
  assert.equal(expected.size,0);
  const destination=path.join(work,'含空格的 中文解压目录');
  for(const [name,bytes] of entries){
    const file=path.join(destination,name);
    assert.ok(file.startsWith(destination+path.sep));
    mkdirSync(path.dirname(file),{recursive:true});
    assert.equal(realpathSync.native(path.dirname(file)),path.dirname(file));
    writeFileSync(file,bytes,{flag:'wx'});
  }
  return path.join(destination,rootName);
}

// Serialized into the disposable copy only. The original desktop module is
// preserved verbatim alongside it and runs startDesktop with its normal
// library, HTTP server, HTML and lifecycle but with a shorter grace period.
async function testHost(config) {
  const fs=process.getBuiltinModule('fs');
  const path=process.getBuiltinModule('path');
  const {profile,app,work}=config;
  const run=process.env.INELN_LAUNCH_TEST;
  let closed=false,denied=false;
  function signal(kind,fields) {
    const file=path.join(work,run+'-'+kind+'.json');
    fs.writeFileSync(file+'.tmp',JSON.stringify(fields),{flag:'wx',mode:0o600});
    fs.renameSync(file+'.tmp',file);
  }
  const block=()=>{denied=true;throw Error('禁止访问外部服务或启动其他程序');};
  process.once('exit',()=>signal('exit',{closed,denied,pid:process.pid}));
  try {
    if(!/^[12]$/.test(run)||process.env.USERPROFILE!==profile||process.cwd()!==app||
       process.execPath!==path.join(app,'resources','runtime','node.exe'))throw Error();
    // Any accidental access to system identity, outbound sockets, saved
    // credentials or a real browser must fail before it can leave the host.
    const os=process.getBuiltinModule('os');
    os.userInfo=block;
    os.homedir=()=>profile;
    globalThis.fetch=block;
    process.getBuiltinModule('net').Socket.prototype.connect=block;
    const child=process.getBuiltinModule('child_process');
    for(const key of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork'])child[key]=block;
    process.getBuiltinModule('module').syncBuiltinESMExports();
    const {personalWorkspace}=await import('./personal-workspace.mjs');
    const {startDesktop}=await import('./desktop.shipped.mjs');
    const workspace=personalWorkspace({profile,platform:'win32'});
    if(workspace!==config.workspace)throw Error();
    const store={has:async()=>false,load:async()=>null,save:block,clear:block};
    const server=await startDesktop({workspace,graceMs:1800,services:{store,localAppData:null,aiKeyStore:null,
      launchFolder:block,aiFactory:block,targets:block,publish:block,sessionFactory:block,localReader:block},
      launch(url) {
        signal('ready',{url,pid:process.pid,parent:process.ppid,version:process.versions.node,
          argv:process.argv,flags:process.execArgv,cwd:process.cwd()});
        return true;
      }});
    const stop=path.join(work,run+'-stop');
    const guard=setInterval(()=>{if(fs.existsSync(stop))void server.close();},100).unref();
    setTimeout(()=>process.exit(0),45000).unref();
    await server.closed;
    clearInterval(guard);
    closed=!fs.existsSync(stop);
  } catch {
    // Report a failing smoke test via the exit receipt. A nonzero early
    // exit would trigger the interactive launcher's native warning dialog.
    process.exit(0);
  }
}

function environment(profile,temp) {
  for(const dir of ['Local','Roaming'])mkdirSync(path.join(profile,'AppData',dir),{recursive:true});
  return {SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot,
    USERPROFILE:profile,HOME:profile,LOCALAPPDATA:path.join(profile,'AppData','Local'),
    APPDATA:path.join(profile,'AppData','Roaming'),TEMP:temp,TMP:temp,PATH:path.join(temp,'empty')};
}

async function receipt(file,exit) {
  for(let i=0;i<240;i++) {
    if(existsSync(file))return JSON.parse(readFileSync(file,'utf8'));
    if(exit&&existsSync(exit))throw Error('隔离宿主启动失败。');
    await delay(50);
  }
  throw Error('等待隔离进程超时。');
}

async function runOnce(browser,config,run) {
  stage='第 '+run+' 次启动图形程序及随包运行时';
  const {work,app,profile}=config;
  const ctx=await browser.newContext({locale:'zh-CN',serviceWorkers:'block'});
  const ready=path.join(work,run+'-ready.json'),exit=path.join(work,run+'-exit.json');
  const child=spawn(path.join(app,exeName),[],{cwd:work,stdio:'ignore',windowsHide:true,
    env:{...environment(profile,work),INELN_LAUNCH_TEST:String(run)}});
  const launcher=new Promise(resolve=>{
    // A healthy GUI launcher detaches in three seconds. Bound an unexpected
    // native failure using the exact child handle, never a name or PID search.
    const limit=setTimeout(()=>child.kill(),15000).unref();
    child.once('exit',code=>{clearTimeout(limit);resolve(code);});
    child.once('error',()=>{clearTimeout(limit);resolve(-1);});
  });
  try {
    const info=await receipt(ready,exit);
    unlinkSync(ready);
    assert.equal(info.parent,child.pid);
    assert.ok(info.pid>0&&info.pid!==child.pid);
    assert.equal(info.version,manifest.version);
    assert.equal(info.cwd,app);
    assert.deepEqual(info.argv,[path.join(app,'resources/runtime/node.exe'),path.join(app,'resources/app/src/desktop.mjs')]);
    assert.deepEqual(info.flags,['--disable-warning=ExperimentalWarning']);
    assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/\?open=[a-f0-9]{64}$/.test(info.url));
    const origin=new URL(info.url).origin;
    const errors=[];
    await ctx.route('**/*',route=>{
      const url=new URL(route.request().url());
      if(url.origin===origin)return route.continue();
      errors.push('非本机请求');
      return route.abort();
    });
    const page=await ctx.newPage();
    page.setDefaultTimeout(9000);
    page.on('pageerror',()=>errors.push('页面异常'));
    page.on('dialog',dialog=>dialog.dismiss());
    page.on('response',r=>{if(r.status()>=400)errors.push(new URL(r.url()).pathname+' '+r.status());});
    stage='第 '+run+' 次打开成品页面';
    await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname==='/api/library/events'&&r.request().method()==='GET'),
      page.goto(info.url,{waitUntil:'domcontentloaded'})]);
    await page.locator('html.standalone #step1').waitFor({state:'visible'});
    assert.equal(await launcher,0);
    assert.equal(existsSync(exit),false);
    stage=run===1?'导入合成纸卡并等待本机保存':'从记录库重新打开原稿';
    if(run===1) {
      await page.locator('#docx').setInputFiles({name:'纸卡 试样.md',mimeType:'text/markdown',
        buffer:Buffer.from('# 纸卡检查\n## 实验操作\n平铺纸卡。\n## 结果与讨论\n蓝色纸卡共 17 张。\n')});
      await page.locator('#localPreview').click();
      await page.locator('#title').fill(title);
    } else {
      await page.locator('#openLibrary').click();
      await page.locator('#libraryList .lib-row').filter({hasText:title}).locator('button.lib-main').click();
    }
    await page.waitForFunction(()=>/\bv2\b/.test(document.getElementById('localSaveState').textContent));
    assert.equal(await page.locator('#title').inputValue(),title);
    assert.match(await page.locator('#recordBody').textContent(),/蓝色纸卡共 17 张/);
    assert.deepEqual(errors,[]);
    stage='退出页面并等待本机服务自行关闭';
    await ctx.close();
    assert.deepEqual(await receipt(exit),{closed:true,denied:false,pid:info.pid});
  } finally {
    await ctx.close().catch(()=>{});
    if(!existsSync(exit)&&child.pid) {
      writeFileSync(path.join(work,run+'-stop'),'');
      await receipt(exit).catch(()=>{});
    }
    await launcher;
  }
}

function record(workspace) {
  const db=new DatabaseSync(path.join(workspace,'本机数据','工作台','记录库.sqlite'),{readOnly:true,allowExtension:false});
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    const rows=db.prepare('SELECT r.id,r.head,r.delivery,t.title FROM records r JOIN titles t ON r.id=t.id').all();
    assert.equal(rows.length,1);
    assert.equal(rows[0].title,title);
    assert.equal(rows[0].head,2);
    assert.equal(rows[0].delivery,null);
    return rows[0].id;
  } finally {db.close();}
}

async function verify() {
  const {values:{zip,plugin}}=parseArgs({options:{zip:{type:'string'},plugin:{type:'string'}}});
  if(process.platform!=='win32'||!zip||!zip.endsWith('.zip')||/^[\\/]{2}/.test(zip))
    throw Error('用法 node scripts/verify-desktop-launch.mjs --zip <Windows ZIP>');
  const base=realpathSync.native(tmpdir()),work=mkdtempSync(path.join(base,'ineln-launch-test-'));
  let browser;
  try {
    stage='核验并解压 Windows 交付文件';
    const app=extract(path.resolve(zip),work);
    const profile=path.join(work,'虚构 用户'),workspace=path.join(profile,'AppData','Local','InELNAssistant','Workspace');
    mkdirSync(profile);
    const config={work,app,profile,workspace};
    const entry=path.join(app,'resources/app/src/desktop.mjs');
    writeFileSync(path.join(path.dirname(entry),'desktop.shipped.mjs'),readFileSync(entry),{flag:'wx'});
    writeFileSync(entry,'await ('+testHost.toString()+')('+JSON.stringify(config)+');\n');
    stage='启动临时无头 Edge';
    const {chromium}=createRequire(import.meta.url)('playwright');
    const browserHome=path.join(work,'浏览器测试');
    mkdirSync(browserHome);
    browser=await chromium.launch({channel:'msedge',headless:true,env:environment(browserHome,work),args:[
      '--disable-background-networking','--disable-component-update','--disable-sync','--no-first-run',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--proxy-server=http://127.0.0.1:9',
      '--proxy-bypass-list=127.0.0.1',
    ]});
    await runOnce(browser,config,1);
    const id=record(workspace);
    if(plugin){
      stage='从独立版切换到 Windows 插件，只读核对同一稿件';
      const {verifyDesktopDraft}=await import('./verify-workbuddy-launch.mjs');
      verifyDesktopDraft(plugin,{work,profile,workspace,id,title});
      console.log('通过 Windows 插件读取独立版创建的同一份 v2，标题、正文与记录 ID 一致，数据库文件校验值不变。');
    }
    await runOnce(browser,config,2);
    assert.equal(record(workspace),id);
    assert.deepEqual(readdirSync(path.dirname(workspace)),['Workspace']);
    assert.deepEqual(readdirSync(app).sort(),[exeName,instructions,'resources'].sort());
    console.log('通过 Windows GUI 启动器 → 随包 Node → 本机服务 → 无头 Edge，纸卡 v2 关闭后重新打开，未调用外部服务。');
    console.log('测试宿主使用合成账户目录、禁用凭据和网络，并缩短离线等待，不打开默认浏览器。');
  } finally {
    await browser?.close().catch(()=>{});
    assert.equal(realpathSync.native(work),work);
    assert.equal(path.dirname(work),base);
    assert.match(path.basename(work),/^ineln-launch-test-[a-z0-9]+$/i);
    rmSync(work,{recursive:true,maxRetries:8,retryDelay:150});
  }
}

try {await verify();}
catch(error){
  console.error(stage+'未通过。'+String(error.message).split('\n')[0].replace(/https?:\/\/\S+/g,'本机页面'));
  process.exitCode=1;
}
