import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRuntimeLogger, emitLog } from '../src/runtime-logger.mjs';
import { startGuiServer } from '../src/local-gui-server.mjs';

test('the ring evicts in order, tracks retained severity counts and emits a header-only warning report', () => {
  const logger = createRuntimeLogger({maxEntries:3,appVersion:'1.0.1',nodeVersion:'v24.0.0',platform:'win32'});
  const empty = {total:0,warnCount:0,errorCount:0,dropped:0,oldestAt:null,newestAt:null};
  assert.deepEqual(logger.summary(),empty);
  logger.info('gui.start');
  assert.match(logger.exportText('warn'),/^# No warning or error entries recorded\.$/m);
  logger.warn('ai.fallback',undefined,{count:1});
  logger.error('auth.failed');
  logger.info('publish.done');
  logger.warn('publish.retry',undefined,{metrics:{count:2}});
  const all = logger.entries();
  assert.deepEqual(all.map(e => e.event),['auth.failed','publish.done','publish.retry']);
  assert.deepEqual(logger.summary(),{...empty,total:3,warnCount:1,errorCount:1,dropped:2,oldestAt:all[0].at,newestAt:all[2].at});
  assert.deepEqual(logger.entries('warn').map(e => e.level),['error','warn']);
  all[2].meta.metrics.count = 90;
  assert.equal(logger.entries('warn')[1].meta.metrics.count,2);
  const text = logger.exportText();
  for (const value of ['鹰谷实验记录助手','1.0.1','v24.0.0','win32','Scope: all','Total: 3','Dropped: 2']) assert.ok(text.includes(value));
  assert.match(text,/^\d{4}-\d{2}-\d{2}T[\d:.]+Z \[WARN\] \[publish\.retry\] [^\r\n]+ \{"metrics":\{"count":2\}\}$/m);
  assert.throws(() => logger.entries('errors'),/all.*warn/);
  assert.throws(() => logger.exportText(''),/all.*warn/);
  logger.clear();
  assert.deepEqual(logger.summary(),empty);
  const muted = createRuntimeLogger({maxEntries:0});
  muted.error('gui.failure');
  assert.deepEqual(muted.summary(),{...empty,dropped:1});
});

const secretText = 'UNPUBLISHED_SECRET_PROTEIN_XYZ';
const password = 'Pass!12345';
const cookie = 'PHPSESSID=fake_sess_987';
const apiKey = 'sk-fake-key-777';
const mfaKey = 'mfa-fake-private-key';
const mailCode = '4829';
const home = 'C:\\Users\\SecretTester\\Desktop\\exp.docx';
const digest = createHash('md5').update(password).digest('hex');
const homeNames = ['SecretTester','MacTester','LinuxTester'];
const sensitive = [secretText,password,cookie,'fake_sess_987',apiKey,mfaKey,digest,...homeNames,'exp.docx'];

test('untrusted prose, event names, nested keys, paths and credentials never reach either export', () => {
  const logger = createRuntimeLogger({extraSensitiveValues:[password,apiKey]});
  const attack = ['Cookie: '+cookie,'Set-Cookie: SID=unseen-cookie; Path=/','Authorization: Bearer unseen-bearer',
    'X-Local-Token: unseen-local-token','token=unseen-token','apiKey='+apiKey,'mfa_key='+mfaKey,
    'mfaKey='+mfaKey,'邮箱验证码 '+mailCode,'passwordHash='+digest,home,secretText,'/Users/MacTester/fake.pdf',
    '/home/LinuxTester/fake.pdf','\n[ERROR] forged-line'].join('\n');
  const unsafe = {text:secretText,password,cookie,authorization:attack,mfa_key:mfaKey,code:mailCode,
    title:secretText,materials:[secretText],annotations:[attack],reply:attack,chunk:attack,body:attack,
    rawText:secretText, messages:[attack],tempData:attack,resultsHtml:attack,attachmentName:secretText+'.pdf',
    [secretText]:secretText,toJSON() { throw Error('unexpected serialization'); }};
  let reads = 0;
  Object.defineProperty(unsafe,'count',{enumerable:true,get(){ reads++; return 1; }});
  const meta = {metrics:unsafe,details:{...unsafe,revision:Number(mailCode)},bytes:42,
    route:'/api/import?token='+apiKey,extension:secretText,responseKeys:['data',secretText,cookie,'status','my-project']};
  reads = 0;
  meta.summary = meta;
  logger.warn(secretText,attack,meta);
  logger.error('gui.failure',attack,meta);
  logger.rememberSecret(mailCode); // Also suppress an accidental numeric collision in an earlier metric.
  logger.rememberSecret(4828);
  logger.info('gui.request',undefined,{count:4828,route:'/api/import',status:200});
  assert.equal(reads,0);
  assert.equal(logger.entries()[2].meta.count,'[REDACTED]');
  assert.equal(logger.entries()[0].meta.details.revision,'[REDACTED]');
  for (const scope of ['all','warn']) {
    const log = logger.exportText(scope);
    for (const value of [...sensitive,mailCode,'unseen-', 'forged-line','my-project']) assert.ok(!log.includes(value),'private value in '+scope);
    assert.match(log,/<USER_HOME>/);
    assert.match(log,/\[REDACTED\]/);
    assert.match(log,/"responseKeys":\["status","data"\]/);
    assert.ok(!log.split('\n').some(line => !line.startsWith('#') && line.includes('"revision":4829')));
  }
  for (const path of [home,'/Users/MacTester/fake.pdf','/home/LinuxTester/fake.pdf']) {
    logger.info('runtime.event',path);
    assert.match(logger.entries().at(-1).message,/<USER_HOME>/);
  }
  let callback;
  emitLog((...args) => { callback=args; },'info','eln.response',meta);
  assert.equal(callback[3].extension,'other');
  for (const value of sensitive) assert.ok(!JSON.stringify(callback).includes(value));
  assert.doesNotThrow(() => emitLog(() => { throw Error(attack); },'info','gui.start'));
});

test('both log exports remain available during a live AI request and withhold imported records and login secrets', {timeout:15000}, async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const model = createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    started.resolve({key:req.headers.authorization, body:Buffer.concat(chunks).toString()});
    await release.promise;
    res.writeHead(503,{'Content-Type':'application/json'});
    res.end(JSON.stringify({message:secretText,password}));
  });
  model.listen(0,'127.0.0.1');
  await once(model,'listening');
  t.after(async () => {
    release.resolve();
    model.closeAllConnections();
    await new Promise(resolve => model.close(resolve));
  });
  const workRoot = await mkdtemp(fileURLToPath(new URL('.test-runtime-log-',import.meta.url)));
  const sessionKey = 'fictional-eln-session';
  async function fixtureAuth(url,init) {
    const {pathname,searchParams} = new URL(url);
    if (pathname === '/site/login-account') return new Response('login',{headers:{'Set-Cookie':cookie+'; Path=/'}});
    if (pathname === '/site/login') {
      assert.equal(init.body.get('password'),digest);
      if (!init.body.has('mfaCodeInfo[code]')) return Response.json({status:0,data:{mfaVF:true,isVerifyCodeSend:true,codeInfo:{ticket:mfaKey}}});
      assert.equal(init.body.get('mfaCodeInfo[code]'),mailCode);
      return Response.json({status:1,data:{mfa_key:mfaKey}});
    }
    if (searchParams.get('r') === 'site/is-login') return Response.json({status:1});
    return new Response('mock home',{headers:{'Set-Cookie':'integle_session='+sessionKey+'; Path=/'}});
  }
  const app = await startGuiServer({workRoot,localAppData:null,store:{has:async()=>false},
    connection:{authBase:'http://127.0.0.1:18760',baseUrl:'http://127.0.0.1:18761',fetchImpl:fixtureAuth},
    targets:async()=>({books:[],drafts:[]})});
  t.after(async () => { await app.close(); await rmdir(workRoot); });
  const {origin,searchParams} = new URL(app.url);
  const token = searchParams.get('token');
  const headers = {origin,'X-Local-Token':token};
  const post = (route,body) => fetch(origin+'/api/'+route,{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const get = (url) => fetch(origin+url,{headers,signal:AbortSignal.timeout(2500)});
  const imported = await fetch(origin+'/api/import',{method:'POST',headers:{...headers,'X-File-Name':encodeURIComponent(secretText+'.md')},
    body:'# '+secretText+'\n折叠 '+secretText+' 纸片。'});
  assert.equal(imported.status,200);
  assert.ok((await imported.json()).logSummary.total > 0);
  const challenge = await (await post('auth/test',{credentials:{account:'invented-account',password}})).json();
  assert.equal(challenge.mfaRequired,true);
  assert.equal((await (await post('mfa',{code:mailCode})).json()).connected,true);
  assert.equal((await fetch(origin+'/api/logs?token='+token)).status,403);
  assert.equal((await get('/api/logs?scope=bad')).status,400);
  const stream = await post('organize-stream',{mode:'structure',ai:{enabled:true,baseUrl:'http://127.0.0.1:'+model.address().port,model:secretText,apiKey}});
  try {
    const seen = await started.promise;
    assert.equal(seen.key,'Bearer '+apiKey);
    assert.ok(seen.body.includes(secretText));
    assert.equal((await post('credentials/status',{})).status,409);
    for (const scope of ['all','warn']) {
      const response = await get('/api/logs'+(scope === 'all' ? '' : '?scope=warn'));
      assert.equal(response.status,200);
      const report = await response.json();
      assert.equal(report.ok,true);
      assert.equal(report.scope,scope);
      assert.ok(report.summary.warnCount > 0);
      assert.ok(report.fileName.startsWith(scope === 'all' ? '鹰谷助手日志-全部-' : '鹰谷助手日志-告警与错误-'));
      assert.match(report.fileName,/^[^\\/:*?"<>|]+\.log$/);
      assert.match(report.content,/\[WARN\] \[auth\.mfa\]/);
      if (scope === 'all') assert.match(report.content,/\[gui\.import\]/);
      else assert.doesNotMatch(report.content,/\[INFO\]/);
      for (const value of [...sensitive,mailCode,token,sessionKey,'invented-account']) assert.ok(!report.content.includes(value));
    }
  } finally { release.resolve(); }
  assert.match(await stream.text(),/"type":"error"/);
  for (const scope of ['all','warn']) {
    const {content} = await (await get('/api/logs?scope='+scope)).json();
    assert.match(content,/\[ERROR\]/);
    for (const value of [...sensitive,mailCode,token,sessionKey]) assert.ok(!content.includes(value));
  }
});
