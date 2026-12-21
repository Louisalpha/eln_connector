import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {test} from 'node:test';
import {eligibility} from '../src/draft-delivery.mjs';
import {publishDocxHeadless} from '../src/ineln-headless-publisher.mjs';
import {listTargets} from '../src/ineln-targets-attachments.mjs';
import {openLibrary} from '../src/library-store.mjs';
import {createLocalAiAssistant} from '../src/local-ai-assistant.mjs';
import {startGuiServer} from '../src/local-gui-server.mjs';
import {bundleToBlocks} from '../src/record-blocks.mjs';
import {expId, makeMock} from './fixtures/ineln-mock.mjs';

const title='虚构纸片折痕比对';
const lines=['沿中线折叠纸片 A。','用纸尺量取折痕。','纸片 A 的折痕长 15.60 mm。','纸片 B 的折痕长 12.00 mm。'];
const paper=['# '+title,...lines].join('\n');
const filename='独立文件名.md', bookId='413', elnBase='https://notebook.invalid';
const ai={provider:'external',enabled:true,baseUrl:'https://routing.invalid/v1',
  apiKey:'synthetic-pipeline-key',model:'paper-router',visionModel:'unused-vision'};
const listBooks='selection/get-book-list-template',listPages='experiment-list/my';
const create='experiment/new-exp',view='experiment/view-exp',save='experiment/save-experiment';
const reload='experiment/reload-module';

// The workstation talks HTTP over loopback. The actual model and publisher
// clients receive in-memory HTTP responses, never a socket or a DNS lookup.
async function fixture(t,{omitLast=false,lostReceipt=false}={}) {
  const base=realpathSync.native(tmpdir());
  const root=mkdtempSync(path.join(base,'ineln-pipeline-'));
  const inbox=path.join(root,'投递');
  const servers=new Set(),blocked=[],events=[],requests=[],hosts=[],writes=[],reports=[],journal=[];
  const mock=makeMock();
  const loopback=globalThis.fetch;
  t.after(async()=>{
    for (const app of servers) await app.close();
    assert.equal(realpathSync.native(root),root);
    assert.equal(path.dirname(root),base);
    assert.match(path.basename(root),/^ineln-pipeline-[a-z0-9]+$/i);
    rmSync(root,{recursive:true,maxRetries:4});
    assert.deepEqual(blocked,[]);
  });
  function unexpected() {blocked.push('unexpected transport or credential access');throw Error('offline fixture');}
  t.mock.method(globalThis,'fetch',unexpected);
  t.mock.method(http,'request',unexpected);
  t.mock.method(https,'request',(url,options,respond)=>{
    if (url.href!==ai.baseUrl+'/chat/completions' || options.method!=='POST') return unexpected();
    return {on(){},end(bytes) {
      events.push('model');
      requests.push(JSON.parse(bytes.toString('utf8')));
      const route={procedure:['P1','P2'],results:omitLast?['P3']:['P3','P4']};
      const json={choices:[{message:{content:JSON.stringify(route)},finish_reason:'stop'}]};
      const body=Readable.from([Buffer.from(JSON.stringify(json))]);
      respond(Object.assign(body,{statusCode:200,headers:{'content-type':'application/json'}}));
    }};
  });
  const aiFactory=config=>createLocalAiAssistant({...config,resolve:host=>{
    hosts.push(host);
    if (host!=='routing.invalid') return unexpected();
    return [{family:4,address:'203.0.113.25'}];
  }});
  function local(read) {
    const library=openLibrary(root);
    try {return read(library);} finally {library.close();}
  }
  const createdIn=[];
  async function fetchImpl(url,init) {
    const target=new URL(url);
    if(target.origin!==elnBase) return unexpected();
    const route=target.searchParams.get('r'), req=new Request(url,init);
    events.push(route);
    if(route===listBooks) return Response.json({status:1,data:{
      bookListData:[{book_id:509,book_name:'其他记录本'},{book_id:413,book_name:'纸卡记录本'}],
    }});
    if(route===listPages) return Response.json({status:1,data:{tableHtml:'<table></table>'}});
    if(route===create || (route===view && journal.length===1)) {
      // Read from a separate connection to see what has already committed
      // before creation and before the first request on the new page.
      const [{delivery,expId:page,sentVersion}]=local(lib=>lib.list());
      journal.push({route,delivery,page,sentVersion});
    }
    if(route===create) {
      createdIn.push((await req.formData()).get('book_id'));
      return Response.json({status:1,data:{id:expId}});
    }
    const reply=await mock.handle(req);
    if(route===save && lostReceipt) return new Response('synthetic lost receipt',{status:500});
    return reply;
  }
  const session={login:async()=>({authenticated:true}),headerFor:()=>'',ingest(){},assertSafeResult:value=>value};
  async function start() {
    const app=await startGuiServer({
      libraryRoot:root,workRoot:root,localAppData:null,scanOptions:{quietMs:0,minAgeMs:0},
      store:{has:unexpected,load:unexpected,save:unexpected,clear:unexpected},
      aiFactory,localReader:unexpected,sessionFactory:()=>session,
      targets:args=>listTargets({...args,elnBase,fetchImpl}),
      async publish(args) {
        writes.push(args);
        const result=await publishDocxHeadless({...args,elnBase,fetchImpl});
        reports.push(result);
        return result;
      },
    });
    servers.add(app);
    const {origin,hostname,searchParams}=new URL(app.url);
    assert.equal(hostname,'127.0.0.1');
    async function post(route,body={},status=200) {
      const response=await loopback(origin+'/api/'+route,{
        method:'POST',redirect:'error',body:JSON.stringify(body),
        headers:{origin,'x-local-token':searchParams.get('token'),'content-type':'application/json'},
      });
      const data=await response.json();
      if(route==='library/list') assert.equal(data.inbox,inbox);
      assert.doesNotMatch(JSON.stringify(route==='library/list'?{...data,inbox:undefined}:data),
        /synthetic-pipeline-key|synthetic-login|ineln-pipeline-/);
      assert.equal(response.status,status,route+' HTTP '+response.status);
      return data;
    }
    const lib=(route,body,status)=>post('library/'+route,body,status);
    async function restart() {await app.close();servers.delete(app);return start();}
    return {post,lib,restart};
  }
  const app=await start();
  assert.equal((await app.post('auth/test',{credentials:{account:'paper-demo',password:'synthetic-login'}})).connected,true);
  assert.deepEqual((await app.lib('books')).books.map(item=>item.id),['509',bookId]);
  writeFileSync(path.join(inbox,filename),paper);
  const {scan}=await app.lib('scan');
  assert.equal(scan.added,1);
  assert.deepEqual(events,[listBooks,listPages,listBooks,listPages]);
  const [id]=scan.imported;
  const state=version=>local(lib=>lib.load(id,version).state);
  const body={id,ai,manual:true,confirmed:true,shareText:true};
  const prepare=(status=200)=>app.lib('prepare',body,status);
  const plan=()=>app.lib('plan',{bookId,choices:[{id,v:2}]});
  async function deliver() {
    const {token,items}=await plan();
    assert.equal(items[0].ok,true);
    assert.equal(writes.length,0);
    await app.lib('deliver',{token,confirmed:false},409);
    assert.equal(writes.length,0);
    const {results}=await app.lib('deliver',{token,confirmed:true});
    await app.lib('deliver',{token,confirmed:true},409);
    assert.equal(results.length,1);
    return results[0];
  }
  return {...app,root,inbox,id,events,requests,hosts,createdIn,journal,session,writes,reports,mock,state,prepare,plan,deliver};
}

test('a complete paper note is routed, saved once to the chosen new page, independently read back and deduplicated',async t=>{
  const f=await fixture(t);
  const {id,events}=f;
  const before=f.state(1).bundle;
  assert.equal(eligibility(before).ok,false);
  assert.deepEqual(bundleToBlocks(before).procedureBlocks.map(b=>b.text),lines);
  const start=events.length;
  assert.deepEqual(await f.prepare(),{stage:'preview'});
  assert.deepEqual(events.slice(start),['model']);
  assert.equal(f.writes.length,0);
  assert.deepEqual(await f.deliver(),{id,status:'verified',expId});
  assert.deepEqual(f.hosts,['routing.invalid']);
  assert.equal(f.requests.length,1);
  const [request]=f.requests;
  assert.equal(request.model,ai.model);
  assert.equal(request.tools,undefined);
  assert.match(request.messages[0].content,/仅调整栏目/);
  const input=JSON.parse(request.messages.at(-1).content);
  assert.deepEqual(input.items.map(i=>[i.sourceId,i.text]),lines.map((line,i)=>['P'+(i+1),line]));
  assert.doesNotMatch(JSON.stringify(input),/独立文件名|synthetic-pipeline|ineln-pipeline/);
  const after=f.state(2).bundle;
  assert.deepEqual(eligibility(after),{ok:true,reasons:[]});
  assert.deepEqual(after.metadata,before.metadata);
  const blocks=bundleToBlocks(after);
  assert.deepEqual(blocks.procedureBlocks.map(b=>b.text),lines.slice(0,2));
  assert.deepEqual(blocks.resultsBlocks.map(b=>b.text),lines.slice(2));
  assert.deepEqual(events.slice(start,start+5),['model',listBooks,listPages,create,view]);
  assert.deepEqual(f.createdIn,[bookId]);
  assert.deepEqual(f.journal,[{route:create,delivery:'sending',page:null,sentVersion:2},
    {route:view,delivery:'sending',page:expId,sentVersion:2}]);
  assert.equal(f.writes.length,1);
  const [options]=f.writes;
  assert.equal(options.authSession,f.session);
  assert.equal(options.createNewPage,true);
  assert.equal(options.verify,true);
  assert.equal(options.expId,undefined);
  assert.deepEqual(options.extraAttachmentPaths,[]);
  assert.ok(!events.some(r=>r.startsWith('upload/')));
  assert.equal(events.filter(r=>r===save).length,1);
  const readback=events.slice(events.indexOf(save)+1);
  assert.ok(readback.includes(view));
  assert.ok(readback.filter(r=>r===reload).length>=2);
  const [report]=f.reports;
  assert.deepEqual([report.expId,report.saved,report.verified,report.receiptConfirmed,report.receiptRecovered],
    [expId,true,true,true,false]);
  assert.equal(report.readback.attachments,0);
  assert.equal(report.readback.images,0);
  const {base_data:base,module_data:modules}=f.mock.state.draft;
  assert.equal(base.title,title);
  assert.equal(String(base.book_id),bookId);
  const html=id=>modules.find(m=>Number(m.info.component_id)===id).data.html;
  for(const line of lines.slice(0,2)) assert.ok(html(2).includes(line));
  for(const line of lines.slice(2)) assert.ok(html(3).includes(line));
  assert.doesNotMatch(html(2),/15\.60|12\.00/);
  const prior=[...events];
  assert.equal((await f.lib('scan')).scan.skipped,1);
  writeFileSync(path.join(f.inbox,'内容相同的新文件名.md'),paper);
  assert.deepEqual((await f.lib('scan')).scan.imported,[]);
  await f.prepare(409);
  const next=await f.restart();
  assert.equal((await next.lib('scan')).scan.skipped,2);
  const {records}=await next.lib('list');
  assert.equal(records.length,1);
  const [record]=records;
  assert.deepEqual([record.id,record.head,record.saved,record.sentVersion,record.expId],[id,2,true,2,expId]);
  assert.deepEqual((await next.lib('history',{id})).versions.map(r=>r.v),[2,1]);
  const {backup}=await next.lib('backup');
  assert.equal(backup.records,1);
  assert.equal(backup.versions,2);
  const dest=path.join(f.root,'本机数据','备份',backup.name);
  assert.match(readFileSync(path.join(dest,'SHA256SUMS.txt'),'utf8'),/记录库\.sqlite/);
  const copy=openLibrary(dest);
  try {
    const current=copy.record(id);
    assert.deepEqual([current.delivery,current.sentVersion,current.expId],['verified',2,expId]);
    assert.match(copy.load(id).state.bundle.resultsHtml,/15\.60 mm/);
    assert.equal(copy.load(id,1).state.bundle.resultsHtml,before.resultsHtml);
  } finally {copy.close();}
  assert.deepEqual(events,prior);
});

test('a missing source ID in the real model response preserves the omitted text and prevents all writes',async t=>{
  const f=await fixture(t,{omitLast:true});
  const start=f.events.length;
  assert.deepEqual(await f.prepare(),{stage:'preview'});
  const {items,token}=await f.plan();
  assert.equal(items[0].ok,false);
  assert.match(items[0].reasons.join(),/尚未完成/);
  await f.lib('deliver',{token,confirmed:true},409);
  assert.deepEqual(f.events.slice(start),['model']);
  assert.equal(f.writes.length,0);
  assert.equal(f.mock.state.draft,null);
  assert.equal(f.state(2).incomplete,true);
  assert.match(f.state(2).bundle.procedureHtml,/12\.00 mm/);
});

test('a committed draft without a receipt remains uncertain after readback, restart and a second scan',async t=>{
  const f=await fixture(t,{lostReceipt:true});
  await f.prepare();
  assert.deepEqual(await f.deliver(),{id:f.id,status:'uncertain',expId});
  const [report]=f.reports;
  assert.deepEqual([report.verified,report.saved,report.receiptConfirmed],[true,null,false]);
  assert.equal(f.mock.state.draft.base_data.title,title);
  const next=await f.restart();
  assert.deepEqual((await next.lib('scan')).scan.imported,[]);
  const [record]=(await next.lib('list')).records;
  assert.deepEqual([record.expId,record.saved,record.uncertain],[expId,false,true]);
  await next.lib('prepare',{id:f.id,confirmed:true,shareText:true,manual:true,ai},409);
  assert.deepEqual(f.createdIn,[bookId]);
  assert.equal(f.events.filter(r=>r===save).length,1);
  assert.equal(f.requests.length,1);
});

test('a positive receipt cannot override a changed column heading in the independent page readback',async t=>{
  const f=await fixture(t);
  f.mock.state.tamper='material header';
  await f.prepare();
  const result=await f.deliver();
  assert.equal(f.mock.state.draft.base_data.title,title);
  assert.ok(f.events.lastIndexOf(view)>f.events.indexOf(save));
  assert.deepEqual(result,{id:f.id,status:'uncertain',expId});
  const [record]=(await f.lib('list')).records;
  assert.equal(record.saved,false);
  assert.equal(record.uncertain,true);
  assert.equal((await f.lib('scan')).scan.skipped,1);
  await f.prepare(409);
  assert.deepEqual(f.createdIn,[bookId]);
  assert.equal(f.events.filter(r=>r===save).length,1);
});
