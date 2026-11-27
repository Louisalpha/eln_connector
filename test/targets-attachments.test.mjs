import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { publishDocxHeadless } from '../src/ineln-headless-publisher.mjs';
import { listTargets, prepareAttachments, uploadAttachment } from '../src/ineln-targets-attachments.mjs';
import { createInElnClient } from '../src/ineln-protocol.mjs';
import { runServer } from '../src/ineln-mcp-server.mjs';
import { makeMock, expId } from './fixtures/ineln-mock.mjs';

const bundle = {
  metadata:{title:'Fictional paper model',keywords:'paper'},
  materialsRows:[['Card','A1','white','model 2','fiction','untreated']],
  media:[], procedureHtml:'<p>Fold the card.</p>', resultsHtml:'<p>The fold held.</p>',
};

async function fixtureDir(t) {
  const root = fileURLToPath(new URL('.', import.meta.url));
  const dir = await mkdtemp(path.join(root, '.fictional-publisher-'));
  assert.equal(path.relative(root, path.dirname(dir)), '');
  t.after(() => rm(dir, {recursive:true, force:true}));
  return dir;
}

test('original source attachments retain their name and MIME type and never relax original Word validation', async t => {
  const dir = await fixtureDir(t);
  for (const [extension,mime] of [['pdf','application/pdf'],['txt','text/plain'],['md','text/markdown'],['docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document']]) {
    const file = path.join(dir,'虚构纸模型.'+extension);
    await writeFile(file,'fixture');
    const [attachment,...duplicates] = await prepareAttachments({attachSource:true,originalSourcePath:file,extraAttachmentPaths:[file]});
    assert.deepEqual(duplicates,[]);
    assert.equal(attachment.mimeType,mime);
    assert.equal(attachment.fileName,path.basename(file));
    if (extension !== 'docx') await assert.rejects(prepareAttachments({attachDocx:true,originalDocxPath:file}),/DOCX/);
  }
  await assert.rejects(prepareAttachments({attachSource:true,originalSourcePath:path.join(dir,'unexpected.exe')}),/原件/);
});

async function loopback(t, handler) {
  let origin, serverError;
  const server = createServer(async (input, out) => {
    try {
      const data = [];
      for await (const chunk of input) data.push(chunk);
      const req = new Request(new URL(input.url, origin), {method:input.method, headers:input.headers, body:data.length ? Buffer.concat(data) : undefined});
      const reply = await handler(req, new URL(req.url).searchParams.get('r'));
      out.writeHead(reply.status, Object.fromEntries(reply.headers));
      out.end(Buffer.from(await reply.arrayBuffer()));
    } catch (error) { serverError = error; out.writeHead(500); out.end(); }
  });
  server.listen(0,'127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    if (serverError) throw serverError;
  });
  return origin;
}

test('target tools parse list columns without executing markup, filter canceled books, and never create pages', async t => {
  const routes = [];
  const baseUrl = await loopback(t, async (req, route) => {
    routes.push(route);
    const fields = Object.fromEntries(await req.formData());
    if (route === 'selection/get-book-list-template') {
      assert.deepEqual(fields,{});
      return Response.json({status:1,data:{bookListData:[
        {book_id:5, book_name:'纸模型'}, {id:6, book_coauthor_canceled:'1'},
        {id:9, book_code:'N999001', name:'蛋白纯化虚构本'},
        {id:10, bookCode:' N999002 ', name:'N999002 (纸模型)'},
        {id:11, book_code:' N999003 ', name:' '},
      ], templateData:[{id:'t'}]}});
    }
    assert.deepEqual(fields, route === 'experiment-list/my' ? {page:'1',limit:'30'} : {book_id:'5',page:'2',limit:'30'});
    return Response.json({status:1,data:{tableHtml:'<table><tr><th>页码</th><th>标题</th><th>状态</th></tr><tr><td>B260001-002</td><td><a href="/?r=experiment/view-exp&amp;id=23">&lt;模型&gt;</a></td><td>草稿</td></tr></table>'}});
  });
  const opts = {baseUrl,cookieHeader:'pref=0'};
  const listed = await listTargets(opts);
  assert.deepEqual(listed,{books:[
    {bookId:'5',bookCode:'',name:'纸模型'},
    {bookId:'9',bookCode:'N999001',name:'N999001 (蛋白纯化虚构本)'},
    {bookId:'10',bookCode:'N999002',name:'N999002 (纸模型)'},
    {bookId:'11',bookCode:'N999003',name:'N999003'},
  ], templates:[{id:'t'}], drafts:[{expId:'23',expNum:'B260001-002',title:'<模型>',status:'草稿'}]});
  await listTargets({...opts,bookId:5,page:2});
  assert.deepEqual(routes,['selection/get-book-list-template','experiment-list/my','selection/get-book-list-template','experiment-list/book']);
});

test('real disk Word and extra attachment bind to the discovered upload relay and survive save and readback', async t => {
  const dir = await fixtureDir(t);
  const source = path.join(dir,'fictional.docx'), extra = path.join(dir,'paper.txt');
  await writeFile(source,'illustrative Word bytes');
  await writeFile(extra,'a folded square');
  const files = await prepareAttachments({attachDocx:true,originalDocxPath:source,extraAttachmentPaths:[extra]});
  const mock = makeMock({existing:true});
  mock.state.modules = mock.state.modules.filter(m => m.id !== 7);
  const uploaded = [], calls = [];
  const baseUrl = await loopback(t, async (req, route) => {
    calls.push(route);
    if (route === 'experiment/get-exp-id-by-exp-num') {
      assert.equal(req.method,'GET');
      assert.equal(new URL(req.url).searchParams.get('exp_num'),'B260001-002');
      return Response.json({status:0});
    }
    if (route === 'experiment/get-exp-id-by-page') {
      assert.deepEqual(Object.fromEntries(await req.formData()),{page:'B260001-002'});
      return Response.json({status:1,data:{expId}});
    }
    const file = files[uploaded.length];
    if (route === 'upload/create-log') {
      const data = await req.formData();
      const hash = createHash('md5').update(file.lastModified + ' ' + file.fileName + ' ' + file.fileSize).digest('hex');
      assert.deepEqual([...data.keys()],[hash]);
      assert.deepEqual(JSON.parse(data.get(hash)),{fileFlag:hash,name:file.fileName,chunks:'1',parent_id:'274',saveType:'1',isNew:'1',fileSize:String(file.fileSize)});
      return Response.json({status:1,data:{[hash]:{status:1,fileInfo:{id:9001+uploaded.length,file_name:file.fileName,dep_path:'demo',save_name:'demo'},notUploaded:[0]}}});
    }
    if (route === 'upload/upload-file') {
      const data = await req.formData();
      assert.deepEqual([...data.keys()].sort(),['id','name','fileType','lastModifiedDate','lastModified','size','type','from','chunkSize','fileFlag','fileId','file'].sort());
      assert.equal(data.get('name'),file.fileName);
      assert.equal(data.get('id'),'WU_FILE_0');
      assert.equal(data.get('from'),'moduleFile');
      assert.equal(data.get('type'),'2');
      assert.equal(data.get('size'),String(file.fileSize));
      assert.equal(data.get('fileType'),file.mimeType);
      assert.equal(data.get('lastModified'),String(file.lastModified));
      assert.equal(data.get('lastModifiedDate'),new Date(file.lastModified).toUTCString());
      assert.equal(data.get('file').name,file.fileName);
      assert.equal(data.get('chunkSize'),'33554432');
      assert.equal(await data.get('file').text(),uploaded.length ? 'a folded square' : 'illustrative Word bytes');
      uploaded.push({fileId:data.get('fileId'),fileName:file.fileName});
      return Response.json({status:1});
    }
    const reply = await mock.handle(req);
    if (route !== 'experiment/view-exp' || !uploaded.length) return reply;
    const json = await reply.json();
    const html = uploaded.map(f => '<div class="file_up_box" data-id="'+f.fileId+'"><input name="file_name" value="'+f.fileName+'"></div>').join('');
    json.data.contentHtml = json.data.contentHtml.replace(/(<input class="title_input" value="Upload File">)/, '$1'+html);
    return Response.json(json);
  });
  const cookieFilePath = path.join(dir,'fixture.txt');
  await writeFile(cookieFilePath,'ldap_check=0; demo=fictional-test-token');
  const result = await publishDocxHeadless({bundle,expNum:'B260001-002',attachDocx:true,originalDocxPath:source,extraAttachmentPaths:[extra],baseUrl,cookieFilePath});
  assert.equal(result.verified,true);
  assert.equal(result.modulesAdded,1);
  assert.equal(result.attachmentsUploaded,2);
  assert.equal(result.readback.attachments,3);
  assert.deepEqual(result.readback.uploadedFiles.filter(f => f.fileId.startsWith('900')),uploaded);
  assert.deepEqual(mock.state.draft.module_data.find(m => m.info.component_id === 7).data,{file_data:[]});
  assert.ok(calls.indexOf('experiment/add-module') < calls.indexOf('upload/create-log'));
});

test('chunked upload reads only outstanding disk slices, merges, and polls for status four', async t => {
  const dir = await fixtureDir(t);
  const file = path.join(dir, 'large.txt');
  const handle = await open(file, 'w');
  try { await handle.write(Buffer.from('xyz'), 0, 3, 33554432); } finally { await handle.close(); }
  const [prepared] = await prepareAttachments({extraAttachmentPaths:[file]});
  const calls = [];
  const baseUrl = await loopback(t, async (req, route) => {
    const data = await req.formData();
    calls.push(route);
    if (route === 'upload/create-log') {
      const [hash] = data.keys();
      assert.equal(JSON.parse(data.get(hash)).chunks, '2');
      return Response.json({status:1,data:{[hash]:{status:1,fileInfo:{id:'766'},notUploaded:['1']}}});
    }
    if (route === 'upload/upload-file') {
      assert.equal(data.get('chunks'),'2');
      assert.equal(data.get('chunk'),'1');
      assert.equal(await data.get('file').text(),'xyz');
      return Response.json({status:1});
    }
    assert.deepEqual(Object.fromEntries(data),{fileId:'766'});
    return Response.json({status:1,data:{status:calls.filter(c => c === 'upload/verify-file').length === 2 ? '4' : 3}});
  });
  const client = createInElnClient({baseUrl, cookieHeader:'pref=0'});
  assert.deepEqual(await uploadAttachment(client, 27, prepared, {pollDelayMs:1}),{fileId:'766',fileName:'large.txt'});
  assert.deepEqual(calls,['upload/create-log','upload/upload-file','upload/merge-chunks','upload/verify-file','upload/verify-file']);
});

test('only explicit new-page mode creates a blank page, then checks book identity, editability and tab name', async t => {
  const calls = [];
  const mock = makeMock();
  const baseUrl = await loopback(t, async (req, route) => {
    calls.push(route);
    if (route === 'experiment/new-exp') {
      assert.deepEqual(Object.fromEntries(await req.formData()),{book_id:'413',module_id:'0',project_id:'0',task_id:'0',chemicals:''});
      return Response.json({status:1,data:{id:expId}});
    }
    return mock.handle(req);
  });
  const options = {bundle,bookId:'413',baseUrl,cookieHeader:'pref=0'};
  await assert.rejects(publishDocxHeadless(options));
  await assert.rejects(publishDocxHeadless({...options,expId,createNewPage:true}));
  assert.equal(calls.length,0);
  const result = await publishDocxHeadless({...options,createNewPage:true});
  assert.deepEqual(calls.slice(0,2),['experiment/new-exp','experiment/view-exp']);
  assert.equal(result.tabName,'Mock binder');
});

for (const [scenario,expectedWrites,succeeds] of [
  ['committed',1,true], ['unchanged',2,true], ['partial',1,false], ['unreadable',1,false],
  ['absent empty field',1,false], ['concurrent hidden change',1,false],
]) test('save expiry reconciles '+scenario+' on a loopback server', async t => {
  const mock = makeMock({existing:true});
  const calls = [];
  let writes = 0, logins = 0;
  const baseUrl = await loopback(t, async (req, route) => {
    const reqPath = new URL(req.url).pathname;
    if (reqPath === '/site/login-account') return new Response('demo',{headers:{'set-cookie':'ldap_check=0; Path=/'}});
    if (reqPath === '/site/login') {
      logins++;
      return Response.json({status:1}, {headers:{'set-cookie':'sims_u=fictional-sims-ticket; Path=/'}});
    }
    if (!route) return new Response('home',{headers:{'set-cookie':'integle_session=fictional-session; Path=/'}});
    if (route === 'site/is-login') return Response.json({status:1});
    calls.push(route);
    if (route === 'experiment/save-experiment' && ++writes === 1) {
      if (['committed','partial'].includes(scenario)) {
        await mock.handle(req);
        if (scenario === 'partial') mock.state.draft.base_data.keywords = 'a concurrent change';
      }
      return Response.json({status:'302',message:'请先登录'});
    }
    if (writes && scenario === 'unreadable' && route === 'experiment/reload-module') return Response.json({status:1,data:{}});
    const reply = await mock.handle(req);
    if (writes && route === 'experiment/view-exp' && ['absent empty field','concurrent hidden change'].includes(scenario)) {
      const json = await reply.json();
      json.data.contentHtml = scenario === 'absent empty field'
        ? json.data.contentHtml.replace('<input name="keywords" value="">', '')
        : json.data.contentHtml + '<input type="hidden" name="draft_revision" value="updated">';
      return Response.json(json);
    }
    return reply;
  });
  const attempt = publishDocxHeadless({bundle,expId,baseUrl,authBase:baseUrl, credentials:{account:'paper-account',password:'fold-secret'}});
  if (succeeds) assert.equal((await attempt).verified,true);
  else await assert.rejects(attempt);
  assert.equal(logins,2);
  assert.equal(writes,expectedWrites);
  assert.deepEqual(calls.slice(calls.indexOf('experiment/save-experiment')+1,calls.indexOf('experiment/save-experiment')+3),['experiment/view-exp','experiment/reload-module']);
});

test('normal save receipt still requires complete explicit readback fields even when intended keywords are empty', async t => {
  const mock = makeMock({existing:true});
  const baseUrl = await loopback(t, async (req, route) => {
    const reply = await mock.handle(req);
    if (!mock.state.draft || route !== 'experiment/view-exp') return reply;
    const json = await reply.json();
    json.data.contentHtml = json.data.contentHtml.replace('<input name="keywords" value="">', '');
    return Response.json(json);
  });
  await assert.rejects(publishDocxHeadless({bundle,expId,baseUrl,keywords:'',cookieHeader:'pref=0'}),/Incomplete/);
  assert.equal(mock.state.calls.filter(c => c.route === 'experiment/save-experiment').length,1);
});

test('an expired or uncertain response to explicit page creation never repeats new-exp', async t => {
  let creations = 0, views = 0;
  const baseUrl = await loopback(t, async (req, route) => {
    if (new URL(req.url).pathname === '/site/login') return Response.json({status:1});
    if (!route) return new Response('demo',{headers:{'set-cookie':'integle_session=fictional-login-ticket; Path=/'}});
    if (route === 'site/is-login') return Response.json({status:1});
    if (route === 'experiment/new-exp') { creations++; return new Response(null,{status:302,headers:{location:'/site/login-account'}}); }
    views++; return Response.json({status:0});
  });
  await assert.rejects(publishDocxHeadless({bundle,createNewPage:true,bookId:'413',baseUrl,authBase:baseUrl,credentials:{account:'fold-account',password:'paper-secret'}}));
  assert.equal(creations,1);
  assert.equal(views,0);
});

test('MCP resumes MFA on the same Plug cookie without repeating preflight or exposing credentials in RPC output', async t => {
  let preflights=0, logins=0;
  const credentials = {account:'fictional-account',password:'paper-secret',mfaKey:'old-mfa-secret'};
  const baseUrl = await loopback(t,async (req, route) => {
    const endpoint = new URL(req.url).pathname;
    if (endpoint === '/site/login-account') {
      preflights++;
      return new Response('demo',{headers:{'set-cookie':'ldap_check=0; Path=/'}});
    }
    if (endpoint === '/site/login') {
      logins++;
      const fields = await req.formData();
      if (!fields.has('mfaCodeInfo[code]')) return Response.json({status:0,data:{mfaVF:true,email:'f***@fiction.invalid',isVerifyCodeSend:true,codeInfo:{state:'opaque-id'}}},
        {headers:{'set-cookie':'flow=fictional-second-stage-cookie; Path=/'}});
      assert.match(req.headers.get('cookie'),/flow=fictional-second-stage-cookie/);
      assert.equal(fields.get('mfaCodeInfo[state]'),'opaque-id');
      assert.equal(fields.get('mfaCodeInfo[code]'),'8392');
      return Response.json({status:'1',data:{mfa_key:'rotated-mfa-secret'}});
    }
    if (!route) return new Response('home',{headers:{'set-cookie':'integle_session=fictional-eln-ticket; Path=/'}});
    if (route === 'site/is-login') return Response.json({status:1});
    if (route === 'selection/get-book-list-template') return Response.json({status:1,data:{bookListData:[],templateData:[]}});
    return Response.json({status:1,data:{tableHtml:'<table></table>'}});
  });
  const args = {credentials,base_url:baseUrl,auth_base:baseUrl};
  const messages = [args,{...args,mfa_code_info:{code:'8392'}}].map((args,i) => JSON.stringify({jsonrpc:'2.0',method:'tools/call',id:i,params:{name:'eln_list_targets',arguments:args}})+'\n');
  const replies = [];
  await runServer({input:Readable.from(messages),output:new Writable({write(chunk,_,done){replies.push(chunk.toString());done();}})});
  const outcomes = replies.map(s => JSON.parse(JSON.parse(s).result.content[0].text));
  assert.equal(outcomes[0].mfaRequired,true);
  assert.deepEqual(outcomes[1],{books:[],templates:[],drafts:[]});
  assert.equal(preflights,1);
  assert.equal(logins,2);
  for (const secret of [...Object.values(credentials), 'rotated-mfa-secret','8392','fictional-second-stage-cookie','fictional-eln-ticket',createHash('md5').update(credentials.password).digest('hex')])
    assert.ok(!replies.join('').includes(secret),'RPC result reflected a credential');
});

test('MCP maps in-memory bundles, page creation, attachments and listing through the new tool schemas', async () => {
  const inputs = [{name:'eln_publish_docx_headless', arguments:{bundle,create_new_page:true,book_id:'42',attach_docx:true, original_docx_path:'orig.docx',extra_attachment_paths:['notes.txt']}},
    {name:'eln_list_targets',arguments:{book_id:'42',page:2}}];
  const seen = [], replies = [];
  const capture = async options => {seen.push(options); return {ok:true};};
  await runServer({input:Readable.from(inputs.map((params,id) => JSON.stringify({jsonrpc:'2.0',method:'tools/call',id,params})+'\n')),
    output:new Writable({write(buf, _, done){replies.push(JSON.parse(buf)); done();}}),publishDocxHeadless:capture,listTargets:capture});
  assert.deepEqual(seen,[{bundle,createNewPage:true,bookId:'42',attachDocx:true,originalDocxPath:'orig.docx',extraAttachmentPaths:['notes.txt']},{bookId:'42',page:2}]);
  assert.ok(replies.every(r => r.result?.content[0].text === '{"ok":true}'));
});
