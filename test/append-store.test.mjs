import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {appendLimits} from '../src/append-store.mjs';
import {LibraryError,openLibrary} from '../src/library-store.mjs';

const conflict=e=>e instanceof LibraryError&&e.status===409;
const ids=files=>files.map(f=>f.id);
const progress=(attempted=0,transferred=attempted,verified=transferred,fileIds=Array.from({length:transferred},(_,i)=>'file'+i))=>
  ({attempted,transferred,verified,fileIds});
const target=(files,expId='paper-1')=>({scope:'1'.repeat(64),plan:{site:'https://paper.invalid',
  signature:'2'.repeat(64),expNum:'p-1',summary:{expId,relayId:'123',tabName:'纸片',title:'颜色',
    adding:files.map(f=>({fileName:f.name,fileSize:f.size})),skipped:[],existing:[{fileName:'白纸.txt',fileId:'original'}]}}});

function fixture(t) {
  const root=realpathSync.native(tmpdir()),dir=mkdtempSync(path.join(root,'.paper-append-'));
  const handles=new Set();
  const open=()=>{const lib=openLibrary(dir);handles.add(lib);return lib;};
  t.after(()=>{
    for(const h of handles)h.close();
    assert.equal(realpathSync.native(dir),dir);
    assert.equal(path.dirname(dir),root);
    assert.match(path.basename(dir),/^\.paper-append-[a-z0-9]+$/i);
    rmSync(dir,{recursive:true,maxRetries:4});
  });
  const lib=open(),file=path.join(lib.paths.data,'记录库.sqlite');
  const db=new DatabaseSync(file);
  handles.add(db);
  const save=(protect=false)=>lib.save({stage:'preview',state:{name:'纸色.md',text:'虚构蓝色纸片'},reason:'观察纸色',protect}).entry.id;
  const snapshot=id=>({load:lib.load(id),history:lib.history(id)});
  return {dir,open,lib,file,db,save,snapshot,id:save(),a:lib.append};
}

test('opening, listing and rejected filenames leave the original schema untouched',t=>{
  const {lib,db,id,a}=fixture(t);
  const schema=()=>db.prepare('SELECT * FROM sqlite_schema ORDER BY name').all();
  const original=schema();
  assert.ok(!original.some(row=>row.name.startsWith('append_')));
  assert.deepEqual(a.list(id),{files:[]});
  assert.equal(a.blocked(id),false);
  for(const name of ['','.', '..','NUL','aux.png','LPT1 .png','conin$.txt','../a','a\\b','蓝纸:红纸',
    'a\u0000.png','隐藏\u202e.txt','纸\ud800',' 红纸','蓝纸.','纸'.repeat(201)]) {
    assert.throws(()=>a.add(id,name,Buffer.of(1)),e=>e instanceof LibraryError&&e.status===400);
  }
  assert.throws(()=>a.add(id,'蓝纸',Buffer.alloc(0)),{status:400});
  assert.throws(()=>a.add(id,'蓝纸',Buffer.alloc(appendLimits.fileBytes+1)),{status:413});
  assert.throws(()=>a.add('不存在','蓝纸',Buffer.of(1)),{status:404});
  assert.throws(()=>a.remove(id,"' OR 1=1 --"),conflict);
  assert.deepEqual(schema(),original);
  assert.equal(lib.record(id).head,1);
});

test('staged bytes are scoped and checked, with duplicate, count and cleanup safeguards',t=>{
  const {id,a,save,file,db}=fixture(t),other=save();
  const bytes=Buffer.from('synthetic-blue-paper-'.repeat(1024)),name="É蓝'纸.txt";
  const [f]=a.add(id,name,bytes).files;
  assert.deepEqual(f,{id:f.id,name,size:bytes.length});
  const result=a.bytes(id,f.id);
  assert.ok(Buffer.isBuffer(result));
  assert.deepEqual(result,bytes);
  result.fill(0);
  assert.deepEqual(a.bytes(id,f.id),bytes);
  assert.deepEqual(a.list(other),{files:[]});
  assert.throws(()=>a.bytes(other,f.id),conflict);
  assert.throws(()=>a.remove(other,f.id),conflict);
  assert.throws(()=>a.add(id,'e\u0301蓝\'纸.TXT',bytes),e=>conflict(e)&&!e.message.includes('蓝'));
  assert.ok(readFileSync(file).includes(bytes.subarray(0,128)));
  assert.deepEqual(a.remove(id,f.id),{files:[]});
  assert.ok(!readFileSync(file).includes(bytes.subarray(0,128)));
  assert.throws(()=>a.bytes(id,f.id),conflict);
  for(let i=0;i<appendLimits.files;i++)a.add(id,i+'.txt',Uint8Array.of(i));
  assert.throws(()=>a.add(id,'红纸.txt',bytes),{status:413});
  const {files}=a.list(id);
  db.prepare('UPDATE append_files SET bytes=? WHERE id=?').run(Buffer.of(250),files[0].id);
  assert.throws(()=>a.bytes(id,files[0].id),conflict);
  assert.throws(()=>a.claim(id,ids(files),target(files)),conflict);
  assert.equal(a.list(id).receipt,undefined);
  assert.equal(db.prepare('SELECT count(*) n FROM objects').get().n,0);
});

test('claim binds the ordered set, page and proof, rejecting name collisions and unintended fields',t=>{
  const {a,id}=fixture(t);
  a.add(id,'蓝纸.txt',Buffer.of(1));
  const {files}=a.add(id,'绿纸.txt',Buffer.of(2,3));
  const selected=ids(files);
  for(const stale of [[],selected.slice(1),selected.toReversed(),[selected[0],selected[0]]])
    assert.throws(()=>a.claim(id,stale,target(files)),conflict);
  for(const change of [
    t=>t.plan.summary.adding.reverse(),t=>t.plan.summary.adding[0].fileSize++,
    t=>t.plan.summary.existing[0].fileName='蓝纸.TXT',t=>t.plan.summary.skipped.push(t.plan.summary.adding[0]),
    t=>t.plan.summary.adding[0].path='C:\\paper',t=>t.plan.summary.expId='../paper',
    t=>t.plan.site='https://test:secret@paper.invalid',t=>t.plan.signature='bad',
    t=>t.scope='account',t=>t.plan.cookie='secret',t=>t.plan.summary.text='private',
  ]){
    const proof=target(files);
    change(proof);
    assert.throws(()=>a.claim(id,selected,proof),conflict);
  }
  const stale=target(files);
  a.remove(id,selected[1]);
  a.add(id,'绿纸.txt',Buffer.of(3,2));
  assert.throws(()=>a.claim(id,selected,stale),conflict);
  assert.equal(a.list(id).receipt,undefined);
});

test('two windows cannot send the same record or page, or cancel another sender',t=>{
  const {a,id,open,save}=fixture(t),b=open().append,other=save();
  const {files}=a.add(id,'蓝色.txt',Buffer.of(1)),selected=ids(files);
  const more=b.add(other,'红色.txt',Buffer.of(2)).files;
  const attempt=a.claim(id,selected,target(files));
  assert.equal(b.blocked(id),true);
  assert.equal(b.blocked(other,'paper-1'),true);
  assert.equal(b.blocked(other,'paper-2'),false);
  assert.throws(()=>b.claim(id,selected,target(files,'paper-2')),conflict);
  assert.throws(()=>b.claim(other,ids(more),target(more,'PAPER-1')),conflict);
  assert.throws(()=>b.add(id,'新文件',Buffer.of(2)),conflict);
  assert.throws(()=>b.remove(id,selected[0]),conflict);
  assert.throws(()=>b.result(id,attempt,{status:'cancelled',progress:progress()}),conflict);
  assert.throws(()=>a.acknowledge(id,attempt,{expId:'paper-1',confirmed:true}),conflict);
  const cancelled=a.result(id,attempt,{status:'cancelled',progress:progress()});
  assert.deepEqual(cancelled.files,files);
  assert.equal(cancelled.receipt.status,'cancelled');
  assert.equal(b.blocked(id),false);
  const next=b.claim(id,selected,target(files));
  assert.notEqual(next,attempt);
  assert.throws(()=>a.result(id,attempt,{status:'cancelled',progress:progress()}),conflict);
  assert.equal(a.list(id).receipt.attempt,next);
});

test('progress is monotone and readback cannot promote an allocated but incomplete file',t=>{
  const {a,id,open,snapshot}=fixture(t),before=snapshot(id);
  for(const name of ['蓝','绿','红'])a.add(id,name,Buffer.of(1));
  const {files}=a.list(id),attempt=a.claim(id,ids(files),target(files));
  const advance=(p,status='sending')=>a.result(id,attempt,{status,progress:p});
  advance(progress(1,0));
  advance(progress(1,0,0,['file0']));
  for(const p of [progress(),progress(1,0,1,['file0']),progress(2,0),progress(1,1,1,['original']),progress(1,1,1,['file8'])])
    assert.throws(()=>advance(p),conflict);
  assert.throws(()=>advance(progress(1),'cancelled'),conflict);
  assert.throws(()=>advance(progress(1),'verified'),conflict);
  advance(progress(1,1,0));
  assert.deepEqual(advance(progress(1)).files,files.slice(1));
  assert.throws(()=>a.bytes(id,files[0].id),conflict);
  assert.throws(()=>advance(progress(2,2,2,['file0','file0'])),conflict);
  const partial=progress(2,1,1,['file0','file1']);
  advance(partial,'partial');
  const b=open().append;
  assert.equal(b.blocked(id),true);
  assert.deepEqual(b.list(id).receipt,{attempt,target:target(files),status:'partial',progress:partial});
  assert.throws(()=>b.result(id,attempt,{status:'partial',progress:progress(2)}),conflict);
  assert.throws(()=>b.result(id,attempt,{status:'sending',progress:partial}),conflict);
  assert.throws(()=>b.acknowledge(id,attempt,{expId:'paper-1'}),conflict);
  assert.throws(()=>b.acknowledge(id,attempt,{expId:'wrong',confirmed:true}),conflict);
  const done=b.acknowledge(id,attempt,{expId:'paper-1',confirmed:true});
  assert.equal(done.receipt.status,'reviewed');
  assert.deepEqual(done.files,files.slice(2));
  assert.deepEqual(done.receipt.progress,partial);
  assert.equal(b.blocked(id),false);
  assert.throws(()=>b.acknowledge(id,attempt,{expId:'paper-1',confirmed:true}),conflict);
  assert.deepEqual(snapshot(id),before);
});

test('confirmed prefix unlocks only unsent files, keeping the previous receipt until the next claim',t=>{
  const {id,a,open,snapshot}=fixture(t),before=snapshot(id);
  a.add(id,'蓝',Buffer.of(1));
  const {files}=a.add(id,'绿',Buffer.of(2));
  const first=a.claim(id,ids(files),target(files));
  a.result(id,first,{status:'uncertain',progress:progress(1,1,0)});
  const b=open().append;
  assert.equal(b.blocked(id),true);
  const part=b.result(id,first,{status:'partial',progress:progress(1)});
  assert.equal(b.blocked(id),false);
  assert.deepEqual(part.files,files.slice(1));
  const added=b.add(id,'红',Buffer.of(3));
  assert.deepEqual(added.receipt,part.receipt);
  b.remove(id,added.files[1].id);
  assert.throws(()=>b.claim(id,ids(files),target(files)),conflict);
  assert.deepEqual(a.list(id).receipt,part.receipt);
  const next=b.claim(id,ids(part.files),target(part.files));
  const done=b.result(id,next,{status:'verified',progress:progress(1)});
  assert.deepEqual(done.files,[]);
  assert.equal(done.receipt.status,'verified');
  assert.throws(()=>a.result(id,first,{status:'verified',progress:progress(2)}),conflict);
  assert.deepEqual(snapshot(id),before);
});

test('a process exit keeps the page locked and enables only readback of its original transfer',t=>{
  const {id,a,dir,open}=fixture(t);
  const {files}=a.add(id,'蓝纸',Buffer.of(1));
  const proof=target(files);
  const source=[
    'import {openLibrary} from '+JSON.stringify(new URL('../src/library-store.mjs',import.meta.url).href),
    'const {dir,id,files,proof,p}=JSON.parse(process.argv[1])',
    'const a=openLibrary(dir).append',
    'const attempt=a.claim(id,files,proof)',
    'a.result(id,attempt,{status:"sending",progress:p})',
  ].join(';\n');
  const child=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning','--input-type=module','-e',source,
    JSON.stringify({dir,id,files:ids(files),proof,p:progress(1,1,0)})],{timeout:10000,encoding:'utf8'});
  assert.equal(child.status,0,child.stderr);
  const b=open().append,{receipt}=b.list(id);
  assert.equal(receipt.status,'uncertain');
  assert.deepEqual(receipt.target,proof);
  assert.throws(()=>a.claim(id,ids(files),proof),conflict);
  assert.throws(()=>b.result(id,receipt.attempt,{status:'cancelled',progress:progress()}),conflict);
  const done=b.result(id,receipt.attempt,{status:'verified',progress:progress(1)});
  assert.equal(done.receipt.status,'verified');
  assert.deepEqual(a.list(id).files,[]);
  assert.equal(a.blocked(id),false);
});

test('protected and delivered records keep their version and delivery, while unresolved full saves block appends',t=>{
  const {lib,id,a,save,snapshot}=fixture(t);
  const reference=save(true),other=save(),saved=save();
  lib.outcome(lib.claim(saved,1,'create'),'verified','paper-1');
  const staged=a.add(other,'橙纸',Buffer.of(1)).files;
  const full=lib.claim(id,1,'create');
  assert.throws(()=>a.add(id,'纸',Buffer.of(1)),conflict);
  lib.outcome(full,'sending','paper-1');
  assert.throws(()=>a.claim(other,ids(staged),target(staged)),conflict);
  lib.outcome(full,'uncertain','paper-1');
  assert.throws(()=>a.add(id,'纸',Buffer.of(1)),conflict);
  assert.throws(()=>a.claim(other,ids(staged),target(staged)),conflict);
  lib.acknowledge(id,1,'paper-1');
  for(const record of [reference,id,saved]){
    const before=snapshot(record);
    const {files}=a.add(record,'蓝纸',Buffer.of(1));
    if(record===id)assert.throws(()=>a.claim(id,ids(files),target(files,'paper-2')),conflict);
    const attempt=a.claim(record,ids(files),target(files));
    a.result(record,attempt,{status:'verified',progress:progress(1)});
    assert.deepEqual(snapshot(record),before);
  }
});

test('a late edit or unready draft prevents claiming even when the file list has not changed',t=>{
  const {id,a,lib,open}=fixture(t),b=open();
  const {files}=a.add(id,'蓝',Buffer.of(1));
  b.save({id,base:1,stage:'preview',state:{name:'蓝纸.md',text:'虚构蓝色'},reason:'换纸'});
  assert.throws(()=>a.claim(id,ids(files),target(files),1),conflict);
  assert.deepEqual(a.list(id),{files});
  const pending=lib.save({stage:'review',state:{name:'纸色.md'},reason:'待核对纸色'}).entry.id;
  assert.throws(()=>a.add(pending,'红纸',Buffer.of(2)),conflict);
  const attempt=a.claim(id,ids(files),target(files),2);
  assert.equal(b.append.list(id).receipt.attempt,attempt);
});

test('full saves respect the lock in either direction, including delayed page resolution',t=>{
  const {lib,id,a,open,save}=fixture(t),b=open(),other=save();
  const {files}=a.add(id,'蓝',Buffer.of(1));
  const attempt=a.claim(id,ids(files),target(files));
  assert.equal(b.claim(id,1,'create'),null);
  assert.equal(b.claim(other,1,'update',undefined,{expId:'paper-1'}),null);
  const late=b.claim(other,1,'update');
  assert.ok(late);
  assert.throws(()=>b.outcome(late,'sending','paper-1'),conflict);
  b.outcome(late,'login');
  a.result(id,attempt,{status:'cancelled',progress:progress()});
  const update=b.claim(other,1,'update',undefined,{expId:'paper-1'});
  assert.ok(update);
  assert.throws(()=>a.claim(id,ids(files),target(files)),conflict);
  const separate=lib.append.claim(id,ids(files),target(files,'paper-2'));
  lib.append.result(id,separate,{status:'cancelled',progress:progress()});
  b.outcome(update,'login');
  assert.ok(a.claim(id,ids(files),target(files)));
});

test('aggregate limit is checked from metadata before writing, independently per record',t=>{
  const {id,a,db,save}=fixture(t);
  // Exercise the 256 MiB boundary without allocating a large database.
  for(const name of ['蓝','绿','红','白'])a.add(id,name,Buffer.of(1));
  db.prepare('UPDATE append_files SET size=? WHERE record=?').run(appendLimits.fileBytes,id);
  assert.throws(()=>a.add(id,'橙',Buffer.of(1)),{status:413});
  assert.equal(a.list(id).files.length,4);
  assert.equal(a.add(save(),'橙',Buffer.of(1)).files.length,1);
});

test('damaged receipt cannot authorize recovery, replay, or deletion of staged bytes',t=>{
  const {a,id,db}=fixture(t);
  const {files}=a.add(id,'黄色',Buffer.of(3));
  const proof=target(files);
  delete proof.scope;
  const attempt=a.claim(id,ids(files),proof);
  a.result(id,attempt,{status:'uncertain',progress:progress(1,1,0)});
  db.prepare('UPDATE append_receipts SET data=? WHERE record=?').run('damaged',id);
  assert.throws(()=>a.list(id),conflict);
  assert.throws(()=>a.claim(id,ids(files),proof),conflict);
  assert.throws(()=>a.acknowledge(id,attempt,{expId:'paper-1',confirmed:true}),conflict);
  assert.throws(()=>a.result(id,attempt,{status:'verified',progress:progress(1)}),conflict);
  assert.deepEqual(a.bytes(id,files[0].id),Buffer.of(3));
  assert.equal(a.blocked(id),true);
});
