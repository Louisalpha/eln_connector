import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {destinationMemory,newBook} from '../src/review-destination.mjs';

const run=promisify(execFile);
const site='https://paper-cards.invalid';
const account='fictional-card-account';
const a={bookId:'book-a',name:'色卡记录本'};
const b={bookId:'book-b',name:'色卡记录本'};
const preference='上次新建位置.json';
const sha=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

function workspace(t) {
  const base=realpathSync.native(tmpdir());
  const dir=mkdtempSync(path.join(base,'ineln-destination-'));
  t.after(()=>{
    const actual=realpathSync.native(dir);
    assert.equal(path.dirname(actual),base);
    assert.match(path.basename(actual),/^ineln-destination-[a-z0-9]+$/i);
    rmSync(actual,{recursive:true,maxRetries:4});
  });
  return dir;
}

test('returning to a namesake after restart retires old grants but saves to the same book leave them intact',async t=>{
  const dir=workspace(t);
  let invalidated=0;
  const start=()=>destinationMemory(dir,site,()=>invalidated++);
  const session={},first=start();
  first.attach(session,account);
  assert.ok(first.hasAccount(session));
  await first.save(session,a);
  const before=await first.attachmentScope(newBook(a),{shared:session});
  assert.match(before,/^[a-f0-9]{64}$/);
  const second=start(),other={};
  second.attach(other,account);
  await second.save(other,{...a});
  assert.equal(invalidated,0);
  assert.equal(await second.attachmentScope(newBook(a),{account}),before);
  await second.save(other,b);
  assert.equal(invalidated,1);
  assert.equal(await first.allowed(session,newBook(a)),false);
  assert.equal(await first.attachmentScope(newBook(a),{shared:session}),undefined);
  await first.save(session,a);
  assert.equal(invalidated,2);
  assert.deepEqual(await start().recall(account),newBook(a));
  const after=await start().attachmentScope(newBook(a),{account});
  assert.match(after,/^[a-f0-9]{64}$/);
  assert.notEqual(after,before);
  assert.deepEqual(readdirSync(dir),[preference]);
  const content=readFileSync(path.join(dir,preference),'utf8');
  assert.ok(!content.includes(account)&&!content.includes(site));
});

test('temporary sign-in stays session-local, while a change of account or site rotates the remembered scope',async t=>{
  const dir=workspace(t);
  let changes=0;
  const changed=()=>changes++;
  const memory=destinationMemory(dir,site,changed);
  const user={},guest={};
  memory.attach(user,account);
  await memory.save(user,a);
  const before=await memory.attachmentScope(newBook(a),{shared:user});
  await memory.save(guest,b);
  assert.equal(memory.hasAccount(guest),false);
  assert.equal(await memory.allowed(guest,newBook(b)),true);
  assert.equal(await memory.attachmentScope(newBook(b),{shared:guest,account}),undefined);
  assert.deepEqual(await memory.recall(account),newBook(a));
  assert.equal(changes,0);
  const other=destinationMemory(dir,site,changed),second={};
  other.attach(second,'different-card-account');
  assert.equal(other.matchesAccount(second,account),false);
  await other.save(second,a);
  assert.equal(await memory.recall(account),undefined);
  assert.equal(await memory.allowed(user,newBook(a)),false);
  await memory.save(user,a);
  assert.notEqual(await memory.attachmentScope(newBook(a),{shared:user}),before);
  const anotherSite=destinationMemory(dir,'https://other-cards.invalid',changed);
  anotherSite.attach(second,account);
  await anotherSite.save(second,a);
  assert.equal(changes,3);
  assert.equal(await memory.recall(account),undefined);
  assert.deepEqual(await anotherSite.recall(account),newBook(a));
});

test('a legacy book keeps its scope until a rename, even when revocation is interrupted',async t=>{
  const dir=workspace(t);
  const key=sha([site,account]),legacy=sha(['new',key,a.bookId,a.name]);
  writeFileSync(path.join(dir,preference),JSON.stringify({key,...newBook(a)}));
  const memory=destinationMemory(dir,site,()=>{throw Error('simulated interrupted cleanup');});
  const shared={};
  memory.attach(shared,account);
  await memory.save(shared,a);
  assert.equal(await memory.attachmentScope(newBook(a),{account}),legacy);
  await memory.save(shared,{...a,name:'改名的色卡本'});
  assert.equal(await memory.attachmentScope(newBook(a),{account}),undefined);
  await memory.save(shared,a);
  const after=await destinationMemory(dir,site).attachmentScope(newBook(a),{account});
  assert.match(after,/^[a-f0-9]{64}$/);
  assert.notEqual(after,legacy);
});

test('concurrent review processes switching to the same notebook revoke only once and agree after restart',{timeout:15000},async t=>{
  const dir=workspace(t),first=destinationMemory(dir,site),user={};
  first.attach(user,account);
  await first.save(user,a);
  const source=new URL('../src/review-destination.mjs',import.meta.url).href;
  const worker=`
    const [source,site,account,book]=process.argv.slice(1);
    const {destinationMemory}=await import(source);
    const memory=destinationMemory(process.cwd(),site,async()=>{
      process.stdout.write('switched');
      await new Promise(resolve=>setTimeout(resolve,120));
    });
    const user={};
    memory.attach(user,account);
    await memory.save(user,JSON.parse(book));
  `;
  const results=await Promise.all(Array.from({length:3},()=>run(process.execPath,
    ['--input-type=module','-e',worker,source,site,account,JSON.stringify(b)],{cwd:dir,windowsHide:true,timeout:8000})));
  assert.equal(results.map(r=>r.stdout).join(''),'switched');
  assert.deepEqual(await first.recall(account),newBook(b));
  assert.equal(await first.allowed(user,newBook(a)),false);
  assert.deepEqual(readdirSync(dir),[preference]);
});

test('a stopped process leaves no permanent block on switching the remembered notebook',{timeout:10000},async t=>{
  const dir=workspace(t),memory=destinationMemory(dir,site),user={};
  memory.attach(user,account);
  await memory.save(user,a);
  const {stdout}=await run(process.execPath,['-p','process.pid'],{cwd:dir,windowsHide:true,timeout:5000});
  const marker=path.join(dir,'.target-switch');
  mkdirSync(marker);
  writeFileSync(path.join(marker,stdout.trim()+'-'+randomUUID()),'');
  await memory.save(user,b);
  assert.deepEqual(await memory.recall(account),newBook(b));
  assert.deepEqual(readdirSync(dir),[preference]);
});
