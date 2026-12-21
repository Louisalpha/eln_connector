import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import {Readable} from 'node:stream';
import {test} from 'node:test';
import {providerError} from '../src/ai-transport.mjs';
import {AiError, createLocalAiAssistant, DEFAULT_ALLOWED_AI_BASE_URLS} from '../src/local-ai-assistant.mjs';

const key='fake-access-token';
const privateDetail='private-refusal-text';
const page={pages:['data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=']};
const paper={metadata:{title:'纸片记录',keywords:''},procedureHtml:'',resultsHtml:'',media:[],materialsRows:[],auditNotes:[]};
const message=(content,refusal=null)=>({choices:[{message:{content,refusal},finish_reason:'stop'}]});
const delta=(content,finish_reason)=>({choices:[{delta:{content},finish_reason}]});
const stream=(...events)=>({sse:true,body:events.map(event=>'data: '+JSON.stringify(event)+'\r\n\r\n').join('')+'data: [DONE]\n\n'});

// Exercise the real transport and request policy without DNS or sockets.
function fixture(t,responses,model='fictional-model') {
  const requests=[],logs=[],waits=[];
  function request(url,options,respond) {
    return {
      on() {},
      end(bytes) {
        requests.push({path:url.pathname,method:options.method,stream:bytes && JSON.parse(bytes).stream});
        const {status=200,sse=false,body,contentType}=responses.shift() ?? {status:400,body:{}};
        const wire=Buffer.from(sse?body:JSON.stringify(body));
        const chunks=[];
        for(let at=0;at<wire.length;at+=13) chunks.push(wire.subarray(at,at+13));
        respond(Object.assign(Readable.from(chunks),{statusCode:status,
          headers:{'content-type':contentType ?? (sse?'text/event-stream; charset=utf-8':'application/json')}}));
      },
    };
  }
  t.mock.method(https,'request',request);
  t.mock.method(http,'request',request);
  const ai=createLocalAiAssistant({baseUrl:DEFAULT_ALLOWED_AI_BASE_URLS[1],apiKey:key,model,
    resolve:async()=>[{address:'192.0.2.27',family:4}],onLog:(...entry)=>logs.push(entry)},
    {retrySleep:async ms=>{waits.push(ms);}});
  t.after(()=>{
    assert.equal(responses.length,0);
    assert.deepEqual(waits,[]);
    assert.doesNotMatch(JSON.stringify(logs),/fake-access-token|private-refusal-text/);
  });
  return {ai,requests};
}

function filtered(error) {
  assert.ok(error instanceof AiError);
  assert.equal(error.code,'FILTERED');
  assert.match(error.message,/服务的内容审核拒绝了本批请求。/);
  assert.doesNotMatch(error.message,/fake-access-token|private-refusal-text/);
  return true;
}

test('explicit policy refusals take priority over HTTP 403 permissions, quota and retry hints', async t=>{
  const replies=[
    {error:{code:'content_policy_violation',message:'quota exhausted '+privateDetail}},
    {error:{type:'content_filter',message:key}},
    {error:{innererror:{code:'ResponsibleAIPolicyViolation'},message:privateDetail}},
    {error:{message:'content_policy_violation: '+privateDetail}},
  ];
  const {ai,requests}=fixture(t,replies.map(body=>({status:403,body})));
  for(const _ of replies) await assert.rejects(ai.organizeDetailed(paper),filtered);
  assert.equal(requests.length,replies.length);
  assert.equal(providerError(403,'{"error":{"code":"invalid_api_key"}}').code,'AUTH');
  assert.equal(providerError(403,'{"error":{"message":"余额不足"}}').code,'QUOTA');
  assert.equal(providerError(429,'{"error":{"code":"content_filter"}}','0').code,'FILTERED');
});

test('a successful HTTP status never masks structured refusal fields on image responses', async t=>{
  const replies=[
    {error:{code:'content_filter',message:privateDetail}},
    {error:{type:'content_policy_violation',status:403,message:key}},
    {choices:[{finish_reason:'error',error:{type:'content_filter',message:privateDetail}}]},
    message(null,privateDetail),
    message(null,{code:'content_policy_violation',message:privateDetail}),
    message('{"text":"不会应用的结果"}',privateDetail),
    message([{type:'refusal',refusal:privateDetail}]),
    {choices:[{finish_reason:'content_filter',message:{content:'{}'}}]},
  ];
  const {ai,requests}=fixture(t,replies.map(body=>({body})));
  for(const _ of replies) await assert.rejects(ai.reviewImage(page),filtered);
  assert.equal(requests.length,replies.length);
  assert.ok(requests.every(r=>r.stream===false));
});

test('late SSE refusals discard partial answers and never retry or complete a batch', async t=>{
  const replies=[
    {error:{code:'content_filter',message:privateDetail}},
    {error:{code:'content_policy_violation',status_code:429,message:key}},
    {choices:[{delta:{refusal:privateDetail}}]},
    message(null,privateDetail),
    {choices:[{finish_reason:'content_filter'}]},
  ];
  const {ai,requests}=fixture(t,replies.map(event=>stream(delta('{"texts":["更改后的纸片"]}'),event)));
  const events=[];
  for(const _ of replies) {
    await assert.rejects(ai.organizeDetailed(paper,{onProgress:e=>events.push(e)}),filtered);
  }
  assert.equal(requests.length,replies.length);
  assert.ok(requests.every(r=>r.stream===true));
  assert.ok(!events.some(e=>e.type==='batch_done'||e.type==='retry_wait'));
  assert.doesNotMatch(JSON.stringify(events),/fake-access-token|private-refusal-text/);
  assert.equal(paper.metadata.title,'纸片记录');
});

test('a gateway streaming a refusal to a non-streaming image request still stops after one attempt', async t=>{
  const {ai,requests}=fixture(t,[stream({error:{code:'content_filter',message:privateDetail}})]);
  await assert.rejects(ai.reviewImage(page),filtered);
  assert.equal(requests.length,1);
  assert.equal(requests[0].stream,false);
});

test('gateway status and mismatched response types cannot turn a refusal into a retryable failure', async t=>{
  const body={error:{code:'content_policy_violation',message:privateDetail}};
  const {ai,requests}=fixture(t,[
    {status:503,body},
    {contentType:'text/event-stream',body},
    {...stream(body),contentType:'application/json'},
  ]);
  for(let i=0;i<3;i++) await assert.rejects(ai.organizeDetailed(paper),filtered);
  assert.equal(requests.length,3);
});

test('ordinary JSON and streamed text can mention refusal tokens or quote provider errors', async t=>{
  const text='纸面写着 content_policy_violation、内容审核、refusal 和 {"error":{"code":"content_filter"}}。';
  const value={text,questions:[]};
  assert.equal(providerError(403,JSON.stringify(message(text))).code,'AUTH');
  const {ai,requests}=fixture(t,[
    {body:message(JSON.stringify(value))},
    {body:message(JSON.stringify(value),'  ')},
    stream(delta(JSON.stringify({texts:[text]}),'stop')),
  ]);
  assert.deepEqual(await ai.reviewImage(page),value);
  assert.deepEqual(await ai.reviewImage(page),value);
  const result=await ai.organizeDetailed({...paper,metadata:{title:text,keywords:''}});
  assert.equal(result.summary.unchanged,1);
  assert.equal(result.bundle.metadata.title,text);
  assert.equal(requests.length,3);
});

test('an active model lookup without a usable ID reports INVALID_MODEL and the operation-specific diagnostic', async t=>{
  const {ai,requests}=fixture(t,[
    {body:{data:[]}},
    {body:{data:[null,{id:42},{id:' '},{id:'line\nbreak'},{id:key}]}},
    {body:{data:[]}},
    {body:{data:[]}},
    {body:{data:{id:'unusable'}}},
    {body:{data:[{id:'paper'},{id:'paper'},{id:'content_filter'}]}},
  ],'');
  const invalid={name:'AiError',code:'INVALID_MODEL',message:'未找到可用的 AI 模型。'};
  await assert.rejects(ai.listModels(),invalid);
  await assert.rejects(ai.organizeDetailed(paper),invalid);
  await assert.rejects(ai.structureDetailed(paper),invalid);
  await assert.rejects(ai.reviewImage({text:'本次只追问文字。'}),{...invalid,message:'未找到可用于追问的校内模型。'});
  await assert.rejects(ai.listModels(),{...invalid,message:'无法读取 AI 模型列表。'});
  assert.deepEqual(await ai.listModels(),['paper','content_filter']);
  assert.deepEqual(await createLocalAiAssistant({enabled:false}).listModels(),[]);
  assert.equal(requests.length,6);
  assert.ok(requests.every(r=>r.method==='GET' && r.path.endsWith('/models')));
});
