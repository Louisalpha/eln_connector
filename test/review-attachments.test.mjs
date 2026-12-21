import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  statSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {createAttachmentPanel} from '../ui/attachment-panel.js';
import {cleanPages} from '../src/image-pages.mjs';
import {digest, LibraryError, openLibrary} from '../src/library-store.mjs';
import {readAttachmentChoices as read, writeAttachmentChoices as write,
  verifyAttachmentChoices as verify, verifyAttachmentFiles} from '../src/review-attachments.mjs';

const empty={rev:null,attachSource:false,attachmentIds:[],invalidated:0};
const conflict=e=>e instanceof LibraryError && e.status===409 && !/hidden|\.txt|[a-z]:\\|\/tmp/i.test(e.message);

function fixture(t) {
  const base=realpathSync.native(tmpdir());
  const root=mkdtempSync(path.join(base,'ineln-pick-'));
  const connections=[];
  const connect=()=>{
    const store=openLibrary(root);
    connections.push(store);
    return store;
  };
  t.after(()=>{
    for(const store of connections) store.close();
    assert.equal(realpathSync.native(root),root);
    assert.equal(path.dirname(root),base);
    assert.match(path.basename(root),/^ineln-pick-[a-z0-9]+$/i);
    rmSync(root,{recursive:true,maxRetries:4});
  });
  const db=connect();
  function file(name,text) {
    const dir=path.join(root,randomUUID());
    mkdirSync(dir);
    const filename=path.join(dir,name), bytes=Buffer.from(text);
    writeFileSync(filename,bytes);
    return {filename,ref:{name,size:bytes.length,hash:db.putBytes(bytes)}};
  }
  const source=file('hidden-paper.txt','private-fold');
  const extras=[file('hidden-a.txt','fold-a'),file('hidden-b.csv','fold-b')];
  const state={name:source.ref.name,source:source.ref,attachments:extras.map(x=>x.ref)};
  const save=change=>db.save({state,stage:'preview',reason:'纸卡',...change}).entry;
  const record=save();
  const context=(files=extras)=>({
    id:record.id,head:record.head,scope:digest('account/book/1'),source:source.ref,filename:source.filename,
    refs:files.map(x=>x.ref),attachments:new Map(files.map(f=>[randomUUID(),f.filename])),
  });
  return {db,connect,context,file,extras,save};
}

test('a file selection without a body edit stops a concurrent batch claim until explicitly cleared',t=>{
  const {db,connect,context,save}=fixture(t);
  const candidate=save({origin:'inbox'});
  const ctx={...context(),id:candidate.id};
  const other=connect(),[attachment]=ctx.attachments.keys();
  const initial=write(db,ctx,{...empty,attachSource:true});
  assert.equal(other.claim(ctx.id,1,'batch'),null);
  const next=write(db,ctx,{...initial,attachSource:false,attachmentIds:[attachment]});
  assert.equal(other.claim(ctx.id,1,'batch'),null);
  write(db,ctx,{...empty,rev:next.rev});
  assert.ok(other.claim(ctx.id,1,'batch'));
});

test('a namesake arriving after verification blocks remembered-book claims under the write lock',async t=>{
  const {db,connect,context,save}=fixture(t);
  const sourceKey=digest('drop')+':'+digest('same.md');
  const first=save({origin:'inbox',sourceKey,fingerprint:digest('A')});
  const {id,head}=save({id:first.id,base:1,force:true});
  const ctx={...context(),id,head};
  const pick=write(db,ctx,{...empty,attachSource:true});
  await verify(db,ctx,pick);
  const other=connect();
  const next=other.save({origin:'inbox',sourceKey,fingerprint:digest('B'),stage:'preview',
    reason:'new source',state:{name:'same.md'}}).entry;
  assert.equal(next.previous,id);
  assert.equal(db.claim(id,head,'create',pick.rev,{reuseBook:true}),null);
  assert.equal(db.claim(next.id,next.head,'create',null,{reuseBook:true}),null);
  assert.equal(db.record(id).delivery,null);
  assert.deepEqual(read(db,ctx),pick);
  assert.ok(db.claim(id,head,'create',pick.rev));
});

test('closing mid-uncheck is guarded only until the local change settles',async t=>{
  const events=new EventTarget();
  for(const method of ['addEventListener','removeEventListener']){
    const original=Object.getOwnPropertyDescriptor(globalThis,method);
    t.after(()=>{if(original)Object.defineProperty(globalThis,method,original);else delete globalThis[method];});
    globalThis[method]=events[method].bind(events);
  }
  const controls={},form={attachWord:{},acceptFiles:{},extras:{},files:{replaceChildren(){}},
    saveSheet:{querySelector:()=>controls},attachmentReason:{},attachmentWarning:{}};
  const canClose=()=>events.dispatchEvent(new Event('beforeunload',{cancelable:true}));
  const pending=Promise.withResolvers();
  const panel=createAttachmentPanel({$:id=>form[id],embedded:true,run:f=>f,update(){},message(){},
    context:()=>({sourceId:'A',revision:2,lastBook:{id:'X',name:'book'}}),
    request:async(route,{choice})=>{
      assert.equal(route,'library/attachment-choice');
      if(!choice)return {...empty,available:true,attachSource:true,rev:'r1'};
      assert.deepEqual(choice,{attachSource:false,attachmentIds:[],rev:'r1'});
      return pending.promise;
    }});
  await panel.restore();
  assert.ok(canClose()&&form.attachWord.checked);
  form.attachWord.checked=false;
  form.attachWord.onchange();
  assert.ok(controls.inert&&panel.saving&&!canClose());
  pending.resolve({rev:'r2'});
  await panel.flush();
  assert.ok(canClose()&&!panel.saving&&!controls.inert&&!panel.blocked);
  assert.deepEqual(panel.submission(false),{attachSource:false,attachmentIds:[],attachmentRev:'r2'});
});

// Use the real target/account handlers, including run()'s early returns.
// Neither the file picker nor the local service leaves this in-memory form.
function editor(t){
  const app=readFileSync(new URL('../ui/app.js',import.meta.url),'utf8');
  function part(start,end){
    const from=app.indexOf(start),to=app.indexOf(end,from);
    assert.ok(from>=0&&to>from);
    return app.slice(from,to);
  }
  const script=part('function run(callback','function step(n)')+
    part('function attachmentTarget()','function refreshQuickAction()')+
    part('function resetTargets()',"$('testAuth').onclick=")+'\nglobalThis.panel=files;';
  const form=new Map(),calls=[],writes=[],messages=[],stored=new Map(),state={};
  function element(id){
    return {id,dataset:{},value:'',children:[],selectedOptions:[],textContent:'',checked:false,
      setAttribute(){},removeAttribute(){},querySelector:()=>$('attachmentControls'),
      append(...items){this.children.push(...items);},
      replaceChildren(){this.children=[];this.selectedOptions=[];this.value='';},
      remove(){this.removed=true;}};
  }
  const $=id=>{if(!form.has(id))form.set(id,element(id));return form.get(id);};
  const original=Object.getOwnPropertyDescriptor(globalThis,'document');
  globalThis.document={createElement:element};
  t.after(()=>{if(original)Object.defineProperty(globalThis,'document',original);else delete globalThis.document;});
  $('targetType').value='new';$('targetLabel').hidden=true;
  const ctx={
    $,createAttachmentPanel,reviewMode:true,ready:Promise.resolve(),working:false,
    currentSourceId:'form',currentRevision:2,savedLogin:false,temporaryLogin:false,
    lastBook:undefined,accountHint:undefined,testedConnection:false,batchAttempt:0,
    library:{running:false,active:{actionable:true,v:2,head:2},resumeSync(){},resetWindow(){},accountChanged(){},
      flush:()=>state.flush},
    updateTargetAction(){},revokeUpdate(){},invalidateReport(){},message(text,error){if(error)messages.push(text);},
    async request(route,body,file){
      calls.push(route);
      if(state.pause?.route===route){
        const hold=state.pause;state.pause=null;
        hold.started.resolve();await hold.release.promise;
      }
      if(route==='credentials/save'||route==='credentials/clear')return {saved:route==='credentials/save'};
      if(route==='attachment')return {...file};
      if(route==='attachment/remove')return {};
      assert.equal(route,'library/attachment-choice');
      const {choice,lastBook:{id}}=body,prior=stored.get(id);
      if(!choice)return prior?{available:true,...prior}:{available:false};
      assert.equal(choice.rev,prior.rev);
      writes.push({id,...choice});
      const next={...choice,rev:'r'+(writes.length+1),invalidated:0};
      stored.set(id,next);
      return next;
    },
  };
  runInNewContext(script,ctx,{filename:'ui/app.js'});
  const event=id=>({currentTarget:$(id),preventDefault(){}});
  function show(id,name='纸卡本'){
    $('targetLabel').hidden=false;
    $('targetList').value=id;
    $('targetList').selectedOptions=[{value:id,dataset:{bookName:name}}];
  }
  function choose(id,name){show(id,name);return $('targetList').onchange(event('targetList'));}
  function add(id){
    $('extras').files=[{id,name:id+'.txt'}];
    return $('extras').onchange(event('extras'));
  }
  function pause(route){
    const started=Promise.withResolvers(),release=Promise.withResolvers();
    state.pause={route,started,release};
    return {started:started.promise,release:release.resolve};
  }
  const click=id=>$(id).onclick(event(id));
  const box=index=>$('files').children[index].children[0];
  return {$,panel:ctx.panel,ctx,state,stored,calls,messages,writes,choose,show,add,pause,click,box};
}

const oldFile={id:'old',name:'old.txt',restored:true};
const priorChoice={attachSource:true,attachmentIds:['old'],rev:'r1',invalidated:0};

test('a first login and first notebook preserve only explicitly staged files',async t=>{
  const {$,panel,add,box,click,choose,calls}=editor(t);
  await panel.restore([oldFile]);
  await add('mine');
  $('attachWord').checked=true;$('attachWord').onchange();
  for(const field of ['account','password']){
    $(field).value='synthetic';$(field).oninput();
  }
  await click('saveCred');
  await choose('A');
  assert.ok(!box(0).checked&&box(1).checked&&!panel.blocked);
  assert.deepEqual(panel.submission(false),{attachmentIds:['mine'],attachSource:true});
  assert.deepEqual(calls,['attachment','credentials/save','library/attachment-choice']);
});

for(const clear of [false,true]){
  test('first binding never merges a historical pick with a local selection, cleared='+clear,async t=>{
    const {panel,stored,add,box,choose,writes}=editor(t);
    stored.set('A',priorChoice);
    await panel.restore([oldFile]);
    await add('mine');
    if(clear){box(1).checked=false;box(1).onchange();}
    assert.equal(panel.edited,true);
    await choose('A');
    const expected={attachSource:false,attachmentIds:clear?[]:['mine']};
    assert.deepEqual(writes,[{id:'A',...expected,rev:'r1'}]);
    assert.equal(box(0).checked,false);
    assert.equal(panel.edited,false);
    assert.deepEqual(panel.submission(false),{...expected,attachmentRev:'r2'});
  });
}

test('restoring the same verified book leaves untouched choices intact without a write',async t=>{
  const {ctx,panel,stored,box,writes,choose}=editor(t);
  ctx.lastBook={id:'A',name:'纸卡本'};
  stored.set('A',priorChoice);
  await panel.restore([oldFile]);
  await choose('A');
  assert.ok(box(0).checked);
  assert.deepEqual(panel.submission(false),{attachSource:true,attachmentIds:['old'],attachmentRev:'r1'});
  assert.deepEqual(writes,[]);
});

test('a changed historical pick still requires review before persisting new choices',async t=>{
  const {panel,stored,add,choose,writes,click}=editor(t);
  stored.set('A',{...empty,rev:'r1',invalidated:1});
  await add('mine');await choose('A');
  assert.throws(()=>panel.submission(false),/核对/);
  assert.deepEqual(writes,[]);
  await click('acceptFiles');
  assert.deepEqual(panel.submission(false),{attachmentIds:['mine'],attachSource:false,attachmentRev:'r2'});
});

test('changing temporary notebooks during a body save revokes the first selection synchronously',async t=>{
  const {ctx,panel,choose,add,box,click}=editor(t);
  await choose('A');await add('mine');
  assert.deepEqual(panel.submission(false).attachmentIds,['mine']);
  ctx.library.running=true;
  const changed=choose('B');
  assert.equal(box(0).checked,false);
  assert.throws(()=>panel.submission(false),/核对/);
  await changed;ctx.library.running=false;
  await click('acceptFiles');
  assert.deepEqual(panel.submission(false),{attachmentIds:[],attachSource:false});
});

test('a pending body save does not swallow the file picker or first notebook selection',async t=>{
  const {ctx,state,panel,stored,choose,add,writes}=editor(t);
  stored.set('A',priorChoice);
  await panel.restore([oldFile]);
  for(const action of [()=>add('mine'),()=>choose('A')]){
    const gate=Promise.withResolvers();
    ctx.library.running=true;
    state.flush=gate.promise.then(()=>{ctx.currentRevision++;ctx.library.running=false;});
    const pending=action();
    assert.deepEqual(writes,[]);
    gate.resolve();await pending;
  }
  assert.deepEqual(panel.submission(false),{attachmentIds:['mine'],attachSource:false,attachmentRev:'r2'});
});

test('changing a bound target during a checkbox save clears the old book with its new revision',async t=>{
  const {$,panel,stored,choose,pause,writes,box}=editor(t);
  stored.set('A',priorChoice);
  await panel.restore([oldFile]);
  await choose('A');
  const gate=pause('library/attachment-choice');
  $('attachWord').checked=false;$('attachWord').onchange();
  await gate.started;
  const switching=choose('B');
  assert.equal(box(0).checked,false);
  gate.release();await switching;
  assert.deepEqual(writes,[
    {id:'A',rev:'r1',attachSource:false,attachmentIds:['old']},
    {id:'A',rev:'r2',attachSource:false,attachmentIds:[]},
  ]);
  await choose('A');
  assert.equal(box(0).checked,false);
  assert.ok(panel.blocked);
});

test('an account change revokes a late bind and a staged file never follows another account',async t=>{
  const {$,ctx,panel,stored,choose,pause,add,box}=editor(t);
  ctx.savedLogin=true;
  stored.set('A',priorChoice);
  await panel.restore([oldFile]);
  const gate=pause('library/attachment-choice');
  const opening=choose('A');await gate.started;
  $('account').value='other';$('account').oninput();
  gate.release();await opening;
  assert.equal(box(0).checked,false);
  await add('mine');
  $('account').value='third';$('account').oninput();
  assert.equal(box(1).checked,false);
  assert.throws(()=>panel.submission(false),/核对/);
});

test('an attachment finishing after a destination switch stays local and unchecked',async t=>{
  const {$,panel,choose,pause,box}=editor(t);
  await choose('A');
  $('extras').files=[{id:'one',name:'one.txt'},{id:'two',name:'two.txt'}];
  const gate=pause('attachment'),adding=$('extras').onchange({preventDefault(){}});await gate.started;
  await choose('B');gate.release();await adding;
  assert.equal(box(0).checked,false);
  assert.equal(box(1).checked,false);
  assert.equal(panel.count,0);
  assert.ok(panel.blocked);
});

test('final submission rejects an unnoticed change of book ID, name or source',async t=>{
  const {ctx,panel,choose,add,show}=editor(t);
  await choose('A');await add('mine');
  for(const [id,name] of [['B','纸卡本'],['A','改名']]){
    show(id,name);
    assert.throws(()=>panel.submission(false),/保存位置/);
  }
  show('A');ctx.currentSourceId='another';
  assert.throws(()=>panel.submission(false),/保存位置/);
});

test('entering a first manual number preserves the current choice, changing it revokes immediately',async t=>{
  const {$,panel,add,box}=editor(t);
  await add('mine');
  $('targetType').value='number';$('targetType').onchange();
  for(const digit of ['1','2']){$('expNum').value+=digit;$('expNum').oninput();}
  $('expNum').onchange();
  assert.deepEqual(panel.submission(false).attachmentIds,['mine']);
  $('expNum').value='13';$('expNum').oninput();
  assert.equal(box(0).checked,false);
  assert.ok(panel.blocked);
});

test('attachment choices survive a restart, different staging IDs and body edits without introducing a version',async t=>{
  const {db,connect,context,extras,file,save}=fixture(t);
  const ctx=context(), [a,b]=ctx.attachments.keys();
  assert.deepEqual(read(db,ctx),empty);
  const pick=write(db,ctx,{...empty,attachSource:true,attachmentIds:[b,a]});
  assert.equal(db.record(ctx.id).head,1);
  const row=db.attachmentChoices(ctx.id);
  assert.equal(row.rev,pick.rev);
  for(const value of [row.scope,row.source,...row.selected]) assert.match(value,/^[a-f0-9]{64}$/);
  for(const data of ['hidden','private-fold','account',ctx.filename,a,b]) assert.ok(!JSON.stringify(row).includes(data));
  const {head}=save({id:ctx.id,base:1,force:true});
  const next={...context([extras[1],file('new.txt','fold-a'),extras[0]]),head};
  const [second,,first]=next.attachments.keys();
  const other=connect();
  const restored=read(other,next);
  assert.deepEqual(restored,{...pick,attachmentIds:[second,first]});
  await verify(other,next,restored);
  await assert.rejects(verify(other,next,pick),conflict);
  await assert.rejects(verify(other,next,{...restored,attachSource:false}),conflict);
  await assert.rejects(verify(other,next,{...restored,attachmentIds:[first]}),conflict);
  assert.throws(()=>write(db,ctx,pick),conflict);
});

test('account or destination changes, copied records and stale choices never inherit an earlier approval',async t=>{
  const {db,context,connect,save}=fixture(t);
  const ctx=context(), [a]=ctx.attachments.keys();
  const selected=write(db,ctx,{...empty,attachSource:true,attachmentIds:[a]});
  const second=connect();
  assert.deepEqual(read(second,{...ctx,id:save().id}),empty);
  const changed={...ctx,scope:digest('account/book/2')};
  const cancelled=read(second,changed);
  assert.deepEqual(cancelled,{...empty,rev:selected.rev,invalidated:2});
  await assert.rejects(verify(second,changed,selected),conflict);
  await assert.rejects(verify(second,changed,cancelled),conflict);
  const next=write(second,changed,cancelled);
  const again=write(db,ctx,{...selected,rev:next.rev});
  assert.notEqual(again.rev,selected.rev);
  await assert.rejects(verify(second,ctx,selected),conflict);
  assert.throws(()=>write(second,ctx,selected),conflict);
  const cleared=write(db,ctx,{...empty,rev:again.rev});
  assert.notEqual(cleared.rev,again.rev);
  assert.deepEqual(read(second,ctx),cleared);
  await verify(second,ctx,cleared);
  db.invalidateAttachmentChoices();
  await assert.rejects(verify(second,ctx,cleared),conflict);
  const marker=read(second,changed);
  assert.notEqual(marker.rev,cleared.rev);
  assert.equal(marker.invalidated,0);
  await verify(second,changed,marker);
  await assert.rejects(verify(db,ctx,again),conflict);
});

test('absent, renamed, changed or indistinguishable attachments are not re-selected; other choices remain',async t=>{
  const {db,context,extras,file}=fixture(t);
  const ctx=context();
  const pick=write(db,ctx,{...empty,attachSource:true,attachmentIds:[...ctx.attachments.keys()]});
  for(const files of [[extras[0]], [extras[0],file('renamed.csv','fold-b')], [extras[0],file('hidden-b.csv','fold-c')],
    [...extras,file('hidden-b.csv','fold-c')], [...extras,file('hidden-b.csv','fold-b')]]) {
    const next=context(files), current=read(db,next);
    assert.deepEqual(current,{...pick,attachmentIds:[[...next.attachments.keys()][0]],invalidated:1});
    await assert.rejects(verify(db,next,current),conflict);
  }
  const changed=file('hidden-paper.txt','edited-paper');
  const next={...ctx,source:changed.ref,filename:changed.filename};
  assert.deepEqual(read(db,next),{...empty,rev:pick.rev,invalidated:3});
  const one=context([extras[1]]), kept=write(db,one,read(db,one));
  assert.equal(kept.invalidated,0);
  await verify(db,one,kept);
});

test('an explicitly chosen namesake is bound to one staging handle, even if two copies have identical bytes',async t=>{
  const {db,context,extras,file}=fixture(t);
  const duplicates=[extras[0],file('hidden-a.txt','fold-a')];
  const ctx=context(duplicates), [first,second]=ctx.attachments.keys();
  const pick=write(db,ctx,{...empty,attachmentIds:[first]});
  await verify(db,ctx,pick);
  await assert.rejects(verify(db,ctx,{...pick,attachmentIds:[second]}),conflict);
  for(const next of [context(duplicates),context([extras[0]])]) {
    assert.deepEqual(read(db,next),{...empty,rev:pick.rev,invalidated:1});
    await assert.rejects(verify(db,next,{...pick,attachmentIds:[[...next.attachments.keys()][0]]}),conflict);
  }
});

test('all cleaned photo pages are a single ordered source, never a subset or the raw camera files',async t=>{
  const {db,context}=fixture(t);
  const pages=cleanPages(['photo','handwriting'].map(name=>'data:image/png;base64,'+
    readFileSync(new URL('../examples/synthetic-'+name+'.png',import.meta.url)).toString('base64')));
  const ctx={...context([]),source:null,filename:undefined,pages};
  const pick=write(db,ctx,{...empty,attachSource:true});
  await verify(db,ctx,pick);
  assert.deepEqual(read(db,ctx),pick);
  for(const changed of [[pages[1]],pages.toReversed(),[pages[0],pages[0]]]) {
    const next={...ctx,pages:changed};
    assert.equal(read(db,next).invalidated,1);
    assert.equal(read(db,next).attachSource,false);
    await assert.rejects(verify(db,next,pick),conflict);
  }
  await assert.rejects(verifyAttachmentFiles({...ctx,pages:['data:image/png;base64,AA==']},pick),conflict);
});

test('verify the staged files in chunks even on identical size and timestamp, and never read an unselected item',async t=>{
  const {db,file,context,extras}=fixture(t);
  const body=Buffer.alloc(2*1024*1024+7,1);
  const big=file('hidden-long.csv',body);
  const ctx=context([big,extras[0]]);
  const [id]=ctx.attachments.keys();
  const pick=write(db,ctx,{...empty,attachmentIds:[id],attachSource:true});
  writeFileSync(extras[0].filename,'not-selected');
  await verify(db,ctx,pick);
  const old=statSync(big.filename);
  body[body.length-1]=2;
  writeFileSync(big.filename,body);
  utimesSync(big.filename,old.atime,old.mtime);
  await assert.rejects(verify(db,ctx,pick),conflict);
  await assert.rejects(verifyAttachmentFiles(ctx,pick),conflict);
  writeFileSync(ctx.filename,'private-test');
  await assert.rejects(verifyAttachmentFiles(ctx,{...empty,attachSource:true}),conflict);
});

test('a second connection clearing the selection during byte verification invalidates the pending save',async t=>{
  const {db,connect,context}=fixture(t);
  const ctx=context();
  const selected=write(db,ctx,{...empty,attachSource:true});
  const pending=verify(db,ctx,selected);
  write(connect(),ctx,{...empty,rev:selected.rev});
  await assert.rejects(pending,conflict);
});

test('invalid scopes, malformed handles and files with a second hard link cannot be used',async t=>{
  const {db,context}=fixture(t);
  const ctx=context(), [a]=ctx.attachments.keys();
  for(const pick of [{...empty,attachmentIds:[a,a]},{...empty,attachmentIds:['unknown']},{...empty,attachSource:'yes'}])
    assert.throws(()=>write(db,ctx,pick),conflict);
  assert.throws(()=>write(db,{...ctx,scope:'account/book'},empty),conflict);
  assert.throws(()=>write(db,{...ctx,refs:[]},empty),conflict);
  assert.throws(()=>write(db,{...ctx,source:null},{...empty,attachSource:true}),conflict);
  assert.equal(db.attachmentChoices(ctx.id),null);
  const pick=write(db,ctx,{...empty,attachmentIds:[a]});
  const target=ctx.attachments.get(a);
  linkSync(target,target+'.link');
  await assert.rejects(verify(db,ctx,pick),conflict);
});
