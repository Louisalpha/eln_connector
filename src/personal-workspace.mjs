import {closeSync,constants,fstatSync,lstatSync,mkdirSync,mkdtempSync,openSync,readSync,
  realpathSync,renameSync,rmdirSync,unlinkSync,writeFileSync} from 'node:fs';
import {userInfo} from 'node:os';
import path from 'node:path';
import {LibraryError} from './library-store.mjs';
import {createBinding} from './workbuddy-binding.mjs';

const legacyScripts='.workbuddy/plugins/marketplaces/workbuddy-plugins-local/ineln/scripts';
const stat=file=>lstatSync(file,{throwIfNoEntry:false});
const settingsError='无法使用当前用户的应用数据文件夹。请检查本机目录和写入权限。';
const defaultError='无法核验本机默认记录库。请检查原记录库是否完整，未新建记录库。';
const savedError='无法打开先前使用的记录库。请恢复原工作区及其绑定后重试，未新建记录库。';
const oldError='无法核验旧版 WorkBuddy 的记录库绑定。请检查原工作区和旧版绑定，未新建记录库。';

// Require an absolute local path before any filesystem access. In particular,
// do not let a dangling junction masquerade as a missing legacy installation.
function local(value) {
  if(typeof value!=='string'||!value.isWellFormed()||!path.isAbsolute(value)||
      /^[\\/]{2}|[\x00-\x1f]/.test(value)||value.split(/[\\/]/).includes('..')||
      (process.platform==='win32'&&(!/^[a-z]:[\\/]/i.test(value)||value.slice(2).includes(':'))))throw Error();
  return path.normalize(value);
}

function directory(value,create=false) {
  const dir=local(value);
  let current=path.parse(dir).root;
  for(const part of dir.slice(current.length).split(path.sep)) {
    if(!part)continue;
    current=path.join(current,part);
    let info=stat(current);
    if(!info) {
      if(!create)return;
      try {mkdirSync(current,{mode:0o700});} catch(e) {if(e.code!=='EEXIST')throw e;}
      info=lstatSync(current);
    }
    if(!info.isDirectory()||info.isSymbolicLink())throw Error();
  }
  const real=realpathSync.native(dir);
  if(path.relative(real,dir))throw Error();
  return real;
}

const stamp=info=>[info.dev,info.ino,info.nlink,info.size,info.mtimeNs,info.ctimeNs].join(':');
function readBinding(file,profile) {
  const before=lstatSync(file,{bigint:true,throwIfNoEntry:false});
  if(!before)return;
  if(!before.isFile()||before.nlink!==1n||before.size<1n||before.size>65536n||
      path.relative(file,realpathSync.native(file)))throw Error();
  const bytes=Buffer.alloc(Number(before.size));
  const fd=openSync(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try {
    const same=()=>stamp(fstatSync(fd,{bigint:true}))===stamp(before);
    if(!same()||readSync(fd,bytes)!==bytes.length||!same()||
        stamp(lstatSync(file,{bigint:true}))!==stamp(before))throw Error();
  } finally {closeSync(fd);}
  const binding=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(bytes));
  const value=binding?.workspace;
  if(typeof value!=='string'||!value||/[\x00-\x1f]/.test(value)||value.split(/[\\/]/).includes('..')||
      !['home','absolute'].includes(binding.base)||path.isAbsolute(value)!==(binding.base==='absolute'))throw Error();
  const root=directory(binding.base==='home'?path.join(profile,value):value);
  if(!root||JSON.stringify(binding)!==JSON.stringify(createBinding(root,{profile})))throw Error();
  return {root,binding};
}

// Only retain the small, verified v1 identity. Never copy the database, a
// private plugin or settings into the distribution. A rename cannot overwrite
// a non-empty directory, even if a second launcher finishes migration first.
function remember(saved,{root,binding},profile) {
  const parent=directory(path.dirname(saved),true);
  const temp=mkdtempSync(path.join(parent,'.workspace-'));
  const file=path.join(temp,'binding.json');
  let published=false;
  try {
    writeFileSync(file,JSON.stringify(binding)+'\n',{flag:'wx',mode:0o600,flush:true});
    try {
      renameSync(temp,saved);
      published=true;
    } catch(e) {
      if(!directory(saved))throw e;
    }
    if(readBinding(path.join(saved,'binding.json'),profile)?.root!==root)throw Error();
    return root;
  } finally {
    if(!published) {
      if(stat(file))unlinkSync(file);
      rmdirSync(temp);
    }
  }
}

function dataFolder(profile,platform) {
  if(platform==='win32')return path.join(profile,'AppData','Local');
  if(platform==='darwin')return path.join(profile,'Library','Application Support');
  throw Error();
}

export function personalWorkspace({profile=userInfo().homedir,appData,platform=process.platform}={}) {
  let message=settingsError;
  try {
    const home=directory(profile);
    if(!home)throw Error();
    const base=appData===undefined?dataFolder(home,platform):local(appData);
    const folder=path.join(base,'InELNAssistant');
    const standard=path.join(folder,'Workspace');
    const saved=path.join(folder,'WorkspaceBinding');

    message=defaultError;
    const workbench=directory(path.join(standard,'本机数据','工作台'));
    if(workbench&&stat(path.join(workbench,'记录库.sqlite'))) {
      const root=realpathSync.native(standard);
      createBinding(root,{profile:home});
      return root;
    }
    message=savedError;
    if(directory(saved)) {
      const pinned=readBinding(path.join(saved,'binding.json'),home);
      if(!pinned)throw Error();
      return pinned.root;
    }
    message=oldError;
    const scripts=directory(path.join(home,legacyScripts));
    const legacy=scripts&&readBinding(path.join(scripts,'binding.json'),home);
    if(legacy) {
      message=savedError;
      return remember(saved,legacy,home);
    }
    // A partially missing default library must not become a new empty one.
    message=defaultError;
    if(workbench)throw Error();
    message=settingsError;
    return directory(standard,true);
  } catch {
    throw new LibraryError(message,409);
  }
}
