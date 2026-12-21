import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createLibraryPanel} from '../ui/library-panel.js';

// Use only synthetic records. The request shim updates the panel before
// returning a new source, just as the shared workbench request handler does.
function fixture(t,{ids=['R'],embedded=true}={}) {
  function element() {
    const events={};
    return {dataset:{},classList:{toggle(){}},children:[],value:'',hidden:true,open:false,scrollTop:0,
      setAttribute(){},removeAttribute(){},addEventListener(name,fn){events[name]=fn;},
      focus(){document.activeElement=this;},showModal(){this.open=true;this.scrollTop=0;},
      close(){this.open=false;this.scrollTop=0;events.close?.();},
      append(...items){this.children.push(...items);},
      replaceChildren(...items){this.children=items;this.scrollTop=0;}};
  }
  const controls=new Map();
  const $=id=>{if(!controls.has(id))controls.set(id,element());return controls.get(id);};
  const old=Object.getOwnPropertyDescriptor(globalThis,'document');
  globalThis.document={documentElement:element(),createElement:element,querySelector:$,addEventListener(){}};
  t.after(()=>{if(old)Object.defineProperty(globalThis,'document',old);else delete globalThis.document;});
  $('libraryFilter').value='all';
  const rows=ids.map((id,i)=>({id,label:id,title:id,updated:i,head:2,stage:'preview',
    protected:id==='R',actionable:id!=='R'}));
  const state={finished:[],calls:[],alerts:[],homes:0};
  const count=route=>state.calls.filter(x=>x.route===route).length;
  const panel=createLibraryPanel({$,embedded,busy:()=>false,ask:async()=>false,
    snapshot:()=>({edits:$('title').value}),message:(text,error)=>{if(error)state.alerts.push(text);},
    home(){
      state.homes++;
      $('reviewHome').hidden=false;
      $('step2').hidden=true;
      document.documentElement.dataset.view='home';
    },
    finished:result=>state.finished.push(result),
    async restore({library}){$('step2').hidden=false;$('title').value=library.active.title;},
    async request(path,body){
      const route=path.slice('library/'.length);
      state.calls.push({route,...body});
      if(state.pause?.route===route){
        const gate=state.pause;
        state.pause=null;
        await gate.promise;
      }
      if(state.fail?.route===route){
        const {status,message='请求中断'}=state.fail;
        state.fail=null;
        throw Object.assign(Error(message),{status});
      }
      if(route==='list')return {records:structuredClone(rows)};
      if(route==='leave')return {closed:true};
      const row=rows.find(r=>r.id===body?.id);
      if(route==='history')return {record:row,versions:[{v:row.head,saved:200},{v:1,saved:100}]};
      let active;
      if(route==='open'){
        if(row.head!==body.head)throw Error('已更新');
        if(body.userSelection&&row.actionable)for(const item of rows)item.focused=item===row;
        active={...row,v:body.v};
      }else if(route==='copy'){
        active={...panel.active,id:'copy',protected:false,actionable:true,v:1,head:1};
      }else if(route==='save'){
        const current=rows.find(r=>r.id===panel.active.id);
        current.title=body.edits;
        current.head++;
        active={...current,v:current.head};
      }else throw Error('Unexpected route '+path);
      const library={active,stats:{total:rows.length}};
      panel.update(library);
      return {library};
    }});
  panel.update({active:null,stats:{total:rows.length}});
  const click=id=>$(id).onclick();
  const select=id=>$('libraryList').children.find(row=>row.children[1].children[0].textContent===id)
    .children.at(-1).onclick();
  function pause(route){
    const gate=Promise.withResolvers();
    state.pause={route,promise:gate.promise};
    return gate.resolve;
  }
  return {panel,$,rows,state,count,click,select,pause};
}

test('sole reference returns home immediately and keeps receipts even before leave resolves',async t=>{
  const {panel,$,state,click,pause}=fixture(t);
  await panel.begin();
  $('receiptStrip').hidden=false;
  $('receiptText').textContent='先前回执';
  await click('homeHistory');
  assert.equal($('backFromReference').hidden,false);
  assert.equal($('referenceDestination').textContent,'返回首页');
  assert.equal($('reviewLater').hidden,true);
  const release=pause('leave');
  const back=click('backFromReference');
  assert.equal($('reviewHome').hidden,false);
  assert.equal($('step2').hidden,true);
  assert.equal($('libraryCurrent').hidden,true);
  assert.equal(document.activeElement,$('homeHistory'));
  assert.equal(panel.active,null);
  assert.equal(state.homes,1);
  assert.deepEqual(state.finished,[]);
  assert.equal($('receiptStrip').hidden,false);
  assert.equal($('receiptText').textContent,'先前回执');
  release();await back;
  assert.deepEqual(state.calls.map(c=>c.route),['list','open','leave']);
  assert.deepEqual(state.calls.at(-1),{route:'leave',id:'R',v:2});
});

test('a direct link can exit while a background read is stalled without reopening the reference',async t=>{
  const {panel,$,state,click,pause,count}=fixture(t);
  await panel.begin('R');
  $('syncWarning').hidden=false;
  const release=pause('list');
  const sync=panel.synchronize();
  const back=click('backFromReference');
  assert.equal(state.homes,1);
  assert.equal($('syncWarning').hidden,false);
  assert.equal($('reviewHome').hidden,false);
  release();await Promise.all([sync,back]);
  assert.equal(count('open'),1);
  assert.equal(count('leave'),1);
  assert.equal(panel.active,null);
});

test('a historical reference returns to the filtered list at both scroll offsets, including offline',async t=>{
  const {panel,$,rows,state,click,select,pause}=fixture(t,{ids:['A','R']});
  rows[1].stage='review';
  await panel.begin('A');
  await click('openLibrary');
  $('librarySearch').value='r';
  $('libraryFilter').value='images';
  $('libraryFilter').onchange();
  $('libraryList').scrollTop=124;
  $('libraryPanel').scrollTop=38;
  await select('R');
  await click('versionHistory');
  await $('versionList').children.at(-1).children.at(-1).onclick();
  assert.equal(panel.active.v,1);
  assert.equal($('referenceDestination').textContent,'返回记录库');
  $('librarySearch').value='';
  $('libraryFilter').value='all';
  state.fail={route:'leave',status:503};
  await click('backFromReference');
  function checkList(){
    assert.equal($('libraryPanel').open,true);
    assert.equal($('librarySearch').value,'r');
    assert.equal($('libraryFilter').value,'images');
    assert.equal($('libraryList').children.length,1);
    assert.equal($('libraryList').scrollTop,124);
    assert.equal($('libraryPanel').scrollTop,38);
  }
  checkList();
  const release=pause('list');
  const recovered=panel.retryLeave();
  checkList();
  release();await recovered;
  checkList();
  assert.deepEqual(state.calls.filter(c=>c.route==='leave'),Array(2).fill({route:'leave',id:'R',v:1}));
  await click('closeLibrary');
  assert.equal($('reviewHome').hidden,false);
  assert.equal(panel.active,null);
});

test('offline exit ignores stale metadata and never retries against a newly opened record',async t=>{
  const {panel,$,state,click,count}=fixture(t,{ids:['A','R']});
  await panel.begin('R');
  const old=panel.active;
  state.fail={route:'leave',status:412};
  await click('backFromReference');
  panel.update({active:old});
  assert.equal(panel.active,null);
  await click('homeHistory');
  assert.equal(panel.active.id,'A');
  await panel.retryLeave();
  assert.equal(count('leave'),1);
  assert.equal($('backFromReference').hidden,true);
});

test('explicitly reopening the same reference invalidates an outstanding leave',async t=>{
  const {panel,$,state,click,count}=fixture(t);
  await panel.begin('R');
  state.fail={route:'leave',status:503};
  await click('backFromReference');
  await click('homeHistory');
  await panel.retryLeave();
  assert.equal(count('leave'),1);
  assert.equal(panel.active.id,'R');
  assert.equal($('backFromReference').hidden,false);
  state.fail={route:'leave',status:409,message:'当前稿件已变化，请重新核对。'};
  await click('backFromReference');
  await panel.retryLeave();
  assert.equal(count('leave'),2);
});

test('a temporary busy response retains only the original leave and no active form',async t=>{
  const {panel,state,click,count}=fixture(t);
  await panel.begin('R');
  state.fail={route:'leave',status:409,message:'上一项操作尚未完成。'};
  await click('backFromReference');
  assert.equal(panel.active,null);
  await panel.retryLeave();
  await panel.retryLeave();
  assert.equal(count('leave'),2);
  assert.equal(count('open'),1);
});

test('visiting a reference preserves saved edits and the deferred part of a live round',async t=>{
  const {panel,$,state,click,select,rows}=fixture(t,{ids:['A','B','R']});
  await panel.begin('A');
  await click('reviewLater');
  assert.equal(panel.active.id,'B');
  $('title').value='本机改稿';panel.changed();
  await click('openLibrary');
  await select('R');
  assert.equal(rows[1].title,'本机改稿');
  await click('backFromReference');
  await click('closeLibrary');
  assert.deepEqual(state.finished,[]);
  await click('homeHistory');
  assert.equal(panel.active.id,'B');
  assert.equal($('title').value,'本机改稿');
  await click('reviewLater');
  assert.deepEqual(state.finished,[{later:true,remaining:2,added:0}]);
});

test('refusing to discard manual edits after a save failure stays on the original form',async t=>{
  const {panel,$,state,click,select,count}=fixture(t,{ids:['A','R']});
  await panel.begin('A');
  $('title').value='原稿手改';panel.changed();
  await click('openLibrary');
  state.fail={route:'save',status:409};
  await select('R');
  assert.equal(panel.active.id,'A');
  assert.equal($('title').value,'原稿手改');
  assert.equal($('backFromReference').hidden,true);
  assert.equal(count('open'),1);
  assert.equal(count('leave'),0);
});

test('making a working copy removes the reference exit and its previous list destination',async t=>{
  const {panel,$,click,select}=fixture(t);
  await panel.begin();
  await click('openLibrary');
  await select('R');
  assert.equal($('referenceDestination').textContent,'返回记录库');
  await click('makeCopy');
  assert.equal(panel.active.id,'copy');
  assert.equal($('backFromReference').hidden,true);
  assert.equal($('reviewLater').hidden,false);
  assert.equal($('title').readOnly,false);
});

test('the standalone preview keeps the original navigation',async t=>{
  const {panel,$}=fixture(t,{embedded:false});
  await panel.begin('R');
  assert.equal($('backFromReference').hidden,true);
  assert.equal($('backFromReference').onclick,undefined);
  assert.equal($('makeCopy').hidden,false);
});
