import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAiKeyStore, createCredentialStore, defaultCredentialPath } from '../src/credential-store.mjs';
import {
  AiError, createLocalAiAssistant, DEFAULT_ALLOWED_AI_BASE_URLS,
  isPrivateAiAddress, normalizeAllowedAiBaseUrl, normalizeAllowedAiBaseUrls,
} from '../src/local-ai-assistant.mjs';
import { createRuntimeLogger } from '../src/runtime-logger.mjs';

async function workDir(t) {
  const testDirectory = fileURLToPath(new URL('.', import.meta.url));
  const dir = await mkdtemp(path.join(testDirectory, '.dpapi-fixture-'));
  t.after(async () => {
    const inner = path.join(dir, 'inner');
    await rm(path.join(inner,'credentials.dpapi.json'), {force:true});
    await rm(path.join(dir,'credentials.dpapi.json'), {force:true});
    await rmdir(inner).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(dir);
  });
  return dir;
}

test('DPAPI writes only its output envelope to disk and passes Unicode via Base64 stdin/stdout', async t => {
  const dir = await workDir(t);
  const filePath = path.join(dir, 'inner', 'credentials.dpapi.json');
  const secret = {account: '明灯@example.invalid', password: 'fictional$短句\\n', mfaKey: 'fictional-mfa-key'};
  const fakeCipher = Buffer.from('fixture-cipher-bytes').toString('base64');
  const calls = [];
  let plaintext;
  const store = createCredentialStore({platform:'win32', filePath, provider: async request => {
    calls.push(request);
    if (request.mode === 'encrypt') {
      plaintext = request.stdin;
      assert.deepEqual(JSON.parse(Buffer.from(plaintext, 'base64')), secret);
      return fakeCipher + '\r\n';
    }
    assert.equal(request.stdin, fakeCipher);
    return plaintext;
  }});
  assert.equal(await store.load(), null);
  assert.equal(await store.has(), false);
  await store.save({...secret, mfaCode: '2048'});
  assert.equal(await store.has(), true);
  assert.deepEqual(await store.load(), secret);
  assert.deepEqual(calls.map(call => call.mode), ['encrypt', 'decrypt']);
  for (const call of calls) {
    assert.equal(call.command, 'powershell.exe');
    assert.ok(call.args.includes('-NonInteractive'));
    const args = call.args.join(' ');
    assert.match(args, /ProtectedData/);
    assert.match(args, /CurrentUser/);
    assert.match(args, /FromBase64String\(\[Console\]::In\.ReadToEnd\(\)\)/);
    assert.match(args, /\[Console\]::Out\.Write\(\[Convert\]::ToBase64String/);
    assert.match(args, call.mode === 'encrypt' ? /::Protect\(/ : /::Unprotect\(/);
    for (const value of [...Object.values(secret), fakeCipher, plaintext]) assert.ok(!args.includes(value));
  }
  const envelope = JSON.parse(await readFile(filePath, 'utf8'));
  assert.deepEqual(envelope, {version: 1, encrypted: fakeCipher});
  await store.clear();
  await store.clear();
  assert.deepEqual(await readdir(path.dirname(filePath)), []);
  assert.equal(await store.load(), null);
  if (process.env.LOCALAPPDATA) assert.equal(defaultCredentialPath(),
    path.join(process.env.LOCALAPPDATA, 'InELNAssistant', 'credentials.dpapi.json'));
});

test('DPAPI failures preserve a previous save and ignore reflected provider errors', async t => {
  const dir = await workDir(t);
  const filePath = path.join(dir, 'credentials.dpapi.json');
  const first = '{"version":1,"encrypted":"ZW5j"}';
  await writeFile(filePath, first);
  const secret = {account: 'fixture', password: 'fixture-secret'};
  const provider = () => { throw new Error(secret.password); };
  const store = createCredentialStore({platform:'win32', filePath, provider});
  await assert.rejects(store.save(secret), error => !error.message.includes(secret.password));
  assert.equal(await readFile(filePath, 'utf8'), first);
  await assert.rejects(store.load(), error => !error.message.includes(secret.password));
  const invalid = createCredentialStore({platform:'win32', filePath, provider: () => 'invalid base64!'});
  await assert.rejects(invalid.save(secret), /Windows/);
  assert.deepEqual(await readdir(dir), ['credentials.dpapi.json']);
  await writeFile(filePath, '{"version":1,"encrypted":"#"}');
  const mock = t.mock.fn();
  await assert.rejects(createCredentialStore({platform:'win32', filePath, provider: mock}).load(), /Windows/);
  assert.equal(mock.mock.callCount(), 0);
});

const table = '<table class="three-line"><tbody><tr><td>51.20</td></tr></tbody></table>';
const picture = '<img src="media/lantern.png" alt="mock > drawing">';
const bundle = {
  metadata: {title: 'Lantern', keywords: 'paper', researcher: 'Demo'},
  procedureHtml: '<p><span>Fold sheet 2.</span></p>' + table + picture,
  resultsHtml: '<p>See media/lantern.png</p>',
  media: [{mediaPath: 'media/lantern.png', base64: 'QUJD'}],
  materialsRows: [['Paper', 'M', '', '', '', '']],
};

async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  return server.address().port;
}

test('AI in offline mode skips all model calls and ignores incomplete settings', async () => {
  let resolved = 0;
  for (const config of [{}, {enabled: false, baseUrl: 'https://untrusted.local'}, {enabled: true, baseUrl: '   '}]) {
    const ai = createLocalAiAssistant({...config, resolve: () => { resolved++; }});
    assert.equal(await ai.organize(bundle), bundle);
    assert.deepEqual(await ai.listModels(), []);
  }
  assert.equal(resolved, 0);
});

test('AI logs expose stage metrics and HTTP failures without model names, source text, prompts, replies or credentials', async t => {
  const marker = 'UNPUBLISHED_SECRET_PROTEIN_XYZ';
  const apiKey = 'sk-fake-key-777';
  const secretModel = 'paper-model-private-name';
  const modelReply = 'private-paper-model-reply';
  const privatePrompt = 'private-paper-question';
  let unhealthy = false;
  const port = await listen(t, async (req, res) => {
    const body = [];
    for await (const piece of req) body.push(piece);
    res.setHeader('Content-Type','application/json');
    if (unhealthy) { res.writeHead(503); res.end(JSON.stringify({error:marker})); return; }
    if (req.method === 'GET') { res.end(JSON.stringify({data:[{id:secretModel}]})); return; }
    const input = JSON.parse(JSON.parse(Buffer.concat(body)).messages.at(-1).content);
    let answer;
    if (Array.isArray(input)) answer = {texts:[marker+' 5 cm']};
    else if (input.items) answer = {procedure:[],results:[]};
    else answer = {reply:modelReply,patches:[{op:'delete_block',id:'R999'}]};
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(answer)}}]}));
  });
  const logs = createRuntimeLogger();
  const seen = [], secrets = [];
  const ai = createLocalAiAssistant({baseUrl:'http://127.0.0.1:'+port,apiKey,model:secretModel,
    rememberSecret(value) { secrets.push(value); logs.rememberSecret(value); },
    onLog(...args) { seen.push(args); logs.onLog(...args); }});
  assert.deepEqual(await ai.listModels(),[secretModel]);
  const source = {metadata:{},procedureHtml:'<p>'+marker+' 5 mm</p>',resultsHtml:'',materialsRows:[],media:[],auditNotes:[]};
  const polished = await ai.organizeDetailed(source,{retry:true});
  assert.equal(polished.summary.kept_original,1);
  await assert.rejects(ai.structureDetailed(source), /保留原稿/);
  const chat = await ai.chatRevise(source,{message:privatePrompt+'?'});
  assert.equal(chat.reply,modelReply);
  const ignored = await ai.chatRevise(source,{message:'请修改 @P1 '+privatePrompt});
  assert.equal(ignored.appliedCount,0);
  unhealthy = true;
  await assert.rejects(ai.listModels(),/503/);
  assert.deepEqual(secrets,[apiKey]);
  const all = logs.entries();
  for (const op of ['models','polish','structure','chat']) assert.ok(all.some(e=>e.event === 'ai.start' && e.meta.operation === op));
  assert.ok(all.some(e=>e.event === 'ai.done' && e.meta.operation === 'models' && e.meta.count === 1));
  assert.ok(all.some(e=>e.event === 'ai.done' && e.meta.operation === 'chat' && e.meta.appliedCount === 0));
  assert.ok(all.some(e=>e.event === 'ai.http' && e.meta.httpStatus === 200 && e.meta.durationMs >= 0));
  const diagnostics = logs.entries('warn');
  assert.ok(diagnostics.some(e=>e.event === 'ai.http' && e.meta.httpStatus === 503));
  assert.ok(diagnostics.some(e=>e.event === 'ai.retry' && e.level === 'warn'));
  assert.ok(diagnostics.some(e=>e.event === 'ai.fallback' && e.meta.keptCount === 1));
  assert.ok(diagnostics.some(e=>e.event === 'ai.validation' && e.meta.warningCount > 0));
  assert.ok(diagnostics.some(e=>e.event === 'ai.failed' && e.meta.operation === 'structure'));
  for (const value of [marker,apiKey,modelReply,privatePrompt,secretModel,'5 mm','5 cm','127.0.0.1']) {
    for (const output of [JSON.stringify(seen),logs.exportText('all'),logs.exportText('warn')]) assert.ok(!output.includes(value));
  }
});

test('AI validates raw host spelling before DNS and restricts every DNS answer', async () => {
  const allowed = ['127.255.255.254', '10.255.2.1', '172.16.0.0', '172.31.255.255', '192.168.255.255', '::1'];
  for (const address of allowed) assert.ok(isPrivateAiAddress(address));
  const denied = ['0.0.0.0', '8.8.8.8', '172.15.255.255', '172.32.0.1', '192.169.0.1', '169.254.1.1', '::ffff:127.0.0.1'];
  for (const address of denied) assert.equal(isPrivateAiAddress(address), false);
  const names = ['api.openai.com', '127.0.0.1.evil.example', '8.8.8.8', '172.32.0.1', '0x7f000001',
    '0x7f.0.0.1', '0177.0.0.1', '127.000.0.1', '2130706433', '127.1', '%31%32%37.0.0.1', 'u:p@localhost',
    '[::ffff:127.0.0.1]', '127.0.0.1\\@evil.example', 'localhost?token=secret'];
  let calls = 0;
  for (const name of names) {
    const ai = createLocalAiAssistant({baseUrl: 'http://' + name, resolve: () => {calls++;}});
    await assert.rejects(ai.listModels(), /局域网地址/, name);
  }
  assert.equal(calls, 0);
  for (const name of ['localhost', 'model.local', 'lanserver']) {
    const ai = createLocalAiAssistant({baseUrl: 'https://' + name, resolve: () => {
      calls++;
      return [{family: 4, address: '127.0.0.1'}, {family: 4, address: '8.8.8.8'}];
    }});
    await assert.rejects(ai.listModels(), /局域网地址/);
  }
  assert.equal(calls, 3);
});

test('AI performs model listing and pinned chat requests, preserving the exact table and media bytes', async t => {
  const requests = [];
  const port = await listen(t, async (req, res) => {
    let body = '';
    for await (const piece of req) body += piece;
    requests.push({url: req.url, headers: req.headers, body});
    const data = req.url.endsWith('/models') ? {data: [{id: 'lan-model'}]} :
      {choices: [{message: {content: JSON.stringify({texts: JSON.parse(JSON.parse(body).messages[1].content).length === 2
        ? ['Fixture lantern', 'paper craft'] : ['Fold sheet 2 carefully & evenly.']})}}]};
    res.end(JSON.stringify(data));
  });
  let resolved = 0;
  const ai = createLocalAiAssistant({baseUrl: 'http://model.local:' + port + '/v1', apiKey: 'fictional-key',
    resolve: (name, options) => {
      resolved++;
      assert.equal(name, 'model.local');
      assert.equal(options.all, true);
      return [{address: '127.0.0.1', family: 4}];
    }});
  const organized = await ai.organize(bundle);
  assert.equal(resolved, 3);
  assert.deepEqual(requests.map(request => request.url), ['/v1/models', '/v1/chat/completions','/v1/chat/completions']);
  for (const {headers} of requests) {
    assert.equal(headers.host, 'model.local:' + port);
    assert.equal(headers.authorization, 'Bearer fictional-key');
  }
  for (const {body} of requests.slice(1)) {
    assert.doesNotMatch(body, /51\.20|media\/|lantern\.png|QUJD|three-line/);
    assert.equal(JSON.parse(body).stream,true);
    assert.equal(JSON.parse(body).temperature,0.2);
  }
  assert.equal(organized.procedureHtml, '<p><span>Fold sheet 2 carefully &amp; evenly.</span></p>' + table + picture);
  assert.equal(organized.resultsHtml, bundle.resultsHtml);
  assert.deepEqual(organized.media, bundle.media);
  assert.deepEqual(organized.materialsRows, bundle.materialsRows);
  assert.deepEqual(organized.metadata, {title: 'Fixture lantern', keywords: 'paper craft', researcher: 'Demo'});
  assert.equal(bundle.metadata.title, 'Lantern');
});

test('AI rejects redirects without following them and keeps only the rejected segments unchanged', async t => {
  let mode = 'redirect';
  let requests = 0;
  const port = await listen(t, async (req, res) => {
    requests++;
    assert.equal(req.headers.authorization, undefined);
    if (mode === 'redirect') {
      res.writeHead(307, {Location: 'http://127.0.0.1:' + port + '/redirect-target'}).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const metadata = JSON.parse(JSON.parse(body).messages[1].content).length === 2;
    const edits = {texts: metadata ? ['Fixture lantern','paper'] : [mode === 'number' ? 'Fold sheet 200.' :
      mode === 'markup' ? '<img src="media/changed.png">' : 'See media/changed.png']};
    res.end(JSON.stringify({choices: [{message: {content: JSON.stringify(edits)}}]}));
  });
  const ai = createLocalAiAssistant({baseUrl: 'http://127.0.0.1:' + port, model: 'mock'});
  await assert.rejects(ai.listModels(), /AI/);
  assert.equal(requests, 1);
  for (mode of ['markup', 'number', 'media']) {
    const detailed = await ai.organizeDetailed(bundle);
    assert.deepEqual(detailed.summary,{total:3,updated:1,unchanged:1,kept_original:1});
    assert.deepEqual(detailed.bundle,{...bundle,metadata:{...bundle.metadata,title:'Fixture lantern'}});
    assert.equal(detailed.changes[2].status,'kept_original');
    assert.ok(detailed.changes[2].reason);
  }
  assert.equal(requests, 7);
});

test('SSE separates reasoning from writing across tag and UTF-8 boundaries and independently protects numbers', async t => {
  const activity = [];
  const port = await listen(t, (req,res) => {
    res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8'});
    const fence = String.fromCharCode(96).repeat(3);
    const deltas = [{reasoning_content:'虚构私密推理'}, {content:'<thi'}, {content:'nk>隐藏分析'},
      {content:'</thi'}, {content:'nk>' + fence + 'json\n{"items":['},
      {content:'{"id":1,"text":"改成 3 张"},'}, {content:'{"id":0,"text":"折叠纸张"}]}\n'+fence}];
    const bytes = Buffer.from(deltas.map(delta => 'data: ' + JSON.stringify({choices:[{delta}]}) + '\r\n\r\n').join('') +
      'data: [DONE]\n\n');
    const mid = bytes.indexOf(Buffer.from('折叠')) + 1;
    res.write(bytes.subarray(0,mid));
    setImmediate(() => res.end(bytes.subarray(mid)));
  });
  const input = {...bundle,metadata:{},procedureHtml:'<p>折纸</p><p>取 2 张</p>'+table+picture,resultsHtml:''};
  const ai = createLocalAiAssistant({baseUrl:'http://127.0.0.1:'+port,model:'fixture'});
  const result = await ai.organizeDetailed(input,{onProgress:event => activity.push(event)});
  assert.deepEqual(result.summary,{total:2,updated:1,unchanged:0,kept_original:1});
  assert.equal(result.bundle.procedureHtml,'<p>折叠纸张</p><p>取 2 张</p>'+table+picture);
  assert.deepEqual(result.changes.map(c => c.status),['updated','kept_original']);
  assert.equal(activity[0].type,'batch_start');
  assert.deepEqual(activity.at(-1).bundle,result.bundle);
  assert.deepEqual(activity.at(-1).changes,result.changes);
  assert.ok(activity.some(e => e.phase === 'thinking' && e.chars > 0));
  assert.ok(activity.some(e => e.phase === 'writing' && e.preview === '折叠纸张'));
  assert.doesNotMatch(JSON.stringify(activity),/隐藏分析|私密推理/);
});

test('AI bounds every batch and keeps malformed/unclosed thinking batches while applying later arrays', async t => {
  const original = Array.from({length:8}, (_,i) => 'Paper ' + (i+1));
  const long = '纸'.repeat(1450);
  const input = {...bundle,metadata:{title:'纸模型'},procedureHtml:original.map(s=>'<p>'+s+'</p>').join('')+'<p>'+long+'</p>',
    resultsHtml:'<p>观察完成</p>'};
  const requests = [], done = [];
  const port = await listen(t, async (req,res) => {
    let wire = '';
    for await (const chunk of req) wire += chunk;
    const items = JSON.parse(JSON.parse(wire).messages[1].content);
    requests.push(items);
    const text = requests.length === 1 ? '<think>ignored {"texts":["wrong"]}' :
      requests.length === 2 ? 'No JSON here.' :
      'prepared\n' + JSON.stringify(items.map(({id,text})=>({id,text:text + '。'}))) + '\nend';
    res.end(JSON.stringify({choices:[{message:{content:text}}]}));
  });
  const ai = createLocalAiAssistant({baseUrl:'http://127.0.0.1:'+port,model:'fixture'});
  const result = await ai.organizeDetailed(input,{onProgress:e=>{if(e.type==='batch_done') done.push(e);}});
  for (const request of requests) {
    assert.ok(request.length <= 6);
    assert.ok(request.reduce((n,item)=>n+item.text.length,0)<=1200);
    assert.deepEqual(request.map(item=>item.id),request.map((_,i)=>i));
  }
  assert.equal(requests[1].length,6);
  assert.equal(result.summary.kept_original,7);
  assert.equal(result.bundle.resultsHtml,'<p>观察完成。</p>');
  assert.equal(result.bundle.metadata.title,input.metadata.title);
  assert.match(result.bundle.procedureHtml,/<p>Paper 6<\/p><p>Paper 7。<\/p>/);
  assert.equal(result.bundle.procedureHtml.match(/纸/g).length,long.length);
  assert.equal(done[0].section,'标题与关键词');
  assert.equal(done.at(-1).completed,done.at(-1).total);
});

test('AI idle timeout refreshes on SSE heartbeats and cancellation aborts a stalled chat', async t => {
  let mode = 'heartbeat';
  let notifyStarted;
  const port = await listen(t, (req,res) => {
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.write(': ready\n\n');
    notifyStarted?.();
    if (mode !== 'heartbeat') return;
    let count = 0;
    const timer = setInterval(() => {
      if (++count < 6) res.write(': progress\n\n');
      else {
        const delta = {content:'{"texts":["编辑"]}'};
        res.end('data: '+JSON.stringify({choices:[{delta}]})+'\n\ndata: [DONE]\n\n');
      }
    },35);
    res.once('close',()=>clearInterval(timer));
  });
  const input = {metadata:{title:'纸'},procedureHtml:'',resultsHtml:''};
  const ai = createLocalAiAssistant({baseUrl:'http://127.0.0.1:'+port,model:'fixture'},{idleTimeoutMs:160});
  assert.equal((await ai.organize(input)).metadata.title,'编辑');
  mode = 'stall';
  await assert.rejects(ai.organize(input), e=>e instanceof AiError && /未返回数据/.test(e.message));
  const controller = new AbortController();
  const started = new Promise(resolve=>{notifyStarted=resolve;});
  const task = ai.organize(input,{signal:controller.signal});
  await started;
  controller.abort();
  await assert.rejects(task,e=>e instanceof AiError && e.code === 'ABORTED');
});

test('AI explains a missing model and HTTP failure without echoing response data', async t => {
  const port = await listen(t, (req,res) => {
    if (req.url.endsWith('/models')) return res.end('{"data":[]}');
    res.writeHead(404).end('fictional-api-key');
  });
  const config = {baseUrl:'http://127.0.0.1:'+port,apiKey:'fictional-api-key'};
  for (const model of ['', 'mock-missing']) {
    await assert.rejects(createLocalAiAssistant({...config,model}).organize(bundle),
      error=>error instanceof AiError && /未找到/.test(error.message) && !error.message.includes(config.apiKey));
  }
});

test('AI previews unfinished revision text without exposing a split API key or split tag reasoning', async t => {
  let next;
  const allowNextChunk = new Promise(resolve => {next=resolve;});
  const apiKey = 'fictional-secret-key';
  const port = await listen(t, async (req,res) => {
    res.writeHead(200,{'content-type':'text/event-stream'});
    const send = content => res.write('data: '+JSON.stringify({choices:[{delta:{content}}]})+'\n\n');
    send('<thi');
    send('nk>private-reasoning</think>{"items":[{"id":0,"text":"纸张正在折叠 fictional-sec');
    await allowNextChunk;
    send('ret-key"}]}');
    res.end('data: [DONE]\n\n');
  });
  const previews = [];
  const ai = createLocalAiAssistant({baseUrl:'http://127.0.0.1:'+port,model:'fixture',apiKey});
  const controller = new AbortController();
  const timer = setTimeout(() => {next();controller.abort();},2000);
  try {
    const result = await ai.organizeDetailed({metadata:{title:'折纸'}},{signal:controller.signal,onProgress:e=>{
      if (e.type === 'activity') {
        previews.push(e.preview);
        if (e.preview.includes('纸张正在折叠')) next();
      }
    }});
    assert.ok(previews.some(preview=>preview.includes('纸张正在折叠')));
    assert.doesNotMatch(previews.join(' '),/fictional|private-reasoning/);
    assert.equal(result.changes[0].status,'kept_original');
  } finally { clearTimeout(timer); next(); }
});

test('a long paragraph cannot merge separate numbers across its two batch boundaries', async t => {
  const original = '纸'.repeat(1198)+'2。3张';
  const port = await listen(t,async (req,res)=>{
    let body = '';
    for await (const chunk of req) body += chunk;
    const items = JSON.parse(JSON.parse(body).messages[1].content);
    const edits = items.map(({id,text})=>({id,text:text.replace('2。','2').replace('张','件')}));
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({items:edits})}}]}));
  });
  const ai = createLocalAiAssistant({baseUrl:'http://127.0.0.1:'+port,model:'fixture'});
  const result = await ai.organizeDetailed({procedureHtml:'<p>'+original+'</p>'});
  assert.deepEqual(result.changes.map(c=>c.status),['kept_original','updated']);
  assert.match(result.changes[0].reason,/拼接/);
  assert.equal(result.bundle.procedureHtml,'<p>'+original.replace('张','件')+'</p>');
});

test('polish preserves adjacent measurement units and pH/OD labels while accepting spacing and prose edits',async t=>{
  const edits=new Map([['纸宽 5 mm','纸宽 5 cm'],['读数 pH 7','读数 7'],['读数 OD600 0.4','读数 600 0.4'],
    ['色标 5 μm','色标 5 nm'],['用量 2 mL','用量为 2mL'],['折叠虚构纸样','将虚构纸样折叠']]);
  const port=await listen(t,async(req,res)=>{
    const chunks=[];
    for await (const chunk of req) chunks.push(chunk);
    const items=JSON.parse(JSON.parse(Buffer.concat(chunks)).messages[1].content);
    const texts=items.map(({text})=>edits.get(text));
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({texts})}}]}));
  });
  const ai=createLocalAiAssistant({baseUrl:'http://127.0.0.1:'+port,model:'fixture'});
  const input={procedureHtml:[...edits.keys()].map(s=>'<p>'+s+'</p>').join('')};
  const result=await ai.organizeDetailed(input);
  assert.deepEqual(result.changes.map(c=>c.status),['kept_original','kept_original','kept_original','kept_original','updated','updated']);
  assert.match(result.bundle.procedureHtml,/<p>纸宽 5 mm<\/p>/);
  assert.match(result.bundle.procedureHtml,/<p>用量为 2mL<\/p>/);
  assert.match(result.changes[0].reason,/单位/);
});

test('AI allowlist includes Fudan CFFF defaults, rejects path/port/DNS bypasses and pins dual-stack addresses', async t => {
  assert.deepEqual(DEFAULT_ALLOWED_AI_BASE_URLS, [
    'http://console.cfff.fudan.edu.cn/token/v1',
    'https://console.cfff.fudan.edu.cn/token/v1',
  ]);
  assert.equal(normalizeAllowedAiBaseUrl('HTTP://Console.CFFF.Fudan.edu.cn:80/token/v1/'), 'http://console.cfff.fudan.edu.cn/token/v1');
  assert.deepEqual(normalizeAllowedAiBaseUrls([]), []);
  assert.deepEqual(
    normalizeAllowedAiBaseUrls(['https://console.cfff.fudan.edu.cn:443/token/v1/', 'https://console.cfff.fudan.edu.cn/token/v1']),
    ['https://console.cfff.fudan.edu.cn/token/v1']
  );
  for (const invalid of [
    '', 'console.cfff.fudan.edu.cn/token/v1', 'ftp://console.cfff.fudan.edu.cn/token/v1',
    'https://*.fudan.edu.cn/token/v1', 'https://u:p@console.cfff.fudan.edu.cn/token/v1',
    'https://console.cfff.fudan.edu.cn/token/v1?x=1', 'https://console.cfff.fudan.edu.cn/token/v1#frag',
    'https://console.cfff.fudan.edu.cn/token//v1', 'https://console.cfff.fudan.edu.cn/token/../v1',
    'https://console.cfff.fudan.edu.cn:0/token/v1', 'https://console.cfff.fudan.edu.cn:080/token/v1',
    'https://console.cfff.fudan.edu.cn:65536/token/v1', 'http://0.0.0.0/v1', 'http://169.254.169.254/latest',
    'http://224.0.0.1/v1', 'http://127.000.0.1/v1', 'http://2130706433/v1', 'http://0x7f000001/v1',
    'https://example.invalid/' + 'a'.repeat(500),
  ]) {
    assert.throws(() => normalizeAllowedAiBaseUrl(invalid), AiError, invalid);
  }
  assert.throws(() => normalizeAllowedAiBaseUrls(Array.from({length:65}, (_,i)=>'https://s'+i+'.example.invalid/v1')), AiError);

  let dnsCalls = 0;
  for (const blocked of [
    'http://console.cfff.fudan.edu.cn/token/v10',
    'http://console.cfff.fudan.edu.cn/other/v1',
    'http://console.cfff.fudan.edu.cn/token/v1/../admin',
    'http://console.cfff.fudan.edu.cn:8080/token/v1',
    'http://console.cfff.fudan.edu.cn.evil.example/token/v1',
    'https://api.openai.com/v1',
  ]) {
    const ai = createLocalAiAssistant({baseUrl: blocked, resolve: () => { dnsCalls++; }});
    await assert.rejects(ai.listModels(), /局域网地址/, blocked);
  }
  assert.equal(dnsCalls, 0);

  // Default Fudan URLs pass apiBase() and trigger DNS verification, rejecting unroutable DNS answers.
  for (const allowedUrl of [
    'http://console.cfff.fudan.edu.cn/token/v1',
    'https://console.cfff.fudan.edu.cn/token/v1',
    'http://console.cfff.fudan.edu.cn/token',
  ]) {
    for (const badRecord of [
      {family: 4, address: '0.0.0.0'},
      {family: 4, address: '169.254.169.254'},
      {family: 4, address: '224.0.0.1'},
      {family: 6, address: '::'},
      {family: 6, address: 'fe80::1'},
      {family: 6, address: 'ff02::1'},
      {family: 6, address: '::ffff:169.254.169.254'},
    ]) {
      const ai = createLocalAiAssistant({
        baseUrl: allowedUrl,
        resolve: () => [{family: 4, address: '203.0.113.10'}, badRecord],
      });
      await assert.rejects(ai.listModels(), /局域网地址/, allowedUrl + ' -> ' + badRecord.address);
    }
  }

  // Empty allowlist still permits loopback/private LAN and rejects Fudan URL.
  const privateOnly = createLocalAiAssistant({
    baseUrl: 'http://console.cfff.fudan.edu.cn/token/v1',
    allowedBaseUrls: [],
    resolve: () => { assert.fail('must not resolve when excluded from allowlist'); },
  });
  await assert.rejects(privateOnly.listModels(), /局域网地址/);

  // Routable public IPv4 / IPv6 records pass pinAddress() (network unreachable/refused only after pinning).
  for (const record of [{family: 4, address: '203.0.113.10'}, {family: 6, address: '2001:db8::10'}]) {
    let sawHost;
    const ai = createLocalAiAssistant({
      baseUrl: 'http://console.cfff.fudan.edu.cn/token/v1',
      resolve: host => { sawHost = host; return [record]; },
    }, {idleTimeoutMs: 250});
    const abort = AbortSignal.timeout(80);
    await assert.rejects(ai.listModels({signal: abort}), err => err instanceof AiError && !/白名单|局域网地址/.test(err.message));
    assert.equal(sawHost, 'console.cfff.fudan.edu.cn');
  }

  // Dual-stack pinned records fall back from unreachable ::1 to listening 127.0.0.1 without second DNS lookup.
  const requests = [];
  const port = await listen(t, (req, res) => {
    requests.push({url: req.url, host: req.headers.host, auth: req.headers.authorization});
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({data: [{id: 'fudan-mock-model'}]}));
  });
  const logs = createRuntimeLogger();
  const apiKey = 'sk-fudan-fixture-999';
  let resolveCount = 0;
  const dualStackAi = createLocalAiAssistant({
    baseUrl: 'http://console.cfff.fudan.edu.cn:' + port + '/token',
    apiKey,
    allowedBaseUrls: ['http://console.cfff.fudan.edu.cn:' + port + '/token/v1'],
    rememberSecret: v => logs.rememberSecret(v),
    onLog: (...args) => logs.onLog(...args),
    resolve: (host, options) => {
      resolveCount++;
      assert.equal(host, 'console.cfff.fudan.edu.cn');
      assert.equal(options.all, true);
      return [{family: 6, address: '::1'}, {family: 4, address: '127.0.0.1'}];
    },
  });
  assert.deepEqual(await dualStackAi.listModels(), ['fudan-mock-model']);
  assert.equal(resolveCount, 1);
  assert.equal(requests[0].url, '/token/v1/models');
  assert.equal(requests[0].host, 'console.cfff.fudan.edu.cn:' + port);
  assert.equal(requests[0].auth, 'Bearer ' + apiKey);
  for (const output of [logs.exportText('all'), logs.exportText('warn')]) {
    assert.ok(!output.includes(apiKey));
    assert.ok(!output.includes('console.cfff.fudan.edu.cn'));
  }
});

test('429 retries the current batch and model parameter fallbacks persist across later batches', async t => {
  const attempts = [], progress = [];
  const port = await listen(t,async (req,res)=>{
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw);
    attempts.push(payload);
    if (attempts.length === 1) return res.writeHead(429,{'Retry-After':'0'}).end();
    if ('temperature' in payload) return res.writeHead(400).end(JSON.stringify({error:{code:'unsupported_parameter',param:'temperature'}}));
    if ('stream' in payload) return res.writeHead(400).end(JSON.stringify({error:{message:'stream is not supported'}}));
    const items = JSON.parse(payload.messages[1].content);
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({items})}}]}));
  });
  const ai = createLocalAiAssistant({baseUrl:'http://127.0.0.1:'+port,model:'paper'});
  const result = await ai.organizeDetailed(bundle,{onProgress:e=>progress.push(e)});
  assert.deepEqual(result.bundle,bundle);
  assert.ok(progress.some(e=>e.type==='retry_wait' && e.waitMs===0));
  assert.equal(attempts.length,5);
  assert.deepEqual(attempts[0],attempts[1]);
  assert.ok(attempts.slice(3).every(p=>!('temperature' in p) && !('stream' in p)));
});

test('context limits split only the rejected batch for both modes, with no lost or duplicated input', async t => {
  const accepted = [];
  const port = await listen(t,async (req,res)=>{
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const input = JSON.parse(JSON.parse(raw).messages[1].content);
    const items = input.items ?? input;
    if (items.length > 1) return res.writeHead(400).end('{"error":{"code":"context_length_exceeded"}}');
    accepted.push(items[0].text);
    const answer = input.items ? {procedure:items.map(i=>({kind:'paragraph',text:i.text}))} : {items};
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(answer)}}]}));
  });
  const source = {metadata:{},materialsRows:[],media:[],auditNotes:[],procedureHtml:'<p>Fold</p><p>Press</p><p>Open</p>',resultsHtml:''};
  const ai = createLocalAiAssistant({baseUrl:'http://127.0.0.1:'+port,model:'paper'});
  const polished = await ai.organizeDetailed(source);
  assert.equal(polished.summary.unchanged,3);
  const arranged = await ai.structureDetailed(source);
  assert.deepEqual(arranged.blocks.procedureBlocks.map(b=>b.text),['Fold','Press','Open']);
  assert.deepEqual(accepted,['Fold','Press','Open','Fold','Press','Open']);
});

test('unknown 400 stops at its batch, preserves completed polish and never exposes the provider message', async t=>{
  const marker = 'fictional-provider-detail';
  const logger = createRuntimeLogger();
  let count = 0;
  const port = await listen(t,async (req,res)=>{
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (++count === 2) return res.writeHead(400).end(JSON.stringify({error:{message:marker}}));
    const items = JSON.parse(JSON.parse(raw).messages[1].content);
    items.forEach(i=>{i.text += ' edited';});
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({items})}}]}));
  });
  const committed = [];
  const ai = createLocalAiAssistant({baseUrl:'http://127.0.0.1:'+port,model:'paper',onLog:logger.onLog});
  await assert.rejects(ai.organizeDetailed(bundle,{onProgress:e=>{if (e.type==='batch_done') committed.push(e.bundle);}}),
    e=>e.code==='BAD_REQUEST' && /第 2 .*HTTP 400/.test(e.message) && !e.message.includes(marker));
  assert.equal(count,2);
  assert.equal(committed.length,1);
  assert.equal(committed[0].metadata.title,bundle.metadata.title+' edited');
  assert.equal(committed[0].procedureHtml,bundle.procedureHtml);
  assert.match(logger.exportText(),/"reason":"BAD_REQUEST"/);
  assert.ok(!logger.exportText().includes(marker));
});

test('rate-limit backoff is bounded, observes long Retry-After and can be cancelled', async t=>{
  let hits = 0, seconds = '0', quota = false;
  const port = await listen(t,(_req,res)=>{
    hits++;
    res.writeHead(429,{'Retry-After':seconds}).end(quota?'{"error":{"code":"insufficient_quota"}}':'{}');
  });
  const ai = createLocalAiAssistant({baseUrl:'http://127.0.0.1:'+port,model:'paper'});
  await assert.rejects(ai.organizeDetailed(bundle),e=>e.code==='RATE_LIMIT');
  assert.equal(hits,3);
  seconds = '90';
  await assert.rejects(ai.organizeDetailed(bundle),e=>e.code==='RATE_LIMIT');
  assert.equal(hits,4);
  seconds = '10';
  const controller = new AbortController();
  await assert.rejects(ai.organizeDetailed(bundle,{signal:controller.signal,onProgress:e=>{
    if (e.type==='retry_wait') controller.abort();
  }}),e=>e.code==='ABORTED');
  assert.equal(hits,5);
  quota = true;
  await assert.rejects(ai.organizeDetailed(bundle),e=>e.code==='QUOTA');
  assert.equal(hits,6);
});

test('Windows campus key can be reopened by a fresh DPAPI store using the same profile', {skip:process.platform!=='win32'}, async t=>{
  const dir=await workDir(t);
  const filePath=path.join(dir,'campus-ai.dpapi.json');
  const value={apiKey:'fake-demo-key-01',model:'glm-5.3-flash',baseUrl:DEFAULT_ALLOWED_AI_BASE_URLS[0]};
  const store=createAiKeyStore({filePath});
  try {
    assert.equal(await store.has(),false);
    await store.save(value);
    const envelope=await readFile(filePath,'utf8');
    assert.ok(!envelope.includes(value.apiKey) && !envelope.includes(Buffer.from(JSON.stringify(value)).toString('base64')));
    assert.deepEqual(Object.keys(JSON.parse(envelope)),['version','encrypted']);
    assert.deepEqual(await createAiKeyStore({filePath}).load(),value);
    await assert.rejects(store.save({...value,apiKey:'two\nlines'}),/无效/);
    assert.deepEqual(await store.load(),value);
  } finally {await store.clear();}
  assert.equal(await store.load(),null);
});

test('macOS keeps login and campus key under separate services and off the command line',async()=>{
  const passwords=new Map();
  const apiKey='fictional-campus-example';
  const provider=async ({command,args,stdin})=>{
    assert.equal(command,'/usr/bin/osascript');
    assert.ok(!args.join(' ').includes(apiKey));
    const [op,id]=args.slice(-2);
    if(op==='has') return passwords.has(id)?'present':'missing';
    if(op==='load') return passwords.get(id) ?? 'missing';
    if(op==='save') passwords.set(id,stdin);
    if(op==='clear') passwords.delete(id);
    return 'ok';
  };
  const options={platform:'darwin',provider};
  const login=createCredentialStore(options),key=createAiKeyStore(options);
  const account={account:'paper',password:'demo-only'};
  const settings={apiKey,baseUrl:DEFAULT_ALLOWED_AI_BASE_URLS[1],model:''};
  await login.save(account); await key.save(settings);
  assert.equal(passwords.size,2);
  assert.deepEqual(await createAiKeyStore(options).load(),settings);
  await key.clear();
  assert.equal(await key.has(),false);
  assert.deepEqual(await login.load(),account);
  assert.throws(()=>createAiKeyStore({platform:'linux'}),/不支持/);
});
