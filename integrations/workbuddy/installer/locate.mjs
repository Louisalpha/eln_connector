import {spawnSync} from 'node:child_process';
import {lstatSync,readdirSync,realpathSync} from 'node:fs';
import {userInfo} from 'node:os';
import path from 'node:path';

const tool=['app.asar.unpacked','cli','dist','codebuddy-lite-wb.mjs'];
const missing='未找到 WorkBuddy。请先安装，或手动选择 WorkBuddy 应用。';
const outdated='此版本的 WorkBuddy 缺少可用的插件安装工具。请更新 WorkBuddy 后重试。';

// Check the raw path before any normalization or filesystem access. Do not
// follow junctions, aliases to a different bundle, or UNC / device paths.
function local(file){
  if(typeof file!=='string'||!file.isWellFormed()||!path.isAbsolute(file)||
      /^[\\/]{2}|[\x00-\x1f"]/.test(file)||file.split(/[\\/]/).some(p=>p==='.'||p==='..'))return false;
  if(process.platform==='win32'){
    if(!/^[a-z]:[\\/]/i.test(file)||/[:<>|?*]/.test(file.slice(2)))return false;
    if(file.split(/[\\/]/).some(p=>/[ .]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p)))return false;
  }
  return true;
}
function checked(file,folder=false){
  if(!local(file)||!folder&&/[\\/]$/.test(file))return;
  try{
    const normalized=path.normalize(file),root=path.parse(normalized).root;
    const parts=normalized.slice(root.length).split(path.sep).filter(Boolean);
    let cursor=root;
    for(const [i,name] of parts.entries()){
      cursor=path.join(cursor,name);
      const stat=lstatSync(cursor);
      if(stat.isSymbolicLink())return;
      if(folder||i<parts.length-1){
        if(!stat.isDirectory())return;
      }else if(!stat.isFile()||!stat.size)return;
    }
    const real=realpathSync.native(cursor);
    if(parts.length&&local(real)&&!path.relative(real,cursor))return real;
  }catch{/* Missing or unreadable installation. */}
}

function registry(hive){
  // No PATH search, shell, environment expansion or executable from a
  // registry value. The usual install folders remain available without reg.
  if(process.platform!=='win32'||!/^c:\\windows$/i.test(process.env.SystemRoot??''))return;
  const system='C:\\Windows',cwd=path.join(system,'System32');
  const reg=checked(path.join(cwd,'reg.exe'));
  if(!reg)return;
  const key=hive+'\\Software\\Classes\\workbuddy\\shell\\open\\command';
  const result=spawnSync(reg,['query',key,'/ve'],{cwd,windowsHide:true,shell:false,
    env:{SystemRoot:system,WINDIR:system},timeout:2500,maxBuffer:65536});
  if(result.status===0)return result.stdout;
}
function launcher(data){
  if(Buffer.isBuffer(data)){
    // reg.exe writes a localized default-value label, often in CP936.
    try{data=new TextDecoder('utf-8',{fatal:true}).decode(data);}
    catch{data=new TextDecoder('gb18030',{fatal:true}).decode(data);}
  }
  if(typeof data!=='string')return;
  if(/[\r\n]/.test(data)){
    const rows=data.trimEnd().split(/\r?\n/);
    const value=/^\s+\S+\s+REG_SZ\s+(.+)$/.exec(rows.pop());
    if(!value||rows.some(line=>line.includes('REG_')))return;
    data=value[1];
  }
  const command=/^(?:"([^"]+)"|([^\s"]+))[ \t]+(?:"%1"|%1)$/.exec(data.trim());
  return command?.[1]??command?.[2];
}

// Compare SemVer identifiers numerically, including prerelease counters.
// Hidden updater directories such as ".5.13.2.stub" are never candidates.
function version(name){
  const m=/^(\d+)\.(\d+)\.(\d+)(?:-([a-z0-9-]+(?:\.[a-z0-9-]+)*))?(?:\+[a-z0-9-]+(?:\.[a-z0-9-]+)*)?$/i.exec(name);
  if(!m)return;
  const ids=[...m.slice(1,4),...(m[4]?.split('.')??[])];
  if(ids.some(id=>/^0\d+$/.test(id)))return;
  return ids.map(id=>/^\d+$/.test(id)?BigInt(id):id);
}
function newest(a,b){
  for(let i=0;i<Math.min(a.parts.length,b.parts.length);i++){
    const x=a.parts[i],y=b.parts[i];
    if(x===y)continue;
    if(typeof x!==typeof y)return typeof x==='string'?-1:1;
    return x>y?-1:1;
  }
  if(a.parts.length===b.parts.length)return a.name<b.name?-1:a.name>b.name?1:0;
  if(a.parts.length===3||b.parts.length===3)return a.parts.length-b.parts.length;
  return b.parts.length-a.parts.length;
}
function windowsTool(app){
  const root=path.dirname(app);
  const versions=path.join(root,'versions');
  if(!lstatSync(versions,{throwIfNoEntry:false}))return checked(path.join(root,'resources',...tool));
  if(!checked(versions,true))return;
  const candidates=readdirSync(versions).map(name=>({name,parts:version(name)})).filter(v=>v.parts);
  for(const {name} of candidates.sort(newest)){
    const host=path.join(versions,name);
    if(!checked(path.join(host,'WorkBuddy-app.exe')))continue;
    // A valid host with missing tools must not borrow a stale version's CLI.
    return checked(path.join(host,'resources',...tool));
  }
}

function homeDirectory(profile){
  if(profile!==undefined)return profile;
  try{return userInfo().homedir;}catch{return undefined;}
}
function localData(profile){
  if(profile===undefined&&process.env.LOCALAPPDATA)return process.env.LOCALAPPDATA;
  const home=homeDirectory(profile);
  if(local(home))return path.join(home,'AppData','Local');
}
function* candidates({platform,app,profile,localAppData,programFiles,applications,readRegistry=registry}){
  if(app!==undefined){yield app;return;}
  if(platform==='win32'){
    for(const hive of ['HKCU','HKLM']){
      try{yield launcher(readRegistry(hive));}catch{/* Continue with known install folders. */}
    }
    const localRoot=localAppData??localData(profile);
    const bases=programFiles??[process.env.ProgramW6432,process.env.ProgramFiles,process.env['ProgramFiles(x86)']];
    const roots=[localRoot,...(Array.isArray(bases)?bases:[bases])];
    if(local(localRoot))roots.unshift(path.join(localRoot,'Programs'));
    for(const base of new Set(roots))if(local(base))yield path.join(base,'WorkBuddy','WorkBuddy.exe');
  }else if(platform==='darwin'){
    const system=applications??'/Applications',home=homeDirectory(profile);
    if(local(system))yield path.join(system,'WorkBuddy.app');
    if(local(home))yield path.join(home,'Applications','WorkBuddy.app');
  }
}

export function locateWorkBuddy(options={}){
  const {platform=process.platform}=options;
  const mac=platform==='darwin',expected=mac?'workbuddy.app':'workbuddy.exe';
  if(mac||platform==='win32'){
    for(const candidate of candidates({...options,platform})){
      if(!local(candidate)||path.basename(candidate).toLowerCase()!==expected)continue;
      const app=checked(candidate,mac);
      if(!app)continue;
      if(mac&&(!checked(path.join(app,'Contents','Info.plist'))||!checked(path.join(app,'Contents','MacOS'),true)))continue;
      let cli;
      try{
        cli=mac?checked(path.join(app,'Contents','Resources',...tool)):windowsTool(app);
      }catch{/* A partially upgraded installation may not have a usable CLI. */}
      if(cli)return {app,cli};
      throw Object.assign(Error(outdated),{exitCode:11});
    }
  }
  throw Object.assign(Error(missing),{exitCode:10});
}
