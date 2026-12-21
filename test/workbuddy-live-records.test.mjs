import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {importGroup} from '../src/inbox.mjs';
import {LibraryError,openLibrary} from '../src/library-store.mjs';
import {createReviewTools} from '../src/workbuddy-records.mjs';

const conflict=e=>e instanceof LibraryError && e.status===409;
const rename=({id,v},title='蓝卡复测')=>({id,v,message:'把标题改为'+title,patches:[{op:'update_metadata',title}]});
const pane=(row,turn=0,context=randomUUID())=>({...row,turn,context});

function fixture(t,{panelTurn}={}) {
  const base=realpathSync.native(tmpdir()),workspace=mkdtempSync(path.join(base,'ineln-live-'));
  const db=openLibrary(workspace),changes=[];
  let live=null,serial=0;
  const review=createReviewTools({
    workspace,panelTurn,liveScope:()=>live,resolveContext:context=>live?.context===context?live:null,
    onChanged:(id,v)=>changes.push({id,v}),
  });
  t.after(()=>{
    review.close();
    db.close();
    assert.equal(realpathSync.native(workspace),workspace);
    assert.equal(path.dirname(workspace),base);
    assert.match(path.basename(workspace),/^ineln-live-[a-z0-9]+$/i);
    rmSync(workspace,{recursive:true,maxRetries:4});
  });
  function add(title,name,{body='平铺纸卡。',...options}={}) {
    const data=Buffer.from('# '+title+'\n## 实验操作\n'+body+'\n## 结果与讨论\n纸卡共 '+(++serial)+' 张。');
    const {entry}=importGroup(db,[{name,data}],{origin:'manual',...options});
    return {id:entry.id,v:entry.head};
  }
  const blue=add('蓝色卡检查','甲.md'),green=add('绿色卡检查','乙.md');
  const invoke=async(name,args)=>(await review.call(name,args)).data;
  const read=({id},extra={})=>invoke('eln_record',{id,...extra});
  const lookup=(query,extra={})=>invoke('eln_queue',{query,all:true,...extra});
  const edit=request=>invoke('eln_edit',request);
  const show=value=>{live=value;};
  return {db,add,blue,green,show,changes,read,lookup,edit,invoke};
}

test('an ordinary by-ID read still authorizes a change outside any review panel',async t=>{
  const {db,blue,green,changes,read,edit}=fixture(t);
  const saved=await edit(rename(await read(blue)));
  assert.equal(saved.changed,true);
  assert.deepEqual(changes,[{id:blue.id,v:blue.v+1}]);
  assert.equal(db.load(blue.id).state.bundle.metadata.title,'蓝卡复测');
  assert.equal(db.load(green.id).v,green.v);
});

test('a newly opened panel revokes a plain read and closing it does not revive a rejected request',async t=>{
  const {blue,green,show,read,edit,changes}=fixture(t);
  const request=rename(await read(blue));
  show(pane(green));
  await assert.rejects(edit(request),conflict);
  show(null);
  await assert.rejects(edit(request),conflict);
  assert.deepEqual(changes,[]);
  assert.equal((await edit(rename(await read(blue)))).changed,true);
});

test('opening a different draft by context and returning to no panel revokes the earlier by-ID read',async t=>{
  const {blue,green,show,read,edit,invoke,changes}=fixture(t);
  const request=rename(await read(blue));
  const panel=pane(green);
  show(panel);
  const current=await invoke('eln_record',{context:panel.context});
  assert.equal(current.id,green.id);
  show(null);
  await assert.rejects(edit(request),conflict);
  assert.deepEqual(changes,[]);
  assert.equal((await edit(rename(await read(blue)))).changed,true);
});

test('the host can signal an open and close even when no conversation tool ran in between',async t=>{
  let generation=0;
  const {blue,green,show,read,edit,changes}=fixture(t,{panelTurn:()=>generation});
  const request=rename(await read(blue));
  generation++;
  show(pane(green,generation));
  show(null);
  await assert.rejects(edit(request),conflict);
  assert.deepEqual(changes,[]);
  assert.equal((await edit(rename(await read(blue)))).changed,true);
});

test('a by-ID read inside a panel stays read-only without a unique exact name, even for the current draft',async t=>{
  const {db,blue,green,show,read,edit,changes,invoke}=fixture(t);
  const panel=pane(blue,5);
  show(panel);
  for(const args of [{},{all:true},{all:true,query:'蓝色卡'},{all:true,query:'甲.'},{all:true,query:'甲.md',offset:1}]){
    const queue=await invoke('eln_queue',args);
    assert.ok(!JSON.stringify(queue).includes(panel.context));
    const row=await read(blue);
    assert.equal(row.context,undefined);
    assert.equal(row.turn,undefined);
    assert.ok(!JSON.stringify(row).includes(panel.context));
    await assert.rejects(edit(rename(row)),conflict);
  }
  await assert.rejects(edit(rename(await read(green))),conflict);
  assert.equal(db.load(blue.id).v,blue.v);
  assert.deepEqual(changes,[]);
});

test('a precise title or original filename permits an edit to a different draft in the same panel turn',async t=>{
  const {db,blue,green,show,changes,invoke,read,edit}=fixture(t);
  const panel=pane(green,1);
  show(panel);
  for(const [args,title,v] of [[{query:'蓝色卡检查'},'初次复测',2],[{query:'甲.md',all:true},'二次复测',3]]){
    const list=await invoke('eln_queue',args);
    assert.deepEqual(list.items.map(row=>row.id),[blue.id]);
    assert.ok(!JSON.stringify(list).includes(panel.context));
    const row=await read(blue);
    assert.equal(row.context,undefined);
    assert.equal(row.turn,undefined);
    const request=rename(row,title);
    assert.equal((await edit(request)).v,v);
    await assert.rejects(edit(request),conflict);
    const {state}=db.load(blue.id);
    assert.equal(state.bundle.metadata.title,title);
    assert.ok(!JSON.stringify(state).includes(panel.context));
  }
  assert.deepEqual(changes,[{id:blue.id,v:2},{id:blue.id,v:3}]);
  assert.equal(db.load(green.id).v,green.v);
});

test('changing record, turn, version, window, or closing the panel invalidates an exact lookup and a read',async t=>{
  const {db,blue,green,show,lookup,read,edit,changes}=fixture(t);
  const first=pane(green,7);
  const busy={context:first.context,turn:first.turn};
  for(const next of [pane(blue,7,first.context),{...first,turn:9},{...first,v:first.v+1},pane(green,7),busy,null]){
    show(first);
    await lookup('甲.md');
    const request=rename(await read(blue));
    show(next);
    await assert.rejects(edit(request),conflict);
    show(first);
    await assert.rejects(edit(request),conflict);
    if(next){
      await lookup('甲.md');
      show(next);
      await assert.rejects(edit(rename(await read(blue))),conflict);
    }
  }
  assert.deepEqual(changes,[]);
  assert.equal(db.load(blue.id).v,blue.v);
});

test('a precise queue match is bound to its record and version before and after the read',async t=>{
  const {db,blue,green,show,lookup,read,edit,changes}=fixture(t);
  show(pane(green,2));
  const update=()=>{
    const {state,v}=db.load(blue.id);
    state.notes='另一个窗口修订 '+v;
    db.save({id:blue.id,base:v,stage:'preview',state,reason:'模拟另一窗口'});
  };
  await lookup('甲.md');
  await assert.rejects(edit(rename(await read(green))),conflict);
  await lookup('甲.md');
  update();
  await assert.rejects(edit(rename(await read(blue))),conflict);
  await lookup('甲.md');
  const row=await read(blue);
  update();
  await assert.rejects(edit(rename(row)),conflict);
  assert.equal(db.load(blue.id).state.bundle.metadata.title,'蓝色卡检查');
  assert.deepEqual(changes,[]);
});

test('new namesakes and hidden reference copies count across the whole library',async t=>{
  const {add,blue,green,show,lookup,read,edit,changes}=fixture(t);
  show(pane(green));
  await lookup('蓝色卡检查');
  const old=rename(await read(blue));
  add('蓝色卡检查','丙.md',{protect:true});
  await assert.rejects(edit(old),conflict);
  add('另一次检查','甲.md',{protect:true});
  for(const query of ['蓝色卡检查','甲.md']){
    assert.equal((await lookup(query)).total,2);
    await assert.rejects(edit(rename(await read(blue))),conflict);
    assert.equal((await lookup(query,{all:false})).total,1);
    await assert.rejects(edit(rename(await read(blue))),conflict);
  }
  assert.deepEqual(changes,[]);
});

test('reading another page of the same long document keeps an exact lookup valid',async t=>{
  const {add,green,show,lookup,read,edit}=fixture(t);
  const long=add('长页检查','长页.md',{body:'纸卡放平。'.repeat(3700)});
  show(pane(green));
  await lookup('长页.md');
  const first=await read(long);
  assert.ok(first.next>0);
  const last=await read(long,{offset:first.next});
  assert.equal(last.next,null);
  assert.equal((await edit(rename(last))).changed,true);
});

test('a failed current-panel read cannot lend a previous exact search to a fallback ID read',async t=>{
  const {blue,green,show,lookup,read,edit,changes}=fixture(t);
  const panel=pane(green),{context}=panel;
  show(panel);
  for(const stale of [randomUUID(),context]){
    await lookup('甲.md');
    await assert.rejects(read(blue,{context:stale}),conflict);
    await assert.rejects(edit(rename(await read(blue))),conflict);
  }
  assert.deepEqual(changes,[]);
});

test('an invalid handoff must not resurrect an old by-ID write even if its former target was explicit',async t=>{
  const {blue,green,show,lookup,read,edit,changes}=fixture(t);
  show(pane(green));
  const context=randomUUID();
  for(const attempt of [()=>read(blue,{context}),request=>edit({...request,context,turn:0})]){
    await lookup('甲.md');
    const request=rename(await read(blue));
    await assert.rejects(attempt(request),conflict);
    await assert.rejects(edit(request),conflict);
  }
  assert.deepEqual(changes,[]);
});

test('a newer search or opening a different draft supersedes the prior exact selection',async t=>{
  const {blue,green,show,lookup,read,edit,changes}=fixture(t);
  show(pane(green));
  for(const moveOn of [()=>lookup('乙.md'),()=>lookup('色卡'),()=>read(green)]){
    await lookup('甲.md');
    await moveOn();
    await assert.rejects(edit(rename(await read(blue))),conflict);
    await lookup('甲.md');
    const previous=rename(await read(blue));
    await moveOn();
    await assert.rejects(edit(previous),conflict);
  }
  assert.deepEqual(changes,[]);
});

test('relative edits keep their own live turn and never silently fall back to plain IDs',async t=>{
  const {blue,green,show,invoke,edit,changes}=fixture(t);
  const panel=pane(blue,4),{context}=panel;
  show(panel);
  const current=async()=>{
    const row=await invoke('eln_record',{context});
    return {...rename(row),context:row.context,turn:row.turn};
  };
  const old=await current();
  show(pane(green,5,context));
  await assert.rejects(edit(old),conflict);
  await assert.rejects(edit(rename(old)),conflict);
  show(pane(blue,6,context));
  await assert.rejects(edit(old),conflict);
  const fresh=await current();
  assert.equal(fresh.turn,6);
  assert.equal((await edit(fresh)).changed,true);
  assert.deepEqual(changes,[{id:blue.id,v:blue.v+1}]);
});

test('an old exact search cannot authorize a delayed edit even when the panel stays open',async t=>{
  const {blue,green,show,lookup,read,edit,changes}=fixture(t);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  show(pane(green));
  await lookup('甲.md');
  t.mock.timers.tick(6*60*1000);
  await assert.rejects(edit(rename(await read(blue))),conflict);
  await lookup('甲.md');
  const request=rename(await read(blue));
  t.mock.timers.tick(6*60*1000);
  await assert.rejects(edit(request),conflict);
  assert.deepEqual(changes,[]);
  await lookup('甲.md');
  assert.equal((await edit(rename(await read(blue)))).changed,true);
});
