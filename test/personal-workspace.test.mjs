import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {existsSync,linkSync,lstatSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,
  realpathSync,renameSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {LibraryError,openLibrary} from '../src/library-store.mjs';
import {personalWorkspace} from '../src/personal-workspace.mjs';
import {createBinding} from '../src/workbuddy-binding.mjs';

const dbPath=workspace=>path.join(workspace,'本机数据','工作台','记录库.sqlite');
const oldPath=home=>path.join(home,'.workbuddy/plugins/marketplaces/workbuddy-plugins-local/ineln/scripts/binding.json');
const rejected=e=>e instanceof LibraryError&&e.status===409&&/记录库|应用数据/.test(e.message)&&
  !/ineln-personal|\.sqlite|private-marker|[a-z]:\\|\//i.test(e.message);
function put(file,value) {
  mkdirSync(path.dirname(file),{recursive:true});
  writeFileSync(file,typeof value==='string'?value:JSON.stringify(value));
}
function initialize(folder) {
  mkdirSync(folder,{recursive:true});
  const db=openLibrary(folder);
  try {db.save({state:{name:'private-marker'},reason:'合成纸卡',stage:'preview'});}
  finally {db.close();}
  return folder;
}

function fixture(t) {
  const parent=realpathSync.native(tmpdir()),root=mkdtempSync(path.join(parent,'ineln-personal-'));
  const profile=path.join(root,'合成用户 A'),appData=path.join(profile,'AppData','Local');
  const settings=path.join(appData,'InELNAssistant'),saved=path.join(settings,'WorkspaceBinding','binding.json');
  const standard=path.join(settings,'Workspace'),legacy=oldPath(profile);
  const links=[];
  mkdirSync(profile);
  t.after(()=>{
    assert.equal(path.dirname(root),parent);
    assert.match(path.basename(root),/^ineln-personal-[a-z0-9]+$/i);
    assert.equal(realpathSync.native(root),root);
    for(const [link,target] of links.reverse()){
      assert.equal(realpathSync.native(path.dirname(link)),path.dirname(link));
      assert.ok(lstatSync(link).isSymbolicLink());
      assert.equal(realpathSync.native(link),target);
      unlinkSync(link);
    }
    rmSync(root,{recursive:true,maxRetries:5});
  });
  const locate=(options={})=>personalWorkspace({profile,platform:'win32',...options});
  const bind=folder=>{
    const binding=createBinding(folder,{profile});
    put(legacy,binding);
    return binding;
  };
  function redirect(link,target) {
    assert.ok([link,target].every(value=>value.startsWith(root+path.sep)));
    mkdirSync(path.dirname(link),{recursive:true});
    mkdirSync(target,{recursive:true});
    symlinkSync(target,link,process.platform==='win32'?'junction':'dir');
    links.push([link,target]);
  }
  return {root,profile,appData,settings,standard,saved,legacy,locate,bind,redirect};
}

test('a new user gets only a workspace root in the platform data folder',t=>{
  const {root,profile,standard,locate}=fixture(t);
  const custom=path.join(root,'指定应用数据');
  for(const [options,expected] of [
    [{},standard],
    [{platform:'darwin'},path.join(profile,'Library','Application Support','InELNAssistant','Workspace')],
    [{appData:custom},path.join(custom,'InELNAssistant','Workspace')],
  ]){
    assert.equal(locate(options),expected);
    assert.equal(locate(options),realpathSync.native(expected));
    assert.deepEqual(readdirSync(expected),[]);
    assert.deepEqual(readdirSync(path.dirname(expected)),['Workspace']);
    if(process.platform!=='win32')assert.equal(lstatSync(expected).mode&0o077,0);
  }
});

for(const base of ['home','absolute'])test('a verified '+base+' binding survives a plugin upgrade without copying the library',t=>{
  const {root,profile,settings,standard,saved,legacy,locate,bind}=fixture(t);
  const old=initialize(path.join(base==='home'?profile:root,'旧 工作区'));
  const binding=bind(old),before=readFileSync(dbPath(old));
  assert.equal(binding.base,base);
  assert.equal(locate(),old);
  assert.deepEqual(readdirSync(settings),['WorkspaceBinding']);
  const marker=readFileSync(saved,'utf8');
  assert.deepEqual(JSON.parse(marker),binding);
  assert.doesNotMatch(marker,/private-marker/);
  if(base==='home')assert.ok(!marker.includes(path.basename(profile)));
  if(process.platform!=='win32')assert.equal(lstatSync(saved).mode&0o077,0);
  assert.equal(readFileSync(legacy,'utf8'),JSON.stringify(binding));
  unlinkSync(legacy);
  assert.equal(locate(),old);
  const alternate=initialize(path.join(profile,'其他工作区'));
  bind(alternate);
  assert.equal(locate(),old);
  assert.equal(existsSync(standard),false);
  assert.equal(readFileSync(saved,'utf8'),marker);
  assert.ok(readFileSync(dbPath(old)).equals(before));
});

test('a complete default library wins over old or broken migration pointers',t=>{
  const {profile,standard,saved,legacy,locate,bind}=fixture(t);
  initialize(standard);
  bind(initialize(path.join(profile,'旧工作区')));
  assert.equal(locate(),standard);
  assert.equal(existsSync(saved),false);
  put(legacy,'invalid');
  put(saved,'invalid');
  assert.equal(locate(),standard);
  assert.equal(readFileSync(saved,'utf8'),'invalid');
});

test('uninitialized or damaged default databases are never replaced with empty databases',t=>{
  const {standard,saved,locate}=fixture(t);
  const file=dbPath(standard);
  for(const body of ['','private-marker']){
    put(file,body);
    assert.throws(locate,rejected);
    assert.equal(readFileSync(file,'utf8'),body);
  }
  unlinkSync(file);
  assert.throws(locate,rejected);
  assert.equal(existsSync(file),false);
  assert.equal(existsSync(saved),false);
});

test('invalid legacy metadata fails closed and is never pinned',t=>{
  const {profile,legacy,saved,standard,locate,bind}=fixture(t);
  const binding=bind(initialize(path.join(profile,'合成纸卡')));
  for(const value of [
    '{','x'.repeat(65537),null,{...binding,anchor:'0'.repeat(64)},{...binding,extra:'private-marker'},
    {...binding,base:'absolute'},{...binding,workspace:'../合成纸卡'},
    {...binding,workspace:'//synthetic/nothing',base:'absolute'},{...binding,format:'other'},
  ]){
    put(legacy,value);
    assert.throws(locate,rejected);
    assert.equal(existsSync(saved),false);
    assert.equal(existsSync(standard),false);
  }
});

test('a remembered library cannot be silently replaced at the same address or overridden by a newer plugin',t=>{
  const {root,profile,standard,saved,locate,bind}=fixture(t);
  const old=initialize(path.join(profile,'纸卡'));
  bind(old);
  assert.equal(locate(),old);
  const marker=readFileSync(saved);
  bind(initialize(path.join(profile,'替代')));
  const moved=path.join(root,'保留的旧目录');
  assert.equal(realpathSync.native(old),old);
  assert.equal(path.dirname(moved),root);
  assert.equal(existsSync(moved),false);
  renameSync(old,moved);
  assert.throws(locate,rejected);
  initialize(old);
  assert.throws(locate,rejected);
  assert.ok(readFileSync(saved).equals(marker));
  put(saved,'private-marker');
  assert.throws(locate,rejected);
  unlinkSync(saved);
  assert.throws(locate,rejected);
  assert.equal(existsSync(standard),false);
});

test('hard-linked pointers and missing database files block migration and reopening',t=>{
  const {root,profile,saved,standard,legacy,locate,bind}=fixture(t);
  const old=initialize(path.join(profile,'纸卡')),extra=path.join(root,'别名');
  bind(old);
  for(const file of [legacy,dbPath(old),saved]){
    if(file===saved)assert.equal(locate(),old);
    linkSync(file,extra);
    assert.throws(locate,rejected);
    unlinkSync(extra);
  }
  unlinkSync(dbPath(old));
  assert.throws(locate,rejected);
  assert.equal(existsSync(dbPath(old)),false);
  assert.equal(existsSync(standard),false);
});

test('redirected profile, legacy and settings ancestors cannot hide or redirect a workspace',t=>{
  const {root,profile,settings,standard,locate,redirect}=fixture(t);
  const outside=path.join(root,'不应写入');
  const alias=path.join(root,'用户别名');
  redirect(alias,profile);
  assert.throws(()=>locate({profile:alias}),rejected);
  redirect(path.join(profile,'.workbuddy'),outside);
  assert.throws(locate,rejected);
  redirect(settings,outside);
  assert.throws(locate,rejected);
  assert.deepEqual(readdirSync(outside),[]);
  assert.equal(existsSync(standard),false);
});

test('relative paths are rejected before resolving a current directory',t=>{
  const {locate}=fixture(t);
  for(const value of ['.','..','relative','//synthetic/nothing']){
    assert.throws(()=>locate({profile:value}),rejected);
    assert.throws(()=>locate({appData:value}),rejected);
  }
});

test('concurrent first launches ignore cwd and environment pointers, sharing only the verified local binding',async t=>{
  const {root,profile,settings,legacy,locate,bind}=fixture(t);
  const old=initialize(path.join(profile,'旧纸卡'));
  bind(old);
  const cwd=path.join(root,'伪工作区');
  put(oldPath(cwd),'private-marker');
  const env={USERPROFILE:cwd,HOME:cwd,APPDATA:cwd,LOCALAPPDATA:cwd,TMP:root,TEMP:root,TMPDIR:root};
  if(process.env.SystemRoot)env.SystemRoot=process.env.SystemRoot;
  const entry=new URL('../src/personal-workspace.mjs',import.meta.url).href;
  const code='import {personalWorkspace} from '+JSON.stringify(entry)+';'+
    'process.stdout.write(personalWorkspace({profile:process.argv[1],platform:"win32"}));';
  await Promise.all(Array.from({length:3},async()=>{
    const {stdout}=await promisify(execFile)(process.execPath,[
      '--disable-warning=ExperimentalWarning','--input-type=module','--eval',code,profile,
    ],{cwd,env,windowsHide:true,timeout:15000});
    assert.equal(stdout,old);
  }));
  unlinkSync(legacy);
  assert.equal(locate(),old);
  assert.deepEqual(readdirSync(settings),['WorkspaceBinding']);
  assert.deepEqual(readdirSync(cwd),['.workbuddy']);
});
