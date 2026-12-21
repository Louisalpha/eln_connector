import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync,mkdtempSync,readdirSync,realpathSync,rmSync} from 'node:fs';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {openLibrary} from '../src/library-store.mjs';
import {startGuiServer} from '../src/local-gui-server.mjs';
import {panelLifetime} from '../src/workbuddy-session.mjs';

const grace=1000,unopened=10000;
const source=name=>JSON.stringify(new URL('../src/'+name+'.mjs',import.meta.url).href);

// Exercise the real stdio transport and the detached panel from an isolated
// home. Observe only completed handoffs from this test's connector.
const bootstrap=`
  import {subscribe} from 'node:diagnostics_channel';
  import {openLibrary} from ${source('library-store')};
  import {importGroup} from ${source('inbox')};
  import {runWorkBuddyServer} from ${source('workbuddy-mcp')};
  import {inspectReviewSession} from ${source('workbuddy-session')};
  const workspace=process.cwd();
  if(process.argv[1]==='seed'){
    const db=openLibrary(workspace);
    try {
      for(const name of ['蓝卡','绿卡']){
        const data=Buffer.from('# '+name+'\\n## 实验操作\\n平铺'+name+'。\\n## 结果与讨论\\n共 3 张。');
        importGroup(db,[{name:name+'.md',data}],{origin:'manual'});
      }
    } finally {db.close();}
  }
  subscribe('ineln.review.started',event=>{
    if(Object.keys(event).join(',')!=='pid'||!Number.isSafeInteger(event.pid)||event.pid<=0)
      throw Error('Expected a PID-only review notification');
    process.stderr.write('panel '+event.pid+'\\n');
  });
  if(process.argv[1]==='hold'){
    const lease=await inspectReviewSession(workspace,process.argv[2],true);
    process.stdout.write(JSON.stringify(lease.live)+'\\n');
    for await(const _ of process.stdin)break;
    lease.release(false);
  }else await runWorkBuddyServer({workspace,panelTiming:{grace:${grace},unopened:${unopened}}});
`;

async function bounded(task,what,ms=5000) {
  let timer;
  const limit=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Timed out waiting for '+what)),ms);});
  try{return await Promise.race([task,limit]);}finally{clearTimeout(timer);}
}
async function until(check,what,ms=5000) {
  const deadline=performance.now()+ms;
  while(!await check()){
    if(performance.now()>=deadline)assert.fail('Timed out waiting for '+what);
    await delay(25);
  }
}
function exited(pid) {
  try{process.kill(pid,0);return false;} // Signal zero tests existence only.
  catch(error){if(error.code==='ESRCH')return true;throw error;}
}

function fixture(t,embedded) {
  const base=realpathSync.native(tmpdir()),root=mkdtempSync(path.join(base,'ineln-session-'));
  const workspace=path.join(root,'工作区'),temp=path.join(root,'tmp'),home=path.join(root,'home');
  for(const dir of [workspace,temp,home])mkdirSync(dir);
  const env={HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,TMP:temp,TEMP:temp,TMPDIR:temp,
    PATH:path.dirname(process.execPath),SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR};
  const clients=[],panels=new Set(),streams=new Set();
  const keys=()=>readdirSync(temp).filter(name=>name.startsWith('ineln-view-'));
  const stopped=()=>[...panels].every(exited)&&!keys().length;
  t.after(async()=>{
    for(const stream of streams)stream.destroy();
    for(const client of clients)await client.stop(true);
    await until(stopped,'test-owned review process to exit',unopened+4000);
    assert.equal(realpathSync.native(root),root);
    assert.equal(path.dirname(root),base);
    assert.match(path.basename(root),/^ineln-session-[a-z0-9]+$/i);
    rmSync(root,{recursive:true,maxRetries:5});
  });
  async function connect(holdContext) {
    const mode=holdContext?['hold',holdContext]:[clients.length?'resume':'seed'];
    const child=spawn(process.execPath,['--disable-warning=ExperimentalWarning','--input-type=module',
      '--eval',bootstrap,...mode],{cwd:workspace,env,windowsHide:true,shell:false});
    const closed=once(child,'close');
    createInterface({input:child.stderr}).on('line',line=>{
      if(/^panel [1-9]\d*$/.test(line))panels.add(Number(line.slice(6)));
    });
    const lines=createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
    let serial=0;
    async function rpc(method,params){
      const id=++serial;
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',method,params,id})+'\n');
      const {value,done}=await bounded(lines.next(),method,25000);
      assert.equal(done,false,'stdio ended during '+method);
      const reply=JSON.parse(value);
      assert.equal(reply.id,id);
      assert.equal(reply.error,undefined);
      return reply.result;
    }
    const invoke=(name,args)=>rpc('tools/call',{name,arguments:args});
    async function call(name,args){
      const result=await invoke(name,args);
      assert.equal(result.isError,false,result.isError?result.content[0].text:name);
      return result.structuredContent;
    }
    async function reject(name,args,why){
      const result=await invoke(name,args);
      assert.equal(result.isError,true,name+' unexpectedly succeeded');
      assert.match(result.content[0].text,why);
    }
    async function stop(force=false){
      if(child.exitCode===null&&child.signalCode===null){
        if(force)child.kill('SIGKILL');
        else child.stdin.end();
      }
      const [code]=await bounded(closed,'test stdio process to exit');
      if(!force)assert.equal(code,0);
    }
    const client={call,reject,invoke,stop,rpc};
    clients.push(client);
    if(holdContext){
      const {value,done}=await bounded(lines.next(),'review edit lease');
      assert.equal(done,false);
      return {stop,live:JSON.parse(value)};
    }
    const capabilities=embedded?{extensions:{'io.modelcontextprotocol/ui':{mimeTypes:['text/html;profile=mcp-app']}}}:{};
    await rpc('initialize',{protocolVersion:'2025-06-18',clientInfo:{name:'paper',version:'1'},capabilities});
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    return client;
  }
  return {connect,streams,panels,keys,stopped,workspace};
}

// Node fetch rewrites Sec-Fetch-Mode. Use a direct HTTP request to reproduce
// the browser navigation and to close the event socket deterministically.
async function openPanel({streams},url,id,embedded,life) {
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/\?open=[a-f0-9]{64}$/.test(url),'invalid loopback navigation');
  const {origin,search}=new URL(url);
  const send=(route,headers,body)=>new Promise((resolve,reject)=>{
    const req=request(origin+route,{agent:false,method:body!=null?'POST':'GET',headers},resolve);
    req.once('error',reject);
    req.setTimeout(5000,()=>req.destroy(Error('Test panel did not respond')));
    req.end(body&&JSON.stringify(body));
  });
  async function receive(route,headers,body){
    const response=await send(route,headers,body);
    let data='';
    response.setEncoding('utf8');
    for await(const part of response)data+=part;
    return {status:response.statusCode,data};
  }
  async function read(route,headers,body,status=200){
    const reply=await receive(route,headers,body);
    assert.equal(reply.status,status,route.startsWith('/?')?'review entry':route);
    return reply.data;
  }
  const navigation={'sec-fetch-mode':'navigate','sec-fetch-dest':embedded?'iframe':'document'};
  await read('/'+search,{...navigation,'sec-fetch-dest':embedded?'document':'iframe'},null,403);
  const html=await read('/'+search,navigation);
  await read('/'+search,navigation,null,403);
  const token=/<meta name="local-token" content="([a-f0-9]{64})">/.exec(html)?.[1];
  const owner=/<meta name="workbuddy-window" content="([a-f0-9-]{36})">/.exec(html)?.[1];
  const proof=/<meta name="workbuddy-resume" content="([a-f0-9]{64})">/.exec(html)?.[1];
  assert.ok(token&&owner&&!search.includes(token));
  assert.equal(Boolean(proof),!embedded);
  const binding=life?' data-life="'+life+'"':'';
  assert.ok(html.includes('<meta name="workbuddy-entry" content="'+id+'"'+binding+'>'));
  const connect=({token,owner})=>bindWindow({streams,origin,read,send},token,owner);
  const refresh={token,proof,owner,origin,navigation,read,connect,
    resume:headers=>receive('/api/library/resume',headers,'')};
  return {...await connect({token,owner}),refresh};
}

async function bindWindow({streams,origin,read,send},token,owner){
  const headers={origin,'x-local-token':token,'x-workbench-window':owner};
  const workbench=async extra=>JSON.parse(await read('/api/workbench',{...headers,...extra}));
  await workbench({'x-open-window':'1'});
  async function select(id,life,status=200){
    const data=JSON.parse(await read('/api/library/open',{...headers,'content-type':'application/json'},{id,life},status));
    if(status!==200)return;
    assert.equal(data.library.active.id,id);
    return data.library.active;
  }
  async function watch(){
    const stream=await send('/api/library/events',headers);
    streams.add(stream);
    stream.once('close',()=>streams.delete(stream));
    stream.setTimeout(0);
    assert.equal(stream.statusCode,200);
    const lines=createInterface({input:stream})[Symbol.asyncIterator]();
    const next=async()=>{
      const {value,done}=await bounded(lines.next(),'review notification');
      assert.equal(done,false,'review stream unexpectedly ended');
      return value;
    };
    assert.equal(await next(),'');
    return {
      async change(){let line;do{line=await next();}while(!line);return JSON.parse(line);},
      async close(){
        const closed=once(stream,'close');
        stream.destroy();
        await bounded(closed,'event stream to close');
      }
    };
  }
  const visibility=(value,extra={},status=204)=>read('/api/library/events',
    {...headers,'x-review-visibility':value,...extra},'',status);
  return {workbench,select,watch,visibility};
}

const edit=({context,id,v,turn,readToken},title='蓝卡复测')=>({context,id,v,turn,readToken,message:'把标题改为'+title,
  patches:[{op:'update_metadata',title}]});

for(const force of [false,true])test((force?'embedded review survives forced MCP termination':'sidebar review survives stdio EOF')+
  ' and a new MCP must read before editing',async t=>{
  const embedded=force;
  const f=fixture(t,embedded),first=await f.connect();
  const {items}=await first.call('eln_queue',{all:true});
  const a=items.find(row=>row.title==='蓝卡'),b=items.find(row=>row.title==='绿卡');
  assert.ok(a&&b);
  const launch=await first.invoke('eln_review',{id:a.id,sidebar:!embedded});
  assert.equal(launch.isError,false);
  const {context,view,url}=launch.structuredContent;
  assert.equal(view,embedded?'app':'sidebar');
  const grant=launch._meta?.['ineln/review'];
  if(embedded){
    assert.equal(grant.context,context);
    assert.equal(grant.id,a.id);
    assert.ok(!JSON.stringify(launch.content).includes(grant.ticket));
    assert.ok(url===undefined,'embedded navigation belongs only in private metadata');
  }
  const page=await openPanel(f,embedded?grant.origin+'/?open='+grant.ticket:url,a.id,embedded);
  await page.select(a.id);
  await first.reject('eln_record',{context},/无法确认/);
  const events=await page.watch();
  const original=await first.call('eln_record',{context});
  assert.equal(original.id,a.id);
  assert.equal(original.context,context);
  await first.stop(force);
  assert.equal(f.panels.size,1);
  assert.equal(f.keys().length,1);
  const second=await f.connect();
  await delay(grace+50);
  assert.equal((await page.workbench()).library.active.id,a.id);
  await second.reject('eln_edit',edit(original),/重新读取/);
  const joined=await second.call('eln_record',{context});
  assert.deepEqual(joined,original);
  await page.select(b.id);
  await page.select(a.id);
  await second.reject('eln_edit',edit(joined),/无法确认/);
  const current=await second.call('eln_record',{context});
  assert.ok(current.turn>joined.turn);
  assert.equal(current.v,a.v);
  const saved=await second.call('eln_edit',edit(current));
  assert.equal(saved.changed,true);
  assert.equal(saved.v,a.v+1);
  assert.deepEqual(await events.change(),{});
  assert.equal((await page.select(a.id)).head,saved.v);
  if(force){
    // Stop our own peer before it can send the release line. A leaked lease
    // would block all subsequent page selections until the socket times out.
    const writer=await f.connect(context);
    assert.equal(writer.live.id,a.id);
    await second.reject('eln_record',{context},/无法核对原审阅页/);
    await writer.stop(true);
    assert.equal((await page.select(a.id)).head,saved.v);
  }
  const latest=await second.call('eln_record',{context});
  assert.equal(latest.v,saved.v);
  const observer=await f.connect();
  assert.equal((await observer.call('eln_record',{context})).id,a.id);
  await events.close();
  await until(async()=> (await observer.invoke('eln_record',{context})).isError,'inactive cursor');
  await second.reject('eln_edit',edit(latest,'禁止失联改稿'),/无法确认/);
  const resumed=await page.watch();
  const lastRead=await second.call('eln_record',{context});
  assert.equal(lastRead.v,saved.v);
  await resumed.close();
  await until(f.stopped,'review listener, process and cursor key to be released');
  await second.reject('eln_edit',edit(lastRead,'禁止沿用已关闭的面板'),/无法核对原审阅页/);
  await second.reject('eln_record',{context},/无法核对原审阅页/);
  const named=await second.call('eln_queue',{query:'绿卡',all:true});
  assert.deepEqual(named.items.map(row=>row.id),[b.id]);
  const located=await second.call('eln_record',{id:b.id});
  assert.equal(located.id,b.id);
  assert.equal(located.context,undefined);
  assert.equal(located.v,b.v);
  await second.reject('eln_edit',edit(located,'禁止把查找当授权'),/无法核对原审阅页/);
  const after=await second.call('eln_queue',{all:true});
  assert.deepEqual(after.items.map(row=>row.title).sort(),['绿卡','蓝卡复测'].sort());
  assert.equal(f.panels.size,1);
  assert.ok(f.stopped());
  await observer.stop();
  await second.stop();
});

test('unused sidebar and App links expire on removal or restoration before navigation',async t=>{
  const {workspace}=fixture(t,false),db=openLibrary(workspace);
  const forbidden=()=>assert.fail('Only local navigation is permitted');
  let app;
  try{
    const name='纸卡导航原稿';
    const {id,head:v}=db.save({stage:'preview',state:{name},reason:'纸卡'}).entry;
    app=await startGuiServer({workbuddy:true,workRoot:workspace,libraryRoot:workspace,localAppData:null,
      store:{has:()=>false},aiFactory:forbidden,publish:forbidden,sessionFactory:forbidden,targets:forbidden});
    for(const embedded of [false,true]){
      const {life}=db.record(id);
      const mint=()=>app.issueEntry({id,life,context:randomUUID(),embedded});
      const whileRemoved=mint(),afterRestore=mint();
      const check=async(url,status)=>{
        assert.ok(url.startsWith(app.origin+'/?open=')&&new URL(url).hostname==='127.0.0.1');
        const headers={'sec-fetch-mode':'navigate','sec-fetch-dest':embedded?'iframe':'document'};
        const response=await new Promise((resolve,reject)=>{
          request(url,{headers,agent:false,signal:AbortSignal.timeout(5000)},resolve).once('error',reject).end();
        });
        const chunks=[];
        for await(const chunk of response)chunks.push(chunk);
        const body=Buffer.concat(chunks).toString('utf8');
        assert.equal(response.statusCode,status);
        assert.ok(![id,life,name,'local-token','workbuddy-window','workbuddy-resume','workbuddy-entry']
          .filter(Boolean).some(value=>body.includes(value)));
        assert.deepEqual(Object.keys(JSON.parse(body)),['error']);
      };
      const moved=db.trash(id,v,db.trashPreview(id,v,life).stamp);
      await check(whileRemoved,409);
      db.untrash(id,v,moved.life);
      await check(whileRemoved,403);
      await check(afterRestore,409);
      await check(afterRestore,403);
    }
  }finally{await app?.close();db.close();}
});

test('a detached sidebar keeps a restored record private and refuses an earlier life at the same version',async t=>{
  const f=fixture(t,false),first=await f.connect();
  const db=openLibrary(f.workspace);
  try{
    const {id,head:v}=db.list().find(row=>row.title==='蓝卡');
    function cycle(){
      const {stamp}=db.trashPreview(id,v,db.record(id).life);
      return db.untrash(id,v,db.trash(id,v,stamp).life).life;
    }
    const before=cycle();
    const review=await first.call('eln_review',{id,sidebar:true});
    assert.ok(before&&!JSON.stringify(review).includes(before));
    const {context}=review;
    const page=await openPanel(f,review.url,id,false,before);
    await page.select(id,undefined,409);
    assert.equal((await page.select(id,before)).life,before);
    const events=await page.watch();
    const read=await first.call('eln_record',{context});
    assert.ok(read.readToken&&!JSON.stringify(read).includes(before));
    assert.deepEqual([read.id,read.v],[id,v]);
    await first.stop();
    const second=await f.connect();
    await second.reject('eln_edit',edit(read),/重新读取/);
    const joined=await second.call('eln_record',{context});
    assert.ok(joined.readToken&&joined.readToken!==read.readToken);
    const after=cycle();
    assert.notEqual(after,before);
    await second.reject('eln_edit',edit(joined),/核对|读取|确认|恢复/);
    await second.reject('eln_record',{context},/核对|读取|确认|恢复/);
    await page.select(id,before,409);
    assert.equal(db.record(id).head,v);
    assert.equal((await page.select(id,after)).life,after);
    const current=await second.call('eln_record',{context});
    assert.ok(current.readToken&&current.readToken!==joined.readToken);
    assert.ok(!JSON.stringify(current).includes(after));
    await second.reject('eln_edit',{...edit(current),readToken:joined.readToken},/重新读取/);
    const fresh=await second.call('eln_record',{context});
    const result=await second.call('eln_edit',edit(fresh));
    assert.deepEqual([result.id,result.v,result.changed],[id,v+1,true]);
    assert.equal(db.load(id).state.bundle.metadata.title,'蓝卡复测');
    await events.close();
    await second.stop();
    await until(f.stopped,'restored sidebar to be released');
  }finally{db.close();}
});

test('a sidebar refresh rotates its one-use proof and requires a new conversation read',async t=>{
  const f=fixture(t,false),client=await f.connect(),observer=await f.connect();
  const {items:[a,b]}=await client.call('eln_queue',{all:true});
  const {context,url}=await client.call('eln_review',{id:a.id,sidebar:true});
  const page=await openPanel(f,url,a.id,false);
  const {token,owner,proof,origin,navigation,read,connect,resume}=page.refresh;
  const {search}=new URL(url);
  const ticket=search.slice('?open='.length);
  assert.ok(new Set([token,proof,ticket]).size===3,'navigation and recovery must be separate grants');
  const valid={origin,'sec-fetch-site':'same-origin','x-resume-proof':proof};
  const status=async(headers,expected)=>assert.equal((await resume(headers)).status,expected);
  await page.select(a.id);
  await status(valid,409);
  const stream=await page.watch();
  // Follow the latest visible draft, even if it differs from the original link.
  await page.select(b.id);
  const selected=await client.call('eln_record',{context});
  const saved=await client.call('eln_edit',edit(selected,'刷新前的本机稿'));
  await stream.change();
  await page.select(b.id);
  const previous=await client.call('eln_record',{context});
  assert.equal(previous.id,b.id);
  assert.equal(previous.v,saved.v);
  const shell=await read('/',navigation);
  assert.ok(shell.includes('src="/review-restore.js"')&&shell.includes('<body class="restoring">'));
  assert.ok(!/<meta name="(?:local-token|workbuddy-[^"]+)"|src="\/app\.js"|[a-f0-9]{64}/.test(shell));
  for(const hidden of [ticket,proof,token,owner,context,a.id,b.id,a.title,b.title,'刷新前的本机稿']){
    assert.ok(!shell.includes(hidden),'public restore shell contains private state');
  }
  await read('/'+search,navigation,null,403);
  await read('/',{...navigation,'sec-fetch-dest':'iframe'},null,403);
  await status(valid,409);
  assert.equal((await page.workbench()).library.active.id,b.id);
  await stream.close();
  // Observe disconnect separately so the original conversation keeps its read grant.
  await until(async()=> (await observer.invoke('eln_record',{context})).isError,'sidebar disconnect');
  for(const key of Object.keys(valid)){
    const missing={...valid};
    delete missing[key];
    await status(missing,403);
  }
  await status({...valid,origin:'https://invalid.example'},403);
  await status({...valid,'sec-fetch-site':'same-site'},403);
  await status({...valid,'sec-fetch-site':'cross-site'},403);
  await status({...valid,'x-resume-proof':ticket},403);
  await status({...valid,'x-resume-proof':token},403);
  // Two racing reloads must never receive two grants.
  const attempts=await Promise.all([resume(valid),resume(valid)]);
  assert.deepEqual(attempts.map(reply=>reply.status).sort(),[200,403]);
  let next;
  try{next=JSON.parse(attempts.find(reply=>reply.status===200).data);}
  catch{assert.fail('invalid resume response');}
  assert.deepEqual(Object.keys(next).sort(),['history','id','owner','proof','token']);
  assert.equal(next.id,b.id);
  assert.equal(next.history,0);
  assert.ok(/^[a-f0-9-]{36}$/.test(next.owner)&&next.owner!==owner);
  assert.ok([next.token,next.proof].every(value=>/^[a-f0-9]{64}$/.test(value)));
  assert.ok(new Set([ticket,token,proof,next.token,next.proof]).size===5,'reused a previous grant');
  await status(valid,403);
  await read('/api/workbench',{origin,'x-local-token':token,'x-workbench-window':next.owner},null,403);
  await read('/api/workbench',{origin,'x-local-token':next.token,'x-workbench-window':owner},null,412);
  await read('/api/library/open',{origin,'x-local-token':token,'x-workbench-window':owner},{id:a.id},403);
  const restored=await connect(next);
  const watching=await restored.watch();
  await status({...valid,'x-resume-proof':next.proof},409);
  // Test the restore turn itself before selecting the record a second time.
  await client.reject('eln_edit',edit(previous,'过期的修改'),/无法确认|重新读取/);
  const current=await client.call('eln_record',{context});
  assert.ok(current.turn>previous.turn);
  assert.equal(current.id,b.id);
  assert.equal(current.v,saved.v);
  assert.equal(current.text,previous.text);
  assert.equal((await restored.select(next.id)).head,saved.v);
  const fresh=await client.call('eln_record',{context});
  const changed=await client.call('eln_edit',edit(fresh,'刷新后的本机稿'));
  assert.equal(changed.v,saved.v+1);
  await watching.change();
  await read('/'+search,navigation,null,403);
  await watching.close();
  await until(f.stopped,'refreshed panel to exit');
  await Promise.all([client.stop(),observer.stop()]);
});

test('concurrent panels keep independent cursors, edit grants and lifetimes',async t=>{
  const f=fixture(t,false),left=await f.connect(),right=await f.connect();
  async function open(client,title){
    const {items}=await client.call('eln_queue',{query:title,all:true});
    assert.equal(items.length,1);
    const {id}=items[0];
    const {context,url}=await client.call('eln_review',{id,sidebar:true});
    const page=await openPanel(f,url,id,false);
    await page.select(id);
    const events=await page.watch();
    const read=()=>client.call('eln_record',{context});
    const initial=await read();
    assert.equal(initial.id,id);
    return {id,context,events,read,initial,page};
  }
  const [a,b]=await Promise.all([open(left,'蓝卡'),open(right,'绿卡')]);
  assert.notEqual(a.context,b.context);
  assert.notEqual(a.id,b.id);
  assert.equal(f.panels.size,2);
  assert.equal(f.keys().length,2);
  await Promise.all([
    left.reject('eln_record',{context:b.context},/审阅页已变化/),
    right.reject('eln_edit',edit(a.initial,'跨页误改'),/审阅页已变化/),
  ]);
  // A context mismatch also cancels the previous in-panel grant.
  await Promise.all([left.reject('eln_edit',edit(a.initial),/重新读取/),
    right.reject('eln_edit',edit(b.initial,'绿卡复测'),/重新读取/)]);
  const [blue,green]=await Promise.all([a.read(),b.read()]);
  const [blueSave,greenSave]=await Promise.all([
    left.call('eln_edit',edit(blue,'蓝卡复测')),
    right.call('eln_edit',edit(green,'绿卡复测')),
  ]);
  assert.deepEqual([blueSave.id,greenSave.id],[a.id,b.id]);
  assert.deepEqual([blueSave.v,greenSave.v],[blue.v+1,green.v+1]);
  await Promise.all([a.events.change(),b.events.change()]);
  const {items}=await left.call('eln_queue',{all:true});
  assert.deepEqual(Object.fromEntries(items.map(row=>[row.id,row.title])),{[a.id]:'蓝卡复测',[b.id]:'绿卡复测'});
  await a.events.close();
  await until(()=>f.keys().length===1&&[...f.panels].filter(exited).length===1,'only the closed panel to exit');
  await left.reject('eln_record',{context:a.context},/无法核对原审阅页/);
  assert.equal((await b.page.workbench()).library.active.id,b.id);
  await b.page.select(b.id);
  assert.equal((await b.read()).v,greenSave.v);
  await b.events.close();
  await until(f.stopped,'both review processes to exit');
  await Promise.all([left.stop(),right.stop()]);
});

test('unopened pages, reconnects and ongoing operations have independent lifetime rules',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let busy=false,closed=0;
  const create=()=>panelLifetime({unopened,grace,inUse:()=>busy,close:()=>{closed++;}});
  const unused=create();
  unused('waiting');
  t.mock.timers.tick(unopened-1);
  assert.equal(closed,0);
  t.mock.timers.tick(1);
  assert.equal(closed,1);
  const abandoned=create();
  abandoned('waiting');
  abandoned('opened');
  t.mock.timers.tick(grace);
  assert.equal(closed,2);
  const panel=create();
  panel('waiting');
  panel('opened');
  t.mock.timers.tick(grace-1);
  panel('connected');
  t.mock.timers.tick(unopened*2);
  panel('disconnected');
  t.mock.timers.tick(grace-1);
  panel('connected');
  t.mock.timers.tick(grace*2);
  assert.equal(closed,2);
  busy=true;
  panel('disconnected');
  t.mock.timers.tick(grace+5000);
  assert.equal(closed,2);
  busy=false;
  t.mock.timers.tick(5000);
  assert.equal(closed,3);
  panel('disconnected');
  t.mock.timers.tick(unopened*2);
  assert.equal(closed,3);
});

test('a suspended desktop gives an already opened tab a chance to reconnect before cleanup',t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1000});
  let closed=0;
  const panel=panelLifetime({inUse:()=>false,close:()=>{closed++;}});
  panel('connected');
  panel('disconnected');
  t.mock.timers.tick(20*60*1000);
  assert.equal(closed,0,'late timer must not win the race with a waking sidebar');
  t.mock.timers.tick(29999);
  panel('connected');
  t.mock.timers.tick(20*60*1000);
  assert.equal(closed,0);
  panel('disconnected');
  t.mock.timers.tick(180000);
  assert.equal(closed,1,'ordinary closed tabs still release within the normal window');
});

test('prefetch after interleaved app and sidebar opens permits only the two app frames',async t=>{
  const f=fixture(t,true),client=await f.connect();
  const {items}=await client.call('eln_queue',{all:true});
  const opened=[];
  for(const [row,sidebar] of [[items[0],false],[items[1],false],[items[0],true]]){
    const result=await client.invoke('eln_review',{id:row.id,sidebar});
    assert.equal(result.isError,false);
    const grant=result._meta?.['ineln/review'];
    const url=sidebar?result.structuredContent.url:grant.origin+'/?open='+grant.ticket;
    const page=await openPanel(f,url,row.id,!sidebar);
    await page.select(row.id);
    opened.push({origin:new URL(url).origin,events:await page.watch()});
  }
  const {contents:[app]}=await client.rpc('resources/read',{uri:'ui://ineln/review.html'});
  const [first,second,side]=opened.map(item=>item.origin);
  assert.notEqual(first,second);
  assert.deepEqual(app._meta.ui.csp.frameDomains,[first,second]);
  assert.ok(!app.text.includes('"'+side+'"')&&!/[a-f0-9]{64}/.test(app.text));
  await Promise.all(opened.map(item=>item.events.close()));
  await until(f.stopped,'all isolated panels to close');
});

test('a hidden sidebar keeps its connection but cannot receive "this record" edits',async t=>{
  const f=fixture(t,false),client=await f.connect();
  const {items:[a,b]}=await client.call('eln_queue',{all:true});
  async function panel(row){
    const {context,url}=await client.call('eln_review',{id:row.id,sidebar:true});
    const page=await openPanel(f,url,row.id,false);
    await page.select(row.id);
    return {context,page,watch:await page.watch()};
  }
  const left=await panel(a);
  const ready=await client.call('eln_record',{context:left.context});
  await left.page.visibility('1:hidden');
  await client.reject('eln_edit',edit(ready),/无法确认/);
  const right=await panel(b);
  const old=await client.call('eln_record',{context:right.context});
  await right.page.visibility('1:hidden');
  await left.page.visibility('2:visible');
  await client.reject('eln_record',{context:right.context},/无法确认/);
  const fresh=await client.call('eln_record',{context:left.context});
  assert.equal(fresh.id,a.id);
  assert.ok(fresh.turn>ready.turn);
  await client.reject('eln_edit',edit(old),/重新读稿/);
  await left.page.visibility('1:hidden');
  await left.page.visibility('3:hidden',{origin:'https://untrusted.invalid'},403);
  const still=await client.call('eln_record',{context:left.context});
  assert.equal(still.turn,fresh.turn);
  await left.page.visibility('4:visible'); // activation overtook its hide
  await client.reject('eln_edit',edit(still),/无法确认/);
  await delay(grace+100);
  assert.equal((await right.page.workbench()).library.active.id,b.id);
  await right.page.visibility('2:visible');
  const next=await client.call('eln_record',{context:right.context});
  assert.equal(next.id,b.id);
  assert.ok(next.turn>old.turn);
  assert.equal((await client.call('eln_edit',edit(next,'恢复后修改当前卡'))).changed,true);
  const {items}=await client.call('eln_queue',{all:true});
  assert.deepEqual(Object.fromEntries(items.map(row=>[row.id,row.title])),{[a.id]:a.title,[b.id]:'恢复后修改当前卡'});
  await Promise.all([left.watch.close(),right.watch.close()]);
  await until(f.stopped,'both visible and hidden panels to close');
});
