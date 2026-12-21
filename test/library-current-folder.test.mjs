import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,realpathSync,renameSync,rmSync,utimesSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createLibraryActions} from '../src/library-actions.mjs';
import {createLibrarySession} from '../src/library-session.mjs';
import {LibraryError,setInboxFolder} from '../src/library-store.mjs';

const quick={quietMs:0,minAgeMs:0};
const pixel='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const paper=color=>'# 虚构纸卡\n## 实验操作\n铺开纸卡。\n## 结果与讨论\n纸卡颜色为'+color+'。';
const conflict=e=>e instanceof LibraryError && e.status===409;
const scoped={currentFolder:true};

function fixture(t,scanOptions=quick) {
  const base=realpathSync.native(tmpdir()),tmp=mkdtempSync(path.join(base,'ineln-current-'));
  const workspace=path.join(tmp,'local'),next=path.join(tmp,'next');
  mkdirSync(workspace);
  mkdirSync(next);
  const book=createLibrarySession(workspace),other=createLibrarySession(workspace);
  t.after(async()=>{
    await other.close();
    await book.close();
    assert.equal(realpathSync.native(tmp),tmp);
    assert.equal(path.dirname(tmp),base);
    assert.match(path.basename(tmp),/^ineln-current-[a-z0-9]+$/i);
    rmSync(tmp,{recursive:true,maxRetries:4});
  });
  const calls=[],hooks={};
  const {handle}=createLibraryActions(book,{
    scanOptions,rulesState:async()=>({}),
    async assistantFor() {
      hooks.before?.();
      return {
        async structureDetailed(bundle) {calls.push('text');hooks.during?.();return {bundle};},
        async reviewImage() {calls.push('image');return {text:paper('白色'),questions:[]};},
      };
    }
  });
  const put=(name,value=paper(name))=>{
    const file=path.join(book.library.paths.inbox,name);
    writeFileSync(file,value);
    return file;
  };
  const scan=()=>handle('scan',scoped);
  const prepare=(id,options={})=>handle('prepare',{...scoped,id,manual:true,confirmed:true,shareText:true,
    ai:{enabled:true,provider:'external'},...options},{signal:new AbortController().signal});
  return {book,other,workspace,next,calls,hooks,handle,put,scan,prepare};
}

test('one click waits for just-copied files as one batch, leaving later arrivals for the next click',async t=>{
  const {put,scan,book,other,prepare,calls}=fixture(t,{});
  put('白卡.md');
  const result=scan();
  put('蓝卡.md');
  const later=await other.scan(quick);
  assert.equal(later.added,2);
  const {currentIds,scan:report}=await result;
  assert.equal(report.pending,0);
  assert.equal(report.skipped,1);
  assert.deepEqual(currentIds.map(id=>book.library.record(id).label),['白卡.md']);
  const lateId=later.imported.find(id=>!currentIds.includes(id));
  await assert.rejects(prepare(lateId),conflict);
  assert.deepEqual(calls,[]);
  assert.equal((await prepare(currentIds[0])).stage,'preview');
  assert.deepEqual(calls,['text']);
  assert.deepEqual((await scan()).currentIds,[lateId]);
});

test('only unchanged, unambiguous and unclaimed entries in the bound folder are eligible',async t=>{
  const {put,scan,prepare,book,other,next,workspace,handle,calls}=fixture(t);
  put('历史.md');
  const legacy=await handle('scan',{});
  assert.deepEqual(Object.keys(legacy).sort(),['scan','stats']);
  const [history]=legacy.scan.imported;
  await assert.rejects(prepare(history),conflict);
  assert.deepEqual((await scan()).currentIds,[history]);
  setInboxFolder(workspace,next);
  await assert.rejects(prepare(history),conflict);
  put('同名.md',paper('白色'));
  const moved=put('移走.md');
  put('占用.md');
  put('当前.md');
  const {currentIds}=await scan();
  assert.equal(currentIds.length,4);
  const id=label=>currentIds.find(id=>book.library.record(id).label===label);
  renameSync(moved,path.join(workspace,'移走.md'));
  put('同名.md',paper('蓝色'));
  const lease=other.library.claimIntake(id('占用.md'));
  assert.ok(lease);
  for(const name of ['同名.md','移走.md','占用.md']) await assert.rejects(prepare(id(name)),conflict);
  const selected=await scan();
  assert.equal(selected.scan.added,1);
  assert.deepEqual(selected.currentIds,[id('当前.md')]);
  await assert.rejects(prepare(selected.scan.imported[0]),conflict);
  other.library.releaseIntake(id('占用.md'),lease);
  await assert.rejects(prepare(id('占用.md')),conflict);
  assert.deepEqual(calls,[]);
  assert.equal((await prepare(history,{currentFolder:false})).stage,'preview');
  assert.deepEqual(calls,['text']);
});

test('an edited group and a future timestamp stay pending without a second enumeration',async t=>{
  const {book,put,scan,calls}=fixture(t,{quietMs:1,minAgeMs:80});
  const group=path.join(book.library.paths.inbox,'纸卡');
  mkdirSync(group);
  put('纸卡/纸卡.md');
  const future=put('时钟.md');
  utimesSync(future,new Date(),new Date(Date.now()+60000));
  const pending=scan();
  put('纸卡/图.png',Buffer.from(pixel,'base64'));
  const result=await pending;
  assert.equal(result.scan.pending,2);
  assert.equal(result.scan.added,0);
  assert.deepEqual(result.currentIds,[]);
  assert.deepEqual(calls,[]);
  assert.equal((await scan()).currentIds.length,1);
});

test('a later observation of the same bytes, a restored item and a new scan invalidate old selections',async t=>{
  const {put,scan,other,book,prepare,handle,calls}=fixture(t);
  const file=put('蓝卡.md');
  const {currentIds:[id]}=await scan();
  const earlier=new Date(Date.now()-10000);
  utimesSync(file,earlier,earlier);
  assert.equal((await other.scan(quick)).skipped,1);
  await assert.rejects(prepare(id),conflict);
  assert.deepEqual((await scan()).currentIds,[id]);
  const {stamp}=book.library.trashPreview(id,1);
  const removed=book.library.trash(id,1,stamp);
  const {life}=book.library.untrash(id,1,removed.life);
  await assert.rejects(prepare(id,{life}),conflict);
  assert.deepEqual((await scan()).currentIds,[id]);
  await handle('scan',{});
  await assert.rejects(prepare(id,{life}),conflict);
  assert.deepEqual(calls,[]);
  await scan();
  assert.equal((await prepare(id,{life})).stage,'preview');
});

test('a changed source before model dispatch or while processing never becomes a prepared version',async t=>{
  const {put,scan,prepare,book,hooks,calls}=fixture(t);
  put('卡片.md');
  const {currentIds:[id]}=await scan();
  hooks.before=()=>put('卡片.md',paper('绿色'));
  await assert.rejects(prepare(id),conflict);
  assert.deepEqual(calls,[]);
  assert.equal(book.library.record(id).head,1);
  assert.ok(book.library.intakeQueue().some(row=>row.id===id));
  hooks.before=undefined;
  put('纸片.md');
  const {currentIds:[second]}=await scan();
  hooks.during=()=>put('纸片.md',paper('红色'));
  await assert.rejects(prepare(second),conflict);
  assert.deepEqual(calls,['text']);
  assert.equal(book.library.record(second).head,1);
  assert.ok(book.library.intakeQueue().some(row=>row.id===second));
});

test('image preparation checks the same folder after asynchronous model selection',async t=>{
  const {put,scan,prepare,book,hooks,calls,workspace,next}=fixture(t);
  put('白卡.png',Buffer.from(pixel,'base64'));
  const {currentIds:[id]}=await scan();
  const vision={mode:'vision',shareImages:true,pages:['data:image/png;base64,'+pixel]};
  hooks.before=()=>setInboxFolder(workspace,next);
  await assert.rejects(prepare(id,vision),conflict);
  assert.deepEqual(calls,[]);
  assert.equal(book.library.record(id).head,1);
  setInboxFolder(workspace,null);
  hooks.before=undefined;
  await scan();
  assert.equal((await prepare(id,vision)).stage,'review');
  assert.deepEqual(calls,['image']);
});
