import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {openLibrary} from '../src/library-store.mjs';
import {inspectReviewSession, panelLifetime, reviewIpcPath, startReviewSession,
  unixReviewEnvironment} from '../src/workbuddy-session.mjs';

test('Mac IPC uses the UTF-8 path budget, with stable, distinct private endpoints',()=>{
  const key=randomBytes(32);
  const socket=temp=>reviewIpcPath(key,temp,'darwin');
  const suffix=socket('/').slice(1);
  assert.match(suffix,/^ineln-[a-f0-9]{40}\/s$/);
  const boundary='/'+'a'.repeat(103-2-suffix.length);
  assert.equal(Buffer.byteLength(socket(boundary)),103);
  assert.equal(socket(boundary),boundary+'/'+suffix);
  const long='/private/var/folders/ab/'+'临时目录'.repeat(6)+'/T';
  assert.ok((long+'/'+suffix).length<=103 && Buffer.byteLength(long+'/'+suffix)>103);
  for(const temp of [boundary+'b',long,'/tmp/'+'x'.repeat(150)]){
    assert.equal(socket(temp),'/private/tmp/'+suffix);
    assert.ok(Buffer.byteLength(socket(temp))<=103);
    assert.notEqual(reviewIpcPath(randomBytes(32),temp,'darwin'),socket(temp));
  }
  assert.equal(reviewIpcPath(key,long,'linux'),'/tmp/'+suffix);
  assert.equal(reviewIpcPath(key,long,'win32'),'\\\\.\\pipe\\'+suffix.slice(0,-2));
});

test('Mac review environment keeps the profile and locale without shell flags or host credentials',()=>{
  const folder='/private/var/folders/ab/测试 目录/T';
  const profile={HOME:'/Users/Synthetic Test',USER:'paper',LANG:'zh_CN.UTF-8',TZ:'Asia/Shanghai'};
  const extra={PATH:'ignored',TMPDIR:'ignored',NODE_OPTIONS:'ignored',NODE_PATH:'ignored',
    DYLD_INSERT_LIBRARIES:'ignored',LOCALAPPDATA:'ignored',INELN_COOKIE:'ignored',HTTPS_PROXY:'ignored'};
  const env=unixReviewEnvironment(folder,{...profile,...extra});
  assert.deepEqual(env,{...profile,PATH:'/usr/bin:/bin:/usr/sbin:/sbin',TMPDIR:folder,TMP:folder,TEMP:folder});
});

test('closing a host cancels idle timers, including late disconnect after sleep',t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10});
  let probes=0,closed=0;
  const presence=panelLifetime({inUse:()=>{probes++;return false;},close:()=>{closed++;}});
  presence('connected');
  presence('disconnected');
  t.mock.timers.tick(60*60*1000);
  presence('closing');
  presence('disconnected');
  t.mock.timers.tick(180000);
  assert.equal(probes,0);
  assert.equal(closed,0);
});

test('an unavailable temporary directory fails before launch without exposing a local path',async()=>{
  const missing=path.join(tmpdir(),'ineln-absent-'+randomUUID());
  const saved={TMPDIR:process.env.TMPDIR,TMP:process.env.TMP,TEMP:process.env.TEMP};
  try{
    Object.assign(process.env,{TMPDIR:missing,TMP:missing,TEMP:missing});
    assert.equal(tmpdir(),missing);
    await assert.rejects(startReviewSession(missing,{context:randomUUID()}),error=>
      error.message.includes('WorkBuddy')&&!error.message.includes(missing)&&!/Windows|macOS|\.key/.test(error.message));
  }finally{
    for(const [name,value] of Object.entries(saved)){
      if(value===undefined)delete process.env[name];else process.env[name]=value;
    }
  }
});

// Run on a Unix host with a normal Node 24 binary. Exercise the worker's
// real long-path socket, permission bits, temp alias and bounded lifetime.
// This test does not navigate the review or access any credential store.
test('POSIX launches from a long aliased temporary directory and reclaims both listeners',
  {skip:process.platform==='win32',timeout:30000},async t=>{
  const base=await realpath(tmpdir());
  const root=await mkdtemp(path.join(base,'ineln-host-'));
  const temp=path.join(root,'纸卡 '.repeat(12)+'tmp');
  const alias=path.join(root,'short');
  const workspace=path.join(root,'empty');
  await mkdir(temp,{mode:0o700});
  await mkdir(workspace,{mode:0o700});
  await symlink(temp,alias,'dir');
  const saved={TMPDIR:process.env.TMPDIR,HOME:process.env.HOME};
  t.after(async()=>{
    for(const [name,value] of Object.entries(saved)){
      if(value===undefined)delete process.env[name];else process.env[name]=value;
    }
    assert.equal(await realpath(root),root);
    assert.equal(path.dirname(root),base);
    assert.match(path.basename(root),/^ineln-host-[a-z0-9]+$/i);
    await rm(root,{recursive:true,maxRetries:3});
  });
  const db=openLibrary(workspace);
  db.close();
  Object.assign(process.env,{TMPDIR:alias,HOME:root});
  const context=randomUUID();
  const session=await startReviewSession(workspace,{context,embedded:false},{unopened:2000});
  assert.match(session.origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  const [name,...rest]=await readdir(temp);
  assert.deepEqual(rest,[]);
  assert.match(name,/^ineln-view-[a-f0-9]{64}\.key$/);
  const file=path.join(temp,name);
  const endpoint=reviewIpcPath(await readFile(file),temp);
  assert.ok(!endpoint.startsWith(temp+'/') && Buffer.byteLength(endpoint)<=103);
  for(const [location,mode,type] of [[file,0o600,'isFile'],[path.dirname(endpoint),0o700,'isDirectory'],[endpoint,0o600,'isSocket']]){
    const info=await lstat(location);
    assert.ok(info[type]());
    assert.equal(info.uid,process.getuid());
    assert.equal(info.mode&0o777,mode);
  }
  process.env.TMPDIR=temp;
  const state=await inspectReviewSession(workspace,context,false);
  assert.ok(!state.live && Number.isSafeInteger(state.turn));
  const gone=async location=>lstat(location).then(()=>false,e=>{if(e.code!=='ENOENT')throw e;return true;});
  const end=Date.now()+7500;
  while(Date.now()<end && (!await gone(file)||!await gone(path.dirname(endpoint))))await delay(50);
  assert.ok(await gone(file) && await gone(path.dirname(endpoint)));
  await assert.rejects(inspectReviewSession(workspace,context,false),{status:409});
});
