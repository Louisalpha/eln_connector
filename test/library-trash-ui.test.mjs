import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createLibraryPanel} from '../ui/library-panel.js';

// Each panel uses a fresh in-memory catalogue. No service, real files, OS
// credentials or UI automation are involved in these interaction tests.
const settle=()=>new Promise(resolve=>setImmediate(resolve));
const A='fake-01234567',B='fake-89abcdef';
const at=new Date(2026,1,1,12,34,56).getTime();
const conflict=()=>Object.assign(Error('记录已有变化，请重新选择。'),{status:409});
const offline=()=>Object.assign(Error('本机服务暂不可用。'),{unavailable:true});
function element(){
  const events={};
  return {children:[],dataset:{},attrs:{},classList:{toggle(){}},open:false,hidden:false,value:'',scrollTop:0,
    addEventListener(name,fn){events[name]=fn;},setAttribute(key,v){this.attrs[key]=v;},removeAttribute(key){delete this.attrs[key];},
    showModal(){this.open=true;},close(){this.open=false;events.close?.();this.onclose?.();},focus(){document.activeElement=this;},
    append(...items){this.children.push(...items);},replaceChildren(...items){this.children=items;this.scrollTop=0;}};
}
async function fixture(t,{first=A,stage='preview',embedded=true,chain=false}={}){
  t.mock.timers.enable({apis:['setTimeout']});
  const controls=new Map(),$=id=>{
    if(!controls.has(id))controls.set(id,element());
    return controls.get(id);
  };
  const prior=Object.getOwnPropertyDescriptor(globalThis,'document');
  globalThis.document={documentElement:element(),createElement:element,querySelector:$,addEventListener(){}};
  t.after(()=>{if(prior)Object.defineProperty(globalThis,'document',prior);else delete globalThis.document;});
  $('libraryFilter').value='all';
  const rows=[A,B,'reference','locked'].map((id,i)=>({
    id,label:'纸卡.md',title:'纸卡 '+i,head:2,created:at-10000,updated:at,
    origin:'inbox',stage:i===0?stage:'preview',actionable:i<2,protected:id==='reference',
    trashReason:id==='locked'?'正在处理附件。':undefined,
  }));
  if(chain){
    rows[0].replaced=true;
    Object.assign(rows[1],{previous:A,replaced:true});
    Object.assign(rows[3],{id:'later',actionable:true,previous:B,trashReason:undefined});
  }
  const trash=[],calls=[],questions=[],messages=[];
  const state={accept:true,homes:0,restores:0,dead:false};
  let serial=0,pin,owner,gate;
  const count=path=>calls.filter(c=>c.route===path).length;
  function move(id,restore=false){
    const [from,to]=restore?[trash,rows]:[rows,trash];
    const index=from.findIndex(r=>r.id===id);
    if(index<0)throw conflict();
    const [row]=from.splice(index,1);
    row.life='life-'+(++serial);
    row.removed=restore?undefined:at+serial;
    to.push(row);
    return row;
  }
  function pause(route){
    const start=Promise.withResolvers(),end=Promise.withResolvers();
    gate={route,start,end};
    return {start:start.promise,release:end.resolve};
  }
  const panel=createLibraryPanel({$,embedded,busy:()=>false,unfiled:()=>Boolean(state.unfiled),
    connect:async()=>true,connected:()=>true,
    home(){state.homes++;},finished(){state.finished=true;},message:text=>messages.push(text),
    ask:async(...args)=>{questions.push(args);return state.ask?state.ask():state.accept;},
    snapshot:()=>({title:$('title').value,sourceId:panel.active.id,revision:panel.active.v}),
    restore({library}){state.restores++;$('title').value=library.active?.title??'';},
    async request(path,body){
      const route=path.slice('library/'.length);
      calls.push({route,...body});
      if(gate?.route===route){
        const hold=gate;gate=undefined;hold.start.resolve();await hold.end.promise;
      }
      if(state.dead||state.fail===route)throw offline();
      if(route==='list')return structuredClone({records:rows,trash});
      if(route==='leave')return {closed:true};
      if(route==='books')return {books:[{id:'one',name:'纸卡本'}],expiresAt:Date.now()+60000};
      if(route==='plan')return {token:'pick',bookId:'one',bookName:'纸卡本',expiresAt:Date.now()+60000,
        items:body.choices.map(item=>({...item,label:item.id,ok:true,reasons:[]}))};
      if(['copy','photo-copy','work-copy'].includes(route)){
        if(state.copyIds&&!body.createAnother)throw Object.assign(conflict(),{copyIds:state.copyIds});
        const fresh={...rows[0],id:'fresh-copy',head:1,stage:'preview',life:undefined};
        rows.push(fresh);
        const library={active:{...fresh,v:1},stats:{total:rows.length}};
        panel.update(library);
        return {library};
      }
      const target=route==='untrash'?trash:rows;
      const row=target.find(item=>item.id===(body.id??body.sourceId));
      if(!row)throw conflict();
      if(route==='history')return {record:structuredClone(row),versions:[{v:row.head,saved:at},{v:1,saved:at-1}]};
      if(route==='open'||route==='save'){
        if(route==='save'){
          row.title=body.title;
          row.head++;
        }else if(row.head!==body.head||row.life!==body.life)throw conflict();
        owner=row.id;
        const photos=row.stage==='photos';
        const library={active:photos?null:{...row,v:body.v??row.head},stats:{total:rows.length}};
        panel.update(library);
        return {library,queued:photos?{ticket:'fake-ticket'}:undefined};
      }
      if(body.v!==row.head||row.protected||row.trashReason)throw conflict();
      if(route==='trash-preview'){
        if(body.life!==row.life)throw conflict();
        pin={id:row.id,life:row.life,token:'token-'+(++serial)};
        return {token:pin.token,summary:{sourceName:'合成纸张.txt',photos:2,attachments:1,pending:3,
          created:row.created,updated:row.updated,lastReason:'人工折纸',identicalCount:1}};
      }
      const restore=route==='untrash';
      if(!body.confirmed||!restore&&(route!=='trash'||pin.id!==row.id||pin.life!==row.life||body.token!==pin.token)||
          restore&&body.life!==row.life)throw conflict();
      const closed=!restore&&owner===row.id;
      if(closed){
        owner=undefined;
        if(state.clearBeforeReply)panel.update({active:null,stats:{total:rows.length-1}});
      }
      const record=move(row.id,restore);
      if(state.lose===route){state.dead=true;state.lose=undefined;throw offline();}
      return {record:structuredClone(record),closed};
    }});
  panel.update({active:null,stats:{total:rows.length}});
  await panel.begin(first);
  const click=async (button,trusted=true)=>{
    const b=typeof button==='string'?$(button):button;
    await b.onclick({currentTarget:b,isTrusted:trusted,preventDefault(){}});
    await settle();
  };
  const filter=(type,search='')=>{
    $('libraryFilter').value=type;$('librarySearch').value=search;$('libraryFilter').onchange({type:'change'});
  };
  const row=id=>$('libraryList').children.find(item=>item.dataset.recordId===id);
  const button=(id,cls)=>{
    const item=row(id);
    return item&&[...item.children,...item.children.flatMap(e=>e.children)].find(child=>child.className===cls);
  };
  const remove=id=>button(id,'lib-delete'),restore=id=>button(id,'lib-restore');
  await click('openLibrary');
  return {panel,$,state,rows,trash,calls,count,questions,messages,click,filter,row,button,remove,restore,move,pause};
}

test('only an explicit row action and trusted confirmation can move one namesake',async t=>{
  const {panel,$,state,rows,trash,questions,calls,count,click,remove,row,filter}=await fixture(t);
  assert.equal(remove('reference'),undefined);
  assert.equal(remove('locked').disabled,true);
  await click(remove('locked'));
  await click(remove(B),false);
  assert.equal(count('trash-preview'),0);
  state.accept=false;
  await click(remove(B));
  assert.equal(count('trash'),0);
  assert.deepEqual(questions[0].slice(1),['移入回收站',true]);
  const prompt=questions[0][0];
  assert.match(prompt,/^将「纸卡 1」移入本机回收站/);
  assert.match(prompt,/共 2 个版本/);
  assert.equal(row(B).children[1].children[0].textContent,'纸卡 1');
  for(const detail of ['纸卡.md','纸卡 1','v2','#89abcdef','12:34:56','合成纸张.txt','2 张图片','1 个附件','3 项待确认','人工折纸','另有 1 份'])
    assert.ok(prompt.includes(detail),detail);
  assert.doesNotMatch(prompt,/#01234567|纸卡 0/);
  assert.match(row(B).children[1].children[1].textContent,/#89abcdef.*12:34:56/);
  state.accept=true;
  filter('todo','纸卡');
  $('libraryList').scrollTop=72;
  await click(remove(B));
  assert.deepEqual(calls.filter(c=>c.route==='trash'),[{route:'trash',id:B,v:2,token:'token-2',confirmed:true}]);
  assert.deepEqual(trash.map(r=>r.id),[B]);
  assert.ok(rows.some(r=>r.id===A));
  assert.equal(row(B),undefined);
  assert.equal($('libraryPanel').open,true);
  assert.equal($('libraryList').scrollTop,72);
  assert.equal($('librarySearch').value,'纸卡');
  assert.equal($('libraryFilter').value,'todo');
  assert.equal($('undoTrash').hidden,false);
  assert.match($('libraryNoticeText').textContent,/纸卡 1 #89abcdef/);
  assert.equal(panel.active.id,A);
  assert.equal(state.homes,0);
  assert.equal(state.finished,undefined);
  await click('undoTrash',false);
  assert.equal(count('untrash'),0);
  await click('undoTrash');
  assert.equal(count('untrash'),1);
  assert.ok(row(B));
  assert.equal($('undoTrash').hidden,true);
  assert.equal(panel.active.id,A);
  assert.equal(count('open'),1);
});

for(const stage of ['review','preview','photos']){
  test('moving the open '+stage+' closes only this source, even with no active form',async t=>{
    const {panel,$,state,rows,calls,count,click,filter,row,button,remove,restore}=await fixture(t,{stage});
    state.clearBeforeReply=stage==='preview';
    await click(remove(A));
    assert.equal(state.homes,1);
    assert.equal(panel.active,null);
    assert.equal(state.finished,undefined);
    assert.equal($('libraryPanel').open,true);
    assert.equal(count('open'),1);
    filter('trash','#01234567');
    assert.equal($('batchPanel').hidden,true);
    assert.equal($('libraryInbox').hidden,true);
    assert.equal($('librarySummary').hidden,true);
    assert.equal($('undoTrash').hidden,true);
    assert.equal($('libraryList').children.length,1);
    assert.equal(button(A,'lib-main'),undefined);
    assert.equal(button(A,'lib-history'),undefined);
    assert.equal(remove(A),undefined);
    await click(restore(A),false);
    assert.equal(count('untrash'),0);
    await click(restore(A));
    assert.equal(row(A),undefined);
    assert.equal(count('untrash'),1);
    assert.equal(count('open'),1);
    assert.equal(panel.active,null);
    filter('all');
    assert.equal($('libraryInbox').hidden,false);
    assert.equal($('librarySummary').hidden,false);
    const restoredLife=rows.find(r=>r.id===A).life;
    await click(button(A,'lib-history'));
    assert.equal(calls.find(c=>c.route==='history').life,restoredLife);
    await click($('versionList').children.at(-1).children.at(-1));
    assert.equal(calls.filter(c=>c.route==='open').at(-1).life,restoredLife);
    if(stage!=='photos')assert.equal(panel.active.v,1);
    await click('openLibrary');
    await click(remove(A));
    const preview=calls.filter(c=>c.route==='trash-preview').at(-1);
    assert.equal(preview.life,restoredLife);
    assert.equal(preview.v,2);
    assert.equal(state.homes,2);
  });
}

test('a fresh save of an open record is included in the comparison; an unrelated edit is left alone',async t=>{
  const {panel,$,calls,count,questions,click,remove}=await fixture(t);
  $('title').value='刚写好的纸卡';panel.changed();
  await click(remove(B));
  assert.equal(count('save'),0);
  assert.equal(panel.active.id,A);
  assert.equal($('title').value,'刚写好的纸卡');
  await click(remove(A));
  assert.equal(count('save'),1);
  assert.deepEqual(calls.filter(c=>c.route==='trash').map(c=>[c.id,c.v]),[[B,2],[A,3]]);
  assert.match(questions.at(-1)[0],/刚写好的纸卡/);
  assert.match(questions.at(-1)[0],/v3/);
  assert.equal(panel.active,null);
});

test('a removed middle namesake does not enable a jump to another experiment with the same filename',async t=>{
  const {panel,$,state,count,click,remove}=await fixture(t,{chain:true});
  assert.equal($('compareNamesake').hidden,false);
  await click(remove(B));
  assert.equal($('compareNamesake').hidden,true);
  assert.equal($('shelfDraft').hidden,false);
  await click('closeLibrary');
  await click('reviewLater');
  assert.equal(state.finished,true);
  assert.equal(count('open'),1);
  assert.equal(panel.active,undefined);
});

test('a clean protected reference remains accessible without exposing a delete action on the standalone page',async t=>{
  const {remove,$,count}=await fixture(t,{first:'reference',embedded:false});
  assert.equal(remove(A),undefined);
  assert.equal(remove('reference'),undefined);
  assert.equal($('undoTrash').onclick,undefined);
  assert.equal(count('trash-preview'),0);
});

test('a failed local save or unfiled text never becomes consent to discard or move the active draft',async t=>{
  const {panel,$,state,count,questions,click,remove}=await fixture(t);
  state.unfiled=true;
  await click(remove(A));
  state.unfiled=false;
  $('title').value='未保存的纸卡';panel.changed();
  state.fail='save';
  await click(remove(A));
  assert.equal(count('save'),1);
  assert.equal(count('trash-preview'),0);
  assert.equal(count('trash'),0);
  assert.deepEqual(questions,[]);
  assert.equal(panel.active.id,A);
  assert.equal($('title').value,'未保存的纸卡');
  state.fail=undefined;
  await panel.retrySave();
  assert.equal(panel.active.head,3);
});

for(const transition of ['filter','close','reopen']){
  test('a delayed preview cannot present a confirmation after '+transition,async t=>{
    const {state,count,click,filter,pause,remove,questions}=await fixture(t);
    const gate=pause('trash-preview'),attempt=click(remove(B));
    await gate.start;
    if(transition==='filter')filter('todo');
    else {
      await click('closeLibrary');
      if(transition==='reopen')await click('openLibrary');
    }
    gate.release();
    await attempt;
    assert.equal(count('trash'),0);
    assert.deepEqual(questions,[]);
    assert.equal(state.homes,0);
  });
}

for(const changed of ['head','life']){
  test('an intervening '+changed+' change rejects a confirmed move without closing the active editor',async t=>{
    const {panel,$,state,rows,count,click,move,remove}=await fixture(t);
    state.ask=()=>{
      if(changed==='head')rows.find(r=>r.id===B).head++;
      else {move(B);move(B,true);}
      return true;
    };
    await click(remove(B));
    assert.equal(count('trash'),1);
    assert.equal(rows.length,4);
    assert.equal(count('untrash'),0);
    assert.equal(panel.active.id,A);
    assert.equal(state.homes,0);
    assert.match($('libraryNoticeText').textContent,/^未删除。.*重新选择/);
    assert.equal($('undoTrash').hidden,true);
  });
}

test('after restore and a second move, a stale undo cannot restore the new item',async t=>{
  const {panel,$,count,click,move,remove}=await fixture(t);
  await click(remove(B));
  assert.equal($('undoTrash').hidden,false);
  move(B,true);move(B);
  await panel.synchronize();
  assert.equal($('undoTrash').hidden,true);
  await click('undoTrash');
  assert.equal(count('untrash'),0);
});

test('a detached restore button cannot restore a later move of the same version',async t=>{
  const {panel,$,count,click,filter,move,remove,restore}=await fixture(t);
  await click(remove(B));
  filter('trash');
  const old=restore(B);
  move(B,true);move(B);
  await panel.synchronize();
  assert.equal($('undoTrash').hidden,true);
  await click('undoTrash');
  await click(old);
  assert.equal(count('untrash'),0);
  await click(restore(B));
  assert.equal(count('untrash'),1);
});

test('an entry or resume for a removed edition never opens a namesake or silently acquires a later life',async t=>{
  const {panel,click,count,calls,move}=await fixture(t);
  await click('closeLibrary');
  move(B);
  await assert.rejects(panel.begin(B,undefined,undefined),/未找到/);
  const once=move(B,true).life;
  await assert.rejects(panel.begin(B,undefined,undefined),/原入口已失效/);
  move(B);
  const twice=move(B,true).life;
  await assert.rejects(panel.begin(B,1,once),/原入口已失效/);
  assert.equal(count('open'),1);
  assert.equal(panel.active.id,A);
  await panel.begin(B,1,twice);
  assert.equal(calls.at(-1).life,twice);
  assert.equal(panel.active.id,B);
  assert.equal(panel.active.v,1);
});

for(const restored of [false,true]){
  test('a clean editor exits after another window moved the same id; restored='+restored,async t=>{
    const {panel,$,count,click,move,state,calls}=await fixture(t);
    await click('closeLibrary');
    move(A);
    if(restored)move(A,true);
    await panel.synchronize();
    await panel.synchronize();
    assert.equal(state.homes,1);
    assert.equal(panel.active,null);
    assert.equal(panel.needsRefresh,false);
    assert.equal($('revisionNotice').hidden,true);
    assert.equal(count('open'),1);
    assert.equal(count('save'),0);
    assert.deepEqual(calls.filter(c=>c.route==='leave'),[{route:'leave',id:A,v:2}]);
  });
}

test('a dirty form survives an external move and restore, without saving over the new incarnation',async t=>{
  const {panel,$,state,click,button,row,count,move}=await fixture(t);
  await click('closeLibrary');
  $('title').value='保留这段手改';panel.changed();
  move(A);
  await panel.synchronize();
  move(A,true);
  await panel.synchronize();
  t.mock.timers.tick(10000);await settle();
  assert.equal(panel.active.id,A);
  assert.equal(panel.blocked,true);
  assert.equal(panel.needsRefresh,true);
  assert.equal($('title').value,'保留这段手改');
  assert.equal(count('save'),0);
  assert.equal(state.homes,0);
  assert.equal($('newRevision').textContent,'查看记录库');
  await click('newRevision');
  assert.ok(row(A));
  state.accept=false;
  await click(button(A,'lib-main'));
  assert.equal(count('open'),1);
  state.accept=true;
  await click(button(A,'lib-main'));
  assert.equal(count('open'),2);
  assert.equal(count('save'),0);
  assert.equal(panel.needsRefresh,false);
  assert.ok(panel.active.life);
});

for(const route of ['trash','untrash']){
  test('a lost '+route+' receipt reconciles from a fresh list and never retries the mutation',async t=>{
    const {panel,$,rows,trash,count,state,click,remove}=await fixture(t);
    if(route==='untrash')await click(remove(A));
    state.lose=route;
    await click(route==='trash'?remove(A):'undoTrash');
    assert.equal(count(route),1);
    assert.equal($('undoTrash').hidden,true);
    if(route==='trash')assert.equal(panel.blocked,true);
    state.dead=false;
    await panel.synchronize();
    await panel.synchronize();
    assert.equal(count(route),1);
    assert.equal(panel.active,null);
    assert.equal(state.homes,1);
    assert.equal(panel.needsRefresh,false);
    assert.equal(rows.some(r=>r.id===A),route==='untrash');
    assert.equal(trash.some(r=>r.id===A),route==='trash');
    assert.match($('libraryNoticeText').textContent,route==='trash'?/目前在回收站/:/目前在记录库/);
    assert.equal($('locateTrash').hidden,route!=='trash');
    if(route==='trash'){
      await click('locateTrash');
      assert.equal($('libraryFilter').value,'trash');
      assert.equal($('librarySearch').value,'#01234567');
      assert.deepEqual($('libraryList').children.map(item=>item.dataset.recordId),[A]);
      assert.equal(count('untrash'),0);
    }
  });
}

test('a disconnected request that never reached the library is reconciled as unchanged',async t=>{
  const {panel,state,click,remove,count,$}=await fixture(t);
  state.fail='trash';
  await click(remove(A));
  await panel.synchronize();
  assert.equal(count('trash'),1);
  assert.equal(state.homes,0);
  assert.equal(panel.active.id,A);
  assert.equal(panel.blocked,false);
  assert.equal($('undoTrash').hidden,true);
  assert.match($('libraryNoticeText').textContent,/目前在记录库/);
});

test('trash and restore cancel batch authority, preserve unaffected picks and do not send or select a restored item',async t=>{
  const {panel,$,click,row,filter,restore,remove,move,count,calls}=await fixture(t);
  const toggle=()=>{
    $('batchPanel').open=true;
    $('batchPanel').ontoggle();
  };
  const check=id=>{
    const box=row(id).children[0];
    assert.equal(box.hidden,false);
    box.checked=true;box.onchange();
  };
  const plan=async()=>{
    await click('loadBooks');
    $('bookPicker').value='one';
    await click('planBatch');
    assert.equal($('confirmBatch').hidden,false);
  };
  toggle();
  check(A);check(B);
  await plan();
  await click(remove(B));
  assert.equal($('confirmBatch').hidden,true);
  await click('confirmBatch');
  assert.equal(row(A).children[0].checked,true);
  assert.equal(count('plan'),1);
  await plan();
  filter('trash');
  assert.equal($('confirmBatch').hidden,true);
  assert.equal($('batchPanel').open,false);
  await click(restore(B));
  filter('all');
  toggle();
  assert.equal(row(B).children[0].checked,false);
  check(B);
  await plan();
  assert.deepEqual(calls.filter(c=>c.route==='plan').at(-1).choices,[{id:A,v:2},{id:B,v:2,life:'life-3'}]);
  move(B);move(B,true);
  await panel.synchronize();
  assert.equal(row(A).children[0].checked,true);
  assert.equal(row(B).children[0].checked,false);
  assert.equal($('confirmBatch').hidden,true);
  assert.equal(count('deliver'),0);
});

for(const route of ['copy','photo-copy']){
  for(const choice of ['cancel','existing','new']){
    test(route+' has one explicit duplicate decision: '+choice,async t=>{
      const {panel,$,calls,click,state,rows,count,move}=await fixture(t);
      await click('closeLibrary');
      move(B);const existing=move(B,true);
      if(route==='photo-copy')existing.stage='photos';
      existing.actionable=route!=='photo-copy';
      state.copyIds=[A,B,'reference'];
      const opening=click(route==='copy'?'makeCopy':'photoCopy');
      await settle();
      const candidates=$('copyList').children;
      assert.equal($('chooseCopy').open,true);
      assert.equal(candidates.length,1);
      assert.equal(candidates[0].textContent,existing.title);
      assert.match(candidates[0].children[0].textContent,/v2.*#89abcdef.*12:34:56/);
      assert.equal($('createAnotherCopy').hidden,false);
      await click(choice==='cancel'?'cancelCopy':choice==='new'?'createAnotherCopy':candidates[0]);
      await opening;
      assert.equal($('chooseCopy').open,false);
      const attempts=calls.filter(c=>c.route===route);
      assert.equal(attempts[0].guardCopy,true);
      assert.equal(attempts[0].createAnother,undefined);
      assert.equal(attempts.length,choice==='new'?2:1);
      if(choice==='new'){
        assert.deepEqual(attempts[1],{...attempts[0],createAnother:true,copyIds:state.copyIds});
        assert.equal(panel.active.id,'fresh-copy');
      }else if(choice==='existing'){
        assert.equal(calls.at(-1).id,B);
        assert.equal(calls.at(-1).life,existing.life);
        if(route==='photo-copy')assert.equal(panel.active,null);
        else assert.equal(panel.active.id,B);
      }else assert.equal(panel.active.id,A);
      assert.equal(rows.length,choice==='new'?5:4);
      assert.equal(count('open'),choice==='existing'?2:1);
      assert.equal(count('deliver'),0);
    });
  }
}

test('a first copy takes one request, while the save-sheet picker never offers to make another',async t=>{
  const {panel,$,state,click,count}=await fixture(t,{first:'reference'});
  await click('closeLibrary');
  state.copyIds=[A,B];
  const opening=panel.prepareWorkCopy();
  await settle();
  assert.equal($('createAnotherCopy').hidden,true);
  assert.equal($('copyList').children.length,2);
  await click('cancelCopy');
  assert.equal(await opening,false);
  assert.equal(panel.active.id,'reference');
  state.copyIds=undefined;
  await click('makeCopy');
  assert.equal(count('work-copy'),1);
  assert.equal(count('copy'),1);
  assert.equal($('chooseCopy').open,false);
  assert.equal(panel.active.id,'fresh-copy');
});
