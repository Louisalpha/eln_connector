// Storage shared by the installer and its release verifier. Only the payload's
// manifest can supply copy paths. Installation never enumerates a record library.
import {createHash,randomUUID} from 'node:crypto';
import {chmodSync,closeSync,constants,copyFileSync,fstatSync,lstatSync,mkdirSync,
  openSync,readdirSync,readFileSync,readSync,realpathSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';

export const marketName='workbuddy-plugins-local';
export const pluginId='ineln@'+marketName;
export const pluginMeta='.codebuddy-plugin/plugin.json';
export const bindingFile='scripts/binding.json';
export const stat=file=>lstatSync(file,{throwIfNoEntry:false});
export const samePath=(a,b)=>typeof a==='string'&&typeof b==='string'&&path.isAbsolute(a)&&
  path.isAbsolute(b)&&!path.relative(a,b);
export const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
export const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
export const fail=exitCode=>{throw Object.assign(Error('ineln-setup'),{exitCode});};
export const requireSafe=condition=>{if(!condition)fail(13);};

export function local(file) {
  requireSafe(typeof file==='string'&&file.isWellFormed()&&path.isAbsolute(file)&&
    !/^[\\/]{2}|[\x00-\x1f]/.test(file)&&!file.split(/[\\/]/).includes('..')&&
    (process.platform!=='win32'||(/^[a-z]:[\\/]/i.test(file)&&!file.slice(2).includes(':'))));
  return path.normalize(file);
}

// Reject links along the entire destination path, including dangling ones.
export function directory(file,create=false) {
  const target=local(file);
  let dir=path.parse(target).root;
  for(const part of target.slice(dir.length).split(path.sep)){
    if(!part)continue;
    dir=path.join(dir,part);
    let info=stat(dir);
    if(!info){
      if(!create)return false;
      try{mkdirSync(dir,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}
      info=lstatSync(dir);
    }
    requireSafe(info.isDirectory()&&!info.isSymbolicLink());
  }
  requireSafe(samePath(realpathSync.native(target),target));
  return true;
}

function regular(file,limit){
  const info=lstatSync(file);
  requireSafe(info.isFile()&&info.nlink===1&&info.size<=limit&&samePath(realpathSync.native(file),file));
  return info;
}
export function read(file,limit=4*1024*1024) {
  const before=regular(file,limit);
  const data=readFileSync(file);
  requireSafe(data.length===before.size&&data.length<=limit);
  return data;
}
export const json=data=>JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(data));
export const encoded=value=>Buffer.from(JSON.stringify(value,null,2)+'\n');
export function replaceIfUnchanged(file,before,after) {
  const same=()=>before===null?!stat(file):stat(file)&&read(file).equals(before);
  requireSafe(same());
  if(after===null){unlinkSync(file);return;}
  const temp=file+'.'+randomUUID()+'.tmp';
  writeFileSync(temp,after,{flag:'wx',mode:0o600,flush:true});
  try{
    requireSafe(same());
    renameSync(temp,file);
  }finally{if(stat(temp))unlinkSync(temp);}
}

export function version(value) {
  const m=typeof value==='string'&&/^([1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})(?:-beta\.([1-9]\d{0,2}))?$/.exec(value);
  requireSafe(m);
  return (((+m[1])*1000 + (+m[2]))*1000 + (+m[3]))*1001 + Number(m[4]??1000);
}

function hashFile(file,size) {
  const fd=openSync(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try{
    const hash=createHash('sha256');
    const buf=Buffer.allocUnsafe(Math.min(size,1024*1024));
    requireSafe(fstatSync(fd).size===size);
    for(let left=size;left>0;){
      const n=readSync(fd,buf,0,Math.min(left,buf.length),null);
      requireSafe(n>0);
      hash.update(buf.subarray(0,n));
      left-=n;
    }
    requireSafe(fstatSync(fd).size===size);
    return hash.digest('hex');
  }finally{closeSync(fd);}
}

const allowedPath=name=>typeof name==='string'&&name.length<=185&&
  name.split('/').every(p=>/^(?:\.codebuddy-plugin|[a-z0-9_][a-z0-9_.-]*)$/i.test(p)&&!p.endsWith('.'));
export function readBundle(root,platform=process.platform) {
  let bundle;
  try{
    requireSafe(directory(root)&&directory(path.join(root,'setup')));
    const {files,version:v,os}=json(read(path.join(root,'setup','contents.json'),128*1024));
    requireSafe(version(v)&&os===platform&&['win32','darwin'].includes(os)&&
      Array.isArray(files)&&files.length>0&&files.length<=300);
    const seen=new Set();
    let total=0;
    for(const item of files) {
      requireSafe(object(item)&&allowedPath(item.name)&&!seen.has(item.name.toLowerCase())&&
        item.name.toLowerCase()!==bindingFile&&Number.isSafeInteger(item.size)&&item.size>0&&
        (total+=item.size)<350*1024*1024&&/^[0-9a-f]{64}$/.test(item.sha256)&&typeof item.executable==='boolean');
      seen.add(item.name.toLowerCase());
    }
    const source=path.join(root,'ineln');
    bundle={source,files,version:v,platform};
    verifyFiles(bundle,source);
    const manifest=json(read(path.join(source,pluginMeta)));
    const mcp=json(read(path.join(source,'mcp.json'))).mcpServers.ineln;
    const cmd=os==='win32'?'./runtime/node.exe':'./runtime/node';
    requireSafe(isOurs(manifest)&&manifest.version===v&&mcp.type==='stdio'&&mcp.command===cmd&&
      seen.has('scripts/start.mjs')&&seen.has('scripts/src/personal-workspace.mjs')&&seen.has(cmd.slice(2))&&
      (os==='win32'||(seen.has('runtime/arm64/node')&&seen.has('runtime/x64/node'))));
    bundle.description=manifest.description;
  }catch{fail(12);}
  return bundle;
}
export const isOurs=m=>m?.name==='ineln'&&typeof m.description==='string'&&m.description.length>0&&
  m.extensions?.['ai.workbuddy']?.connectors?.some(c=>c.id==='ineln.ineln'&&c.provider==='ineln');

// Refuse unexpected files and extra directories, including caches and private
// bindings. Finder's metadata is never copied, and is harmless on a real Mac.
export function verifyFiles(bundle,root) {
  requireSafe(directory(root));
  const files=new Map(bundle.files.map(item=>[item.name,item]));
  const folders=new Set();
  for(const name of files.keys())
    for(let p=path.posix.dirname(name);p!=='.';p=path.posix.dirname(p))folders.add(p);
  const visit=prefix=>{
    for(const base of readdirSync(path.join(root,prefix))){
      const name=prefix?prefix+'/'+base:base;
      const file=path.join(root,name);
      if(folders.has(name)){
        requireSafe(lstatSync(file).isDirectory());
        visit(name);
      }else{
        if(base==='.DS_Store'&&bundle.platform==='darwin'){regular(file,1024*1024);continue;}
        const item=files.get(name);
        requireSafe(item);
        const info=regular(file,item.size);
        requireSafe(info.size===item.size&&(!item.executable||bundle.platform!=='darwin'||(info.mode&0o100))&&
          hashFile(file,item.size)===item.sha256);
        files.delete(name);
      }
    }
  };
  visit('');
  requireSafe(!files.size);
}

export function stageFiles(bundle,stage) {
  mkdirSync(stage,{mode:0o700});
  for(const {name,executable} of bundle.files){
    const target=path.join(stage,name);
    mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
    copyFileSync(path.join(bundle.source,name),target,constants.COPYFILE_EXCL);
    if(bundle.platform==='darwin')chmodSync(target,executable?0o755:0o644);
  }
  verifyFiles(bundle,stage);
}
