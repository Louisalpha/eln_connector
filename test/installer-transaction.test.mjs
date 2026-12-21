import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {chmodSync,copyFileSync,existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,
  realpathSync,renameSync,rmdirSync,statSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {install,report} from '../integrations/workbuddy/installer/install.mjs';
import {workBuddy} from '../integrations/workbuddy/installer/host.mjs';
import {readBundle} from '../integrations/workbuddy/installer/files.mjs';
import {examine,inventory,paths,transaction} from '../integrations/workbuddy/installer/market.mjs';

const platform=process.platform==='win32'?'win32':'darwin';
const marketName='workbuddy-plugins-local',pluginId='ineln@'+marketName;
const meta='.codebuddy-plugin/plugin.json',start='scripts/start.mjs';
const json=file=>JSON.parse(readFileSync(file,'utf8'));
const sha=data=>createHash('sha256').update(data).digest('hex');
const ok=stdout=>({status:0,stdout});
const failure={status:1,stdout:'fixture-out',stderr:'fixture-private'};
function put(file,value){
  mkdirSync(path.dirname(file),{recursive:true});
  writeFileSync(file,typeof value==='string'||Buffer.isBuffer(value)?value:JSON.stringify(value));
}

// Inert files only. Nothing from a payload, marketplace or host is executed.
function bundle(base,version){
  const root=path.join(base,'离线包 '+version),files=[];
  const binary=platform==='win32'?'runtime/node.exe':'runtime/node';
  const items={
    [meta]:{name:'ineln',description:'合成插件 '+version,version,
      extensions:{'ai.workbuddy':{connectors:[{id:'ineln.ineln',provider:'ineln'}]}}},
    'mcp.json':{mcpServers:{ineln:{type:'stdio',command:'./'+binary,
      args:['$'+'{PLUGIN_ROOT}/scripts/start.mjs']}}},
    [start]:'// runWorkBuddyServer '+version,
    'scripts/src/personal-workspace.mjs':'// fixture only',
    [binary]:'inert runtime '+version,
  };
  if(platform==='darwin')Object.assign(items,{'runtime/arm64/node':'arm64','runtime/x64/node':'x64'});
  for(const [name,value] of Object.entries(items)){
    const file=path.join(root,'ineln',name),executable=name.startsWith('runtime/');
    put(file,value);
    if(executable)chmodSync(file,0o755);
    const data=readFileSync(file);
    files.push({name,size:data.length,sha256:sha(data),executable});
  }
  put(path.join(root,'setup','contents.json'),{version,os:platform,files});
  return root;
}

function fixture(t){
  const parent=realpathSync.native(tmpdir()),base=mkdtempSync(path.join(parent,'ineln-txn-'));
  t.after(()=>{
    assert.equal(path.dirname(base),parent);
    assert.match(path.basename(base),/^ineln-txn-[a-z0-9]+$/i);
    function remove(dir){
      assert.equal(realpathSync.native(dir),dir);
      for(const item of readdirSync(dir,{withFileTypes:true})){
        const file=path.join(dir,item.name);
        if(item.isDirectory()&&!item.isSymbolicLink())remove(file);
        else unlinkSync(file);
      }
      rmdirSync(dir);
    }
    remove(base);
  });
  const profile=path.join(base,'模拟用户'),config=path.join(base,'独立 配置');
  const plugins=path.join(config,'plugins'),market=path.join(plugins,'marketplaces',marketName);
  const source=path.join(market,'ineln'),manifest=path.join(market,'.codebuddy-plugin','marketplace.json');
  const known=path.join(plugins,'known_marketplaces.json'),state=path.join(config,'.ineln-installer');
  const cli=path.join(base,'模拟宿主','cli.mjs'),cache=v=>path.join(plugins,'cache',marketName,'ineln',v);
  mkdirSync(profile);
  const root=bundle(base,'1.4.0'),calls=[],seen=[];
  const f={base,root,profile,config,source,manifest,market,known,state,plugins,cache,calls,
    contents:path.join(root,'setup','contents.json'),entries:[],located:0};
  const commands={list:['list','--json'],add:['marketplace','add',market],
    install:['install',pluginId,'--scope','user'],update:['update',pluginId,'--scope','user'],
    disable:['disable',pluginId,'--scope','user']};

  // Exercise the real CLI adapter and its parsing. Inject below spawnSync so
  // the test cannot consult a running host, registry or user's configuration.
  function respond(name){
    if(name==='list')return ok(JSON.stringify(f.entries));
    if(name==='add'){
      const registry=existsSync(known)?json(known):{};
      registry[marketName]={source:{source:'directory',path:market},installLocation:market,manifestName:marketName};
      put(known,registry);
    }else if(name==='disable'){
      f.entries.find(e=>e.id===pluginId).enabled=false;
    }else{
      const {version}=json(path.join(source,meta)),installPath=cache(version);
      const old=f.entries.find(e=>e.id===pluginId);
      // Copy individual files so Node's Windows directory-copy handling
      // doesn't depend on the active code page for non-ASCII paths.
      for(const relative of readdirSync(source,{recursive:true})){
        const from=path.join(source,relative),to=path.join(installPath,relative);
        if(!statSync(from).isFile())continue;
        mkdirSync(path.dirname(to),{recursive:true});
        copyFileSync(from,to);
      }
      const item={id:pluginId,version,installPath,scope:'user',enabled:old?.enabled??true};
      if(old)Object.assign(old,item);
      else f.entries.push(item);
    }
    return ok('done');
  }
  function run(exe,args,options){
    const name=args[3]==='marketplace'?'add':args[3];
    calls.push(name);
    seen.push({name,exe,args,options});
    return f.intercept?.(name,()=>respond(name))??respond(name);
  }
  t.after(()=>{
    for(const {name,exe,args,options} of seen){
      assert.equal(exe,process.execPath);
      assert.deepEqual(args.slice(1),[cli,'plugin',...commands[name]]);
      assert.equal(options.shell,false);
      assert.equal(options.cwd,profile);
      for(const key of ['HOME','USERPROFILE'])assert.equal(options.env[key],profile);
      for(const key of ['WORKBUDDY_CONFIG_DIR','CODEBUDDY_CONFIG_DIR'])assert.equal(options.env[key],config);
    }
  });
  f.start=(overrides={})=>install({root,platform,profile,config,
    locate(){f.located++;return {cli};},connect:options=>workBuddy({...options,run}),...overrides});
  return f;
}

async function fails(promise,expected){
  await assert.rejects(promise,error=>{
    const {exitCode,message}=report(error);
    assert.equal(exitCode,expected);
    assert.doesNotMatch(message,/已在 WorkBuddy 启用|已就绪|fixture-|ineln-txn-/);
    return true;
  });
}

async function initial(t){
  const f=fixture(t);
  assert.equal((await f.start()).exitCode,0);
  f.calls.length=0;
  f.next=bundle(f.base,'1.4.1');
  f.update=()=>f.start({root:f.next});
  return f;
}

test('首次安装使用指定配置和用户范围，保留其他插件及市场字段，同版只查状态',async t=>{
  const f=fixture(t);
  const other={name:'ineln-tools',source:'./other',extra:true};
  f.entries.push({id:'ineln-tools@other'});
  put(f.manifest,{name:marketName,plugins:[other],custom:7});
  put(f.known,{other:{custom:true}});
  const result=await f.start();
  assert.equal(result.exitCode,0);
  assert.match(result.message,/1\.4\.0.*已安装/);
  assert.deepEqual(f.calls,['list','add','install','list']);
  assert.equal(existsSync(path.join(f.profile,'.workbuddy')),false);
  assert.deepEqual(json(f.known).other,{custom:true});
  const market=json(f.manifest);
  assert.equal(market.custom,7);
  assert.deepEqual(market.plugins,[other,{name:'ineln',source:'./ineln',description:'合成插件 1.4.0',version:'1.4.0'}]);
  for(const root of [f.source,f.cache('1.4.0')]){
    for(const item of json(f.contents).files)assert.equal(sha(readFileSync(path.join(root,item.name))),item.sha256);
  }
  const original=readFileSync(f.manifest);
  f.calls.length=0;
  assert.match((await f.start()).message,/已就绪/);
  assert.deepEqual(f.calls,['list']);
  assert.deepEqual(readFileSync(f.manifest),original);
  assert.deepEqual(readdirSync(f.state),[]);
});

for(const enabled of [true,false])test('升级保留'+(enabled?'启用':'停用')+'状态、旧缓存和原来源',async t=>{
  const f=await initial(t),market=json(f.manifest);
  const old=readFileSync(path.join(f.source,start));
  market.plugins[0].extra={retained:true};
  put(f.manifest,market);
  f.entries[0].enabled=enabled;
  const result=await f.update();
  assert.equal(result.exitCode,enabled?0:16);
  assert.match(result.message,enabled?/已更新/:/保持停用/);
  assert.deepEqual(f.calls,['list','update','list']);
  assert.equal(json(f.manifest).plugins[0].extra.retained,true);
  assert.equal(json(path.join(f.source,meta)).version,'1.4.1');
  assert.equal(json(path.join(f.cache('1.4.1'),meta)).version,'1.4.1');
  assert.deepEqual(readFileSync(path.join(f.cache('1.4.0'),start)),old);
  const [saved]=readdirSync(f.state);
  assert.deepEqual(readFileSync(path.join(f.state,saved,'previous',start)),old);
  f.calls.length=0;
  assert.equal((await f.update()).exitCode,enabled?0:16);
  assert.deepEqual(f.calls,['list']);
});

test('同版可从完好缓存状态修复缺失来源与注册，不重装',async t=>{
  const f=await initial(t);
  renameSync(f.source,path.join(f.base,'previous-source'));
  renameSync(f.known,path.join(f.base,'previous-registry'));
  assert.equal((await f.start()).exitCode,0);
  assert.deepEqual(f.calls,['list','add','list']);
  assert.equal(json(path.join(f.source,meta)).version,'1.4.0');
});

test('版本比较按数值排列预发布号，正式版优先于最高预发布号',async t=>{
  const f=fixture(t);
  for(const v of ['1.4.0-beta.9','1.4.0-beta.10','1.4.0']){
    assert.equal((await f.start({root:bundle(f.base,v)})).exitCode,0);
  }
  f.calls.length=0;
  await fails(f.start({root:bundle(f.base,'1.4.0-beta.999')}),13);
  assert.equal(f.entries[0].version,'1.4.0');
  assert.equal(f.calls.includes('update'),false);
});

// Pin the actual major-version boundary independently of the next release.
// Only these self-contained fixtures use the byte snapshot: f.config is the
// fresh simulated profile, with no links or host-provided file paths.
const beta14='1.4.0-beta.1',release20='2.0.0';
function installationSnapshot(f){
  const files=readdirSync(f.config,{recursive:true}).sort().map(relative=>{
    const file=path.join(f.config,relative);
    return [relative,statSync(file).isFile()?sha(readFileSync(file)):null];
  });
  return {files,entries:structuredClone(f.entries)};
}

for(const enabled of [true,false])test('1.4.0-beta.1 升至 2.0.0，保留'+(enabled?'启用':'停用')+'状态且拒绝降级',async t=>{
  const f=fixture(t),old=bundle(f.base,beta14),release=bundle(f.base,release20);
  assert.equal((await f.start({root:old})).exitCode,0);
  f.entries[0].enabled=enabled;
  f.calls.length=0;
  const result=await f.start({root:release});
  assert.equal(result.exitCode,enabled?0:16);
  assert.match(result.message,enabled?/2\.0\.0.*已更新/:/2\.0\.0.*保持停用/);
  assert.deepEqual(f.calls.splice(0),['list','update','list']);
  assert.deepEqual(f.entries,[{id:pluginId,version:release20,enabled,scope:'user',installPath:f.cache(release20)}]);
  assert.equal(json(f.manifest).plugins[0].version,release20);
  const [change]=readdirSync(f.state);
  for(const [root,destinations] of [
    [old,[f.cache(beta14),path.join(f.state,change,'previous')]],
    [release,[f.source,f.cache(release20)]],
  ]){
    for(const {name,sha256} of json(path.join(root,'setup','contents.json')).files)
      for(const dir of destinations)assert.equal(sha(readFileSync(path.join(dir,name))),sha256);
  }
  const before=installationSnapshot(f);
  for(const root of [old,bundle(f.base,'2.0.0-beta.999')]){
    await fails(f.start({root}),13);
    assert.deepEqual(installationSnapshot(f),before);
  }
  assert.ok(f.calls.every(name=>name==='list'));
});

test('旧市场索引且安装源缺失时，仍以宿主已安装的 2.0.0 阻止回退到测试版',async t=>{
  const f=fixture(t),old=bundle(f.base,beta14);
  assert.equal((await f.start({root:bundle(f.base,release20)})).exitCode,0);
  renameSync(f.source,path.join(f.base,'暂存的完整来源'));
  const market=json(f.manifest);
  market.plugins[0].version=beta14;
  put(f.manifest,market);
  const before=installationSnapshot(f);
  f.calls.length=0;
  await fails(f.start({root:old}),13);
  assert.deepEqual(f.calls,['list']);
  assert.deepEqual(installationSnapshot(f),before);
});

test('1.4.0-beta.1 中断后保留恢复标记，由原包完成停用核验，再升级 2.0.0',async t=>{
  const f=fixture(t),old=bundle(f.base,beta14),release=bundle(f.base,release20);
  assert.equal((await f.start({root:bundle(f.base,'1.3.0-beta.7')})).exitCode,0);
  f.entries[0].enabled=false;
  f.calls.length=0;
  // A host may enable its new copy before the installer can verify the
  // result. The interrupted transaction is now the only record of the opt-out.
  f.intercept=(name,proceed)=>{
    if(name==='update'){
      const result=proceed();
      f.entries[0].enabled=true;
      return result;
    }
    if(name==='list'&&f.entries[0].version===beta14)return failure;
  };
  await fails(f.start({root:old}),15);
  f.intercept=undefined;
  assert.deepEqual(f.calls.splice(0),['list','update','list']);
  const [change]=readdirSync(f.state),pending=path.join(f.state,change,'pending.json');
  assert.equal(json(pending).version,beta14);
  assert.equal(json(pending).disabled,true);
  const interrupted=installationSnapshot(f);
  await fails(f.start({root:release}),13);
  assert.deepEqual(f.calls.splice(0),['list']);
  assert.deepEqual(installationSnapshot(f),interrupted);
  assert.equal((await f.start({root:old})).exitCode,16);
  assert.deepEqual(f.calls.splice(0),['list','disable','list']);
  assert.equal(existsSync(pending),false);
  assert.equal(f.entries[0].enabled,false);
  assert.equal((await f.start({root:release})).exitCode,16);
  assert.deepEqual(f.calls,['list','update','list']);
  assert.deepEqual(f.entries,[{id:pluginId,version:release20,enabled:false,scope:'user',installPath:f.cache(release20)}]);
  assert.equal(json(path.join(f.source,meta)).version,release20);
  assert.equal(json(path.join(f.cache(beta14),meta)).version,beta14);
});

test('升级到 2.0.0 在复制前中断，同版本不同内容的包不得接管，原包可继续',async t=>{
  const f=fixture(t),release=bundle(f.base,release20);
  assert.equal((await f.start({root:bundle(f.base,beta14)})).exitCode,0);
  f.calls.length=0;
  const p=paths(f),payload=readBundle(release,platform),market=inventory(p,payload);
  const installed={version:beta14,cache:f.cache(beta14),enabled:true};
  const prior=await examine(p,payload,installed,market.listed);
  transaction(p,payload,market,prior,installed); // Stop after writing pending.json, before publish().
  const interrupted=installationSnapshot(f);
  const other=bundle(path.join(f.base,'另一次构建'),release20);
  const index=path.join(other,'setup','contents.json'),contents=json(index);
  const bytes=Buffer.from('// runWorkBuddyServer 2.0.0 rebuilt');
  put(path.join(other,'ineln',start),bytes);
  Object.assign(contents.files.find(item=>item.name===start),{size:bytes.length,sha256:sha(bytes)});
  put(index,contents);
  await fails(f.start({root:other}),13);
  assert.deepEqual(f.calls.splice(0),['list']);
  assert.deepEqual(installationSnapshot(f),interrupted);
  assert.equal((await f.start({root:release})).exitCode,0);
  assert.deepEqual(f.calls,['list','update','list']);
  assert.equal(f.entries[0].version,release20);
  assert.deepEqual(readFileSync(path.join(f.cache(release20),start)),readFileSync(path.join(release,'ineln',start)));
  assert.ok(!readdirSync(f.state,{recursive:true}).some(file=>path.basename(file)==='pending.json'));
});

test('安装包先于定位检查，拒绝路径穿越、重名、平台不符和内容改动',async t=>{
  const f=fixture(t),data=json(f.contents),first=data.files[0];
  for(const contents of [
    {...data,os:platform==='win32'?'darwin':'win32'},
    {...data,files:[...data.files,{...first,name:'../other'}]},
    {...data,files:[...data.files,{...first,name:first.name.toUpperCase()}]},
  ]){
    put(f.contents,contents);
    await fails(f.start(),12);
  }
  put(f.contents,data);
  const file=path.join(f.root,'ineln',start),changed=readFileSync(file);
  changed[0]^=1;
  put(file,changed);
  await fails(f.start(),12);
  assert.equal(f.located,0);
  assert.equal(existsSync(f.config),false);
});

if(platform==='darwin')test('macOS 运行时缺少执行权限时挡在安装前',async t=>{
  const f=fixture(t);
  chmodSync(path.join(f.root,'ineln/runtime/x64/node'),0o644);
  await fails(f.start(),12);
  assert.equal(f.located,0);
});

test('外来同名、重复、越权范围和安装路径不符均不写市场',async t=>{
  const f=fixture(t);
  const expected={id:pluginId,version:'1.4.0',enabled:true,scope:'user',installPath:f.cache('1.4.0')};
  for(const entries of [
    [{...expected,id:'ineln@other'}],[expected,{...expected,id:'INELN@other'}],
    [{...expected,scope:'project'}],[{...expected,enabled:'true'}],[{...expected,installPath:f.base}],
  ]){
    f.entries=entries;
    await fails(f.start(),13);
    assert.deepEqual(f.calls.splice(0),['list']);
    assert.equal(existsSync(f.manifest),false);
    assert.equal(existsSync(f.source),false);
  }
});

test('拒绝指向其他位置的注册、伪装成目标的市场条目和同名来源',async t=>{
  const f=fixture(t);
  put(f.known,{[marketName]:{source:{source:'directory',path:f.base},installLocation:f.base}});
  await fails(f.start(),13);
  put(f.known,{});
  for(const entry of [{name:'ineln',source:'./other'},{name:'other',source:{path:'./ineln'}},
    {name:'INELN',source:'./ineln'},{name:'ineln',source:'./ineln',version:'1.5.0'}]){
    const market={name:marketName,plugins:[entry]};
    put(f.manifest,market);
    await fails(f.start(),13);
    assert.deepEqual(json(f.manifest),market);
  }
  assert.deepEqual(f.calls,[]);
  put(f.manifest,{name:marketName,plugins:[]});
  put(path.join(f.source,meta),{name:'ineln',version:'1.0.0'});
  put(path.join(f.source,start),'// foreign');
  await fails(f.start(),13);
  assert.deepEqual(f.calls,['list']);
  assert.equal(readFileSync(path.join(f.source,start),'utf8'),'// foreign');
});

test('拒绝配置根冲突、路径回退和链接目录，不改链接目标',async t=>{
  const f=fixture(t);
  for(const config of [f.profile,f.config+path.sep+'..'+path.sep+'other'])await fails(f.start({config}),13);
  const outside=path.join(f.base,'other');
  mkdirSync(outside);
  mkdirSync(f.config);
  symlinkSync(outside,f.plugins,'junction');
  await fails(f.start(),13);
  assert.deepEqual(readdirSync(outside),[]);
  assert.deepEqual(f.calls,[]);
});

test('拒绝硬链接注册文件和被占用的目标缓存',async t=>{
  const f=fixture(t),external=path.join(f.base,'other.json');
  put(external,{});
  mkdirSync(f.plugins,{recursive:true});
  linkSync(external,f.known);
  await fails(f.start(),13);
  assert.deepEqual(json(external),{});
  renameSync(f.known,path.join(f.base,'linked'));
  const marker=path.join(f.cache('1.4.0'),'other.txt');
  put(marker,'original');
  await fails(f.start(),13);
  assert.equal(readFileSync(marker,'utf8'),'original');
  assert.deepEqual(f.calls,[]);
});

test('已有安装即便同版也重验来源和缓存，拒绝等长改动',async t=>{
  const f=await initial(t);
  for(const root of [f.source,f.cache('1.4.0')]){
    const file=path.join(root,start),original=readFileSync(file),changed=Buffer.from(original);
    changed[0]^=1;
    put(file,changed);
    await fails(f.start(),13);
    assert.deepEqual(readFileSync(file),changed);
    put(file,original);
  }
  assert.ok(f.calls.every(name=>name==='list'));
});

for(const current of [false,true])test((current?'同版':'首次')+'查询期间出现外来注册，不沿用过期快照',async t=>{
  const f=current?await initial(t):fixture(t);
  const external={[marketName]:{source:{source:'directory',path:f.base},installLocation:f.base}};
  f.intercept=name=>{if(name==='list'&&f.calls.length===1)put(f.known,external);};
  await fails(f.start(),13);
  assert.deepEqual(json(f.known),external);
  assert.deepEqual(f.calls,['list']);
});

test('并发安装在读宿主及写来源之前被锁挡住，结束时不清除被改写的锁',async t=>{
  const f=fixture(t),lock=path.join(f.state,'install.lock');
  put(lock,{pid:process.pid});
  await fails(f.start(),17);
  assert.deepEqual(f.calls,[]);
  assert.deepEqual(json(lock),{pid:process.pid});
  renameSync(lock,path.join(f.base,'held'));
  f.intercept=name=>{if(name==='install')put(lock,{other:true});};
  assert.equal((await f.start()).exitCode,0);
  assert.deepEqual(json(lock),{other:true});
});

test('宿主列表失败、被终止或响应无效都不发起安装，报错不回显原始输出',async t=>{
  const f=fixture(t);
  for(const result of [failure,{...ok('[]'),error:Error('fixture-private')},
    {...ok('[]'),signal:'SIGTERM'},ok('invalid fixture-private'),ok('{}'),ok('[{}]')]){
    f.intercept=()=>result;
    await fails(f.start(),11);
    assert.deepEqual(f.calls.splice(0),['list']);
    assert.equal(existsSync(f.manifest),false);
  }
  assert.equal(report(Error(f.base)).exitCode,15);
  assert.ok(!report(Error(f.base)).message.includes(f.base));
});

test('市场添加返回成功但未注册时不安装，移除本次新建的来源和清单',async t=>{
  const f=fixture(t);
  f.intercept=name=>name==='add'?ok('not registered'):undefined;
  await fails(f.start(),14);
  assert.deepEqual(f.calls,['list','add']);
  assert.equal(existsSync(f.source),false);
  assert.equal(existsSync(f.manifest),false);
  assert.deepEqual(readdirSync(f.state,{recursive:true}),[]);
});

test('安装退出 0 但未生效，保留有效空市场，重试不重复添加市场',async t=>{
  const f=fixture(t);
  f.intercept=name=>name==='install'?ok('error'):undefined;
  await fails(f.start(),14);
  assert.deepEqual(f.calls.splice(0),['list','add','install','list']);
  assert.deepEqual(json(f.manifest).plugins,[]);
  assert.equal(existsSync(f.source),false);
  f.intercept=undefined;
  assert.equal((await f.start()).exitCode,0);
  assert.deepEqual(f.calls,['list','install','list']);
});

test('更新非零退出且未生效，逐字节恢复旧市场与来源，不修改已安装缓存',async t=>{
  const f=await initial(t);
  const original=Buffer.from(JSON.stringify(json(f.manifest))+'\r\n');
  put(f.manifest,original);
  const old=readFileSync(path.join(f.source,start));
  f.intercept=name=>name==='update'?failure:undefined;
  await fails(f.update(),14);
  assert.deepEqual(f.calls,['list','update','list']);
  assert.deepEqual(readFileSync(f.manifest),original);
  assert.deepEqual(readFileSync(path.join(f.source,start)),old);
  assert.deepEqual(readFileSync(path.join(f.cache('1.4.0'),start)),old);
  assert.deepEqual(readdirSync(f.state,{recursive:true}),[]);
});

test('更新实际已生效但命令退出非零，按重新核验的完整结果判定，不重发',async t=>{
  const f=await initial(t);
  f.intercept=(name,proceed)=>{if(name==='update'){proceed();return failure;}};
  assert.equal((await f.update()).exitCode,0);
  assert.deepEqual(f.calls,['list','update','list']);
});

test('更新后状态无法读取，保留两版完整来源，重试只核验',async t=>{
  const f=await initial(t);
  f.intercept=name=>name==='list'&&f.calls.includes('update')?failure:undefined;
  await fails(f.update(),15);
  assert.deepEqual(f.calls.splice(0),['list','update','list']);
  assert.equal(json(path.join(f.source,meta)).version,'1.4.1');
  const [backup]=readdirSync(f.state);
  assert.equal(json(path.join(f.state,backup,'previous',meta)).version,'1.4.0');
  f.intercept=undefined;
  assert.equal((await f.update()).exitCode,0);
  assert.deepEqual(f.calls,['list']);
});

for(const staged of [false,true])test('宿主切换前中断后继续更新 · '+(staged?'刚移走旧来源':'已发布新来源'),async t=>{
  const f=await initial(t),p=paths(f),payload=readBundle(f.next,platform);
  const installed={version:'1.4.0',cache:f.cache('1.4.0'),enabled:true};
  const market=inventory(p,payload),prior=await examine(p,payload,installed,market.listed);
  const old=readFileSync(path.join(f.source,start));
  // Simulate a stopped process. Neither confirm() nor finish() gets to run.
  transaction(p,payload,market,prior,installed).publish();
  const [change]=readdirSync(f.state);
  assert.match(change,/^change-[a-z0-9]{6}$/i);
  const folder=path.join(f.state,change),pending=path.join(folder,'pending.json');
  const stage=path.join(folder,'new'),previous=path.join(folder,'previous',start);
  assert.equal(existsSync(pending),true);
  assert.deepEqual(readFileSync(previous),old);
  if(staged){
    // Recreate the instant between the two renames, before writing the index.
    assert.equal(realpathSync.native(folder),folder);
    assert.equal(realpathSync.native(f.source),f.source);
    renameSync(f.source,stage);
    put(f.manifest,market.before);
  }
  assert.equal(f.entries[0].version,'1.4.0');
  assert.equal((await f.update()).exitCode,0);
  assert.deepEqual(f.calls,['list','update','list']);
  assert.equal(f.entries[0].version,'1.4.1');
  assert.equal(json(f.manifest).plugins[0].version,'1.4.1');
  assert.equal(json(path.join(f.source,meta)).version,'1.4.1');
  assert.deepEqual(readFileSync(previous),old);
  assert.equal(existsSync(pending),false);
  assert.equal(existsSync(stage),false);
});

test('更新后宿主报告新版但缓存不完整，不宣布成功或自动降级',async t=>{
  const f=await initial(t);
  f.intercept=(name,proceed)=>{
    if(name==='update'){
      proceed();
      put(path.join(f.cache('1.4.1'),start),'changed');
      return failure;
    }
  };
  await fails(f.update(),15);
  assert.deepEqual(f.calls,['list','update','list']);
  assert.equal(json(path.join(f.source,meta)).version,'1.4.1');
  assert.equal(f.entries[0].version,'1.4.1');
});

for(const outcome of ['生效','未生效','命令失败'])test('宿主升级时擅自启用，按用户范围恢复停用并复查 · '+outcome,async t=>{
  const f=await initial(t);
  const effective=outcome==='生效';
  f.entries[0].enabled=false;
  f.intercept=(name,proceed)=>{
    if(name==='update'){
      const result=proceed();
      f.entries[0].enabled=true;
      return result;
    }
    if(name==='disable'&&!effective)return outcome==='命令失败'?failure:ok('done');
  };
  if(effective){
    const result=await f.update();
    assert.equal(result.exitCode,16);
    assert.match(result.message,/保持停用/);
  }else await fails(f.update(),15);
  assert.deepEqual(f.calls,['list','update','list','disable',...(outcome==='命令失败'?[]:['list'])]);
  assert.equal(f.entries[0].enabled,!effective);
  assert.equal(f.entries[0].version,'1.4.1');
});

for(const during of ['list','update'])test('市场被其他进程修改，不覆盖并发变更 · '+during,async t=>{
  const f=await initial(t);
  let concurrent;
  f.intercept=name=>{
    if(name===during&&!concurrent){
      concurrent={...json(f.manifest),external:'keep'};
      put(f.manifest,concurrent);
    }
    if(name==='update')return failure;
  };
  const before=during==='list';
  await fails(f.update(),before?14:15);
  assert.deepEqual(json(f.manifest),concurrent);
  assert.equal(json(path.join(f.source,meta)).version,before?'1.4.0':'1.4.1');
  assert.equal(f.entries[0].version,'1.4.0');
  assert.deepEqual(f.calls,before?['list']:['list','update','list']);
});
