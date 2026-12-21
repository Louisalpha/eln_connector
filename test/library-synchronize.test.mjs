import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createLibraryPanel} from '../ui/library-panel.js';

const tick=()=>new Promise(resolve=>setImmediate(resolve));

// Just the controls the real library panel uses. Public actions go through
// the same handlers as clicks, with all records and responses kept in memory.
function fixture(t) {
  function element() {
    return {dataset:{},children:[],value:'',textContent:'',hidden:true,open:false,inert:false,
      addEventListener(){},setAttribute(){},removeAttribute(){},querySelector:element,
      showModal(){this.open=true;},close(){this.open=false;},
      append(...items){this.children.push(...items);},replaceChildren(...items){this.children=items;}};
  }
  const controls=new Map();
  function $(id) {
    if(!controls.has(id))controls.set(id,element());
    return controls.get(id);
  }
  const old=Object.getOwnPropertyDescriptor(globalThis,'document');
  globalThis.document={documentElement:element(),createElement:element,querySelector:$,addEventListener(){}};
  t.after(()=>{if(old)Object.defineProperty(globalThis,'document',old);else delete globalThis.document;});
  $('libraryFilter').value='all';
  const records=['A','B'].map((id,i)=>({id,head:2,title:id,label:id,updated:i,stage:'preview',actionable:true}));
  const calls=[],errors=[],state={busy:false,viewBusy:false,fail:'',pause:null};
  const count=route=>calls.filter(c=>c.route===route).length;
  function pause(route) {
    const start=Promise.withResolvers(),end=Promise.withResolvers();
    state.pause={route,start,end};
    return {started:start.promise,release:end.resolve};
  }
  const panel=createLibraryPanel({$,embedded:true,busy:()=>state.busy,viewBusy:()=>state.viewBusy,
    message:(text,error)=>{if(error)errors.push(text);},snapshot:()=>({draft:'纸卡'}),
    async restore({library}){
      if(state.fail==='restore'){state.fail='';throw Error('临时渲染失败');}
      state.displayed=library.active.id+'@'+library.active.v;
    },
    async request(path,body){
      const route=path.slice('library/'.length);
      calls.push({route,...body});
      const rows=structuredClone(records);
      if(state.pause?.route===route) {
        const gate=state.pause;
        state.pause=null;gate.start.resolve();await gate.end.promise;
      }
      if(state.fail===route){state.fail='';throw Object.assign(Error('临时请求失败'),{status:route==='save'?409:503});}
      if(route==='list')return {records:rows};
      const row=rows.find(r=>r.id===body?.id);
      if(route==='history')return {record:row,versions:[{v:row.head,saved:1000},{v:1,saved:500}]};
      if(route==='fork'){
        const copy={...records[0],id:'copy',v:1,head:1};
        records.push(copy);
        const library={active:{...copy}};
        panel.update(library);
        return {library};
      }
      if(route==='open'){
        assert.ok(row);
        assert.equal(body.head,row.head);
        const library={active:{...row,v:body.v}};
        panel.update(library);
        return {library};
      }
      throw Error('Unexpected route '+route);
    }});
  panel.update({active:null});
  return {panel,$,records,calls,count,state,pause,errors};
}

test('an unrelated notification or ordinary list refresh cannot strand the active version',async t=>{
  const {panel,$,records,errors}=fixture(t);
  await panel.begin('A');
  records[0].head=3;
  await panel.synchronize({id:'B',v:2});
  await panel.synchronize({id:'A',v:3});
  assert.equal(panel.active.v,3);
  assert.equal(panel.blocked,false);
  records[0].head=4;
  await $('openLibrary').onclick();
  $('closeLibrary').onclick();
  await panel.synchronize();
  assert.equal(panel.active.v,4);
  assert.equal($('revisionNotice').hidden,true);
  assert.deepEqual(errors,[]);
});

test('an intentionally opened historical version stays pinned through later notifications',async t=>{
  const {panel,$,records,count}=fixture(t);
  await panel.begin('A');
  await $('versionHistory').onclick();
  await $('versionList').children.at(-1).children.at(-1).onclick();
  assert.equal(panel.active.v,1);
  records[0].head=3;
  await panel.synchronize({id:'A',v:3});
  await panel.synchronize();
  assert.equal(count('open'),2);
  assert.equal(panel.active.v,1);
  assert.equal(panel.blocked,true);
  assert.equal($('revisionNotice').hidden,true);
});

test('busy panel coalesces pending signals, including a later revision during the list request',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {panel,records,state,count,pause}=fixture(t);
  await panel.begin('A');
  state.busy=true;
  records[0].head=3;
  for(let i=0;i<10;i++)await panel.synchronize({id:'A',v:3});
  assert.equal(count('list'),1);
  state.busy=false;
  const gate=pause('list');
  const sync=panel.resumeSync();
  await gate.started;
  records[0].head=4;
  await panel.synchronize({id:'A',v:4});
  gate.release();
  await sync;await tick();
  assert.equal(panel.active.v,4);
  assert.equal(count('list'),3);
  assert.equal(count('open'),2);
  t.mock.timers.tick(60000);await tick();
  assert.equal(count('list'),3);
});

test('a failed synchronization offers one retry instead of looping or losing the current draft',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {panel,$,records,state,count}=fixture(t);
  await panel.begin('A');
  for(const route of ['list','open']){
    records[0].head++;
    state.fail=route;
    await panel.synchronize();
    assert.equal(panel.active.v,records[0].head-1);
    assert.equal($('revisionNotice').hidden,false);
    assert.equal($('compareRevision').hidden,true);
    assert.equal($('newRevision').textContent,'重新同步');
    const attempts=count('list');
    t.mock.timers.tick(60000);await tick();
    assert.equal(count('list'),attempts);
    await $('newRevision').onclick();await tick();
    assert.equal(panel.active.v,records[0].head);
    assert.equal(panel.needsRefresh,false);
    assert.equal($('revisionNotice').hidden,true);
  }
});

test('manual input is never replaced silently, even if a different record triggered the update',async t=>{
  const {panel,$,records,count}=fixture(t);
  await panel.begin('A');
  panel.changed();
  records[0].head=3;
  await panel.synchronize({id:'B',v:3});
  assert.equal(panel.active.v,2);
  assert.equal($('revisionNotice').hidden,false);
  assert.equal($('compareRevision').hidden,false);
  assert.equal(count('fork'),0);
  await $('newRevision').onclick();
  assert.equal(count('fork'),1);
  assert.equal(panel.active.v,3);
  assert.equal(panel.needsRefresh,false);
});

test('a user choosing the next record during synchronization wins over the previous record',async t=>{
  const {panel,$,records,pause,errors}=fixture(t);
  await panel.begin('A');
  records[0].head=3;
  const gate=pause('open');
  const sync=panel.synchronize({id:'A',v:3});
  await gate.started;
  const next=$('reviewLater').onclick();
  await tick();
  gate.release();
  await Promise.all([next,sync]);await tick();
  assert.equal(panel.active.id,'B');
  assert.equal(panel.active.v,2);
  assert.equal($('revisionNotice').hidden,true);
  assert.deepEqual(errors,[]);
});

test('a busy app can resume without an event or idle callback and does not poll after success',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {panel,records,count,state}=fixture(t);
  await panel.begin('A');
  state.busy=true;
  records[0].head=3;
  await panel.synchronize();
  state.busy=false;
  t.mock.timers.tick(500);await tick();
  assert.equal(panel.active.v,3);
  t.mock.timers.tick(60000);await tick();
  assert.equal(count('list'),2);
});

test('after a long busy period retry is bounded and the user can still resume',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {panel,$,records,count,state}=fixture(t);
  await panel.begin('A');
  state.busy=true;
  records[0].head=3;
  await panel.synchronize();
  for(let i=0;i<8;i++){t.mock.timers.tick(10000);await tick();}
  assert.equal(count('list'),1);
  assert.equal($('revisionNotice').hidden,false);
  assert.equal($('newRevision').textContent,'重新同步');
  state.busy=false;
  t.mock.timers.tick(60000);await tick();
  assert.equal(count('list'),1);
  await $('newRevision').onclick();await tick();
  assert.equal(panel.active.v,3);
  assert.equal(count('list'),2);
});

test('a delayed list snapshot cannot take over a later selection',async t=>{
  const {panel,$,records,pause,calls,errors}=fixture(t);
  await panel.begin('A');
  records[0].head=3;
  const gate=pause('list');
  const sync=panel.synchronize();
  await gate.started;
  const next=$('reviewLater').onclick();
  await tick();
  gate.release();
  await Promise.all([sync,next]);await tick();
  assert.equal(panel.active.id,'B');
  assert.deepEqual(calls.filter(c=>c.route==='open').map(c=>c.id),['A','B']);
  assert.equal(panel.needsRefresh,false);
  assert.deepEqual(errors,[]);
});

test('opening a pending revision reads the latest head even when a second signal was missed',async t=>{
  const {panel,$,records,state,errors}=fixture(t);
  await panel.begin('A');
  state.viewBusy=true;
  records[0].head=3;
  await panel.synchronize();
  state.viewBusy=false;
  records[0].head=4;
  await $('newRevision').onclick();
  assert.equal(panel.active.v,4);
  assert.equal(panel.needsRefresh,false);
  assert.deepEqual(errors,[]);
});

test('opening a revision after forking local edits can recover a failed open without forking twice',async t=>{
  const {panel,$,records,state,count}=fixture(t);
  await panel.begin('A');
  panel.changed();
  records[0].head=3;
  await panel.synchronize();
  state.fail='open';
  await $('newRevision').onclick();
  assert.equal(panel.active.id,'copy');
  assert.equal($('revisionNotice').hidden,false);
  records[0].head=4;
  await $('newRevision').onclick();await tick();
  assert.equal(panel.active.id,'A');
  assert.equal(panel.active.v,4);
  assert.equal(count('fork'),1);
  assert.equal(panel.needsRefresh,false);
});

test('a failed render after the server changed version remains recoverable after a fresh list',async t=>{
  const {panel,$,records,state,count}=fixture(t);
  await panel.begin('A');
  records[0].head=3;
  state.fail='restore';
  await panel.synchronize();
  assert.equal(panel.active.v,3);
  assert.equal(state.displayed,'A@2');
  assert.equal($('step2').inert,false);
  assert.equal($('newRevision').textContent,'重新同步');
  await panel.synchronize();
  assert.equal(panel.blocked,true);
  assert.equal($('revisionNotice').hidden,false);
  await $('newRevision').onclick();await tick();
  assert.equal(count('open'),3);
  assert.equal(state.displayed,'A@3');
  assert.equal(panel.needsRefresh,false);
});

test('retrying a failed history render preserves the explicitly chosen version',async t=>{
  const {panel,$,records,state}=fixture(t);
  await panel.begin('A');
  await $('versionHistory').onclick();
  state.fail='restore';
  await $('versionList').children.at(-1).children.at(-1).onclick();
  assert.equal($('revisionNotice').hidden,false);
  records[0].head=3;
  await $('newRevision').onclick();await tick();
  assert.equal(state.displayed,'A@1');
  assert.equal(panel.active.head,3);
  assert.equal($('revisionNotice').hidden,true);
});

test('a render failure after opening the original must not revive an inactive copy',async t=>{
  const {panel,$,records,state,count}=fixture(t);
  await panel.begin('A');
  panel.changed();
  records[0].head=3;
  await panel.synchronize();
  state.fail='restore';
  await $('newRevision').onclick();
  assert.equal(panel.active.id,'A');
  assert.equal(panel.blocked,true);
  await $('newRevision').onclick();
  assert.equal(state.displayed,'A@3');
  assert.equal(count('fork'),1);
  assert.equal(panel.blocked,false);
});

test('a save conflict surfaces the latest version without waiting for another notification',async t=>{
  const {panel,$,records,state,count}=fixture(t);
  await panel.begin('A');
  panel.changed();
  records[0].head=3;
  state.fail='save';
  await assert.rejects(panel.flush(),{status:409});
  await tick();
  assert.equal(panel.active.v,2);
  assert.equal(panel.blocked,true);
  assert.equal($('revisionNotice').hidden,false);
  assert.equal($('newRevision').textContent,'打开新版');
  await $('newRevision').onclick();
  assert.equal(count('fork'),1);
  assert.equal(state.displayed,'A@3');
  assert.equal(panel.blocked,false);
});
