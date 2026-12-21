import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createLibraryPanel} from '../ui/library-panel.js';

const idle=()=>new Promise(resolve=>setImmediate(resolve));
const batchList=(books=[{id:'1',name:'同名'},{id:'2',name:'同名'}],ttl=15000)=>({books,expiresAt:Date.now()+ttl});

// In-memory controls and request router. No actual login, files or network.
async function fixture(t,{embedded=true}={}) {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1700000000000});
  function element() {
    const events={};
    return {dataset:{},children:[],classList:{toggle(){}},value:'',textContent:'',hidden:false,disabled:false,open:false,
      addEventListener(name,handler){events[name]=handler;},setAttribute(){},removeAttribute(){},querySelector:element,
      focus(){this.focused=true;},showModal(){this.open=true;},close(){this.open=false;events.close?.();},
      append(...items){this.children.push(...items);},replaceChildren(...items){this.children=items;}};
  }
  const controls=new Map();
  const $=id=>{if(!controls.has(id))controls.set(id,element());return controls.get(id);};
  const old=Object.getOwnPropertyDescriptor(globalThis,'document');
  globalThis.document={documentElement:element(),createElement:element,querySelector:$,addEventListener(){}};
  t.after(()=>{if(old)Object.defineProperty(globalThis,'document',old);else delete globalThis.document;});
  $('libraryFilter').value='all';
  $('bookPicker').disabled=true;
  const rows=['A','B','C','D','E'].map(id=>({id,head:2,label:id,title:id,origin:'inbox',
    stage:'preview',actionable:true,updated:1,hasPictures:false,hasAttachments:false}));
  rows[2].hasPictures=true;
  rows[3].hasAttachments=true;
  Object.assign(rows[4],{hasPictures:null,hasAttachments:null});
  const calls=[],state={login:true,connected:false,logins:0,fail:'',results:[],planTime:5000,bookTime:15000};
  const count=route=>calls.filter(c=>c.route===route).length;
  function pause(route) {
    const start=Promise.withResolvers(),end=Promise.withResolvers();
    state.pause={route,start,end};
    return {started:start.promise,release:end.resolve};
  }
  const panel=createLibraryPanel({$,embedded,busy:()=>Boolean(state.busy),connected:()=>state.connected,
    disconnected:()=>{state.connected=false;},rememberedBook:()=>state.remembered,
    message:()=>{},snapshot:()=>null,restore:async()=>{},
    async connect(current){
      calls.push({route:'connect'});
      if(state.connected)return true;
      state.logins++;
      if(state.pause?.route==='connect'){
        const gate=state.pause;state.pause=null;
        gate.start.resolve(current);await gate.end.promise;
        if(current&&!current())return false;
      }
      if(state.login==='mfa')$('mfa').showModal();
      state.connected=state.login===true||Boolean(state.login?.batchList);
      return state.login;
    },
    async request(path,body){
      const route=path.slice('library/'.length);
      calls.push({route,...body});
      if(state.pause?.route===route){
        const gate=state.pause;state.pause=null;
        gate.start.resolve();await gate.end.promise;
      }
      if(state.fail===route){state.fail='';throw Object.assign(Error('暂未完成'),{status:503});}
      if(state.error?.route===route){
        const error=state.error;state.error=null;
        throw Object.assign(Error(error.message),{status:error.status??409});
      }
      if(route==='list')return {records:structuredClone(rows)};
      if(route==='books')return batchList(undefined,state.bookTime);
      if(route==='disarm')return {};
      if(route==='plan')return {
        token:'test-'+count('plan'),bookName:state.planName??'同名',bookId:state.otherBook?'9':body.bookId,expiresAt:Date.now()+state.planTime,
        items:body.choices.map(c=>({...c,label:c.id,ok:c.id!=='E',reasons:c.id==='E'?['附件需单独核对']:[]}))
      };
      if(route==='deliver')return {results:state.results};
      throw Error('Unexpected route '+route);
    }});
  panel.update({active:null,stats:{total:rows.length}});
  const click=(id,props={})=>$(id).onclick({isTrusted:true,detail:1,currentTarget:$(id),preventDefault(){},...props});
  const toggle=value=>{$('batchPanel').open=value;$('batchPanel').ontoggle?.();};
  const choice=id=>$('libraryList').children.find(row=>row.children[1].children[0].textContent===id).children[0];
  const mark=(id,value=true)=>{const input=choice(id);input.checked=value;input.onchange();};
  const pick=id=>{$('bookPicker').value=id;$('bookPicker').onchange();};
  const tick=async(ms=200)=>{t.mock.timers.tick(ms);await idle();};
  const login=async list=>{state.connected=true;$('mfa').close();return panel.resumeBatch(list);};
  await click('openLibrary');toggle(true);
  return {panel,$,rows,calls,state,count,pause,click,toggle,choice,mark,pick,tick,login};
}

test('filtering, opening, selecting and restoring never connect or preselect a book',async t=>{
  const {panel,$,calls,click,toggle,choice,mark,tick}=await fixture(t);
  assert.equal($('loadBooks').textContent,'连接鹰谷并选本');
  assert.equal($('loadBooks').disabled,true);
  assert.equal($('planBatch').hidden,true);
  assert.equal(choice('A').checked,false);
  assert.equal(choice('C').hidden,true);
  assert.equal(choice('D').hidden,true);
  assert.equal(choice('E').hidden,false);
  await click('loadBooks');
  mark('A');mark('E');
  await click('loadBooks',{isTrusted:false});
  $('librarySearch').value='B';$('librarySearch').oninput();
  toggle(false);toggle(true);
  $('librarySearch').value='';$('librarySearch').oninput();
  await panel.synchronize();
  await click('closeLibrary');await click('openLibrary');
  await tick(2000);
  assert.equal(choice('A').checked,true);
  assert.equal(choice('B').checked,false);
  assert.ok(calls.every(c=>c.route==='list'));
  await click('loadBooks');
  await tick(2000);
  assert.equal($('bookPicker').value,'');
  assert.equal($('loadBooks').textContent,'读取记录本');
  assert.deepEqual(calls.filter(c=>c.route!=='list').map(c=>c.route),['connect','books']);
});

test('rapid book and checkbox changes create one local plan and only a trusted confirmation writes',async t=>{
  const {panel,$,calls,count,click,mark,pick,tick,state}=await fixture(t);
  mark('A');await click('loadBooks');
  pick('1');mark('B');mark('E');pick('2');mark('B',false);
  assert.equal($('confirmBatch').hidden,true);
  await tick();
  assert.equal(count('plan'),1);
  assert.equal(count('books'),1);
  assert.deepEqual(calls.at(-1),{route:'plan',bookId:'2',choices:[{id:'A',v:2},{id:'E',v:2}]});
  assert.match($('batchSummary').textContent,/可保存 1 份，1 份留待核对/);
  assert.match($('batchSummary').textContent,/同名 · 2/);
  assert.equal($('confirmBatch').hidden,false);
  await panel.resumeBatch();
  await click('confirmBatch',{isTrusted:false});
  await click('confirmBatch',{detail:2});
  assert.equal(count('deliver'),0);
  state.results=[{id:'A',status:'verified'}];
  await click('confirmBatch');
  assert.deepEqual(calls.find(c=>c.route==='deliver'),{route:'deliver',token:'test-1',confirmed:true});
  assert.equal($('confirmBatch').hidden,true);
  assert.match($('batchSummary').textContent,/已保存并回读 1 份，1 份留待核对/);
  await click('confirmBatch');await tick(20000);
  assert.equal(count('deliver'),1);
});

test('stale in-flight precheck does not arm a different selection or book',async t=>{
  const {$,count,click,mark,pick,tick,pause,calls}=await fixture(t);
  mark('A');await click('loadBooks');
  const gate=pause('plan');
  pick('1');await tick();await gate.started;
  mark('A',false);mark('B');pick('2');await tick();
  assert.equal(count('plan'),1);
  assert.equal($('confirmBatch').hidden,true);
  gate.release();await idle();
  assert.equal(count('plan'),2);
  assert.equal($('confirmBatch').hidden,false);
  assert.match($('batchSummary').textContent,/同名 · 2/);
  await click('confirmBatch');
  assert.equal(calls.find(c=>c.route==='deliver').token,'test-2');
});

test('MFA resumes the original read once, keeping only still-current choices, never submitting',async t=>{
  const {panel,$,rows,count,click,choice,mark,tick,state,login}=await fixture(t);
  state.login='mfa';
  mark('A');mark('B');await click('loadBooks');
  assert.equal(count('books'),0);
  assert.equal($('libraryPanel').open,true);
  rows[0].head++;
  await login();await panel.resumeBatch();await tick();
  assert.equal(choice('A').checked,false);
  assert.equal(choice('B').checked,true);
  assert.equal(count('connect'),1);
  assert.equal(count('books'),1);
  assert.equal($('bookPicker').value,'');
  assert.equal(count('plan'),0);
  assert.equal(count('deliver'),0);
});

test('MFA cancellation and an empty post-login selection do not trigger a later read',async t=>{
  const {panel,$,rows,count,click,mark,state,login}=await fixture(t);
  state.login='mfa';mark('A');await click('loadBooks');
  $('mfa').close();
  state.connected=true;await panel.resumeBatch();
  assert.equal(count('books'),0);
  state.connected=false;
  await click('loadBooks');rows[0].head++;
  await login();
  assert.equal(count('books'),0);
  assert.equal($('loadBooks').disabled,true);
});

for(const cancel of ['uncheck','close','collapse']){
  test('a pending login cannot show a stale MFA prompt after '+cancel,async t=>{
    const {panel,$,state,mark,click,toggle,pause,count,tick}=await fixture(t);
    state.login='mfa';mark('A');
    const gate=pause('connect');
    const connecting=click('loadBooks');
    const current=await gate.started;
    try {
      assert.equal(typeof current,'function');
      assert.equal(current(),true);
      if(cancel==='uncheck')mark('A',false);
      if(cancel==='close')await click('closeLibrary');
      if(cancel==='collapse')toggle(false);
      assert.equal(current(),false);
    }finally{gate.release();await connecting;}
    assert.equal($('mfa').open,false);
    assert.equal(await panel.resumeBatch(batchList()),false);
    await tick();
    assert.equal(count('connect'),1);
    assert.equal(count('books'),0);
    assert.equal(count('plan'),0);
    assert.equal(count('deliver'),0);
  });
}

test('reselecting after clearing all choices never revives a pending login',async t=>{
  const {state,mark,pause,click,$,count,tick}=await fixture(t);
  state.login='mfa';mark('A');
  const gate=pause('connect'),connecting=click('loadBooks');
  const current=await gate.started;
  try {
    mark('A',false);
    assert.equal(current(),false);
    mark('B');
    assert.equal(current(),false);
  }finally{gate.release();await connecting;}
  await tick();
  assert.equal($('mfa').open,false);
  assert.equal(count('connect'),1);
  assert.equal(count('books'),0);
  assert.equal(count('plan'),0);
  assert.equal(count('deliver'),0);
});

test('clearing a batch and choosing it again drops the old MFA continuation',async t=>{
  const {state,mark,click,login,$,count,tick}=await fixture(t);
  state.login='mfa';mark('A');await click('loadBooks');
  assert.equal($('mfa').open,true);
  mark('A',false);mark('A');
  assert.equal(await login(batchList()),false);
  await tick();
  assert.equal($('bookPicker').disabled,true);
  assert.equal(count('books'),0);
  assert.equal(count('plan'),0);
  assert.equal(count('deliver'),0);
});

test('a previously verified book remains usable for new choices without a new login',async t=>{
  const {state,mark,click,pick,$,count,tick,calls}=await fixture(t);
  state.connected=true;mark('A');await click('loadBooks');pick('2');await tick();
  mark('A',false);
  assert.equal($('confirmBatch').hidden,true);
  assert.equal($('bookPicker').value,'2');
  assert.equal($('bookPicker').disabled,false);
  mark('B');await tick();
  assert.equal(count('connect'),1);
  assert.equal(count('books'),1);
  assert.equal(count('plan'),2);
  assert.deepEqual(calls.at(-1),{route:'plan',bookId:'2',choices:[{id:'B',v:2}]});
  assert.equal(count('deliver'),0);
});

test('missing account is handled in the same panel and saving credentials keeps the choices',async t=>{
  const {panel,$,count,click,mark,state,choice}=await fixture(t);
  state.login=false;mark('A');await click('loadBooks');
  assert.match($('batchSummary').textContent,/填写鹰谷账号/);
  assert.doesNotMatch($('batchSummary').textContent,/选择保存位置|单份稿件/);
  assert.equal($('libraryPanel').open,true);
  panel.resetWindow();
  assert.equal(choice('A').checked,true);
  assert.equal($('loadBooks').textContent,'连接鹰谷并选本');
  assert.equal(count('books'),0);
});

test('first authentication consumes the verified book list without a second request or a default book',async t=>{
  const {$,count,click,mark,tick,state}=await fixture(t);
  state.login={batchList:batchList([{id:'1',name:'同名'}])};
  mark('A');await click('loadBooks');await tick();
  assert.equal(state.logins,1);
  assert.equal(count('books'),0);
  assert.equal($('bookPicker').children.length,2);
  assert.equal($('bookPicker').value,'');
  assert.equal(count('plan'),0);
  assert.equal(count('deliver'),0);
});

test('a unique previous name and ID prefill only after an explicit connection and trigger one local check',async t=>{
  const {$,count,click,mark,tick,state,calls,toggle}=await fixture(t);
  state.remembered={id:'2',name:'同名'};
  state.login={batchList:batchList()};
  mark('A');toggle(false);toggle(true);await tick();
  assert.equal(count('connect'),0);
  assert.equal(count('plan'),0);
  await click('loadBooks');await tick();
  assert.equal(count('books'),0);
  assert.equal($('bookPicker').value,'2');
  assert.equal(count('plan'),1);
  assert.deepEqual(calls.at(-1),{route:'plan',bookId:'2',choices:[{id:'A',v:2}]});
  assert.equal($('confirmBatch').hidden,false);
  assert.equal(count('deliver'),0);
});

test('an existing session can reuse a verified match after a single explicit list read',async t=>{
  const {$,count,click,mark,tick,state}=await fixture(t);
  state.connected=true;
  state.remembered={id:'1',name:'同名'};
  mark('B');await click('loadBooks');await tick();
  assert.equal(state.logins,0);
  assert.equal(count('books'),1);
  assert.equal($('bookPicker').value,'1');
  assert.equal(count('plan'),1);
  assert.equal(count('deliver'),0);
});

test('MFA reuses its verified list once and checks only still-current records',async t=>{
  const {panel,$,rows,count,click,mark,tick,state,calls,login}=await fixture(t);
  state.login='mfa';
  state.remembered={id:'1',name:'同名'};
  mark('A');mark('B');await click('loadBooks');
  rows[0].head++;
  assert.equal(await login(batchList()),true);
  assert.equal(await panel.resumeBatch(batchList()),false);
  await tick();
  assert.equal($('bookPicker').value,'1');
  assert.equal(count('books'),0);
  assert.equal(count('plan'),1);
  assert.deepEqual(calls.at(-1).choices,[{id:'B',v:2}]);
  assert.equal(count('deliver'),0);
});

test('renames, missing IDs, ambiguous IDs and stale login lists never prefill or refresh remotely',async t=>{
  const {$,count,click,mark,tick,state}=await fixture(t);
  mark('B');
  state.remembered={id:'1',name:'同名'};
  for(const list of [
    batchList([{id:'1',name:'已改名'}]),
    batchList([{id:'2',name:'同名'}]),
    batchList([{id:'1',name:'同名'},{id:'1',name:'同名'}]),
    batchList([{id:'1',name:'同名'},{id:'1',name:'另名'}]),
    batchList(undefined,0),
    {books:[{id:'1',name:'同名'}]}
  ]){
    state.connected=false;
    state.login={batchList:list};
    await click('loadBooks');await tick();
    assert.equal($('bookPicker').value,'');
    assert.equal($('confirmBatch').hidden,true);
  }
  assert.equal(count('books'),0);
  assert.equal(count('plan'),0);
  assert.equal(count('deliver'),0);
});

test('account reset during a prefilled round keeps selected records but revokes the target, plan and MFA',async t=>{
  const {panel,$,count,click,mark,tick,state,choice,login}=await fixture(t);
  state.remembered={id:'2',name:'同名'};
  state.login={batchList:batchList()};
  mark('B');await click('loadBooks');await tick();
  assert.equal($('confirmBatch').hidden,false);
  state.connected=false;panel.resetWindow();
  await click('confirmBatch');
  assert.equal(choice('B').checked,true);
  assert.equal($('bookPicker').disabled,true);
  assert.equal($('confirmBatch').hidden,true);
  assert.equal($('loadBooks').disabled,false);
  state.login='mfa';await click('loadBooks');panel.resetWindow();
  assert.equal(await login(batchList()),false);
  await tick();
  assert.equal(count('plan'),1);
  assert.equal(count('books'),0);
  assert.equal(count('deliver'),0);
});

test('a manually changed target supersedes a pending remembered target',async t=>{
  const {state,mark,click,pick,tick,calls,count}=await fixture(t);
  state.remembered={id:'2',name:'同名'};
  state.login={batchList:batchList()};
  mark('A');await click('loadBooks');
  pick('1');await tick();
  assert.equal(count('plan'),1);
  assert.equal(calls.at(-1).bookId,'1');
  assert.equal(count('deliver'),0);
});

test('changed target name in the precheck response cannot arm a remembered book',async t=>{
  const {state,mark,click,tick,count,$}=await fixture(t);
  state.remembered={id:'2',name:'同名'};
  state.login={batchList:batchList()};
  state.planName='已改名';
  mark('B');await click('loadBooks');await tick();
  assert.equal(count('plan'),1);
  assert.equal($('confirmBatch').hidden,true);
  await click('confirmBatch');
  assert.equal(count('deliver'),0);
});

test('the saved credentials can change while a prefilled check is still in flight',async t=>{
  const {panel,state,pause,mark,click,tick,count,$,choice}=await fixture(t);
  state.remembered={id:'1',name:'同名'};
  state.login={batchList:batchList()};
  const gate=pause('plan');
  mark('B');await click('loadBooks');await tick();await gate.started;
  state.connected=false;state.remembered=undefined;panel.resetWindow();
  gate.release();await idle();
  assert.equal(choice('B').checked,true);
  assert.equal($('confirmBatch').hidden,true);
  assert.equal($('bookPicker').disabled,true);
  await click('confirmBatch');
  assert.equal(count('deliver'),0);
});

test('a verified list expiring during a slow precheck cannot be extended by its reply',async t=>{
  const {state,pause,mark,click,tick,count,$}=await fixture(t);
  state.remembered={id:'1',name:'同名'};
  state.login={batchList:batchList(undefined,250)};
  const gate=pause('plan');
  mark('A');await click('loadBooks');await tick();await gate.started;
  await tick();gate.release();await idle();
  assert.equal($('confirmBatch').hidden,true);
  assert.equal($('bookPicker').disabled,true);
  assert.equal(count('books'),0);
  await click('confirmBatch');
  assert.equal(count('deliver'),0);
});

test('the previous account is disarmed before a new connection can supply the next verified list',async t=>{
  const {panel,state,pause,mark,click,tick,count,choice,$}=await fixture(t);
  state.connected=true;
  mark('A');await click('loadBooks');
  const gate=pause('disarm');
  state.connected=false;panel.accountChanged();await gate.started;
  state.login={batchList:batchList()};
  const reconnect=click('loadBooks');
  await idle();
  assert.equal(count('connect'),1);
  gate.release();await reconnect;await tick();
  assert.equal(count('connect'),2);
  assert.equal(count('books'),1);
  assert.equal(choice('A').checked,true);
  assert.equal($('bookPicker').value,'');
  assert.equal(count('deliver'),0);
});

test('expired plans allow local refresh, expired books require explicit reading',async t=>{
  const {$,count,click,mark,pick,tick}=await fixture(t);
  mark('A');await click('loadBooks');pick('1');await tick();
  await tick(5000);
  assert.equal($('confirmBatch').hidden,true);
  assert.equal($('planBatch').hidden,false);
  await click('confirmBatch');
  await click('planBatch');
  assert.equal(count('books'),1);
  assert.equal(count('plan'),2);
  assert.equal($('confirmBatch').hidden,false);
  await tick(15000);
  await click('confirmBatch');
  assert.equal(count('deliver'),0);
  assert.equal(count('books'),1);
  assert.equal($('bookPicker').disabled,true);
  assert.match($('batchSummary').textContent,/重新读取记录本/);
});

test('local failure and a mismatched response do not arm a write or retry automatically',async t=>{
  const {$,count,click,mark,pick,tick,state}=await fixture(t);
  mark('A');await click('loadBooks');
  state.fail='plan';pick('1');await tick();await tick(3000);
  assert.equal(count('plan'),1);
  assert.equal($('planBatch').hidden,false);
  assert.equal($('confirmBatch').hidden,true);
  state.otherBook=true;
  await click('planBatch');await click('confirmBatch');
  assert.equal(count('deliver'),0);
  assert.match($('batchSummary').textContent,/不一致/);
  state.otherBook=false;await click('planBatch');
  assert.equal($('confirmBatch').hidden,false);
});

test('a revised selection is pruned and rechecked locally without new book reads',async t=>{
  const {panel,$,rows,choice,mark,pick,tick,count,click}=await fixture(t);
  mark('A');mark('B');await click('loadBooks');pick('1');await tick();
  rows[1].head++;
  await panel.synchronize();
  assert.equal(choice('B').checked,false);
  assert.equal(choice('A').checked,true);
  assert.equal($('confirmBatch').hidden,true);
  await tick();
  assert.equal(count('plan'),2);
  assert.equal(count('books'),1);
  assert.match($('batchSummary').textContent,/可保存 1 份/);
  assert.match($('batchSummary').textContent,/另有 1 份已变更/);
});

test('partial or uncertain delivery consumes the old token and shows per-record outcomes',async t=>{
  const {state,$,count,click,mark,pick,tick}=await fixture(t);
  mark('A');mark('B');await click('loadBooks');pick('1');await tick();
  state.results=[{id:'A',status:'uncertain'}];
  await click('confirmBatch');
  assert.match($('planItems').children[0].textContent,/核对鹰谷回执/);
  assert.match($('planItems').children[1].textContent,/未执行/);
  await click('confirmBatch');await tick(20000);
  assert.equal(count('deliver'),1);
  assert.equal(count('plan'),1);
  assert.equal($('confirmBatch').hidden,true);
});

test('a lost delivery reply never triggers automatic retry',async t=>{
  const {state,$,count,click,mark,pick,tick}=await fixture(t);
  mark('A');await click('loadBooks');pick('1');await tick();
  state.fail='deliver';await click('confirmBatch');await tick(20000);
  await click('confirmBatch');
  assert.equal(count('deliver'),1);
  assert.equal($('confirmBatch').hidden,true);
  assert.match($('batchSummary').textContent,/逐份核对/);
});

test('developer page keeps the explicit manual precheck',async t=>{
  const {count,click,mark,pick,tick}=await fixture(t,{embedded:false});
  mark('A');await click('loadBooks');pick('1');await tick(2000);
  assert.equal(count('plan'),0);
  await click('planBatch');
  assert.equal(count('plan'),1);
  assert.equal(count('deliver'),0);
});

test('an expired book session and changed stored credentials each need one manual login',async t=>{
  const {state,$,count,click,mark,pick,tick,choice,toggle,panel}=await fixture(t);
  state.connected=true;
  mark('A');
  state.error={route:'books',message:'登录需要验证，请先测试连接。'};
  await click('loadBooks');
  assert.equal(state.connected,false);
  assert.equal($('loadBooks').textContent,'连接鹰谷并选本');
  toggle(false);toggle(true);await panel.synchronize();await tick(2000);
  assert.equal(state.logins,0);
  assert.equal(count('books'),1);
  assert.equal(choice('A').checked,true);
  await click('loadBooks');
  assert.equal(state.logins,1);
  assert.equal(count('books'),2);
  state.error={route:'plan',message:'账号已变化，请重新连接鹰谷并读取记录本。'};
  pick('1');await tick();
  assert.equal(state.connected,false);
  assert.equal($('confirmBatch').hidden,true);
  assert.equal($('bookPicker').disabled,true);
  assert.equal(choice('A').checked,true);
  $('librarySearch').oninput();await tick(2000);
  assert.equal(state.logins,1);
  assert.equal(count('books'),2);
  await click('loadBooks');pick('2');await tick();
  assert.equal(state.logins,2);
  assert.equal(count('books'),3);
  assert.equal(count('deliver'),0);
  assert.equal($('confirmBatch').hidden,false);
});

test('expired book list only needs a fresh read, never another authentication',async t=>{
  const {state,$,count,click,mark,pick,tick}=await fixture(t);
  mark('A');await click('loadBooks');
  state.error={route:'plan',message:'请重新读取记录本。'};
  pick('1');await tick();
  assert.equal($('bookPicker').disabled,true);
  assert.equal($('loadBooks').textContent,'读取记录本');
  assert.equal(count('books'),1);
  await click('loadBooks');
  assert.equal(state.logins,1);
  assert.equal(count('books'),2);
});

test('a backend pre-send expiry preserves choices for a manual check without retrying delivery',async t=>{
  const {state,$,count,click,mark,pick,tick,choice}=await fixture(t);
  mark('A');await click('loadBooks');pick('1');await tick();
  state.error={route:'deliver',message:'预检已过期，请重新预检。'};
  await click('confirmBatch');await tick();
  assert.equal(choice('A').checked,true);
  assert.equal($('planBatch').hidden,false);
  assert.equal($('confirmBatch').hidden,true);
  await click('planBatch');await tick();
  assert.equal($('confirmBatch').hidden,false);
  assert.equal(count('deliver'),1);
});

test('a delivery login failure disarms the account without an automatic sign-in or a second save',async t=>{
  const {state,$,count,click,mark,pick,tick}=await fixture(t);
  mark('A');await click('loadBooks');pick('1');await tick();
  state.results=[{id:'A',status:'login'}];
  await click('confirmBatch');await tick(20000);
  assert.equal(state.connected,false);
  assert.equal($('bookPicker').disabled,true);
  assert.equal($('loadBooks').textContent,'连接鹰谷并选本');
  assert.equal(count('books'),1);
  assert.equal(count('deliver'),1);
});

test('late book and precheck replies from a closed panel cannot re-arm its controls',async t=>{
  const {$,count,click,mark,pick,tick,pause}=await fixture(t);
  mark('A');
  const books=pause('books');
  const reading=click('loadBooks');
  await books.started;
  await click('closeLibrary');
  books.release();await reading;
  await click('openLibrary');
  assert.equal($('bookPicker').disabled,true);
  await click('loadBooks');
  const plan=pause('plan');pick('1');await tick();await plan.started;
  await click('closeLibrary');
  plan.release();await idle();
  await click('openLibrary');
  assert.equal($('confirmBatch').hidden,true);
  await click('confirmBatch');
  assert.equal(count('deliver'),0);
});

test('a busy local check recovers automatically for the latest selection but never polls forever',async t=>{
  const {$,state,count,mark,pick,click,tick}=await fixture(t);
  mark('A');await click('loadBooks');pick('1');
  state.busy=true;await tick();
  mark('B');await tick();
  state.busy=false;await tick();
  assert.equal(count('plan'),1);
  assert.match($('batchSummary').textContent,/可保存 2 份/);
  state.busy=true;pick('2');
  for(let i=0;i<6;i++)await tick(3000);
  state.busy=false;await tick(20000);
  assert.equal(count('plan'),1);
  assert.equal($('confirmBatch').hidden,true);
  assert.equal($('planBatch').hidden,false);
  assert.equal(count('books'),1);
});

test('a selection change between a human click and its pending flush invalidates that approval',async t=>{
  const {$,count,click,mark,pick,tick}=await fixture(t);
  mark('A');await click('loadBooks');pick('1');await tick();
  const clicked=click('confirmBatch');
  mark('B');
  await clicked;await tick();
  assert.equal(count('deliver'),0);
  assert.equal(count('plan'),2);
  assert.match($('batchSummary').textContent,/可保存 2 份/);
  await click('confirmBatch');
  assert.equal(count('deliver'),1);
});
