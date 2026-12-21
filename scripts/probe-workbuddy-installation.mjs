// Explicit --host smoke test for developers with WorkBuddy on Windows.
// Only called after complete byte-for-byte release checks. Two temporary user
// profiles keep the installed copy separate from every real WorkBuddy scope.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempDisposableSync,readFileSync,realpathSync,renameSync,writeFileSync} from 'node:fs';
import {tmpdir,userInfo} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {appVersion} from '../src/app-version.mjs';
import {openLibrary} from '../src/library-store.mjs';
import {importGroup} from '../src/inbox.mjs';
import {personalWorkspace} from '../src/personal-workspace.mjs';
import {createBinding} from '../src/workbuddy-binding.mjs';
import {digest,encoded,marketName,pluginId,pluginMeta,readBundle,verifyFiles} from '../integrations/workbuddy/installer/files.mjs';
import {locateWorkBuddy} from '../integrations/workbuddy/installer/locate.mjs';
import {inspectZipBuffer} from './release-zip.mjs';
import {prepareWorkBuddy} from './prepare-workbuddy.mjs';
import {query} from './verify-workbuddy-launch.mjs';

// The signed-in account and CLI are never a test fixture. Use --import on the
// temporary installer process to substitute its OS account, leaving both the
// source payload and the genuine WorkBuddy command file byte-for-byte intact.
function isolate(profile,cli,interrupt){
  const os=process.getBuiltinModule('os'),path=process.getBuiltinModule('path');
  const cp=process.getBuiltinModule('child_process');
  if(os.homedir()!==profile||process.env.WORKBUDDY_CONFIG_DIR!==path.join(profile,'.workbuddy'))throw Error();
  os.userInfo=()=>({username:'synthetic',homedir:profile,uid:-1,gid:-1,shell:null});
  const run=cp.spawnSync;
  cp.spawnSync=(exe,args,opts)=>{
    if(exe===process.execPath){
      const e=opts.env;
      if(args[1]!==cli||args[2]!=='plugin'||!['list','install','update','marketplace'].includes(args[3])||
         opts.cwd!==profile||e.USERPROFILE!==profile||e.HOME!==profile||
         e.CODEBUDDY_CONFIG_DIR!==process.env.WORKBUDDY_CONFIG_DIR||e.WORKBUDDY_CONFIG_DIR!==e.CODEBUDDY_CONFIG_DIR)
        throw Error('非隔离目录');
      if(interrupt&&args[3]==='update')process.exit(95);
      e.HTTP_PROXY=e.HTTPS_PROXY=e.ALL_PROXY='http://127.0.0.1:9';
    }
    return run(exe,args,opts);
  };
  process.getBuiltinModule('module').syncBuiltinESMExports();
}

function session(work,root,cli,name) {
  const profile=path.join(work,name),config=path.join(profile,'.workbuddy');
  const market=path.join(config,'plugins','marketplaces',marketName);
  const source=path.join(market,'ineln'),cache=path.join(config,'plugins','cache',marketName,'ineln',appVersion);
  const temp=path.join(profile,'Temp'),app=path.join(profile,'AppData');
  assert.notEqual(profile,userInfo().homedir);
  for(const dir of [config,temp,path.join(app,'Local'),path.join(app,'Roaming')])mkdirSync(dir,{recursive:true});
  const shim=interrupted=>path.join(profile,interrupted?'interrupt.mjs':'os-fixture.mjs');
  for(const mode of [true,false])writeFileSync(shim(mode),'('+isolate.toString()+')('+
    JSON.stringify(profile)+','+JSON.stringify(cli)+','+mode+');\n',{flag:'wx'});
  const env={
    HOME:profile,USERPROFILE:profile,LOCALAPPDATA:path.join(app,'Local'),APPDATA:path.join(app,'Roaming'),
    CODEBUDDY_CONFIG_DIR:config,WORKBUDDY_CONFIG_DIR:config,PATH:path.join(work,'empty'),
    SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot,TEMP:temp,TMP:temp,TMPDIR:temp,
    CODEBUDDY_SKIP_GIT_BASH_CHECK:'1',NO_COLOR:'1',CI:'1',DISABLE_TELEMETRY:'1',
    HTTP_PROXY:'http://127.0.0.1:9',HTTPS_PROXY:'http://127.0.0.1:9',ALL_PROXY:'http://127.0.0.1:9',
  };
  const node=path.join(root,'ineln','runtime','node.exe');
  const command=(args,status=0,installer=false)=>{
    const r=spawnSync(node,['--disable-warning=ExperimentalWarning',...args],{cwd:installer?root:profile,
      env,timeout:160000,windowsHide:true,stdio:['ignore','pipe','pipe'],encoding:'utf8'});
    assert.ifError(r.error);
    if(installer){
      assert.ok(!r.stdout.includes(profile)&&!r.stdout.includes(cli)&&!r.stdout.includes(root));
      assert.equal(r.stderr,'');
    }
    assert.equal(r.status,status,installer?r.stdout:'WorkBuddy 命令失败');
    return r.stdout.trim();
  };
  const install=(code=0)=>command(['--import',pathToFileURL(shim(code===95)).href,path.join(root,'setup','install.mjs')],code,true);
  const host=(...args)=>command([cli,'plugin',...args]);
  const status=()=>JSON.parse(host('list','--json')).find(item=>item.id===pluginId);
  return {profile,market,source,cache,install,host,status};
}

function olderInstallation(ctx) {
  const {profile,market,source,host,status}=ctx;
  const workspace=path.join(profile,'保留的 纸卡');
  mkdirSync(workspace);
  const db=openLibrary(workspace);
  let id;
  try{
    id=importGroup(db,[{name:'纸卡.md',data:Buffer.from('# 纸卡核对\n## 结果与讨论\n蓝色纸卡共 17 张。\n')}],
      {origin:'manual'}).entry.id;
  }finally{db.close();}
  const file=path.join(workspace,'本机数据','工作台','记录库.sqlite');
  const hash=digest(readFileSync(file));
  prepareWorkBuddy({workspace,output:market});
  writeFileSync(path.join(source,'scripts','binding.json'),encoded(createBinding(workspace,{profile})));
  const old=JSON.parse(readFileSync(path.join(source,pluginMeta)));
  old.version='1.3.0-beta.7';
  writeFileSync(path.join(source,pluginMeta),encoded(old));
  mkdirSync(path.join(market,'.codebuddy-plugin'));
  writeFileSync(path.join(market,'.codebuddy-plugin','marketplace.json'),encoded({
    name:marketName,description:'Synthetic marketplace',plugins:[{name:'ineln',source:'./ineln',version:old.version,description:old.description}],
  }));
  host('marketplace','add',market);
  host('install',pluginId,'--scope','user');
  host('disable',pluginId,'--scope','user');
  assert.equal(status()?.version,old.version);
  assert.equal(status()?.enabled,false);
  return ()=>{
    assert.equal(personalWorkspace({profile,platform:'win32'}),workspace);
    assert.equal(digest(readFileSync(file)),hash);
    const check=openLibrary(workspace);
    try{assert.ok(check.load(id).state);}finally{check.close();}
    assert.equal(existsSync(path.join(source,'scripts','binding.json')),false);
  };
}

export async function probe(payload){
  assert.equal(process.platform,'win32');
  const {cli}=locateWorkBuddy();
  const sandbox=mkdtempDisposableSync(path.join(realpathSync.native(tmpdir()),'ineln-setup-qa-'));
  const work=sandbox.path,root=path.join(work,'解包 目录');
  try{
    inspectZipBuffer(payload,{distribution:true,onEntry({name},data){
      const dest=path.join(root,name);
      assert.ok(dest.startsWith(root+path.sep));
      mkdirSync(path.dirname(dest),{recursive:true});
      writeFileSync(dest,data,{flag:'wx'});
    }});
    const bundle=readBundle(root);
    const first=session(work,root,cli,'用户 甲');
    assert.match(first.install(),/已安装/);
    assert.match(first.install(),/已就绪/);
    const installed=first.status();
    assert.ok(installed?.version===appVersion&&installed.enabled&&installed.installPath===first.cache);
    verifyFiles(bundle,first.cache);
    console.log('空用户首次安装、同版本再次运行和宿主实际缓存通过。');
    const upgrade=session(work,root,cli,'用户 乙');
    const checkOld=olderInstallation(upgrade);
    const original=path.join(upgrade.source,'scripts/binding.json'),raw=readFileSync(original);
    writeFileSync(original,'null');
    assert.match(upgrade.install(13),/原插件/);
    assert.equal(readFileSync(original,'utf8'),'null');
    writeFileSync(original,raw);
    upgrade.install(95);
    assert.equal(upgrade.status()?.version,'1.3.0-beta.7');
    assert.match(upgrade.install(16),/停用/);
    const changed=upgrade.status();
    assert.ok(changed.version===appVersion&&!changed.enabled);
    verifyFiles(bundle,upgrade.cache);
    checkOld();
    console.log('私人绑定损坏保护、中断后续装、原记录、升级版本与停用状态通过。');
    renameSync(root,path.join(work,'原下载位置已移走'));
    const plugin=first.cache,server=JSON.parse(readFileSync(path.join(plugin,'mcp.json'))).mcpServers.ineln;
    query({work,plugin,server},first.profile,'installed');
    console.log('移走安装包后从已安装目录启动，11 个工具、2 个界面资源与待审查询均通过。');
  }finally{
    assert.equal(realpathSync.native(work),work);
    assert.equal(path.dirname(work),realpathSync.native(tmpdir()));
    sandbox.remove();
  }
}
