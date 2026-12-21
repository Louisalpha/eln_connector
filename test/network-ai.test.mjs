import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import http from 'node:http';
import {tmpdir} from 'node:os';
import https from 'node:https';
import {Readable} from 'node:stream';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {AiError, createLocalAiAssistant, DEFAULT_ALLOWED_AI_BASE_URLS} from '../src/local-ai-assistant.mjs';
import {visionModel as campusVisionModel} from '../src/image-review.mjs';
import {cleanPages} from '../src/image-pages.mjs';
import {networkConfig} from '../src/network-ai.mjs';
import {startGuiServer} from '../src/local-gui-server.mjs';
import {parseHtml} from '../src/ineln-view.mjs';
import {compileTextBuffer} from '../src/pdf-record-compiler.mjs';

const external = Object.freeze({
  provider:'external', enabled:true, baseUrl:'https://provider.invalid/team/v1',
  apiKey:'fictional-external-key', model:'vendor/text:latest', visionModel:'@vendor/image-2',
});
const campus = Object.freeze({
  enabled:true, baseUrl:DEFAULT_ALLOWED_AI_BASE_URLS[1], campusOnly:true,
  apiKey:'fictional-campus-key', model:'deepseek-v4-flash',
});
const sample = {pages:cleanPages(['data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='])};
const pinned = [{family:4,address:'203.0.113.25'}, {family:6,address:'2001:db8::20'}];
const resolve = () => pinned;
const modelReply = (value, extra = {}) => ({
  choices:[{message:{content:JSON.stringify(value), ...extra}, finish_reason:'stop'}],
});

// Stub both transports and every hostname lookup. No DNS or real socket is used.
function intercept(t, responses) {
  const requests = [];
  function request(url, options, respond) {
    return {
      on() {},
      end(bytes) {
        const body = bytes && JSON.parse(bytes.toString('utf8'));
        requests.push({url, options, body});
        const {status = 200, value, headers = {}} = responses.shift() ?? {status:400, value:{}};
        const response = Readable.from([Buffer.from(JSON.stringify(value))]);
        respond(Object.assign(response, {statusCode:status, headers:{'content-type':'application/json', ...headers}}));
      },
    };
  }
  t.mock.method(https, 'request', request);
  t.mock.method(http, 'request', request);
  return requests;
}

test('external AI settings are HTTPS-only, pinned to one configured base and never inherit request overrides', () => {
  const safe = networkConfig({
    ...external, baseUrl:'HTTPS://PROVIDER.invalid:443/team/', apiKey:' ' + external.apiKey + ' ',
    allowedBaseUrls:['http://different.invalid/v1'], workflow:'classic', reasoningEffort:'max',
    onLog:()=>{}, resolve:()=>{}, fallback:campus, token:'fictional-token',
  });
  assert.deepEqual(safe, {...external, allowedBaseUrls:[external.baseUrl], workflow:'adaptive', reasoningEffort:'auto'});
  assert.deepEqual(networkConfig(safe), safe);
  assert.equal(Object.isFrozen(safe.allowedBaseUrls), true);
  assert.equal(networkConfig({...external, baseUrl:'https://provider.invalid:9443'}).baseUrl,
    'https://provider.invalid:9443/v1');
  assert.equal(networkConfig({...external, visionModel:external.model}).visionModel, external.model);
  assert.equal(DEFAULT_ALLOWED_AI_BASE_URLS.includes(external.baseUrl), false);
  for (const baseUrl of [
    'http://provider.invalid/v1', 'http://localhost:1234/v1', 'ftp://provider.invalid/v1', 'https://*.invalid',
    'https://name:fictional-secret@provider.invalid/v1', 'https://provider.invalid/v1?key=fictional-secret',
    'https://provider.invalid/v1#fragment', 'https://provider.invalid/v1/chat/completions', 'https://provider.invalid/v1/models',
    'https://provider.invalid/x/../v1','https://provider.invalid//v1','https://provider.invalid/%2f/v1',
    'https://provider.invalid:00080/v1', 'https://provider.invalid:65536/v1', 'https://169.254.169.254/v1',
    'https://0x7f000001/v1', 'https://127.01.0.1/v1', 'https://provider.invalid/' + 'a'.repeat(500),
    ...DEFAULT_ALLOWED_AI_BASE_URLS, 'https://console.cfff.fudan.edu.cn/token',
    'https://provider.invalid/' + external.apiKey + '/v1',
  ]) {
    assert.throws(() => networkConfig({...external,baseUrl}), error =>
      error instanceof AiError && error.code === 'EXTERNAL_CONFIG' && !/fictional-/.test(error.message));
  }
  for (const bad of [
    {enabled:false}, {provider:'campus'}, {campusOnly:true}, {useSavedKey:true}, {useSavedKey:'true'},
    {apiKey:''}, {apiKey:'key\r\nx-header: value'}, {apiKey:'a b'}, {apiKey:'x'.repeat(8193)},
    {model:''}, {model:'bad\nmodel'}, {model:external.apiKey}, {visionModel:null}, {visionModel:'x'.repeat(201)},
  ]) assert.throws(() => networkConfig({...external, ...bad}), AiError);
  assert.throws(() => createLocalAiAssistant({...external,baseUrl:'http://127.0.0.1:1234/v1'}), AiError);
});

test('external AI reads images only with the explicit vision model and uses the text model for follow-up', async t => {
  const first = {text:'A 16.90', questions:[]};
  const requests = intercept(t, [
    {value:modelReply(first)}, {value:modelReply({questions:[]})},
    {value:modelReply({items:[{id:0,text:'纸卡'}]})}, {value:modelReply(first)},
  ]);
  const hosts = [];
  const client = createLocalAiAssistant({...networkConfig(external), resolve:host => {hosts.push(host);return pinned;}});
  assert.deepEqual(await client.reviewImage(sample), first);
  await client.reviewImage({text:first.text, history:[{answer:'已核对'}]});
  await client.organizeDetailed({metadata:{title:'纸卡', keywords:''}});
  await createLocalAiAssistant({...campus, resolve, visionModel:external.visionModel}).reviewImage(sample);
  assert.deepEqual(hosts, Array(3).fill('provider.invalid'));
  assert.equal(requests.length, 4);
  assert.deepEqual(requests.map(r => r.body.model), [external.visionModel,external.model,external.model,campusVisionModel]);
  assert.equal(requests[0].body.messages[1].content[1].image_url.url, sample.pages[0]);
  assert.equal(requests[0].body.stream, false);
  assert.equal(requests[0].body.tools, undefined);
  assert.doesNotMatch(JSON.stringify(requests[1].body), /image_url|base64|data:image/);
  for (const {url, options, body} of requests.slice(0,3)) {
    assert.equal(url.href, external.baseUrl + '/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer ' + external.apiKey);
    assert.doesNotMatch(JSON.stringify(body), /fictional-|suggested-key/);
    assert.equal(options.agent, false);
    assert.equal(options.autoSelectFamily, true);
    const records = await new Promise((resolve, reject) => options.lookup('provider.invalid', {all:true},
      (error, values) => error ? reject(error) : resolve(values)));
    assert.deepEqual(records, pinned);
  }
  assert.equal(requests.at(-1).options.headers.Authorization, 'Bearer ' + campus.apiKey);
  assert.equal(requests.at(-1).url.hostname, 'console.cfff.fudan.edu.cn');
});

test('external AI cannot broaden the ordinary allowlist or bypass DNS checks and cancellation', async t => {
  const calls = intercept(t, []);
  await assert.rejects(createLocalAiAssistant({...external,provider:undefined,resolve}).listModels(), /局域网地址/);
  for (const address of ['169.254.169.254','0.0.0.0','224.0.0.1','::','fe80::1','::ffff:169.254.169.254']) {
    const client = createLocalAiAssistant({...external, resolve:()=>[...pinned,{family:address.includes(':')?6:4,address}]});
    await assert.rejects(client.reviewImage(sample), AiError);
  }
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(createLocalAiAssistant({...external,resolve}).reviewImage(sample,{signal:controller.signal}),
    error => error.code === 'ABORTED');
  assert.equal(calls.length, 0);
});

test('external adaptive routing reuses numbered source blocks and does not replay a prior campus model ID', async t => {
  const requests = intercept(t, [
    {value:modelReply({abstract:[1], procedure:[2], results:[3]})},
    {value:modelReply({reply:'原文保留。', patches:[]})},
  ]);
  const client = createLocalAiAssistant({...external,resolve});
  const source = compileTextBuffer('# 字卡检查\n想看两种纸的差别。\n折了 2 张纸。\n蓝纸先断了。',{fileName:'synthetic-private-title.md'});
  source.materialsRows = [['本机纸样','不发送批号','','','','']];
  const {bundle} = await client.structureDetailed(source);
  assert.match(bundle.procedureHtml, /2 张纸/);
  assert.match(bundle.resultsHtml, /蓝纸先断了/);
  assert.deepEqual(bundle.materialsRows, source.materialsRows);
  assert.doesNotMatch(JSON.stringify(requests[0].body), /不发送批号|synthetic-private-title|fictional-/);
  const chat = await client.chatRevise(bundle, {message:'检查一下，不要修改。',resumeFrom:{selected:campus.model}});
  assert.equal(chat.appliedCount, 0);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(({body}) => body.model === external.model));
});

test('external image errors never follow redirects, retry, expose secrets or accept model tool calls', async t => {
  const secret = external.apiKey;
  const calls = intercept(t, [
    {status:307, headers:{location:'https://other.invalid/target'}, value:secret},
    {status:401, value:{error:{message:secret}}},
    {status:503, value:{error:{message:secret}}},
    {value:modelReply({text:secret})},
    {value:modelReply({text:'纸卡'}, {tool_calls:[{name:'not-allowed'}]})},
  ]);
  const logs = [];
  const client = createLocalAiAssistant({...external,resolve,onLog:(...event) => logs.push(event)});
  for (const code of ['AI_ERROR','AUTH','UPSTREAM','INVALID_STRUCTURE','INVALID_STRUCTURE']) {
    await assert.rejects(client.reviewImage(sample), error =>
      error instanceof AiError && error.code === code && !error.message.includes(secret));
  }
  assert.equal(calls.length, 5);
  assert.ok(calls.every(call => call.url.hostname === 'provider.invalid'));
  assert.doesNotMatch(JSON.stringify(logs), /fictional-|provider\.invalid|image\/png/);
});

test('a manual model lookup uses only /models before selection, still requires separate keys and keeps image choice explicit', async t => {
  const requests = intercept(t, [
    {value:{data:[{id:external.model},{id:external.visionModel},{id:external.apiKey}]}},
    {value:modelReply({text:'蓝纸卡长 30 mm。',questions:[]})},
  ]);
  const saved = {baseUrl:campus.baseUrl,model:campus.model,apiKey:campus.apiKey};
  const app = await startGuiServer({
    workRoot:tmpdir(),localAppData:null,store:{},aiKeyStore:{load:async()=>saved,has:async()=>true},
    aiFactory:config=>createLocalAiAssistant({...config,resolve}),
    targets:async()=>assert.fail('unexpected ELN access'),
    publish:async()=>assert.fail('unexpected ELN access'),
  });
  t.after(()=>app.close());
  const {origin,hostname,searchParams}=new URL(app.url);
  assert.equal(hostname,'127.0.0.1');
  async function post(route,body,status=200) {
    const response=await fetch(origin+'/api/'+route,{method:'POST',redirect:'error',body:JSON.stringify(body),
      headers:{origin,'x-local-token':searchParams.get('token'),'content-type':'application/json'}});
    const raw=await response.text();
    assert.doesNotMatch(raw,/fictional-|list-only|base64/);
    assert.equal(response.status,status,route+' '+raw);
    return JSON.parse(raw);
  }
  const query={...external,model:'',visionModel:''};
  const read=ai=>({mode:'vision',shareImages:true,ai,...sample});
  const selected={...campus,useSavedKey:true,visionModel:external.visionModel};
  delete selected.apiKey;
  assert.deepEqual((await post('models',{ai:query})).models,[external.model,external.visionModel]);
  assert.equal(requests.length,1);
  assert.equal(requests[0].url.href,external.baseUrl+'/models');
  assert.equal(requests[0].options.headers.Authorization,'Bearer '+external.apiKey);
  assert.equal(requests[0].options.method,'GET');
  assert.equal(requests[0].body,null);
  await post('images/read',read(query),400);
  await post('models',{ai:{...query,apiKey:campus.apiKey}},400);
  await post('models',{ai:{...query,useSavedKey:true}},400);
  await post('models',{ai:{...selected,baseUrl:campus.baseUrl.replace('https:','http:')}},400);
  for(const visionModel of [123,'','bad\nid',campus.apiKey,'x'.repeat(201)]) {
    await post('images/read',read({...selected,visionModel}),400);
  }
  assert.equal(requests.length,1);
  const {imageReview}=await post('images/read',read(selected));
  assert.equal(imageReview.text,'蓝纸卡长 30 mm。');
  assert.equal(requests.length,2);
  assert.equal(requests[1].body.model,external.visionModel);
  assert.equal(requests[1].url.href,campus.baseUrl+'/chat/completions');
  assert.equal(requests[1].options.headers.Authorization,'Bearer '+campus.apiKey);
  assert.doesNotMatch(JSON.stringify(requests[1].body),/fictional-|list-only/);
});

const uiSource = await readFile(new URL('../ui/network-ai.js', import.meta.url), 'utf8');
const page = await readFile(new URL('../ui/index.html', import.meta.url), 'utf8');
function settings() {
  const controls = new Map(), events = new Map();
  let changed = 0;
  class Element {
    value = '';
    children = [];
    setAttribute(name,value) { this[name] = value; }
    replaceChildren(...nodes) { this.children = nodes; }
    focus() { this.focused = true; }
    input(value) { this.value = value; this.oninput?.(); }
    change(value) { this.value = value; this.onchange?.(); }
  }
  function collect(node) {
    const id=node.attrs?.id;
    if(id) {
      assert.equal(controls.has(id),false,'duplicate id: '+id);
      controls.set(id,Object.assign(new Element(),node.attrs));
    }
    node.children?.forEach(collect);
  }
  collect(parseHtml(page));
  const $ = id => controls.get(id);
  const root = {toggleAttribute(name,active) {this[name]=active;}};
  const factory = runInNewContext(uiSource.replace(/^export /gm,'') + '\ncreateNetworkSettings', {
    document:{documentElement:root,createElement:() => new Element()}, URL, addEventListener:(type, fn) => events.set(type, fn),
  });
  const view = factory({$, onChange:()=>changed++});
  return {$, view, root, events, changes:() => changed};
}

test('one manual API form never sends via a saved service by default and permits one model to handle both tasks', () => {
  const {$,view,root,events,changes} = settings();
  assert.equal(root['data-custom-api'],false);
  const address = $('aiBase'), key = $('aiKey');
  const details=page.match(/<details id="networkSettings">[\s\S]*?<\/details>/)[0];
  for (const field of ['aiBase','aiKey','aiModel','aiVisionModel']) assert.ok(details.includes('id="'+field+'"'));
  assert.doesNotMatch(details,/校内|外部|备用|优先|networkMode|externalKey|externalBase/);
  assert.equal(key.type,'password');
  assert.equal(key.autocomplete,'off');
  assert.equal(view.active(),false);
  assert.throws(view.config,/启用自选 API/);
  assert.equal(view.description(),'WorkBuddy');
  assert.equal(changes(),0);
  address.input('HTTPS://PROVIDER.invalid:443/team/');
  key.input(external.apiKey);
  assert.throws(view.toggle,/文字模型/);
  assert.deepEqual({...view.config('models')},{...external,model:'',visionModel:''});
  assert.equal(view.active(),false);
  $('aiModel').input(external.model);
  assert.throws(view.config,/启用自选 API/);
  assert.equal(view.toggle(),true);
  assert.equal(root['data-custom-api'],true);
  assert.deepEqual({...view.config()},{...external,visionModel:external.model});
  $('aiVisionModel').input(external.visionModel);
  assert.deepEqual({...view.config()},external);
  assert.equal(view.description(),'provider.invalid');
  assert.equal($('rememberKey').hidden,true);
  assert.equal($('effortField').hidden,true);
  assert.equal(view.toggle(),false);
  assert.equal(key.value,'');
  assert.equal(view.description(),'WorkBuddy');
  key.input(external.apiKey);
  view.toggle();
  events.get('pagehide')();
  assert.equal(root['data-custom-api'],false);
  assert.equal(key.value,'');
  assert.equal(view.active(),false);
  assert.throws(view.config,/启用自选 API/);
  assert.ok(changes()>=8);
  assert.doesNotMatch($('apiNotice').textContent,/fictional-|provider\.invalid/);
});

test('switching any part of a destination invalidates the model choices, key, and previous permission', () => {
  const {$,view} = settings();
  const address=$('aiBase'), key=$('aiKey');
  address.input(external.baseUrl);
  key.input(external.apiKey);
  $('aiModel').input(external.model);
  $('aiVisionModel').input(external.visionModel);
  view.toggle();
  const revision=view.revision();
  address.input('https://provider.invalid/other/v1');
  assert.ok(view.revision()>revision);
  assert.equal(view.active(),false);
  assert.equal(key.value,'');
  assert.equal($('aiModel').value,'');
  assert.equal($('aiVisionModel').value,'');
  key.input(external.apiKey);
  address.value = 'https://third.invalid/v1'; // No input event.
  assert.throws(()=>view.config('models'),/Key/);
  assert.equal(key.value,'');
  key.input(external.apiKey);
  $('clearApiKey').onclick();
  assert.equal(key.value,'');
  assert.equal(key.focused,true);
  assert.throws(()=>view.config('models'),/Key/);
});

test('late credential replies cannot replace a newer address or its key, and model errors are translated by exact message only', () => {
  const {$,view} = settings();
  const response={saved:true,baseUrl:campus.baseUrl,model:campus.model};
  $('aiBase').input(external.baseUrl);
  $('aiKey').input(external.apiKey);
  $('aiModel').input(external.model);
  view.keyStatus(response,true);
  view.keyStatus(response);
  assert.equal($('aiBase').value,external.baseUrl);
  assert.equal($('aiKey').value,external.apiKey);
  assert.equal($('aiModel').value,external.model);
  assert.equal(view.active(),false);
  const error='校内模型未返回有效的图片核对结果，请重试或手动核对。';
  assert.doesNotMatch(view.errorText(error),/校内/);
  assert.equal(view.errorText('原话 '+error),'原话 '+error);
  assert.equal(view.errorText('校内、外部与备用纸卡'),'校内、外部与备用纸卡');
});

test('restoring a saved or temporary key never activates the API and pins it to the exact address', () => {
  for(const temporary of [false,true]) {
    const {$,view}=settings();
    const baseUrl=campus.baseUrl.replace('https:','http:');
    view.keyStatus({saved:true,baseUrl,model:campus.model,temporary},true);
    assert.equal($('aiKey').value,'');
    assert.equal($('aiBase').value,baseUrl);
    assert.equal($('aiModel').value,campus.model);
    assert.equal($('storedKey').hidden,false);
    assert.match($('addressHint').textContent,/HTTP.*未加密/);
    assert.equal($('imageHttp').hidden,true);
    assert.equal(view.active(),false);
    assert.throws(view.config,/启用自选 API/);
    const ai=view.config('models');
    assert.equal(ai.useSavedKey,true);
    assert.ok(!('apiKey' in ai));
    assert.equal(view.active(),false);
    $('aiVisionModel').input(external.visionModel);
    view.toggle();
    assert.equal($('imageHttp').hidden,false);
    assert.equal(view.config().visionModel,external.visionModel);
    assert.equal(view.config().model,campus.model);
    assert.ok(!('backup' in view.config()));
    $('aiBase').change(campus.baseUrl);
    assert.equal($('imageHttp').hidden,true);
    assert.equal($('storedKey').hidden,true);
    assert.equal($('rememberKey').hidden,temporary);
    assert.throws(()=>view.config('models'),/Key/);
    $('aiBase').change(baseUrl);
    assert.equal($('storedKey').hidden,false);
    assert.equal($('aiModel').value,campus.model);
    assert.equal(view.active(),false);
    view.keyStatus({saved:false});
    assert.throws(()=>view.config('models'),/Key/);
  }
});

test('the API form shows original configured addresses and usable models, de-duplicates suggestions, and rejects malformed URLs', () => {
  const {$,view}=settings();
  view.addresses([campus.baseUrl,'https://other.invalid/path/',external.baseUrl,external.baseUrl,'http://invalid.invalid']);
  assert.deepEqual(Array.from($('apiAddresses').children,x=>x.value),
    [...DEFAULT_ALLOWED_AI_BASE_URLS].reverse().concat(['https://other.invalid/path/v1',external.baseUrl]));
  $('aiBase').input(external.baseUrl);
  assert.equal(view.modelsList(['',undefined,external.model,external.model,'bad\nid',external.visionModel],external.model),2);
  assert.equal($('aiModel').value,external.model);
  assert.deepEqual(Array.from($('apiModels').children,x=>x.value),[external.model,external.visionModel]);
  for (const bad of [
    'http://provider.invalid', 'https://x:y@provider.invalid', 'https://provider.invalid/v1#fragment',
    'https://provider.invalid/path/../v1', 'https://provider.invalid/foo//v1', 'https://provider.invalid/v1/models',
    'https://provider.invalid/?token=secret','https://169.254.169.254','https://0x7f000001',
    'https://console.cfff.fudan.edu.cn/unknown','https://console.cfff.fudan.edu.cn/token',
    'https://provider.invalid/'+external.apiKey+'/v1',
  ]) {
    $('aiBase').input(bad);
    $('aiKey').input(external.apiKey);
    $('aiModel').input(external.model);
    assert.throws(view.toggle,error=>!error.message.includes('fictional-'));
    assert.throws(()=>view.config('models'));
    assert.equal(view.active(),false);
    assert.equal(view.description(),'WorkBuddy');
  }
});
