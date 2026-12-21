// Exercise the actual public plugin over stdio, with no WorkBuddy instance,
// account or external service. No code in the extracted ZIP is patched.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {appVersion} from '../src/app-version.mjs';
import {importGroup} from '../src/inbox.mjs';
import {openLibrary} from '../src/library-store.mjs';
import {personalWorkspace} from '../src/personal-workspace.mjs';
import {pluginEntries} from './package-workbuddy.mjs';
import {inspectZipBuffer} from './release-zip.mjs';

const manifest=JSON.parse(readFileSync(new URL('./node-runtimes.json',import.meta.url)));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const title='纸卡复核第二版';
const scriptArg='$'+'{PLUGIN_ROOT}/scripts/start.mjs';
const allowedTools=['check_layout','eln_collect','eln_digest','eln_edit','eln_prepare','eln_queue',
  'eln_record','eln_review','eln_transcribe','inspect_table','place_record'];
let stage='检查参数';

export function checkZip(file,mac,{keepRuntimes=false}={}) {
  if(!file.endsWith('.zip')||/^[\\/]{2}/.test(file))throw Error('请指定本机 ZIP 文件。');
  const zip=path.resolve(file),info=lstatSync(zip);
  const expected=new Map(pluginEntries({mac}).map(({name,data,mode})=>[name,
    {digest:hash(data),mode:0o100000|(mode??0o644),size:data.length}]));
  expected.set('ineln/runtime/LICENSE',{digest:manifest.licenseSha256,mode:0o100644});
  for(const [name,target] of mac?[['arm64/node','darwin-arm64'],['x64/node','darwin-x64']]:[['node.exe','win-x64']]){
    const {sha256,size}=manifest.platforms[target];
    expected.set('ineln/runtime/'+name,{digest:sha256,size,mode:0o100755});
  }
  let budget=Array.from(expected.values()).reduce((bytes,e)=>bytes+(e.size??4*1024*1024),0);
  assert.ok(info.isFile()&&info.nlink===1&&info.size>22&&info.size<=budget&&!path.relative(zip,realpathSync.native(zip)));
  const archive=readFileSync(zip),end=archive.length-22;
  assert.equal(archive.length,info.size);
  assert.equal(archive.readUInt16LE(end+10),expected.size);
  let offset=archive.readUInt32LE(end+16);
  // Bound decompression before the shared distribution reader checks names,
  // headers, modes, CRCs and duplicate entries.
  for(let n=0;n<expected.size;n++){
    assert.equal(archive.readUInt32LE(offset),0x02014b50);
    budget-=archive.readUInt32LE(offset+24);
    assert.ok(budget>=0);
    offset+=46+archive.readUInt16LE(offset+28);
  }
  assert.equal(offset,end);
  const files=new Map();
  inspectZipBuffer(archive,{distribution:true,onEntry({name,mode},raw){
    const item=expected.get(name);
    assert.ok(item&&!/\/binding\.json$/i.test(name),'含未许可的文件或私人绑定。');
    assert.equal(mode,item.mode);
    assert.equal(hash(raw),item.digest,'与当前源码或固定运行时不一致 '+name);
    expected.delete(name);
    if(mac&&/^ineln\/runtime\/(arm64|x64)\/node$/.test(name)){
      assert.equal(raw.readUInt32LE(0),0xfeedfacf);
      assert.equal(raw.readUInt32LE(4),name.includes('/arm64/')?0x0100000c:0x01000007);
      if(keepRuntimes)files.set(name,raw);
    } else files.set(name,raw);
  }});
  assert.equal(expected.size,0);
  const meta=JSON.parse(files.get('ineln/.codebuddy-plugin/plugin.json'));
  assert.equal(meta.name,'ineln');
  assert.equal(meta.version,appVersion);
  const {mcpServers}=JSON.parse(files.get('ineln/mcp.json'));
  assert.deepEqual(mcpServers,{ineln:{type:'stdio',command:mac?'./runtime/node':'./runtime/node.exe',cwd:'./',
    args:['--disable-warning=ExperimentalWarning',scriptArg],env:{NODE_OPTIONS:'',NODE_PATH:''}}});
  assert.match(files.get('ineln/scripts/binding.mjs').toString(),/personalWorkspace as boundWorkspace/);
  assert.ok(files.has('ineln/scripts/src/personal-workspace.mjs'));
  if(mac) {
    const entry=files.get('ineln/runtime/node').toString();
    assert.match(entry,/^#!\/bin\/zsh -f\n/);
    assert.match(entry,/exec "\$dir\/\$cpu\/node" "\$@"/);
    assert.ok(!Array.from(files.keys()).some(name=>/\.(exe|ps1)$/i.test(name)));
  }
  return {files,server:mcpServers.ineln};
}

// Loaded with --import before the untouched package entry point. Node's
// permission model blocks every non-fixture path. The workspace validator
// walks up to the volume root, so only those exact ancestors get a synthetic
// "plain directory" stat. No outside directory is opened or enumerated.
async function isolate({work,profile,report}) {
  const os=process.getBuiltinModule('os'),fs=process.getBuiltinModule('fs');
  const path=process.getBuiltinModule('path'),net=process.getBuiltinModule('net');
  if(process.env.USERPROFILE!==profile||process.env.HOME!==profile||
      process.permission.has('fs.read',path.dirname(work))||process.permission.has('fs.write',process.cwd())||
      process.permission.has('child')||!process.permission.has('fs.write',report))throw Error('隔离条件不满足');
  const ancestors=new Set();
  for(let dir=path.dirname(work);!ancestors.has(dir);dir=path.dirname(dir))ancestors.add(dir);
  const realStat=fs.lstatSync;
  fs.lstatSync=(file,options)=>realStat(ancestors.has(file)?work:file,options);
  let reads=0,blocked=false;
  const deny=()=>{blocked=true;throw Error('禁止外部连接');};
  globalThis.fetch=net.Socket.prototype.connect=net.Server.prototype.listen=deny;
  process.getBuiltinModule('dgram').createSocket=deny;
  os.userInfo=()=>{reads++;return {username:'synthetic',uid:-1,gid:-1,shell:null,homedir:profile};};
  os.homedir=()=>profile;
  process.getBuiltinModule('module').syncBuiltinESMExports();
  if((await import('node:os')).userInfo!==os.userInfo)throw Error('用户目录隔离未生效');
  process.once('exit',()=>fs.writeFileSync(report,JSON.stringify({
    version:process.versions.node,executable:process.execPath,cwd:process.cwd(),reads,blocked,
  }),{flag:'wx',mode:0o600}));
}

function unpack(work,files) {
  const dest=path.join(work,'独立 解压目录');
  for(const [name,raw] of files){
    const file=path.join(dest,name);
    assert.ok(file.startsWith(dest+path.sep));
    mkdirSync(path.dirname(file),{recursive:true});
    assert.equal(realpathSync.native(path.dirname(file)),path.dirname(file));
    writeFileSync(file,raw,{flag:'wx'});
  }
  return path.join(dest,'ineln');
}

const rpc=(id,method,params={})=>({jsonrpc:'2.0',id,method,params});
const call=(id,name,args={})=>rpc(id,'tools/call',{name,arguments:args});
const database=workspace=>path.join(workspace,'本机数据','工作台','记录库.sqlite');
export function query({work,plugin,server},profile,number,id,expectedTitle=title) {
  const local=path.join(profile,'AppData','Local'),roaming=path.join(profile,'AppData','Roaming');
  const temp=path.join(profile,'Temp'),shim=path.join(work,'profile-'+number+'.mjs');
  const report=path.join(temp,'receipt-'+number+'.json');
  for(const dir of [local,roaming,temp])mkdirSync(dir,{recursive:true});
  writeFileSync(shim,'await ('+isolate.toString()+')('+JSON.stringify({work,profile,report})+');\n',{flag:'wx'});
  const input=[
    rpc(1,'initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'paper-test',version:'1'}}),
    rpc(undefined,'notifications/initialized'),rpc(2,'tools/list'),rpc(3,'resources/list'),
    call(4,'eln_queue'),...(id?[call(5,'eln_record',{id})]:[]),
  ].map(item=>JSON.stringify(item)+'\n').join('');
  const cwd=path.resolve(plugin,server.cwd),executable=path.resolve(plugin,server.command);
  const args=server.args.map(value=>value.replace('$'+'{PLUGIN_ROOT}',()=>plugin));
  const result=spawnSync(executable,[
    '--permission','--allow-fs-read='+work,'--allow-fs-write='+local,'--allow-fs-write='+temp,
    '--import',pathToFileURL(shim).href,...args,
  ],{cwd,input,encoding:'utf8',timeout:15000,maxBuffer:1024*1024,windowsHide:true,env:{
    SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot,PATH:path.join(work,'empty'),
    HOME:profile,USERPROFILE:profile,LOCALAPPDATA:local,APPDATA:roaming,TEMP:temp,TMP:temp,TMPDIR:temp,...server.env,
  }});
  assert.ifError(result.error);
  assert.equal(result.status,0,'随包 Node 启动失败。'+result.stderr.split('\n')[0]);
  assert.equal(result.stderr,'');
  const receipt=JSON.parse(readFileSync(report));
  assert.equal(receipt.version,manifest.version);
  assert.equal(receipt.executable,executable);
  assert.equal(receipt.cwd,plugin);
  assert.ok(receipt.reads>0&&!receipt.blocked);
  assert.doesNotMatch(result.stdout,/ineln-wb-test-|尚未收取|复核参照纸|\.sqlite|[a-z]:\\\\/i);
  const frames=result.stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line));
  assert.deepEqual(frames.map(f=>f.id),id?[1,2,3,4,5]:[1,2,3,4]);
  assert.ok(frames.every(f=>f.jsonrpc==='2.0'&&!f.error));
  const [hello,{tools},{resources},queue,record]=frames.map(f=>f.result);
  assert.deepEqual(hello.serverInfo,{name:'ineln',version:appVersion});
  assert.deepEqual(tools.map(t=>t.name).sort(),allowedTools);
  for(const name of ['eln_queue','eln_record'])assert.equal(tools.find(t=>t.name===name).annotations.readOnlyHint,true);
  assert.deepEqual(resources.map(r=>r.uri).sort(),['ui://ineln/arrival.html','ui://ineln/review.html']);
  for(const response of [queue,record].filter(Boolean)){
    assert.equal(response.isError,false);
    assert.deepEqual(JSON.parse(response.content[0].text),response.structuredContent);
  }
  const {items,pending,total}=queue.structuredContent;
  assert.equal(pending,id?1:0);
  assert.equal(total,pending);
  assert.deepEqual(items.map(({id,v,title})=>({id,v,title})),id?[{id,v:2,title:expectedTitle}]:[]);
  if(id) {
    assert.equal(record.structuredContent.id,id);
    assert.equal(record.structuredContent.v,2);
    assert.match(record.structuredContent.text,/蓝色纸卡共 17 张/);
  }
  const workspace=path.join(local,'InELNAssistant','Workspace');
  assert.ok(existsSync(database(workspace)));
  assert.equal(personalWorkspace({profile,platform:'win32'}),workspace);
  assert.deepEqual(readdirSync(path.dirname(workspace)),['Workspace']);
  return workspace;
}

// Only used by the Windows desktop acceptance fixture, between two launches
// of the same disposable app. No parent-side seeding or editing of the DB.
export function verifyDesktopDraft(zip,{work,profile,workspace,id,title}){
  assert.equal(profile,path.join(work,'虚构 用户'));
  assert.equal(workspace,path.join(profile,'AppData','Local','InELNAssistant','Workspace'));
  assert.equal(path.dirname(work),realpathSync.native(tmpdir()));
  assert.match(path.basename(work),/^ineln-launch-test-[a-z0-9]+$/i);
  const {files,server}=checkZip(zip,false);
  const plugin=unpack(work,files),before=hash(readFileSync(database(workspace)));
  assert.equal(query({work,plugin,server},profile,'shared',id,title),workspace);
  assert.equal(hash(readFileSync(database(workspace))),before);
}

function launch({files,server}) {
  const base=realpathSync.native(tmpdir()),work=mkdtempSync(path.join(base,'ineln-wb-test-'));
  try {
    const plugin=unpack(work,files),ctx={plugin,server,work};
    const profile=path.join(work,'合成 用户甲'),other=path.join(work,'合成 用户乙');
    stage='首次启动并查询空库';
    const workspace=query(ctx,profile,1);
    // Use the same personal workspace and library API as the desktop.
    // Only the parent fixture adds records. No MCP write tool is called.
    const db=openLibrary(workspace);
    let id,untouched;
    try {
      const add=(name,protect=false)=>importGroup(db,[{name:name+'.md',
        data:Buffer.from('# '+name+'\n## 实验操作\n平铺纸卡。\n## 结果与讨论\n蓝色纸卡共 17 张。\n')}],
      {origin:protect?'reference':'manual',protect}).entry;
      id=add('折纸检查').id;
      const {state}=db.load(id);
      state.bundle.metadata.title=title;
      db.save({id,base:1,stage:'preview',state,reason:'合成用户修改标题'});
      add('复核参照纸',true);
      untouched=path.join(db.paths.inbox,'尚未收取.md');
      writeFileSync(untouched,'未处理的测试纸卡',{flag:'wx'});
    } finally {db.close();}
    const before=hash(readFileSync(database(workspace)));
    stage='重启插件读取同一份本机版本';
    assert.equal(query(ctx,profile,2,id),workspace);
    stage='不同用户隔离与只读核验';
    assert.notEqual(query(ctx,other,3),workspace);
    assert.equal(hash(readFileSync(database(workspace))),before);
    assert.equal(readFileSync(untouched,'utf8'),'未处理的测试纸卡');
    assert.equal(existsSync(path.join(plugin,'scripts','binding.json')),false);
    for(const [name,data] of files)assert.ok(readFileSync(path.join(path.dirname(plugin),name)).equals(data));
  } finally {
    assert.equal(path.dirname(work),base);
    assert.equal(realpathSync.native(work),work);
    assert.match(path.basename(work),/^ineln-wb-test-[a-z0-9]+$/i);
    rmSync(work,{recursive:true,maxRetries:6});
  }
}

if(import.meta.main){
  try {
    const {values:{zip,mac}}=parseArgs({options:{zip:{type:'string'},mac:{type:'string'}}});
    if(!zip&&!mac)throw Error('用法 node scripts/verify-workbuddy-launch.mjs --zip <Windows ZIP> [--mac <macOS ZIP>]');
    if(mac) {
      stage='核验 macOS 插件压缩包';
      checkZip(mac,true);
      console.log('通过 macOS 静态核验，入口、权限、脚本和两种架构的 Node 均匹配。未在 Mac 上运行。');
    }
    if(zip) {
      stage='核验 Windows 插件压缩包';
      if(process.platform!=='win32')throw Error('请在 Windows 上执行启动验收。');
      launch(checkZip(zip,false));
      console.log('通过 Windows 随包 Node 启动、11 个工具、2 个资源、同一份本机 v2 及第二用户空库检查。');
      console.log('使用临时系统用户替身和只读 MCP 调用，未修改插件、启动 WorkBuddy 或连接外部服务。');
    }
  } catch(error) {
    console.error(stage+'未通过。'+String(error.message).split('\n')[0]);
    process.exitCode=1;
  }
}
