import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

// Exercise the actual dialog and operation wrapper without starting the
// workbench. All input, prompts and server responses stay in this fixture.
const app=await readFile(new URL('../ui/app.js',import.meta.url),'utf8');
function section(start,end){
  const from=app.indexOf(start),to=app.indexOf(end,from);
  assert.ok(from>=0&&to>from);
  return app.slice(from,to);
}
const script=section('function run(callback','function step(n)')+
  section('function renderBlockList()','function aiConfig()')+'\nrenderBlockList();';

function fixture(){
  const controls=new Map(),actions=new Map(),events={},calls=[],questions=[];
  const state={};
  function element(id){
    return {id,dataset:{},children:[],value:'',textContent:'',disabled:false,open:false,
      setAttribute(key,value){if(key==='aria-label')actions.set(value,this);},
      addEventListener(type,fn){this[type]=fn;},
      removeAttribute(){},append(...items){this.children.push(...items);},replaceChildren(){this.children=[];},focus(){},
      showModal(){this.open=true;},close(){this.open=false;}};
  }
  const $=id=>{if(!controls.has(id))controls.set(id,element(id));return controls.get(id);};
  $('blockForm').querySelectorAll=selector=>{
    assert.equal(selector,'button:enabled');
    return [$('cancelBlock'),$('apply')].filter(button=>!button.disabled);
  };
  const context={
    $,reviewMode:true,working:false,editing:null,currentRevision:1,aiRunning:false,
    document:{createElement:element},addEventListener(type,fn){events[type]=fn;},
    sections:['procedure'],native:['procedure'],sectionLabels:{procedure:'正文'},
    initialSection:{P:'procedure'},destinations:{procedure:'procedure'},
    blocks:{procedureBlocks:[{id:'P1',kind:'paragraph',text:'纸卡正面'}]},displayLabels:{},
    ready:Promise.resolve(),files:{flush(){}},library:{flush:()=>state.save,resumeSync(){}},
    message(){},currentEdits:()=>({}),displayDocument(){},invalidateReport(){},
    ask:async(text,action)=>{questions.push(action);return state.discard;},
    request:async(route,body)=>{
      calls.push({route,...structuredClone(body)});
      state.started?.resolve();
      return state.response;
    },
  };
  runInNewContext(script,context,{filename:'ui/app.js'});
  const open=()=>actions.get('P1 编辑').onclick();
  const event=()=>({currentTarget:$('blockForm'),preventDefault(){this.prevented=true;}});
  function canLeave(){
    const change=event();
    events.beforeunload(change);
    return !change.prevented;
  }
  const cancel=async via=>{
    const change=event();
    if(via==='Escape')await $('blockEditor').cancel(change);
    else await $('cancelBlock').onclick(change);
    assert.equal(change.prevented,true);
  };
  open();
  return {context,$,state,calls,questions,canLeave,cancel,open,apply:()=>$('blockForm').onsubmit(event())};
}

test('Escape closes a pristine or reverted block without a prompt or stale editing state',async()=>{
  const {context,$,canLeave,cancel,open,questions,calls}=fixture();
  assert.ok(canLeave());
  await cancel('Escape');
  assert.equal(context.editing,null);
  assert.equal($('blockEditor').open,false);
  open();
  $('blockText').value='另一面';
  $('blockText').value='纸卡正面';
  await cancel('Escape');
  assert.equal(context.editing,null);
  assert.deepEqual(questions,[]);
  assert.deepEqual(calls,[]);
});

for(const via of ['Escape','cancel']){
  test(via+' warns before discarding changed text and never submits it',async()=>{
    const {$,state,context,canLeave,cancel,calls,questions}=fixture();
    $('blockText').value='纸卡背面';
    assert.equal(canLeave(),false);
    state.discard=false;
    await cancel(via);
    assert.equal($('blockEditor').open,true);
    assert.equal($('blockText').value,'纸卡背面');
    assert.equal(canLeave(),false);
    state.discard=true;
    await cancel(via);
    assert.equal(context.editing,null);
    assert.ok(canLeave());
    assert.deepEqual(questions,['放弃修改','放弃修改']);
    assert.deepEqual(calls,[]);
  });
}

test('Apply locks before local saves, uses the acknowledged revision and recovers from a rejected request',async()=>{
  const {$,context,state,apply,canLeave,cancel,calls,questions}=fixture();
  const save=Promise.withResolvers(),edit=Promise.withResolvers();
  state.save=save.promise;state.response=edit.promise;state.started=Promise.withResolvers();
  $('blockText').value='纸卡背面';
  const applying=apply();
  assert.equal($('blockText').readOnly,true);
  assert.equal($('apply').disabled,true);
  assert.equal($('cancelBlock').disabled,true);
  await cancel('Escape');
  assert.equal($('blockEditor').open,true);
  assert.equal(calls.length,0);
  context.editing.revision=2;
  save.resolve();await state.started.promise;
  await apply();await cancel('Escape');
  assert.equal(canLeave(),false);
  assert.equal($('blockEditor').open,true);
  assert.deepEqual(questions,[]);
  assert.deepEqual(calls,[{route:'blocks/edit',revision:2,blockId:'P1',edits:{},text:'纸卡背面'}]);
  edit.reject(Error('临时中断'));await applying;
  assert.equal($('blockError').textContent,'临时中断');
  assert.equal($('blockText').readOnly,false);
  assert.equal($('blockText').value,'纸卡背面');
  assert.equal($('apply').disabled,false);
  assert.equal($('cancelBlock').disabled,false);
  assert.equal(canLeave(),false);
  $('blockText').value='纸卡背面第 2 行';
  state.response={};await apply();
  assert.equal(calls.length,2);
  assert.equal(calls[1].text,'纸卡背面第 2 行');
  assert.equal($('blockEditor').open,false);
  assert.equal(context.editing,null);
  assert.ok(canLeave());
});

test('a failed prerequisite leaves the unapplied text editable without an automatic retry',async()=>{
  const {$,state,apply,calls,canLeave}=fixture();
  $('blockText').value='纸卡背面';
  state.save=Promise.reject(Error('本机未连接'));
  await apply();
  assert.equal($('blockEditor').open,true);
  assert.equal($('blockText').value,'纸卡背面');
  assert.equal($('blockText').readOnly,false);
  assert.match($('blockError').textContent,/文字仍在这里/);
  assert.equal(canLeave(),false);
  assert.deepEqual(calls,[]);
});
