import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {importGroup} from '../src/inbox.mjs';
import {LibraryError,openLibrary} from '../src/library-store.mjs';
import {createReviewTools} from '../src/workbuddy-records.mjs';

const conflict=e=>e instanceof LibraryError&&e.status===409;
const unavailable=e=>e instanceof LibraryError&&[404,409].includes(e.status);
const rename=({id,v,context,turn,readToken},title='蓝卡复测')=>({
  id,v,...(context?{context,turn}:{}),...(readToken?{readToken}:{}),
  message:'把标题改为'+title,patches:[{op:'update_metadata',title}],
});
const privateValue=(result,secret)=>assert.ok(!JSON.stringify(result).includes(secret));

// Only the separate local user connection below can move or restore a file.
// The MCP tool set receives no privileged functions or real window handle.
function fixture(t) {
  const root=realpathSync.native(tmpdir()),workspace=mkdtempSync(path.join(root,'ineln-trash-chat-'));
  const connections=[],opened=[],changes=[];
  let live=null,duringOpen,db;
  t.after(()=>{
    for(const tools of connections)tools.close();
    db?.close();
    assert.equal(realpathSync.native(workspace),workspace);
    assert.equal(path.dirname(workspace),root);
    assert.match(path.basename(workspace),/^ineln-trash-chat-[a-z0-9]+$/i);
    rmSync(workspace,{recursive:true,maxRetries:4});
  });
  db=openLibrary(workspace);
  function add(name,title,body='平铺纸卡。'){
    const data=Buffer.from('# '+title+'\n## 实验操作\n'+body+'\n## 结果与讨论\n颜色均匀。');
    return importGroup(db,[{name,data}],{origin:'manual'}).entry.id;
  }
  function connect(){
    const tools=createReviewTools({workspace,liveScope:()=>live,
      resolveContext:context=>live?.context===context?live:null,
      onChanged:(id,v)=>changes.push({id,v}),
      async openPage(entry){
        opened.push(entry);
        await duringOpen?.();
        return {data:{view:'app',context:randomUUID()},meta:{ticket:'paper'}};
      },
    });
    connections.push(tools);
    const call=async(name,args={})=>(await tools.call(name,args)).data;
    return {tools,call,read:(id,extra={})=>call('eln_record',{id,...extra}),
      edit:request=>call('eln_edit',request),lookup:query=>call('eln_queue',{all:true,query})};
  }
  function trash(id){
    const {head,life}=db.record(id);
    const {stamp}=db.trashPreview(id,head,life);
    const moved=db.trash(id,head,stamp);
    return ()=>{
      db.untrash(id,head,moved.life);
      const current=db.record(id);
      assert.equal(current.head,head);
      assert.ok(current.life&&current.life!==life&&current.life!==moved.life);
      return current.life;
    };
  }
  const blue=add('甲.md','蓝色纸卡'),green=add('乙.md','绿色纸卡');
  return {db,blue,green,connect,add,trash,opened,changes,show:value=>{live=value;},
    intercept:fn=>{duringOpen=fn;},...connect()};
}

test('trash is excluded from all MCP projections and explicit IDs never fall back to another draft',async t=>{
  const {db,blue,green,tools,call,lookup,read,trash,opened,changes}=fixture(t);
  assert.deepEqual(tools.tools.map(tool=>tool.name),['eln_queue','eln_record','eln_edit','eln_review']);
  for(const name of ['eln_trash','eln_delete','eln_restore'])
    await assert.rejects(call(name,{query:'甲.md'}),LibraryError);
  await assert.rejects(call('eln_edit',{query:'甲.md',message:'删除这个记录'}),LibraryError);
  assert.equal(db.record(blue).head,1);
  const restore=trash(blue);
  for(const all of [false,true]){
    const data=await call('eln_queue',{all});
    assert.deepEqual(data.items.map(item=>item.id),[green]);
    privateValue(data,blue);
    privateValue(data,'蓝色纸卡');
  }
  assert.equal((await lookup('甲.md')).total,0);
  await assert.rejects(read(blue),unavailable);
  await assert.rejects(call('eln_review',{id:blue}),unavailable);
  assert.deepEqual(opened,[]);
  assert.equal((await call('eln_review')).record.id,green);
  const life=restore();
  const result=await lookup('甲.md');
  assert.deepEqual(result.items.map(item=>item.id),[blue]);
  privateValue(result,life);
  const page=await tools.call('eln_review',{id:blue});
  assert.equal(page.data.record.id,blue);
  assert.equal(opened.at(-1).life,life);
  assert.deepEqual(page.meta,{ticket:'paper'});
  privateValue(page,life);
  assert.deepEqual(changes,[]);
});

test('restoring the same ID and v rejects stale edits even after the connection reads it again',async t=>{
  const {db,blue,trash,read,edit,changes,connect}=fixture(t);
  const original=await read(blue),old=rename(original);
  assert.equal(Object.hasOwn(original,'readToken'),false);
  await assert.rejects(edit({...old,readToken:randomUUID()}),conflict);
  const restore=trash(blue);
  await assert.rejects(edit(old),unavailable);
  const life=restore();
  await assert.rejects(edit(old),conflict);
  const fresh=await read(blue);
  assert.equal(fresh.id,old.id);
  assert.equal(fresh.v,old.v);
  assert.match(fresh.readToken,/^[a-f0-9-]{36}$/);
  privateValue(fresh,life);
  await assert.rejects(edit(old),conflict);
  const peer=connect(),other=await peer.read(blue);
  assert.notEqual(fresh.readToken,other.readToken);
  await assert.rejects(peer.edit(rename(fresh)),conflict);
  await assert.rejects(edit(rename(other)),conflict);
  await assert.rejects(edit({...rename(fresh),reply:fresh.readToken}),LibraryError);
  const next=await read(blue);
  assert.notEqual(next.readToken,fresh.readToken);
  await assert.rejects(edit(rename(fresh)),conflict);
  assert.deepEqual(changes,[]);
  assert.equal((await edit(rename(next))).v,2);
  assert.deepEqual(changes,[{id:blue,v:2}]);
  assert.equal(db.load(blue).state.bundle.metadata.title,'蓝卡复测');
  privateValue(db.load(blue).state,next.readToken);
  privateValue(db.load(blue).state,life);
  await assert.rejects(peer.edit(rename(other)),conflict);
});

test('a queued selection or exact name lookup cannot silently cross a restore',async t=>{
  const {db,blue,green,trash,lookup,read,edit,call,opened,show,changes}=fixture(t);
  show({id:green,v:1,context:randomUUID(),turn:3});
  await call('eln_queue');
  const life=trash(blue)();
  db.remember(blue,1);
  await assert.rejects(call('eln_review',{id:blue}),conflict);
  assert.deepEqual(opened,[]);
  assert.equal((await call('eln_review')).record.id,blue);
  assert.equal(opened.at(-1).life,life);
  await assert.rejects(call('eln_review',{id:blue}),conflict);
  await lookup('甲.md');
  trash(blue)();
  await assert.rejects(read(blue),conflict);
  await lookup('蓝色纸卡');
  const old=rename(await read(blue));
  trash(blue)();
  await assert.rejects(edit(old),conflict);
  assert.deepEqual(changes,[]);
  await lookup('甲.md');
  const current=await read(blue);
  assert.notEqual(current.readToken,old.readToken);
  assert.equal((await edit(rename(current))).changed,true);
});

test('a stale context cannot read a restored page and an old turn cannot borrow its replacement grant',async t=>{
  const {blue,call,edit,show,trash,changes}=fixture(t);
  const context=randomUUID(),pane={context,turn:5,id:blue,v:1};
  const read=()=>call('eln_record',{context});
  show(pane);
  const first=await read();
  const life=trash(blue)();
  await assert.rejects(edit(rename(first)),conflict);
  await assert.rejects(read(),conflict);
  show({...pane,life});
  const restored=await read();
  privateValue(restored,life);
  assert.equal(restored.turn,first.turn);
  await assert.rejects(edit(rename(first)),conflict);
  const nextLife=trash(blue)();
  await assert.rejects(edit(rename(restored)),conflict);
  show({...pane,life:nextLife});
  const current=await read();
  assert.notEqual(current.readToken,restored.readToken);
  await assert.rejects(edit(rename(restored)),conflict);
  assert.deepEqual(changes,[]);
  assert.equal((await edit(rename(current))).v,2);
});

test('a restored host panel also invalidates a by-name edit to a different draft',async t=>{
  const {blue,green,read,lookup,edit,show,trash,changes}=fixture(t);
  const pane={context:randomUUID(),turn:8,id:green,v:1};
  show(pane);
  await lookup('甲.md');
  const request=rename(await read(blue));
  const life=trash(green)();
  await assert.rejects(edit(request),conflict);
  show({...pane,life});
  await assert.rejects(edit(request),conflict);
  assert.deepEqual(changes,[]);
  await lookup('甲.md');
  assert.equal((await edit(rename(await read(blue)))).changed,true);
});

test('offset pages keep one read token and cannot merge text read across a restore',async t=>{
  const {add,read,trash,edit}=fixture(t);
  const id=add('长页.md','纸卡长页','平铺纸片。'.repeat(3700));
  const first=await read(id);
  assert.ok(first.next>0);
  trash(id)();
  await assert.rejects(read(id,{offset:first.next}),conflict);
  const start=await read(id);
  const last=await read(id,{offset:start.next});
  assert.ok(start.readToken);
  assert.equal(last.readToken,start.readToken);
  assert.equal(last.next,null);
  assert.equal((await edit(rename(last))).v,2);
});

test('restoration while the host prepares navigation cannot release a stale link or metadata',async t=>{
  const {blue,trash,intercept,tools,opened,changes}=fixture(t);
  intercept(()=>trash(blue)());
  await assert.rejects(tools.call('eln_review',{id:blue}),conflict);
  assert.equal(opened.length,1);
  assert.deepEqual(changes,[]);
});
