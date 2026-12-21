import assert from 'node:assert/strict';
import {once} from 'node:events';
import {request} from 'node:http';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import test from 'node:test';
import {startDesktop} from '../src/desktop.mjs';
import {startGuiServer} from '../src/local-gui-server.mjs';

const services={store:{has:async()=>false},localAppData:null,aiKeyStore:null};
const navigation={'Sec-Fetch-Mode':'navigate','Sec-Fetch-Dest':'document'};
async function connect(url,headers={},method='GET',body){
  const req=request(url,{method,headers,agent:false});
  const response=once(req,'response');
  req.end(body);
  return (await response)[0];
}
async function read(url,headers,code=200,method='GET',body){
  const response=await connect(url,headers,method,body);
  assert.equal(response.statusCode,code);
  let result='';
  for await (const part of response)result+=part;
  return result;
}
const running=new WeakMap();
async function scratch(t){
  const root=await mkdtemp(path.join(await realpath(tmpdir()),'ineln-desktop-server-'));
  t.after(async()=>{
    await running.get(t)?.close();
    await rm(root,{recursive:true,force:true,maxRetries:3});
  });
  return root;
}
async function launch(t,workspace,graceMs=3000,extra={}){
  let url;
  const app=await startDesktop({workspace,services:{...services,...extra},graceMs,launch:u=>{url=u;return true;}});
  running.set(t,app);
  const {origin}=new URL(url);
  const html=await read(url,navigation);
  const meta=name=>html.match(new RegExp('name="'+name+'" content="([^"]*)"'))?.[1];
  const owner=meta('workbuddy-window'),token=meta('local-token');
  const headers={'X-Local-Token':token,'X-Workbench-Window':owner,Origin:origin};
  const initial=JSON.parse(await read(origin+'/api/workbench',{...headers,'X-Open-Window':'1'}));
  return {app,url,origin,html,initial,headers,proof:meta('workbuddy-resume'),
    post:async (route,data={},code=200)=>JSON.parse(await read(origin+'/api/'+route,
      {...headers,'content-type':'application/json'},code,'POST',JSON.stringify(data)))};
}

test('desktop owns a single browser navigation and an empty reload shell',async t=>{
  const {url,html,initial,headers,origin,proof}=await launch(t,await scratch(t));
  assert.equal(new URL(url).hostname,'127.0.0.1');
  assert.match(html,/ineln-standalone/);
  assert.doesNotMatch(html,/本地定时任务“鹰谷收件”/);
  assert.ok(initial.library);
  assert.match(proof,/^[a-f0-9]{64}$/);
  await read(url,navigation,403);
  const shell=await read(origin+'/',navigation);
  assert.match(shell,/review-restore\.js/);
  assert.match(shell,/ineln-standalone/);
  assert.doesNotMatch(shell,/local-token|workbuddy-(resume|window|entry)/);
  await read(origin+'/api/workbench',{},403);
  await read(origin+'/api/workbench',{...headers,'X-Workbench-Window':'another-window'},412);
});
test('desktop leaves a connected reader alone and retires after the last stream closes',{timeout:8000},async t=>{
  const {app,origin,headers}=await launch(t,await scratch(t),480);
  const stream=await connect(origin+'/api/library/events',headers);
  try{
    assert.equal(stream.statusCode,200);
    await wait(790);
    assert.equal(JSON.parse(await read(origin+'/api/workbench',headers)).current,false);
  } finally {stream.destroy();}
  await app.closed;
  await assert.rejects(connect(origin+'/',navigation));
  await app.close();
});
test('desktop closes an unopened window, including launch failure',{timeout:5500},async t=>{
  const workspace=await scratch(t);
  const app=await startDesktop({workspace,services,launch:()=>true,graceMs:50});
  await app.closed;
  let url;
  await assert.rejects(startDesktop({workspace,services,launch:u=>{url=u;return false;}}),/无法打开/);
  await assert.rejects(connect(url,navigation));
  await assert.rejects(startGuiServer({workbuddy:true,standalone:true,libraryRoot:workspace}),/独立版/);
});
test('desktop resolves the remembered address on the server only and can forget it',async t=>{
  let saved,lookups=0;
  const secret='synthetic-browser-secret-only',baseUrl='https://demo.example.com/team/v1';
  const {post}=await launch(t,await scratch(t),3000,{
    aiKeyStore:{load:async()=>saved,save:async value=>{saved=value;},clear:async()=>{saved=undefined;}},
    aiFactory(options){
      assert.equal(options.apiKey,secret);assert.equal(options.baseUrl,baseUrl);
      return {listModels:async()=>{lookups++;return ['paper'];}};
    },
  });
  const ai={enabled:true,provider:'external',baseUrl,model:'paper',visionModel:''};
  const status=await post('ai-key/save',{...ai,apiKey:secret});
  assert.ok(status.saved);assert.equal(status.baseUrl,baseUrl);
  assert.doesNotMatch(JSON.stringify(status),/synthetic-browser|apiKey/);
  assert.deepEqual(await post('ai-key/status'),status);
  const use={...ai,useSavedKey:true};
  const models=await post('models',{ai:use});assert.deepEqual(models.models,['paper']);
  await post('models',{ai:{...use,baseUrl:'https://demo.example.com/other/v1'}},400);
  assert.equal((await post('ai-key/clear')).saved,false);
  await post('models',{ai:use},400);
  assert.equal(lookups,1);
});
