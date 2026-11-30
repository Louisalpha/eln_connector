import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCredentialStore } from '../src/credential-store.mjs';
import { createAuthSession } from '../src/ineln-auth.mjs';
import { publishDocxHeadless } from '../src/ineln-headless-publisher.mjs';
import { createInElnClient } from '../src/ineln-protocol.mjs';
import { prepareAttachments, uploadAttachment } from '../src/ineln-targets-attachments.mjs';
import { createRuntimeLogger } from '../src/runtime-logger.mjs';
import { makeMock, expId } from './fixtures/ineln-mock.mjs';

const testDir = fileURLToPath(new URL('.', import.meta.url));
const record = 'UNPUBLISHED_SECRET_PROTEIN_XYZ';
const credentials = {account:'paper-operator', password:'Pass!12345', mfaKey:'fake-mfa-key-initial'};
const cookie = 'PHPSESSID=fake_sess_987';
const origin = 'http://127.0.0.1:17555';

// Check the callback boundary as well as both exports: the logger must never be
// the first line of defence against an accidental raw body or dynamic key.
function capture() {
  const logger = createRuntimeLogger();
  const calls = [], secrets = new Set();
  const hooks = {
    rememberSecret(value) { secrets.add(value); logger.rememberSecret(value); },
    onLog(...args) { calls.push(args); logger.onLog(...args); },
  };
  function privateValues(...values) {
    for (const output of [JSON.stringify(calls), logger.exportText('all'), logger.exportText('warn')]) {
      for (const value of values) assert.ok(!output.includes(value), 'private fixture appeared in diagnostics');
    }
  }
  return {hooks,logger,secrets,privateValues};
}

test('Plug and ELN logging registers session secrets, exposes MFA and HTTP outcomes, and emits only fixed response keys', async () => {
  const {hooks,logger,secrets,privateValues} = capture();
  const rotated = 'fake-mfa-key-rotated';
  let acceptCode = false;
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url), route = parsed.searchParams.get('r');
    if (parsed.pathname === '/site/login-account') {
      return new Response('var LDAP_CHECK = "0"', {headers:{'Set-Cookie':cookie+'; Path=/'}});
    }
    if (parsed.pathname === '/site/login') {
      if (!init.body.get('mfaCodeInfo[code]')) return Response.json({
        status:0,data:{mfaVF:true,isVerifyCodeSend:true,email:'paper-mail@example.invalid',codeInfo:{ticket:'secret-mail-challenge'}},
      });
      return Response.json(acceptCode ? {status:1,data:{mfa_key:rotated}} : {status:0,data:{email_verify:false}});
    }
    if (!route) return new Response('paper', {headers:{'Set-Cookie':'integle_session=fake-cookie-eln; Path=/'}});
    if (route === 'site/is-login') return Response.json({status:1});
    return Response.json({status:0,code:403,[record]:record,data:{body:record}});
  };
  const authSession = createAuthSession({elnBase:origin,authBase:origin,credentials,fetchImpl,...hooks});
  assert.equal((await authSession.login()).mfaRequired,true);
  await assert.rejects(authSession.login({mfaCodeInfo:{code:'4829'}}), /验证码/);
  acceptCode = true;
  assert.deepEqual(await authSession.login({mfaCodeInfo:{code:'4829'}}), {authenticated:true});
  const client = createInElnClient({authSession,fetchImpl,...hooks});
  await assert.rejects(client.viewExperiment('fictional-page'), /rejected/);
  const hash = createHash('md5').update(credentials.password).digest('hex');
  const sensitive = [credentials.account,credentials.password,credentials.mfaKey,hash,'4829','fake_sess_987','fake-cookie-eln',rotated,'secret-mail-challenge'];
  for (const value of sensitive) assert.ok(secrets.has(value));
  privateValues(...sensitive,record,'paper-mail@example.invalid','fictional-page');
  const entries = logger.entries();
  for (const event of ['auth.start','auth.preflight','auth.login','auth.mfa','auth.failed','auth.sso','auth.check','auth.done','eln.failed']) {
    assert.ok(entries.some(e => e.event === event));
  }
  const response = entries.find(e => e.event === 'eln.response');
  assert.equal(response.meta.businessCode,403);
  assert.equal(response.meta.status,200);
  assert.equal(response.meta.route,'experiment/view-exp');
  assert.deepEqual(response.meta.responseKeys,['status','code','data']);
  assert.ok(logger.entries('warn').some(e => e.event === 'auth.mfa'));
});

test('publishing with an uncertain receipt logs verification and duplicate counts without draft or file names', async t => {
  const {hooks,logger,privateValues,secrets} = capture();
  const root = await mkdtemp(path.join(testDir,'.runtime-upload-'));
  const fileName = record+'.pdf', filePath = path.join(root,fileName);
  t.after(async () => { await unlink(filePath); await rmdir(root); });
  await writeFile(filePath,'fictional attachment');
  const mock = makeMock({existing:true});
  const fetchImpl = async (url,init) => {
    const route = new URL(url).searchParams.get('r');
    const response = await mock.handle(new Request(url,init));
    if (route === 'experiment/save-experiment') return new Response('');
    if (route === 'experiment/view-exp') {
      const json = await response.json();
      json.data.contentHtml = json.data.contentHtml.replace('Mock drawing.svg',fileName);
      return Response.json(json);
    }
    return response;
  };
  const result = await publishDocxHeadless({expId,baseUrl:origin,fetchImpl,...hooks, cookieHeader:cookie,
    attachSource:true,originalSourcePath:filePath, bundle:{metadata:{title:record,keywords:record},
      procedureHtml:'<p>'+record+'</p>',resultsHtml:'<p>'+record+'</p>',media:[],materialsRows:[[record,'','','','','']]}});
  assert.equal(result.verified,true);
  assert.deepEqual(result.attachmentsSkipped,[fileName]);
  assert.ok(secrets.has(cookie) && secrets.has('fake_sess_987'));
  const [item] = await prepareAttachments({attachSource:true,originalSourcePath:filePath});
  const uploadClient = {async requestDraftRoute(route, {body}) {
    if (route === 'upload/create-log') return {data:{[[...body.keys()][0]]:{status:1,fileInfo:{id:'77',file_name:fileName},notUploaded:[0]}}};
    return {status:1};
  }};
  assert.equal((await uploadAttachment(uploadClient,'11',item,hooks)).fileName,fileName);
  const entries = logger.entries();
  assert.equal(entries.find(e => e.event === 'publish.skipped').meta.count,1);
  assert.equal(entries.find(e => e.event === 'publish.receipt').meta.receiptConfirmed,false);
  assert.ok(entries.some(e => e.event === 'publish.readback' && e.meta.verified));
  assert.ok(entries.some(e => e.event === 'publish.done' && e.meta.verified));
  assert.ok(entries.some(e => e.event === 'attachment.upload' && e.meta.ok && e.meta.extension === '.pdf' && e.meta.bytes === item.fileSize));
  privateValues(record,fileName,cookie,'fake_sess_987',root,'fictional attachment');
});

test('credential store success and failure log only operation results and timings', async t => {
  const {hooks,logger,privateValues} = capture();
  const root = await mkdtemp(path.join(testDir,'.runtime-credentials-'));
  const filePath = path.join(root,'fictional.dpapi');
  const store = createCredentialStore({platform:'win32', filePath,...hooks,provider:({stdin}) => stdin});
  t.after(async () => { await store.clear(); await rmdir(root); });
  await store.save(credentials);
  assert.deepEqual(await store.load(),credentials);
  await writeFile(filePath,record);
  await assert.rejects(store.load());
  await store.clear();
  for (const event of ['credentials.save','credentials.load','credentials.clear']) assert.ok(logger.entries().some(e => e.event === event && e.meta.ok));
  assert.ok(logger.entries('warn').some(e => e.event === 'credentials.load' && e.level === 'error'));
  privateValues(record,...Object.values(credentials),filePath,Buffer.from(JSON.stringify(credentials)).toString('base64'));
});

test('reconnected draft diagnostics distinguish an already committed draft from a hidden-control conflict', async () => {
  for (const conflict of [false,true]) {
    const {hooks,logger,privateValues} = capture();
    const mock = makeMock({existing:true});
    let saves = 0;
    const session = {baseUrl:origin+'/',login:async () => ({authenticated:true}),ensureLogin:async () => {},
      renew:async () => {}, headerFor:() => cookie,ingest:() => {}, assertSafeResult:value => value};
    const fetchImpl = async (url,init) => {
      const route = new URL(url).searchParams.get('r');
      const response = await mock.handle(new Request(url,init));
      if (route === 'experiment/save-experiment') {
        saves++;
        return Response.json({status:302});
      }
      if (route === 'experiment/view-exp') {
        const value = await response.json();
        const opaqueRevision = conflict && saves ? record : 'fictional-original';
        value.data.contentHtml += '<input type="hidden" name="draft_revision" value="'+opaqueRevision+'">';
        return Response.json(value);
      }
      return response;
    };
    const attempt = publishDocxHeadless({expId,authSession:session,fetchImpl,...hooks,bundle:{
      metadata:{title:record},media:[],materialsRows:[],procedureHtml:'<p>'+record+'</p>',resultsHtml:'<p>'+record+'</p>'}});
    if (conflict) await assert.rejects(attempt);
    else assert.equal((await attempt).receiptRecovered,true);
    assert.equal(saves,1);
    const events = logger.entries();
    assert.ok(events.some(e => e.event === 'eln.renew' && e.level === 'warn'));
    assert.ok(events.some(e => e.event === 'eln.reconcile' && e.meta.hiddenControlsMatch === !conflict));
    if (conflict) assert.ok(events.some(e => e.event === 'publish.failed' && e.level === 'error'));
    else assert.ok(events.some(e => e.event === 'publish.receipt' && e.meta.receiptRecovered));
    privateValues(record,cookie,'fictional-original');
  }
});
