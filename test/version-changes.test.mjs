import assert from 'node:assert/strict';
import {readFileSync,realpathSync,mkdirSync,mkdtempSync,rmSync,lstatSync,symlinkSync,unlinkSync} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {test} from 'node:test';
import {createReviewTools} from '../src/workbuddy-records.mjs';
import {openLibrary,LibraryError} from '../src/library-store.mjs';
import {importGroup} from '../src/inbox.mjs';
import {compareReference,compareVersions} from '../src/version-changes.mjs';

function setup(t) {
  const tmp=realpathSync.native(tmpdir()),root=mkdtempSync(path.join(tmp,'ineln-revisions-'));
  t.after(()=>{
    assert.equal(realpathSync.native(root),root);
    assert.equal(path.dirname(root),tmp);
    assert.match(path.basename(root),/^ineln-revisions-[a-z0-9]+$/i);
    rmSync(root,{recursive:true,maxRetries:3});
  });
  return root;
}
const note={name:'折纸.md',data:Buffer.from('# 纸卡\n## 实验操作\n沿对角线折叠。\n## 结果与讨论\n折痕平整。')};

test('comparisons are scoped to one record, trim long unchanged text and never include arbitrary fields or media',t=>{
  const library=openLibrary(setup(t));
  try {
    const {id}=importGroup(library,[note]).entry;
    const {state}=library.load(id);
    state.chatDraft='前'.repeat(2400)+'12.30'+'后'.repeat(1000);
    state.attachments=[{name:'图示.png',hash:'x'.repeat(64),local:'private-data'}];
    library.save({id,base:1,state,stage:'preview',reason:'加入材料'});
    state.bundle.metadata.title='第二次折纸';
    state.bundle.materialsRows.push(['纸条','','','','','']);
    state.chatDraft=state.chatDraft.replace('12.30','12.80');
    state.history=[{role:'user',content:'<b>保留原始单位</b>'}];
    state.attachments[0].hash='y'.repeat(64);
    library.save({id,base:2,state,stage:'preview',reason:'更正标题'});
    const {changes}=compareVersions(library,{id,from:2,to:3});
    assert.deepEqual(changes.map(c=>c.label).sort(),['标题','材料与仪器','预览对话','未发送的消息','附加文件'].sort());
    const diff=changes.find(c=>c.label==='未发送的消息');
    assert.match(diff.before,/12\.30/);
    assert.match(diff.after,/12\.80/);
    assert.ok(diff.after.length<600);
    assert.equal(changes.find(c=>c.label==='标题').after,'第二次折纸');
    assert.doesNotMatch(JSON.stringify(changes),/private-data|x{64}|y{64}|base64/);
    for(const [from,to] of [[1,1],[2,1],['1',2],[0,2],[1,4]]) {
      assert.throws(()=>compareVersions(library,{id,from,to}),LibraryError);
    }
    assert.equal(library.history(id).length,3);
    assert.equal(library.list()[0].title,'第二次折纸');
  } finally {library.close();}
});

test('a protected document, photo queue and unchanged pre-write snapshot never fabricate textual changes',t=>{
  const library=openLibrary(setup(t));
  try {
    const photo={name:'纸片.png',data:readFileSync(new URL('../examples/synthetic-photo.png',import.meta.url))};
    const {id}=importGroup(library,[photo]).entry;
    const {state}=library.load(id);
    state.pictures={pages:['data:image/png;base64,'+photo.data.toString('base64')],text:'折纸',questions:[],history:[]};
    library.save({id,base:1,state,stage:'review',reason:'识图'});
    const result=compareVersions(library,{id,from:1,to:2});
    assert.match(JSON.stringify(result),/转录文字/);
    assert.doesNotMatch(JSON.stringify(result),/base64/);
    library.save({id,base:2,state,stage:'review',reason:'快照',force:true});
    assert.deepEqual(compareVersions(library,{id,from:2,to:3}).changes,[]);
    const ref=importGroup(library,[note,photo],{origin:'reference',protect:true}).entry;
    assert.throws(()=>compareVersions(library,{id:ref.id,from:1,to:2}),LibraryError);
  } finally {library.close();}
});

test('working copies can compare only against the protected source pinned in that version',t=>{
  const lib=openLibrary(setup(t));
  try {
    const ref=importGroup(lib,[note],{origin:'reference',protect:true}).entry;
    const {state}=lib.load(ref.id);
    state.reference={id:ref.id,v:1};
    state.notes='私人补充';state.chatDraft='私人对话';
    const {id}=lib.save({state,origin:'copy',stage:'preview',reason:'另存一份'}).entry;
    assert.deepEqual(compareReference(lib,{id,v:1}).changes,[]);
    state.bundle.metadata.title='第二次复核';
    lib.save({id,base:1,state,stage:'preview',reason:'改标题'});
    const result=compareReference(lib,{id,v:2,reference:{id,v:2}});
    assert.deepEqual(result.changes.map(c=>c.label),['标题']);
    assert.equal(result.changes[0].after,'第二次复核');
    assert.doesNotMatch(JSON.stringify(result),/私人补充|私人对话/);
    const unrelated=lib.save({state:{...state,reference:{id,v:1}},origin:'copy',stage:'preview',reason:'其他'}).entry;
    for (const query of [{id:unrelated.id,v:1},{id:ref.id,v:1},{id,v:0},{id,v:99}])
      assert.throws(()=>compareReference(lib,query),LibraryError);
    assert.equal(lib.record(ref.id).head,1);
  } finally {lib.close();}
});

test('a WorkBuddy chat revision is visible in history and invalidates another conversation’s stale edit',async t=>{
  const workspace=setup(t), db=openLibrary(workspace);
  const changed=[],opened=[];
  const openPage=async args=>{opened.push(args);return {data:{opened:true}};};
  const review=()=>createReviewTools({workspace,openPage,onChanged:(id,v)=>changed.push({id,v})});
  const a=review(),b=review();
  try {
    const {id}=importGroup(db,[note]).entry;
    const original=db.load(id,1);
    const edit={id,v:1,message:'把标题改成“纸卡复测”',patches:[{op:'update_metadata',title:'纸卡复测'}]};
    await assert.rejects(a.call('eln_edit',edit),LibraryError);
    for(const client of [a,b]) assert.equal((await client.call('eln_record',{id})).data.v,1);
    assert.equal((await a.call('eln_edit',edit)).data.v,2);
    await assert.rejects(b.call('eln_edit',edit),LibraryError);
    assert.deepEqual(changed,[{id,v:2}]);
    assert.deepEqual(opened,[]);
    const diff=compareVersions(db,{id,from:1,to:2});
    assert.equal(diff.changes.find(change=>change.label==='标题').after,'纸卡复测');
    assert.deepEqual(db.load(id,1).state,original.state);
    assert.equal(db.record(id).delivery,null);
    assert.deepEqual(db.history(id).map(row=>row.v),[2,1]);
    const page=await b.call('eln_review',{id});
    assert.equal(page.data.record.v,2);
    assert.equal(page.data.opened,true);
    assert.deepEqual(opened,[{id,sidebar:true}]);
  } finally {a.close();b.close();db.close();}
});

test('WorkBuddy refuses a linked personal workspace before creating or opening any library',async t=>{
  const root=setup(t),target=path.join(root,'独立目录'),dest=path.join(root,'待审工作区');
  mkdirSync(target);
  symlinkSync(target,dest,process.platform==='win32'?'junction':'dir');
  const review=createReviewTools({workspace:dest,openPage:()=>assert.fail('unexpected page')});
  try {
    await assert.rejects(review.call('eln_queue'),LibraryError);
    for(const name of ['本机数据','投递']) assert.equal(lstatSync(path.join(target,name),{throwIfNoEntry:false}),undefined);
  } finally {review.close();unlinkSync(dest);}
});
