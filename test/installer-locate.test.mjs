import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {locateWorkBuddy} from '../integrations/workbuddy/installer/locate.mjs';

function sandbox(t){
  const base=realpathSync.native(tmpdir()),root=mkdtempSync(path.join(base,'ineln-locate-'));
  t.after(()=>{
    assert.equal(realpathSync.native(root),root);
    assert.equal(path.dirname(root),base);
    assert.match(path.basename(root),/^ineln-locate-[a-z0-9]+$/i);
    rmSync(root,{recursive:true,maxRetries:4});
  });
  return {root,profile:path.join(root,'个人'),localAppData:path.join(root,'用户 应用'),
    programFiles:[path.join(root,'Program Files')],applications:path.join(root,'Applications'),
    platform:'win32',readRegistry:()=>undefined};
}
function file(...parts){
  const name=path.join(...parts);
  mkdirSync(path.dirname(name),{recursive:true});
  writeFileSync(name,'fixture only',{flag:'wx'});
  return name;
}
function cli(dir){
  return file(dir,'app.asar.unpacked','cli','dist','codebuddy-lite-wb.mjs');
}
function version(app,name,{host=true,tool=true}={}){
  const dir=path.join(path.dirname(app),'versions',name);
  if(host)file(dir,'WorkBuddy-app.exe');
  if(tool)return cli(path.join(dir,'resources'));
}
const command=app=>'"'+app+'" "%1"';
const error=(options,exitCode)=>assert.throws(()=>locateWorkBuddy(options),{exitCode});

test('HKCU 先于 HKLM，中文及空格路径可用，只选有宿主的最新正式版本',t=>{
  const options=sandbox(t),hives=[];
  const app=file(options.root,'中文 安装','WorkBuddy.exe');
  const other=file(options.root,'other','WorkBuddy.exe');
  version(other,'20.0.0');
  for(const name of ['.5.13.2.stub','5.9.12','5.10.0-rc.11','5.10.0-rc.2','5.11.bad','05.80.0'])
    version(app,name);
  version(app,'6.0.0',{host:false});
  const expected=version(app,'5.10.0');
  const found=locateWorkBuddy({...options,readRegistry(hive){
    hives.push(hive);
    return Buffer.from('\r\nHKEY\r\n    (默认)    REG_SZ    '+command(hive==='HKCU'?app:other)+'\r\n\r\n');
  }});
  assert.deepEqual(found,{app,cli:expected});
  assert.deepEqual(hives,['HKCU']);
});

test('中文 Windows 注册表输出兼容 CP936，旧式平铺安装也可定位',t=>{
  const options=sandbox(t);
  if(Buffer.byteLength(options.root)!==options.root.length)return t.skip('临时根路径无法用内置的单字节夹具表示');
  const app=file(options.root,'中文','WorkBuddy.exe');
  const expected=cli(path.join(path.dirname(app),'resources'));
  const row=Buffer.concat([Buffer.from('\r\n    ('),Buffer.from('c4acc8cf','hex'),
    Buffer.from(')    REG_SZ    '+command(app).split('中文')[0]),Buffer.from('d6d0cec4','hex'),
    Buffer.from(command(app).split('中文')[1]+'\r\n')]);
  assert.deepEqual(locateWorkBuddy({...options,readRegistry:()=>row}),{app,cli:expected});
});

test('拒绝拼接命令，失效的 HKCU 回退 HKLM，预发布序号按数值排序',t=>{
  const options=sandbox(t);
  const app=file(options.root,'known','WorkBuddy.exe');
  const other=file(options.root,'other','WorkBuddy.exe');
  version(other,'1.0.0');
  version(app,'5.10.0-rc.2');
  const expected=version(app,'5.10.0-rc.10');
  for(const bad of [command(other)+' && exit','"'+other+'" /other "%1"',command(other+'.bak'),
    command(path.join(options.root,'gone','WorkBuddy.exe')),undefined]){
    const found=locateWorkBuddy({...options,readRegistry:hive=>hive==='HKCU'?bad:command(app)});
    assert.deepEqual(found,{app,cli:expected});
  }
});

test('标准安装位置均可发现，手选仅检查指定应用，不读取注册表或回退',t=>{
  const options=sandbox(t);
  for(const base of [options.programFiles[0],options.localAppData,path.join(options.localAppData,'Programs')]){
    const app=file(base,'WorkBuddy','WorkBuddy.exe');
    const expected=version(app,'5.13.2');
    assert.deepEqual(locateWorkBuddy({...options,readRegistry(){throw Error('不可用');}}),{app,cli:expected});
  }
  let calls=0;
  const selected={...options,readRegistry(){calls++;}};
  const app=file(options.root,'手选 应用','workBUDDY.EXE');
  const expected=version(app,'5.0.0');
  assert.deepEqual(locateWorkBuddy({...selected,app}),{app,cli:expected});
  const dir=path.dirname(app),other=file(dir,'WorkBuddy-app.exe');
  for(const wrong of [null,'',dir,other,expected,command(app),'WorkBuddy.exe','foo/WorkBuddy.exe',
    path.join(options.root,'missing','WorkBuddy.exe'),dir+path.sep+'..'+path.sep+'手选 应用'+path.sep+'workBUDDY.EXE',
    'C:WorkBuddy.exe','\\\\server\\share\\WorkBuddy.exe','\\\\?\\C:\\WorkBuddy.exe',
    app+':data',app+path.sep,app+'\0',app+'\n'])
    error({...selected,app:wrong},10);
  assert.equal(calls,0);
});

test('缺少宿主报 10，宿主缺少工具报 11，不借用旧版本或不匹配的脚本',t=>{
  const options=sandbox(t);
  error(options,10);
  const app=file(options.root,'WorkBuddy.exe');
  error({...options,app},11);
  version(app,'5.11.8',{host:false});
  error({...options,app},11);
  version(app,'5.12.9');
  version(app,'5.13.0',{tool:false});
  file(options.root,'versions','5.13.0','resources','app.asar.unpacked','cli','dist','codebuddy-lite.mjs');
  error({...options,app},11);
  error({...options,readRegistry:()=>command(app)},11);
});

test('未指定应用数据路径时只在指定用户的标准目录查找',t=>{
  const options={...sandbox(t),localAppData:undefined};
  const app=file(options.profile,'AppData','Local','Programs','WorkBuddy','WorkBuddy.exe');
  const expected=version(app,'5.13.2');
  assert.deepEqual(locateWorkBuddy(options),{app,cli:expected});
  if(process.platform==='win32')assert.deepEqual(locateWorkBuddy({...options,app:app.toLowerCase()}),{app,cli:expected});
});

test('拒绝跨目录链接的应用及 CLI',t=>{
  const options=sandbox(t);
  const app=file(options.root,'安装','WorkBuddy.exe');
  const alias=path.join(options.root,'别名');
  symlinkSync(path.dirname(app),alias,'junction');
  error({...options,app:path.join(alias,'WorkBuddy.exe')},10);
  const external=path.join(options.root,'其他目录');
  cli(external);
  symlinkSync(external,path.join(path.dirname(app),'resources'),'junction');
  error({...options,app},11);
});

test('macOS 只从系统或个人 Applications 以及明确指定的 .app 包定位',t=>{
  const options={...sandbox(t),platform:'darwin'};
  const app=path.join(options.profile,'Applications','WorkBuddy.app');
  const incomplete=path.join(options.root,'缺少宿主','WorkBuddy.app');
  cli(path.join(incomplete,'Contents','Resources'));
  error({...options,app:incomplete},10);
  file(incomplete,'Contents','Info.plist');
  error({...options,app:incomplete},10);
  file(app,'Contents','Info.plist');
  file(app,'Contents','MacOS','WorkBuddy');
  error(options,11);
  const personal=cli(path.join(app,'Contents','Resources'));
  assert.deepEqual(locateWorkBuddy(options),{app,cli:personal});
  const system=path.join(options.applications,'WorkBuddy.app');
  file(system,'Contents','Info.plist');
  file(system,'Contents','MacOS','WorkBuddy');
  const standard=cli(path.join(system,'Contents','Resources'));
  assert.deepEqual(locateWorkBuddy(options),{app:system,cli:standard});
  assert.deepEqual(locateWorkBuddy({...options,app}),{app,cli:personal});
  error({...options,app:personal},10);
  error({...options,app:path.join(options.root,'Other.app')},10);
  error({...options,app:path.join(options.root,'不存在','WorkBuddy.app')},10);
});
