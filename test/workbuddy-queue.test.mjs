import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {lastInboxCheck} from '../src/inbox.mjs';
import {createLibraryActions} from '../src/library-actions.mjs';
import {createLibrarySession} from '../src/library-session.mjs';
import {LibraryError, setInboxFolder} from '../src/library-store.mjs';
import {createWorkBuddy} from '../src/workbuddy-mcp.mjs';
import {createReviewTools} from '../src/workbuddy-records.mjs';

const key = ({id, v}) => ({id, v});
const conflict = error => error instanceof LibraryError && error.status === 409;
const rename = row => ({...key(row), message:'把标题改为蓝色卡复测', patches:[{op:'update_metadata', title:'蓝色卡复测'}]});
const card = color => '# 色卡检查\n## 实验操作\n在白纸上平铺色卡。\n## 结果与讨论\n'+color+'色卡共 3 张。';

function fixture(t,{imageReader,openPage,resolveContext}={}) {
  const parent = realpathSync.native(tmpdir()), root = mkdtempSync(path.join(parent,'ineln-queue-'));
  const workspace = path.join(root,'工作区'), other = path.join(root,'第二个投递');
  mkdirSync(workspace);
  mkdirSync(other);
  const scanOptions = {quietMs:0,minAgeMs:0};
  const book = createLibrarySession(workspace), db = book.library;
  const {handle} = createLibraryActions(book, {scanOptions});
  const client = createWorkBuddy({workspace, scanOptions, imageReader, startPage:()=>assert.fail('unexpected review page')});
  const review = openPage && createReviewTools({workspace,openPage,resolveContext});
  t.after(async()=>{
    review?.close();
    await client.close();
    await book.close();
    assert.equal(realpathSync.native(root),root);
    assert.equal(path.dirname(root),parent);
    assert.match(path.basename(root),/^ineln-queue-[a-z0-9]+$/i);
    rmSync(root,{recursive:true,maxRetries:4});
  });
  const call = async (name,args={}) => (await client.call(name,args)).data;
  const drop = (color,name='色卡.md') => writeFileSync(path.join(db.paths.inbox,name),card(color));
  const focus = () => db.list().filter(row=>row.focused).map(row=>row.id);
  const shelf = (row,hide) => handle('shelf',{...key(row),hide,confirmed:true});
  async function prepare(color,name) {
    drop(color,name);
    const {items,added} = await call('eln_collect');
    assert.equal(added,1);
    assert.equal(items.length,1);
    const {input,batchId} = await call('eln_prepare',key(items[0]));
    const ids = input.blocks.map(block=>block.id);
    const result = await call('place_record',{batchId,abstract:[],procedure:ids.slice(0,-1),results:ids.slice(-1)});
    assert.equal(result.done,true);
    assert.deepEqual(key(result),{id:items[0].id,v:2});
    return key(result);
  }
  // The digest is a receipt for one round. Start a new round to observe
  // later human actions without reprocessing any source.
  async function check(pending,uncertain=0) {
    const {items,summary} = await call('eln_collect');
    assert.deepEqual(items,[]);
    const queue = await call('eln_queue');
    assert.equal(queue.pending,pending);
    assert.equal(queue.items.length,pending);
    assert.equal(summary.pending,queue.pending);
    assert.equal(summary.uncertain,uncertain);
    assert.equal(summary.errors,0);
    assert.deepEqual(await call('eln_digest'),summary);
    assert.doesNotMatch(JSON.stringify(summary),/色卡|\.md|ineln-queue-/);
    return summary;
  }
  return {workspace,other,db,book,review,handle,call,drop,prepare,focus,shelf,check};
}

const malformed=error=>error instanceof LibraryError&&error.status===400;
const scopedRename=({context,turn,...row})=>({...rename(row),context,turn});
function panelFixture(t){
  const views=new Map();
  const setup=fixture(t,{
    openPage:async()=>({data:{view:'app',context:randomUUID()}}),
    resolveContext:context=>{
      const page=views.get(context);
      if(page instanceof Error)throw page;
      return page??null;
    },
  });
  const invoke=async(name,args)=>(await setup.review.call(name,args,{apps:true})).data;
  const open=async(row,turn=0)=>{
    const page=await invoke('eln_review',{id:row.id});
    assert.equal(page.record.id,row.id);
    views.set(page.context,{...key(row),turn});
    return page.context;
  };
  const read=args=>invoke('eln_record',args);
  const edit=args=>invoke('eln_edit',args);
  return {...setup,open,views,read,edit};
}

test('panel reads require a live context and never guess from the latest or only record',async t=>{
  const {views,open,prepare,call,read,edit,book}=panelFixture(t);
  const row=await prepare('蓝');
  const context=await open(row);
  await assert.rejects(read({}),malformed);
  await assert.rejects(read({context:'missing'}),malformed);
  await assert.rejects(read({context:randomUUID()}),conflict);
  await assert.rejects(read({context,id:randomUUID()}),conflict);
  await assert.rejects(edit({...rename(row),context,turn:0}),conflict);
  // A second connection has no active view, even with the correct UUID.
  await assert.rejects(call('eln_record',{context,id:row.id}),conflict);
  for(const page of [null,{}, {...row,turn:-1}, {...row,turn:1.5}, {...row,turn:'1'},
    {...row,turn:Number.MAX_SAFE_INTEGER+1}, {...row,v:1,turn:0}, {...row,id:'bad',turn:1},
    Error('private-host-diagnostic')]){
    views.set(context,page);
    await assert.rejects(read({context,id:row.id}),error=>conflict(error)&&!error.message.includes('private-host'));
  }
  assert.equal(book.load(row.id).v,row.v);
});

test('reading through a panel supersedes an earlier plain lookup and only the panel tuple can authorize that edit',async t=>{
  const {open,prepare,read,edit,book}=panelFixture(t);
  const row=await prepare('蓝');
  const context=await open(row);
  const direct=await read({id:row.id});
  assert.equal(direct.context,undefined);
  assert.equal(direct.turn,undefined);
  const active=await read({context});
  assert.deepEqual(active,{...direct,context,turn:0});
  const update=scopedRename(active);
  await assert.rejects(edit(rename(active)),conflict);
  await assert.rejects(edit({...rename(active),turn:0}),malformed);
  await assert.rejects(edit({...rename(active),context}),malformed);
  await assert.rejects(edit({...update,turn:1}),conflict);
  await assert.rejects(edit({...update,context:randomUUID()}),conflict);
  await assert.rejects(edit({...update,v:active.v+1}),conflict);
  await assert.rejects(edit({...update,reply:context.toUpperCase()}),malformed);
  await assert.rejects(edit({...update,patches:[{op:'update_metadata',title:context}]}),malformed);
  const changed=await edit(update);
  assert.deepEqual(changed,{...row,v:row.v+1,applied:1,changed:true,stage:'preview'});
  await assert.rejects(edit(update),conflict);
  await assert.rejects(read({context}),conflict);
  const saved=book.load(row.id).state;
  assert.equal(saved.bundle.metadata.title,'蓝色卡复测');
  assert.ok(!JSON.stringify(saved).includes(context));
  assert.doesNotMatch(JSON.stringify(saved),/"(?:context|turn)":/);
});

test('a delayed edit is rejected after a switch to another record and back, including after rereading',async t=>{
  const {open,views,prepare,read,edit,book}=panelFixture(t);
  const first=await prepare('蓝'),other=await prepare('绿','第二份.md');
  const context=await open(first,7);
  const old=scopedRename(await read({context,id:first.id}));
  views.set(context,{...other,turn:8});
  await assert.rejects(edit(old),conflict);
  const middle=await read({context});
  assert.deepEqual(key(middle),other);
  views.set(context,{...first,turn:9});
  await assert.rejects(edit(scopedRename(middle)),conflict);
  await assert.rejects(edit(old),conflict);
  const latest=await read({context});
  assert.equal(latest.turn,9);
  await assert.rejects(edit(old),conflict);
  assert.equal((await edit(scopedRename(latest))).v,first.v+1);
  assert.equal(book.load(other.id).v,other.v);
});

test('same-record panels keep independent turns and neither permits an edit after disconnection',async t=>{
  const {open,views,prepare,read,edit}=panelFixture(t);
  const first=await prepare('蓝');
  const a=await open(first,1),b=await open(first,2);
  const left=scopedRename(await read({context:a}));
  const right=scopedRename(await read({context:b}));
  await assert.rejects(edit({...left,context:b}),conflict);
  await assert.rejects(edit({...right,context:a}),conflict);
  views.delete(b);
  await assert.rejects(edit(right),conflict);
  const result=await edit(left);
  assert.equal(result.v,first.v+1);
  views.delete(a);
  const explicit=await read({id:first.id});
  const second=await edit({...rename(explicit),patches:[{op:'update_metadata',title:'再看蓝色卡'}]});
  assert.equal(second.v,result.v+1);
});

test('an unavailable panel requires a fresh read, and another connection cannot change its reviewed version silently',async t=>{
  const {open,views,prepare,read,edit,call}=panelFixture(t);
  const row=await prepare('橙');
  const context=await open(row,3);
  const request=scopedRename(await read({context}));
  views.delete(context);
  await assert.rejects(edit(request),conflict);
  views.set(context,{...row,turn:3});
  await assert.rejects(edit(request),conflict);
  const fresh=scopedRename(await read({context}));
  await call('eln_record',{id:row.id});
  await assert.rejects(call('eln_edit',fresh),conflict);
  const result=await call('eln_edit',{...rename(row),patches:[{op:'update_metadata',title:'另一窗口的标题'}]});
  await assert.rejects(edit(fresh),conflict);
  await assert.rejects(read({context}),conflict);
  views.set(context,{...key(result),turn:4});
  assert.equal((await read({context})).v,result.v);
});

test('a relative panel reference cannot take over an inbox original but a manual working copy at v1 is editable',async t=>{
  const {open,drop,call,read,edit,book}=panelFixture(t);
  drop('蓝');
  const {items:[item]}=await call('eln_collect');
  const context=await open(item);
  const pending=await read({id:item.id,context});
  assert.equal(pending.status,'待整理');
  await assert.rejects(edit(scopedRename(pending)),/投递原件/);
  await assert.rejects(edit(rename(pending)),conflict);
  const {batchId,input}=await call('eln_prepare',key(item));
  const busy=await read({context});
  assert.equal(busy.status,'整理中');
  await assert.rejects(edit(scopedRename(busy)),/投递原件/);
  const {local,state}=book.load(item.id);
  const fork=await book.save({...state,local},{fork:true,reason:'手动另存工作副本'});
  assert.equal(fork.active.origin,'copy');
  assert.equal(fork.active.v,1);
  const copy=await read({id:fork.active.id});
  assert.equal((await edit(rename(copy))).v,2);
  assert.equal(book.load(item.id).v,1);
  const ids=input.blocks.map(b=>b.id);
  const done=await call('place_record',{batchId,abstract:[],procedure:ids.slice(0,-1),results:ids.slice(-1)});
  assert.deepEqual(key(done),{id:item.id,v:2});
  assert.notEqual(book.load(item.id).state.bundle.metadata.title,'蓝色卡复测');
});

test('an explicitly chosen document becomes an incomplete local v2, with the same original and no second intake',async t=>{
  const {open,read,edit,call,drop,book}=panelFixture(t);
  drop('蓝');
  const {items:[item]}=await call('eln_collect');
  const {id}=item;
  const original=book.load(id,1).state;
  await assert.rejects(edit(rename(item)),conflict);
  const pending=await read({id});
  assert.equal(pending.incomplete,true);
  assert.equal(pending.status,'待整理');
  const changed=await edit(rename(pending));
  assert.deepEqual(key(changed),{id,v:2});
  assert.ok(changed.changed&&changed.incomplete);
  assert.match(changed.notice,/尚未完成/);
  const {entry,state}=book.load(id);
  assert.equal(entry.origin,'inbox');
  assert.equal(entry.delivery,null);
  assert.equal(state.incomplete,true);
  assert.equal(state.bundle.metadata.title,'蓝色卡复测');
  assert.deepEqual(state.source,original.source);
  assert.deepEqual(book.load(id,1).state,original);
  assert.deepEqual((await call('eln_collect')).items,[]);
  assert.equal(book.plan([key(changed)])[0].ok,false);
  const {items}=await call('eln_queue');
  assert.equal(items.length,1);
  assert.equal(items[0].title,'蓝色卡复测');
  const context=await open(changed);
  const panel=await read({context});
  assert.equal(panel.status,'待审');
  assert.equal(panel.incomplete,true);
  const same=await edit(scopedRename(panel));
  assert.equal(same.changed,false);
  assert.equal(same.incomplete,true);
  assert.equal(same.v,2);
  const further=await edit({...scopedRename(panel),message:'请把标题改为蓝色卡第二次查看',
    patches:[{op:'update_metadata',title:'蓝色卡第二次查看'}]});
  assert.ok(further.changed&&further.incomplete);
  assert.equal(book.load(id,3).state.incomplete,true);
  assert.deepEqual(book.load(id,1).state,original);
});

test('questions, identical edits and net-zero patch sequences leave the active v1 intake lease usable',async t=>{
  const {drop,read,edit,call,book}=panelFixture(t);
  drop('蓝');
  const {items:[item]}=await call('eln_collect');
  const {batchId,input}=await call('eln_prepare',key(item));
  const {id}=item;
  const original=book.load(id,1).state;
  const before=await read({id});
  assert.equal(before.status,'整理中');
  const paragraph=before.text.match(/^\[(P\d+)\] procedure .*在白纸上平铺色卡/m)[1];
  const reset={op:'update_metadata',title:original.bundle.metadata.title};
  for(const request of [
    {...rename(item),message:'把标题改成蓝色卡复测，合适吗？'},
    {...rename(item),patches:[reset]},
    {...rename(item),patches:[...rename(item).patches,reset]},
    {...rename(item),message:'移动到操作栏末尾',patches:[{op:'move_block',id:paragraph,toSection:'procedure'}]},
    {...rename(item),message:'重新添加原句',patches:[
      {op:'delete_block',id:paragraph},
      {op:'insert_after',id:'P1',block:{kind:'paragraph',text:'在白纸上平铺色卡。'}}]},
  ]){
    const ignored=await edit(request);
    assert.equal(ignored.changed,false);
    assert.equal(ignored.v,1);
    assert.equal(ignored.incomplete,true);
    assert.equal((await call('eln_queue',{all:true})).items[0].status,'整理中');
  }
  assert.deepEqual(book.load(id).state,original);
  const ids=input.blocks.map(b=>b.id);
  const done=await call('place_record',{batchId,abstract:[],procedure:ids.slice(0,-1),results:ids.slice(-1)});
  assert.deepEqual(key(done),{id,v:2});
  await assert.rejects(edit(rename(item)),conflict);
  assert.notEqual(book.load(id).state.bundle.metadata.title,'蓝色卡复测');
});

test('a substantive edit of a named document beats a late WorkBuddy layout and another stale reader',async t=>{
  const {drop,read,edit,call,book}=panelFixture(t);
  drop('蓝');
  const {items:[item]}=await call('eln_collect');
  const {id}=item;
  const {batchId,input}=await call('eln_prepare',key(item));
  await call('eln_record',{id});
  const current=await read({id});
  const paragraph=current.text.match(/^\[(P\d+)\] procedure .*在白纸上平铺色卡/m)[1];
  const result=await edit({...key(current),message:'将原句改为在白纸上排好色卡。',
    patches:[{op:'replace_block',id:paragraph,block:{kind:'paragraph',text:'在白纸上排好色卡。'}}]});
  assert.equal(result.v,2);
  const ids=input.blocks.map(b=>b.id);
  await assert.rejects(call('place_record',{batchId,abstract:[],procedure:ids.slice(0,-1),results:ids.slice(-1)}),conflict);
  await assert.rejects(call('eln_edit',rename(item)),conflict);
  const next=await read({id});
  assert.ok(next.incomplete);
  assert.match(next.text,/在白纸上排好色卡/);
  assert.match(book.load(id,1).state.bundle.procedureHtml,/在白纸上平铺色卡/);
  assert.equal(book.load(id).v,2);
});

test('an explicit id cannot turn an untranscribed photo or a title-only original into an edited preview',async t=>{
  const {workspace,read,edit,call,book}=panelFixture(t);
  const inbox=path.join(workspace,'投递');
  writeFileSync(path.join(inbox,'标题.md'),'标题：只有标签');
  writeFileSync(path.join(inbox,'纸张.png'),Buffer.from(swatches[0],'base64'));
  const {items}=await call('eln_collect');
  assert.deepEqual(items.map(r=>r.stage).sort(),['photos','preview']);
  for(const {id} of items){
    const raw=await read({id});
    await assert.rejects(edit(rename(raw)),malformed);
    assert.equal(book.load(id).v,1);
  }
});

test('an original read before a namesake arrived cannot take over either v1 without a new explicit lookup',async t=>{
  const {drop,read,edit,call,book}=panelFixture(t);
  drop('蓝');
  const {items:[old]}=await call('eln_collect');
  const before=await read({id:old.id});
  drop('橙');
  const {items:[current]}=await call('eln_collect');
  assert.notEqual(old.id,current.id);
  await assert.rejects(edit(rename(before)),conflict);
  await assert.rejects(edit(rename(current)),conflict);
  const chosen=await read({id:current.id});
  assert.equal(chosen.sameName,true);
  assert.match(chosen.text,/橙色卡/);
  const change={...rename(chosen),message:'把橙色那份的标题改为橙色卡复测',
    patches:[{op:'update_metadata',title:'橙色卡复测'}]};
  assert.deepEqual(key(await edit(change)),{id:current.id,v:2});
  assert.equal(book.load(old.id).v,1);
  assert.notEqual(book.load(old.id).state.bundle.metadata.title,'橙色卡复测');
});

test('an explicit review uses the queue title and status even across a lease, an edit and a same-name arrival',async t=>{
  const opened=[],meta={ui:{hint:'sample'},independent:'preserve'};
  const {review,call,drop,prepare,shelf}=fixture(t,{openPage:async({id,sidebar})=>{
    opened.push(id);
    return {data:{view:sidebar?'sidebar':'app'},meta};
  }});
  async function compare(id,status,title) {
    const row=(await call('eln_queue',{all:true})).items.find(r=>r.id===id);
    assert.equal(row.status,status);
    if(title)assert.equal(row.title,title);
    const result=await review.call('eln_review',{id},{apps:true});
    assert.equal(opened.at(-1),id);
    assert.deepEqual(result.data,{view:'app',record:row});
    assert.deepEqual(result.meta,meta);
    const loaded=await call('eln_record',{id});
    assert.equal(loaded.status,row.status);
    assert.equal(loaded.v,row.v);
    return row;
  }
  drop('蓝');
  const {items:[first]}=await call('eln_collect');
  await compare(first.id,'待整理');
  const {input,batchId}=await call('eln_prepare',key(first));
  await compare(first.id,'整理中');
  const ids=input.blocks.map(block=>block.id);
  await call('place_record',{batchId,abstract:[],procedure:ids.slice(0,-1),results:ids.slice(-1)});
  const ready=await compare(first.id,'待审');
  const edited=await call('eln_edit',rename(ready));
  assert.ok(edited.changed);
  const next=await prepare('金黄');
  const old=await compare(first.id,'待审','蓝色卡复测');
  const current=await compare(next.id,'待审');
  assert.equal(old.sameName,true);
  assert.equal(current.sameName,true);
  assert.notEqual(current.title,old.title);
  await shelf(old,true);
  await compare(first.id,'仅本机','蓝色卡复测');
  const count=opened.length;
  await assert.rejects(review.call('eln_review',{id:'00000000-0000-4000-8000-000000000000'}),
    error=>error instanceof LibraryError&&error.status===404);
  assert.equal(opened.length,count);
});

const rows=['蓝卡背面【看不清】','黄卡背面【看不清】'];
const points=[{page:1,x:0,y:1000},{page:2,x:825,y:330}];
// Two distinct generated 1x1 RGBA swatches. Never invoke an OS decoder or a model.
const swatches=[
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGOwSbn1HwAE1AJ6dF94dQAAAABJRU5ErkJggg==',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4fqv7PwAIhANcNxP/swAAAABJRU5ErkJggg==',
];
async function photoFixture(t,{inspect=[0,1],questions}={}) {
  const {workspace,book,call}=fixture(t,{imageReader:async bytes=>'data:image/png;base64,'+bytes.toString('base64')});
  const folder=path.join(workspace,'投递','色卡');
  mkdirSync(folder);
  swatches.forEach((data,i)=>writeFileSync(path.join(folder,(i+1)+'.png'),Buffer.from(data,'base64')));
  const {items:[item]}=await call('eln_collect');
  for(const [index,{page,x,y}] of points.entries()){
    await call('eln_prepare',{...key(item),page});
    if(inspect.includes(index))await call('eln_prepare',{...key(item),page,detail:{x,y}});
  }
  const text=['# 色卡',...rows,'纸张平整'].join('\n');
  const result=await call('eln_transcribe',{...key(item),text,pageQuotes:rows,
    questions:questions??rows.map((row,i)=>({quote:'【看不清】',row,question:'原稿的颜色是什么？',focus:points[i]}))});
  assert.equal(result.stage,'review');
  const record=()=>call('eln_record',{id:item.id});
  const edit=(version,corrections)=>call('eln_edit',{...key(version),message:'请修改色卡原文',corrections});
  const read=v=>book.load(item.id,v).state.pictures;
  async function formEdit(change) {
    const {local,state}=book.load(item.id);
    const pictures=state.pictures;
    change(pictures);
    await book.save({...pictures,local},{isReview:true,reason:'虚构的核对表单'});
  }
  return {record,edit,read,formEdit};
}

test('resolving the first of two identical quotes preserves only the other row and its original page',async t=>{
  const {record,edit,read}=await photoFixture(t);
  const first=await record();
  assert.deepEqual(read(2).questions.map(q=>q.focus),points);
  assert.ok(first.questions.every(q=>!Object.hasOwn(q,'focus')));
  await assert.rejects(edit(first,[{from:'【看不清】',to:'浅蓝'}]),/原句不唯一/);
  const fixed=await edit(first,[{from:rows[0],to:'蓝卡背面浅蓝'}]);
  assert.equal(fixed.v,3);
  const remaining=read(3).questions;
  assert.equal(remaining.length,1);
  assert.equal(remaining[0].id,1);
  assert.equal(remaining[0].row,rows[1]);
  assert.deepEqual(remaining[0].focus,points[1]);
  await assert.rejects(edit(first,[{from:rows[1],to:'黄卡背面橙黄'}]),conflict);
  const last=await edit(await record(),[{from:rows[1],to:'黄卡背面橙黄'}]);
  assert.deepEqual(read(last.v).questions,[]);
  assert.deepEqual(read(2).questions.map(q=>q.focus),points);
});

test('photo corrections that leave the transcript unchanged preserve the version and both original marks',async t=>{
  const {record,edit,read}=await photoFixture(t);
  const original=await record();
  for(const corrections of [[{from:rows[0],to:rows[0]}],
    [{from:rows[0],to:'蓝卡背面浅蓝'},{from:'蓝卡背面浅蓝',to:rows[0]}]]){
    assert.deepEqual(await edit(original,corrections),{...key(original),changed:false});
    assert.deepEqual(read().questions.map(q=>q.focus),points);
    assert.equal((await record()).v,original.v);
  }
});

test('a replacement question and a deleted then reintroduced row cannot inherit old coordinates',async t=>{
  const {record,edit,read}=await photoFixture(t);
  const revised=await edit(await record(),[{from:'蓝卡背面',to:'蓝卡正面'}]);
  const updated=read(revised.v).questions;
  const replaced=updated.find(q=>q.row==='蓝卡正面【看不清】');
  assert.ok(replaced?.check);
  assert.equal(replaced.focus,undefined);
  assert.deepEqual(updated.find(q=>q.row===rows[1]).focus,points[1]);
  const moved=await edit(await record(),[{from:rows[1],to:'黄卡背面橙黄'},{from:'纸张平整',to:rows[1]}]);
  const after=read(moved.v).questions;
  assert.ok(after.some(q=>q.row===rows[1]));
  assert.ok(after.every(q=>!q.focus));
});

test('uninspected coordinates and correction payloads cannot create a photo focus',async t=>{
  const questions=rows.map((row,i)=>({quote:'【看不清】',row,question:'原稿的颜色是什么？',
    focus:{...points[0],page:i+1}}));
  const {record,edit,read}=await photoFixture(t,{inspect:[0],questions});
  const before=await record();
  const change={from:'纸张平整',to:'纸张表面平整'};
  await assert.rejects(edit(before,[{...change,focus:points[1]}]),error=>error instanceof LibraryError&&error.status===400);
  assert.deepEqual(read(2).questions.map(q=>q.focus),[points[0],undefined]);
  const edited=await edit(before,[change]);
  assert.deepEqual(read(edited.v).questions.map(q=>q.focus),[points[0],undefined]);
});

test('an unrelated form edit retains both inspected rows when the next correction is applied',async t=>{
  const {record,edit,read,formEdit}=await photoFixture(t);
  await formEdit(pictures=>{
    pictures.draft={text:pictures.text.replace('# 色卡','# 色卡正反面'),notes:'两页均需对照',answers:[]};
  });
  const revised=await edit(await record(),[{from:'纸张平整',to:'纸张边缘平整'}]);
  const pictures=read(revised.v);
  assert.match(pictures.text,/^# 色卡正反面\n/);
  assert.equal(pictures.notes,'两页均需对照');
  assert.deepEqual(pictures.questions.map(q=>q.focus),points);
});

test('a manual draft that swaps page rows must not attribute either location to a new occurrence',async t=>{
  const {record,edit,read,formEdit}=await photoFixture(t);
  const before=await record();
  await formEdit(pictures=>{
    pictures.draft={text:['# 色卡',rows[1],rows[0],'纸张平整'].join('\n'),notes:'核对中',answers:[]};
  });
  const corrections=[{from:'纸张平整',to:'纸张边缘平整'}];
  await assert.rejects(edit(before,corrections),conflict);
  const revised=await edit(await record(),corrections);
  const pictures=read(revised.v);
  assert.equal(pictures.notes,'核对中');
  assert.equal(pictures.questions.length,2);
  assert.ok(pictures.questions.every(q=>!q.focus));
  assert.deepEqual(read(2).questions.map(q=>q.focus),points);
});

test('an unqualified excerpt that becomes ambiguous cannot lend its coordinates to a generated question',async t=>{
  const {record,edit,read}=await photoFixture(t,{questions:[
    {quote:'蓝卡背面',question:'原稿标记的是哪一面？',focus:points[0]},
  ]});
  assert.deepEqual(read(2).questions[0].focus,points[0]);
  const shifted=await edit(await record(),[{from:'# 色卡',to:'# 不同色卡'}]);
  assert.deepEqual(read(shifted.v).questions[0].focus,points[0]);
  const changed=await edit(await record(),[{from:'纸张平整',to:'蓝卡背面折痕浅'}]);
  const questions=read(changed.v).questions;
  assert.ok(questions.length);
  assert.ok(questions.every(q=>!q.focus));
});

test('malformed or out-of-page coordinates from an older snapshot are never propagated on correction',async t=>{
  const {record,edit,read,formEdit}=await photoFixture(t);
  await formEdit(pictures=>{
    pictures.questions[0].focus={page:3,x:0,y:1000};
    pictures.questions[1].focus={page:1,x:300.5,y:1001};
  });
  const edited=await edit(await record(),[{from:'纸张平整',to:'纸面平整'}]);
  const questions=read(edited.v).questions;
  assert.equal(questions.length,2);
  assert.ok(questions.every(q=>!q.focus));
});

test('two finished namesakes remain actionable, but a read before the second arrival cannot authorize editing the first', async t=>{
  const {db,call,prepare,focus,check} = fixture(t);
  const old = await prepare('蓝');
  const initial = await call('eln_record',{id:old.id});
  assert.equal(initial.sameName,undefined);
  const next = await prepare('浅绿');
  assert.notEqual(old.id,next.id);
  assert.equal(db.record(next.id).previous,old.id);
  const {items} = await call('eln_queue');
  assert.deepEqual(items.map(key),[next,old]);
  assert.ok(items.every(row=>row.sameName && row.status==='待审'));
  assert.equal((await call('eln_digest')).pending,2);
  const before = db.load(next.id).state;
  await call('eln_record',{id:next.id});
  await assert.rejects(call('eln_edit',rename(old)),conflict);
  assert.equal(db.record(old.id).head,old.v);
  assert.deepEqual(focus(),[]);
  const reread = await call('eln_record',{id:old.id});
  assert.equal(reread.sameName,true);
  assert.match(reread.text,/蓝色卡/);
  assert.doesNotMatch(reread.text,/浅绿/);
  const edited = await call('eln_edit',rename(reread));
  assert.deepEqual(key(edited),{id:old.id,v:3});
  assert.equal(db.load(old.id).state.bundle.metadata.title,'蓝色卡复测');
  assert.deepEqual(db.load(next.id).state,before);
  assert.deepEqual(focus(),[old.id]);
  await prepare('紫','另外一份.md');
  await check(3);
  assert.deepEqual(focus(),[old.id]);
  assert.equal((await call('eln_queue')).items[0].id,old.id);
  db.remember(next.id,next.v);
  db.remember(old.id,old.v);
  assert.deepEqual(focus(),[next.id]);
});

test('shelving requires the current version and explicit confirmation, changes the next digest and never marks a draft saved', async t=>{
  const {db,call,prepare,focus,shelf,check,handle} = fixture(t);
  const old = await prepare('蓝');
  await assert.rejects(shelf(old,true),conflict);
  await prepare('玫红');
  const read = await call('eln_record',{id:old.id});
  const current = await call('eln_edit',rename(read));
  const history = db.history(old.id);
  await check(2);
  await assert.rejects(shelf(old,true),conflict);
  await assert.rejects(handle('shelf',{...key(current),hide:true}),conflict);
  assert.deepEqual(focus(),[old.id]);
  const {record} = await shelf(current,true);
  assert.ok(record.shelved && !record.saved && !record.actionable);
  assert.equal(db.claim(current.id,current.v,'create'),null);
  assert.equal((await check(1)).notify,true);
  assert.equal((await check(1)).notify,false);
  assert.equal((await call('eln_queue',{all:true})).items.find(row=>row.id===old.id).status,'仅本机');
  await assert.rejects(shelf(old,false),conflict);
  db.remember(current.id,current.v);
  assert.deepEqual(focus(),[]);
  const {record:restored} = await shelf(current,false);
  assert.ok(!restored.shelved && !restored.saved && restored.actionable);
  assert.equal((await check(2)).notify,true);
  assert.deepEqual(focus(),[]);
  assert.deepEqual(db.history(old.id),history);
  assert.equal(db.stats().saved,0);
  assert.equal(restored.delivery,null);
  assert.equal(restored.expId,null);
});

test('an in-flight or unresolved receipt stays visible in the queue and digest even for older namesakes', async t=>{
  const {db,call,prepare,shelf,check} = fixture(t);
  const old = await prepare('蓝'), newer = await prepare('金黄');
  // Simulate local journal outcomes only. No publisher or login is invoked.
  const attempt = db.claim(old.id,old.v,'create');
  assert.ok(attempt);
  await assert.rejects(shelf(old,true),conflict);
  await check(2,1);
  db.outcome(attempt,'uncertain','card-test-01');
  await assert.rejects(shelf(old,true),conflict);
  assert.equal(db.claim(old.id,old.v,'create'),null);
  const other = db.claim(newer.id,newer.v,'create');
  assert.ok(other);
  db.outcome(other,'verified','card-test-02');
  await assert.rejects(shelf(newer,true),conflict);
  await check(1,1);
  const {items:[row]} = await call('eln_queue');
  assert.deepEqual(key(row),old);
  assert.equal(row.status,'需核对回执');
});

test('switching inboxes restores only that directory’s last check, including on a return to an earlier directory', async t=>{
  const {workspace,other,db,drop,handle} = fixture(t);
  assert.equal(lastInboxCheck(db),null);
  drop('蓝');
  await handle('scan',{});
  const first = lastInboxCheck(db);
  assert.equal(first.added,1);
  assert.deepEqual(Object.keys(first).sort(),['added','at','failed','issues','pending']);
  setInboxFolder(workspace,other);
  assert.equal((await handle('list',{})).scan,null);
  drop('橙黄');
  drop('紫','第二批.md');
  writeFileSync(path.join(other,'第二批异常.bin'),'色卡');
  await handle('scan',{});
  const second = lastInboxCheck(db);
  assert.equal(second.added,2);
  assert.equal(second.failed,1);
  assert.deepEqual(second.issues,[]);
  assert.equal((await handle('list',{})).scan.issues[0].name,'第二批异常.bin');
  const reopened = createLibrarySession(workspace);
  try {
    assert.deepEqual(reopened.lastCheck(),second);
    assert.deepEqual(reopened.info().scan,second);
  } finally {await reopened.close();}
  assert.ok(db.list().every(row=>row.previous===null && !row.replaced));
  setInboxFolder(workspace,null);
  assert.deepEqual(lastInboxCheck(db),first);
  const {scan} = await handle('list',{});
  assert.equal(scan.added,first.added);
  assert.equal(scan.failed,0);
  assert.deepEqual(scan.issues,[]);
  setInboxFolder(workspace,other);
  assert.deepEqual(lastInboxCheck(db),second);
  assert.equal((await handle('list',{})).scan.added,2);
});
