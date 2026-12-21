import {randomUUID} from 'node:crypto';
import {linkSync,mkdtempSync,readdirSync,renameSync,rmdirSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {bindingFile,digest,directory,encoded,fail,isOurs,json,local,marketName,object,pluginMeta,read,
  replaceIfUnchanged,requireSafe,samePath,stageFiles,stat,verifyFiles,version} from './files.mjs';
import {registered} from './host.mjs';

export function paths({profile,config}) {
  const home=local(profile),base=local(config??path.join(home,'.workbuddy'));
  requireSafe(directory(home)&&path.dirname(base)!==base&&!samePath(home,base));
  const plugins=path.join(base,'plugins'),market=path.join(plugins,'marketplaces',marketName);
  return {profile:home,config:base,plugins,market,source:path.join(market,'ineln'),
    manifest:path.join(market,'.codebuddy-plugin','marketplace.json'),state:path.join(base,'.ineln-installer')};
}

export function exclusive({state},work) {
  directory(state,true);
  const lock=path.join(state,'install.lock');
  const entry=encoded({pid:process.pid,owner:randomUUID()});
  // Publish a complete record atomically. Another double-click never sees
  // a zero-byte lock while deciding whether the first installer is alive.
  const acquire=()=>{
    const temp=path.join(state,randomUUID()+'.tmp');
    writeFileSync(temp,entry,{flag:'wx',mode:0o600,flush:true});
    try{linkSync(temp,lock);}finally{unlinkSync(temp);}
  };
  try{acquire();}
  catch(e){
    if(e.code!=='EEXIST')throw e;
    try{
      const old=read(lock,1024),{pid}=json(old);
      if(!Number.isInteger(pid)||pid<1)fail(15);
      try{process.kill(pid,0);fail(17);}catch(error){if(error.code!=='ESRCH')fail(17);}
      replaceIfUnchanged(lock,old,null);
      acquire();
    }catch(error){fail(error.exitCode===17||error.code==='EEXIST'?17:15);}
  }
  return (async()=>{
    try{return await work();}
    finally{if(stat(lock)&&read(lock,1024).equals(entry))unlinkSync(lock);}
  })();
}

const emptyMarket=()=>({name:marketName,description:marketName+' marketplace (auto-generated)',plugins:[]});

// Match the stock register_plugin schema, retaining other plugins and extension
// fields verbatim. WorkBuddy alone owns its installed list, cache and settings.
export function inventory(p,bundle) {
  const before=directory(path.dirname(p.manifest))&&stat(p.manifest)?read(p.manifest):null;
  const data=before?json(before):emptyMarket();
  requireSafe(data?.name===marketName&&Array.isArray(data.plugins)&&data.plugins.every(object));
  const matches=data.plugins.filter(e=>{
    const name=String(e.name).toLowerCase();
    const source=typeof e.source==='string'?e.source:e.source?.path;
    return name==='ineln'||(typeof source==='string'&&
      samePath(path.resolve(p.market,source.replaceAll('\\','/')),p.source));
  });
  const [current]=matches;
  requireSafe(matches.length<=1&&(!current||(current.name==='ineln'&&current.source==='./ineln'&&
    (!current.version||version(current.version)<=version(bundle.version)))));
  const target={name:'ineln',source:'./ineln',description:bundle.description,version:bundle.version};
  const upToDate=!!current&&Object.entries(target).every(([k,value])=>current[k]===value);
  if(current)Object.assign(current,target);
  else data.plugins.push(target);
  return {before,after:upToDate?before:encoded(data),upToDate,listed:!!current};
}

function previousPlugin(dir,bundle){
  requireSafe(directory(path.join(dir,'.codebuddy-plugin'))&&directory(path.join(dir,'scripts')));
  const meta=json(read(path.join(dir,pluginMeta)));
  requireSafe(isOurs(meta)&&version(meta.version)<=version(bundle.version));
  if(meta.version===bundle.version){
    verifyFiles(bundle,dir);
    return {version:meta.version};
  }
  const mcp=json(read(path.join(dir,'mcp.json'))).mcpServers?.ineln;
  requireSafe(mcp?.type==='stdio'&&Array.isArray(mcp.args)&&
    mcp.args.at(-1)==='$'+'{PLUGIN_ROOT}/scripts/start.mjs');
  const file=path.join(dir,bindingFile),privateCopy=!!stat(file);
  requireSafe(mcp.command===(privateCopy?'node':bundle.platform==='win32'?'./runtime/node.exe':'./runtime/node'));
  requireSafe(read(path.join(dir,'scripts/start.mjs')).includes('runWorkBuddyServer'));
  const binding=privateCopy?json(read(file,65536)):undefined;
  requireSafe(!privateCopy||(object(binding)&&binding.format==='ineln-workbuddy-v1'));
  return {version:meta.version,binding};
}

// A personal build stores the identity of a library in its plugin folder.
// Verify the existing anchor first. The public workspace resolver persists
// just that identity while the previous source is still in its original place.
async function pin(p,bundle,owner) {
  try{
    requireSafe(samePath(p.config,path.join(p.profile,'.workbuddy'))&&
      ['home','absolute'].includes(owner?.base)&&typeof owner.workspace==='string'&&
      owner.workspace.length>0&&!owner.workspace.split(/[\\/]/).includes('..')&&
      path.isAbsolute(owner.workspace)===(owner.base==='absolute'));
    const root=local(owner.base==='home'?path.join(p.profile,owner.workspace):owner.workspace);
    requireSafe(directory(root));
    const module=name=>import(pathToFileURL(path.join(bundle.source,'scripts','src',name)).href);
    const {createBinding}=await module('workbuddy-binding.mjs');
    requireSafe(JSON.stringify(createBinding(root,{profile:p.profile}))===JSON.stringify(owner));
    const {personalWorkspace}=await module('personal-workspace.mjs');
    const saved=personalWorkspace({profile:p.profile,platform:bundle.platform});
    requireSafe(samePath(saved,root));
  }catch{fail(13);}
}

export async function examine(p,bundle,installed,listed,retry){
  const prior=directory(p.source)?previousPlugin(p.source,bundle):null;
  requireSafe(!prior||listed||prior.version===bundle.version);
  if(installed){
    requireSafe(version(installed.version)<=version(bundle.version)&&directory(installed.cache));
    const cache=previousPlugin(installed.cache,bundle);
    requireSafe(cache.version===installed.version&&(!cache.binding||
      JSON.stringify(cache.binding)===JSON.stringify(prior?.binding??retry?.previous?.binding)));
    if(installed.version===bundle.version)requireSafe(!prior||prior.version===bundle.version);
  }
  if(prior?.binding)await pin(p,bundle,prior.binding);
  if(retry?.previous?.binding)await pin(p,bundle,retry.previous.binding);
  return prior;
}

// A partial copy may be left by an interrupted upgrade. Only remove files
// named by this exact release. Never recursively delete a marketplace or cache.
function clearStage(p,folder,bundle){
  const stage=path.join(folder,'new');
  if(!stat(stage))return;
  requireSafe(path.dirname(folder)===p.state&&directory(stage));
  const dirs=new Set();
  for(const {name} of bundle.files){
    const file=path.join(stage,name);
    for(let d=path.dirname(file);d!==stage;d=path.dirname(d))dirs.add(d);
    if(!directory(path.dirname(file))||!stat(file))continue;
    const info=stat(file);
    requireSafe(info.isFile()&&info.nlink===1);
    unlinkSync(file);
  }
  for(const dir of [...dirs].sort((a,b)=>b.length-a.length))if(directory(dir))rmdirSync(dir);
  rmdirSync(stage);
}

const fingerprint=prior=>prior?digest(encoded(prior)):null;
function marker(bundle,prior,installed){
  return {format:1,version:bundle.version,contents:digest(encoded(bundle.files)),prior:fingerprint(prior),
    installed:installed?.version??null,disabled:installed?.enabled===false};
}

// A crash can occur on either side of a source rename or the host command.
// Resume only our own, verified change. The marker contains no paths, plugin
// settings or library content. It cannot redirect a rename to another folder.
export function recover(p,bundle,installed) {
  let retry;
  for(const name of readdirSync(p.state)){
    if(!/^change-[a-zA-Z0-9]{6}$/.test(name))continue;
    const folder=path.join(p.state,name),file=path.join(folder,'pending.json');
    if(!directory(folder)||!stat(file))continue;
    const raw=read(file,2048),data=json(raw);
    requireSafe(!retry&&data?.format===1&&data.version===bundle.version&&
      data.contents===digest(encoded(bundle.files))&&typeof data.disabled==='boolean'&&
      (data.installed===null||version(data.installed)<=version(bundle.version))&&
      [data.installed,bundle.version].includes(installed?.version??null));
    retry={folder,raw,disabled:data.disabled};
  }
  if(!retry)return;
  const {folder,raw}=retry,data=json(raw),old=path.join(folder,'previous');
  clearStage(p,folder,bundle);
  if(directory(old)){
    const previous=previousPlugin(old,bundle);
    requireSafe(fingerprint(previous)===data.prior&&previous.version!==bundle.version);
    if(!stat(p.source)){
      // The process ended between moving the old source and publishing the new.
      requireSafe(installed?.version!==bundle.version);
      renameSync(old,p.source);
    }else{
      verifyFiles(bundle,p.source);
      retry.previous=previous;
    }
  }else{
    const current=directory(p.source)?previousPlugin(p.source,bundle):null;
    requireSafe(data.prior===fingerprint(current)||(data.prior===null&&current?.version===bundle.version));
  }
  return retry;
}

export function transaction(p,bundle,market,prior,installed,retry) {
  const folder=retry?.folder??mkdtempSync(path.join(p.state,'change-'));
  const file=path.join(folder,'pending.json');
  const raw=retry?.raw??encoded(marker(bundle,prior,installed));
  if(!retry)replaceIfUnchanged(file,null,raw);
  const stage=path.join(folder,'new'),old=path.join(folder,'previous');
  let moved=false,published=false,wrote=false;
  return {
    publish(){
      if(prior?.version!==bundle.version){
        stageFiles(bundle,stage);
        if(prior){
          const current=previousPlugin(p.source,bundle);
          requireSafe(JSON.stringify(current)===JSON.stringify(prior));
          renameSync(p.source,old);
          moved=true;
        }
        requireSafe(!stat(p.source));
        renameSync(stage,p.source);
        published=true;
      }
      if(!market.upToDate){
        replaceIfUnchanged(p.manifest,market.before,market.after);
        wrote=true;
      }
    },
    confirm(){replaceIfUnchanged(file,raw,null);},
    revert(){
      // Do not roll back over another process's edits.
      if(retry?.previous)fail(15);
      if(wrote)requireSafe(read(p.manifest).equals(market.after));
      if(published)verifyFiles(bundle,p.source);
      if(published)renameSync(p.source,stage);
      if(moved){
        requireSafe(!stat(p.source));
        renameSync(old,p.source);
      }
      if(wrote){
        // An empty, already registered directory must remain a valid market.
        const fallback=market.before??(registered(p.plugins,p.market)?encoded(emptyMarket()):null);
        replaceIfUnchanged(p.manifest,market.after,fallback);
      }
    },
    finish(){
      clearStage(p,folder,bundle);
      if(!readdirSync(folder).length)rmdirSync(folder);
    },
  };
}
