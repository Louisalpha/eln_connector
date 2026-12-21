import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createLibraryPanel} from '../ui/library-panel.js';

const settle=()=>new Promise(resolve=>setImmediate(resolve));
const offline=()=>Object.assign(Error('请求中断'),{unavailable:true});
const conflict=message=>Object.assign(Error(message),{status:409});

// A single local editor with synthetic rows. Its revision advances when a
// save commits, even when the browser never receives that acknowledgement.
async function fixture(t,ids=['A','B']){
  t.mock.timers.enable({apis:['setTimeout']});
  const element=()=>({dataset:{},classList:{toggle(){}},children:[],value:'',open:false,inert:false,
    addEventListener(){},setAttribute(){},removeAttribute(){},showModal(){this.open=true;},close(){this.open=false;},
    append(...items){this.children.push(...items);},replaceChildren(...items){this.children=items;}});
  const controls=new Map();
  function $(id){
    if(!controls.has(id))controls.set(id,element());
    return controls.get(id);
  }
  const previous=Object.getOwnPropertyDescriptor(globalThis,'document');
  globalThis.document={documentElement:element(),createElement:element,querySelector:$,addEventListener(){}};
  t.after(()=>{if(previous)Object.defineProperty(globalThis,'document',previous);else delete globalThis.document;});
  $('libraryFilter').value='all';
  const rows=ids.map((id,updated)=>({id,title:id,label:id,head:1,stage:'preview',actionable:true,updated}));
  const calls=[],warnings=[],questions=[],errors=[],state={revision:0};
  let gate,receipt,committed;
  function pause(route){
    const signal=Promise.withResolvers(),resume=Promise.withResolvers();
    gate={route,signal,resume};
    return {started:signal.promise,release:resume.resolve};
  }
  const panel=createLibraryPanel({
    $,embedded:true,busy:()=>false,ask:async text=>{questions.push(text);return false;},
    message(){},onSyncFailure:failed=>warnings.push(failed),
    snapshot:()=>({sourceId:panel.active.id,revision:state.revision,title:$('title').value,notes:$('reviewNotes').value}),
    restore({library}){
      if(state.failRender){state.failRender=false;throw Error('渲染失败');}
      $('title').value=library.active.title;
      $('reviewNotes').value=library.active.notes??'';
    },
    async request(path,body){
      const route=path.slice('library/'.length);
      calls.push({route,...body});
      if(gate?.route===route){
        const hold=gate;gate=undefined;
        hold.signal.resolve();
        await hold.resume.promise;
      }
      if(errors[0]?.route===route)throw errors.shift().error;
      if(route==='list')return {records:structuredClone(rows)};
      if(route==='leave')return {closed:true};
      let row=rows.find(r=>r.id===(body.id??body.sourceId));
      if(route==='save'){
        if(receipt?.saveStamp===body.saveStamp){
          assert.deepEqual(body,receipt);
        }else{
          assert.equal(body.revision,row.head);
          row.title=body.title;row.notes=body.notes;row.head++;
          receipt=structuredClone(body);
          committed={...row,v:row.head};
          if(state.loseReceipt){state.loseReceipt=false;throw offline();}
        }
        row={...committed,head:row.head};
      }else if(route==='fork'){
        assert.equal(body.revision,committed.v);
        row={...row,id:'copy',title:body.title,head:1};
        rows.push(row);
      }else assert.equal(route,'open');
      state.revision=row.v??row.head;
      const library={active:{...row,v:state.revision}};
      panel.update(library);
      return {library};
    },
  });
  panel.update({active:null});
  await panel.begin('A');
  calls.length=0;
  return {panel,$,state,rows,calls,warnings,questions,pause,
    fail:(route,error=offline())=>errors.push({route,error}),
    tick:async ms=>{t.mock.timers.tick(ms);await settle();}};
}

test('each failed list or reopen re-arms the shared warning until the form is synchronized',async t=>{
  const {panel,$,rows,warnings,fail}=await fixture(t);
  rows[0].head++;
  for(const route of ['list','list','open','open']){
    fail(route);
    await panel.synchronize();
    assert.equal(panel.blocked,true);
    assert.equal($('revisionNotice').hidden,true);
  }
  assert.deepEqual(warnings,[true,true,true,true]);
  await panel.synchronize();
  assert.deepEqual(warnings,[true,true,true,true,false]);
  assert.equal(panel.active.v,2);
  assert.equal(panel.blocked,false);
});

test('a failed render keeps its own recovery action through a failed background list',async t=>{
  const {panel,$,rows,state,warnings,fail}=await fixture(t);
  rows[0].head++;
  state.failRender=true;
  await panel.synchronize();
  fail('list');
  await panel.synchronize();
  assert.deepEqual(warnings,[]);
  assert.equal($('revisionNotice').hidden,false);
  await $('newRevision').onclick();
  assert.equal(panel.needsRefresh,false);
});

test('imported notes with no input event survive failed saves and a refused switch',async t=>{
  const {panel,$,rows,questions,fail,calls,tick}=await fixture(t);
  $('reviewNotes').value='保留这行纸卡备注';
  fail('save');fail('save');
  await assert.rejects(panel.flush(true),{unavailable:true});
  await $('openLibrary').onclick();
  assert.match($('localSaveState').textContent,/正在重试/);
  const selectB=()=>$('libraryList').children[1].children.at(-1).onclick();
  await selectB();
  assert.equal(questions.length,1);
  assert.equal(panel.active.id,'A');
  assert.equal(panel.needsRefresh,true);
  await panel.retrySave();
  assert.equal(rows[0].notes,'保留这行纸卡备注');
  await selectB();
  await tick(60000);
  assert.equal(panel.active.id,'B');
  assert.deepEqual(calls.filter(c=>c.route==='save').map(c=>c.saveStamp),[1,1,1]);
  assert.equal(rows[1].head,1);
});

test('temporary busy after a lost receipt retries identical bytes without making another edition',async t=>{
  const {panel,$,rows,state,fail,calls,tick}=await fixture(t);
  $('title').value='已折叠的纸卡';panel.changed();
  state.loseReceipt=true;
  await assert.rejects(panel.flush(),{unavailable:true});
  fail('save',conflict('上一项操作尚未完成。'));
  await tick(1200);
  assert.equal(panel.needsRefresh,true);
  assert.match($('localSaveState').textContent,/正在重试/);
  await tick(2400);
  await tick(60000);
  assert.deepEqual(calls,[calls[0],calls[0],calls[0]]);
  assert.equal(panel.needsRefresh,false);
  assert.equal(panel.active.v,2);
  assert.equal(rows[0].head,2);
});

test('a list showing our own unacknowledged save cannot strand a newer-version warning',async t=>{
  const {panel,$,state,calls}=await fixture(t);
  $('title').value='对折一次';panel.changed();
  state.loseReceipt=true;
  await assert.rejects(panel.flush(),{unavailable:true});
  await panel.synchronize();
  await $('openLibrary').onclick();
  await $('closeLibrary').onclick();
  assert.equal(panel.blocked,true);
  assert.equal($('revisionNotice').hidden,true);
  await panel.retrySave();
  assert.equal(panel.needsRefresh,false);
  assert.equal(panel.active.v,2);
  assert.equal(calls.filter(c=>c.route==='open').length,0);
});

test('edits made during replay use the confirmed revision before any pending synchronization',async t=>{
  const {panel,$,rows,state,pause,calls,tick}=await fixture(t);
  $('title').value='纸卡一';panel.changed();
  state.loseReceipt=true;
  await assert.rejects(panel.flush(),{unavailable:true});
  const gate=pause('save'),replay=panel.retrySave();
  await gate.started;
  $('title').value='纸卡二';panel.changed();
  const concurrent=panel.flush();
  await panel.synchronize();
  gate.release();
  await Promise.all([replay,concurrent]);await tick(60000);
  assert.deepEqual(calls.map(c=>c.route),['save','save','save','list']);
  assert.deepEqual(calls[1],calls[0]);
  assert.deepEqual([calls[2].revision,calls[2].saveStamp],[2,2]);
  assert.deepEqual([rows[0].head,rows[0].title],[3,'纸卡二']);
  assert.equal(panel.blocked,false);
});

test('an actual version conflict stops replay and keeps the editable text for review',async t=>{
  const {panel,$,rows,fail,calls,tick,pause}=await fixture(t);
  $('title').value='手改纸卡';panel.changed();
  fail('save');
  await assert.rejects(panel.flush(),{unavailable:true});
  rows[0].head++;
  fail('save',conflict('当前稿件已变化，请重新核对。'));
  const gate=pause('save');
  await tick(1200);await gate.started;
  $('title').value='手改纸卡二';panel.changed();
  gate.release();await settle();await tick(60000);
  assert.deepEqual(calls.map(c=>c.route),['save','save','list']);
  assert.equal($('title').value,'手改纸卡二');
  assert.equal($('newRevision').textContent,'打开新版');
  assert.equal(panel.needsRefresh,true);
});

for(const editing of [false,true]){
  test('a replay confirms v2 while another editor owns v3, further input='+editing,async t=>{
    const {panel,$,state,rows,calls,tick}=await fixture(t);
    $('title').value='已保存的第二版';panel.changed();
    state.loseReceipt=true;
    await assert.rejects(panel.flush(),{unavailable:true});
    Object.assign(rows[0],{title:'对话修改的第三版',head:3});
    if(editing){$('title').value='待保留的手改';panel.changed();}
    await panel.retrySave();await tick(60000);
    assert.deepEqual(calls.filter(c=>c.route==='save').map(c=>c.saveStamp),[1,1]);
    if(editing){
      assert.deepEqual([panel.active.v,panel.active.head],[2,3]);
      assert.equal($('title').value,'待保留的手改');
      assert.equal($('newRevision').textContent,'打开新版');
      await $('newRevision').onclick();
      assert.equal(rows.find(r=>r.id==='copy').title,'待保留的手改');
    }
    assert.equal(panel.active.v,3);
    assert.equal($('title').value,'对话修改的第三版');
    assert.equal(panel.needsRefresh,false);
  });
}

for(const route of ['list','open','leave']){
  test('advance protects the current form throughout the pending '+route,async t=>{
    const {panel,$,rows,pause}=await fixture(t,route==='leave'?['A']:['A','B']);
    $('step1').inert=true;
    $('title').value='正在核对的纸卡';panel.changed();
    const gate=pause(route),advance=panel.advance();
    await gate.started;
    assert.equal($('step2').inert,true);
    assert.equal(rows[0].title,'正在核对的纸卡');
    gate.release();await advance;
    assert.equal($('step2').inert,false);
    assert.equal($('step1').inert,true);
    assert.equal(panel.active?.id,route==='leave'?undefined:'B');
  });
}

test('an interrupted manual switch releases the original form without resetting its title',async t=>{
  const {panel,$,pause,fail}=await fixture(t);
  await $('openLibrary').onclick();
  const gate=pause('open');
  fail('open');
  const opening=$('libraryList').children[1].children.at(-1).onclick();
  await gate.started;
  assert.equal($('step2').inert,true);
  gate.release();await opening;
  assert.equal($('step2').inert,false);
  assert.equal(panel.active.id,'A');
  assert.equal($('title').value,'A');
});
