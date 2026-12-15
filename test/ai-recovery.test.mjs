import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import test from 'node:test';
import {providerError} from '../src/ai-transport.mjs';
import {createLocalAiAssistant} from '../src/local-ai-assistant.mjs';
import {createRuntimeLogger} from '../src/runtime-logger.mjs';
import {bundleToBlocks} from '../src/record-blocks.mjs';
import {allBlocks} from '../src/record-sections.mjs';

const source={metadata:{title:'Paper bridge',keywords:''},materialsRows:[],media:[],auditNotes:[],
  procedureHtml:'<p>Fold.</p><p>Press.</p><p>Look.</p>',resultsHtml:''};
const json=(res,content)=>res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(content)},finish_reason:'stop'}]}));
const chunk=(res,delta,finish_reason)=>res.write('data: '+JSON.stringify({choices:[{delta,finish_reason}]})+'\r\n\r\n');
const route=input=>({procedure:input.items.filter(x=>x.sourceId).map(({sourceId})=>({sourceId}))});
async function fixture(t,handle,options={}) {
  const calls=[],logger=createRuntimeLogger();
  const server=http.createServer(async(req,res)=>{
    const body=[];
    for await (const chunk of req) body.push(chunk);
    const request=JSON.parse(Buffer.concat(body));
    const input=JSON.parse(request.messages.at(-1).content);
    calls.push({input,request});
    handle(res,input,calls.length,request);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const baseUrl='http://127.0.0.1:'+server.address().port+'/v1';
  const ai=createLocalAiAssistant({baseUrl,model:'paper',apiKey:'fictional-token',onLog:logger.onLog},options);
  return {calls,ai,logger};
}

test('distinguishes quota, retryable limits, context and permission errors without quoting server details',()=>{
  const scenarios=[
    [429,'本周累计已达到 Token 上限','QUOTA'], [403,'余额不足','QUOTA'],
    [429,'weekly quota exhausted','QUOTA'], [429,'Rate limit reached for requests per minute','RATE_LIMIT'],
    [400,'每分钟请求超限','RATE_LIMIT'], [400,'prompt is too long','CONTEXT_LIMIT'],
    [413,'','CONTEXT_LIMIT'],[422,'max_model_len','CONTEXT_LIMIT'],
    [400,'unsupported parameter: temperature','TEMPERATURE'],[400,'streaming not supported','STREAM'],
    [404,'','INVALID_MODEL'],[400,'Model unavailable','INVALID_MODEL'],
    [400,'request not valid','BAD_REQUEST'],[401,'','AUTH'],[403,'','AUTH'],[502,'','UPSTREAM'],
  ];
  for(const [status,reason,expected] of scenarios) {
    const error=providerError(status,JSON.stringify({error:{message:reason+' PRIVATE-TEXT'}}));
    assert.equal(error.code,expected,reason);
    assert.doesNotMatch(error.message,/PRIVATE-TEXT/);
  }
  const future=new Date(Date.now()+90000).toUTCString();
  assert.ok(providerError(429,'',future).waitMs>=88000);
  assert.equal(providerError(429,'','1.5').waitMs,1500);
  assert.equal(providerError(429,'{"error":{"retry_after":2.5}}').waitMs,2500);
  assert.equal(providerError(429,'{"retry_after_ms":"35000","error":"wait"}').waitMs,35000);
  assert.equal(providerError(429,'{"retry_after":8}','2').waitMs,2000);
  assert.equal(providerError(429,'{"error":{"retry_after":"ignored"}}').waitMs,undefined);
});

test('unhinted limits wait across a minute and never reset the completed portion',async t=>{
  const waits=[],events=[];
  const {ai,calls}=await fixture(t,(res,input,n)=>{
    if (n===2 || n===3) return res.writeHead(429).end('{}');
    json(res,route(input));
  },{retrySleep:async ms=>{waits.push(ms);}});
  const record={...source,procedureHtml:'<p>Paper.</p>'.repeat(60)};
  await ai.structureDetailed(record,{onProgress:e=>events.push(e)});
  assert.deepEqual(waits,[15000,45000]);
  assert.deepEqual(calls.map(({input})=>input.batch),[1,2,2,2]);
  assert.deepEqual(events.filter(e=>e.type==='batch_done').map(e=>e.batch),[1,2]);
});

test('honor a retry hint on the wire, then stop on a long cooldown without more requests',async t=>{
  const waits=[];
  const {ai,calls}=await fixture(t,(res,_input,n)=>{
    if (n===1) return res.writeHead(429,{'Retry-After':'40'}).end('{}');
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.end('data: {"error":{"code":429,"retry_after":75,"message":"PRIVATE"}}\n\n');
  },{retrySleep:async ms=>{waits.push(ms);}});
  await assert.rejects(ai.structureDetailed(source),e=>e.code==='RATE_LIMIT'&&e.inferenceError&&e.waitMs===75000&&
    /75 秒/.test(e.message)&&!e.message.includes('PRIVATE'));
  assert.deepEqual(waits,[40000]);
  assert.equal(calls.length,2);
});

test('an HTTP 200 stream reporting an inner 429 drops the unfinished answer before retry',async t=>{
  const {ai,calls,logger}=await fixture(t,(res,input,n)=>{
    res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Retry-After':'0'});
    if(n===1) {
      chunk(res,{content:'{"results":["P2"],"procedure":["P1","P3"]}'});
      return res.end('data: {"error":{"code":"429","message":"slow down PRIVATE-TEXT"}}'+'\n\n');
    }
    chunk(res,{reasoning_content:'PRIVATE-REASONING'});
    chunk(res,{content:JSON.stringify(route(input))},'stop');
    res.end();
  });
  const events=[];
  const result=await ai.structureDetailed(source,{onProgress:e=>events.push(e)});
  assert.equal(result.blocks.procedureBlocks.length,3);
  assert.equal(result.blocks.resultsBlocks.length,0);
  assert.equal(calls.length,2);
  assert.equal(events.filter(e=>e.type==='batch_done').length,1);
  assert.equal(events.find(e=>e.type==='retry_wait').reason,'RATE_LIMIT');
  assert.match(logger.exportText(),/ai.inference_error/);
  assert.doesNotMatch(logger.exportText()+JSON.stringify(events),/fictional-token|PRIVATE-TEXT|PRIVATE-REASONING/);
});

test('even valid JSON is incomplete if a stream ends before its stop marker',async t=>{
  const {ai,calls}=await fixture(t,(res,input)=>{
    res.setHeader('Content-Type','text/event-stream');
    chunk(res,{content:JSON.stringify(route(input))});
    res.end();
  });
  let accepted=0;
  await assert.rejects(ai.structureDetailed(source,{onProgress:e=>{if(e.type==='batch_done')accepted++;}}),
    e=>e.code==='INCOMPLETE_STREAM'&&/第 1/.test(e.message));
  assert.equal(calls.length,2);
  assert.equal(accepted,0);
});

test('embedded quota and filtered completions stop immediately without replacing the working copy',async t=>{
  const {ai,calls}=await fixture(t,(res,input,n)=>{
    res.end(n===1 ? '{"error":{"code":"insufficient_quota","message":"PRIVATE-TEXT"}}' :
      '{"choices":[{"finish_reason":"content_filter","message":{"content":"{}"}}]}');
  });
  await assert.rejects(ai.structureDetailed(source),e=>e.code==='QUOTA' && !e.message.includes('PRIVATE-TEXT'));
  await assert.rejects(ai.structureDetailed(source),e=>e.code==='FILTERED');
  assert.equal(calls.length,2);
});

test('a deadline still fires on an unending stream with heartbeats',async t=>{
  const {ai,calls}=await fixture(t,(res)=>{
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const timer=setInterval(()=>res.write(': ping\n\n'),10);
    res.on('close',()=>clearInterval(timer));
  },{idleTimeoutMs:300,requestTimeoutMs:120});
  await assert.rejects(ai.structureDetailed(source),e=>e.code==='TIMEOUT' && /超过/.test(e.message));
  assert.equal(calls.length,1);
});

test('a truncated completion splits an oversized singleton, retains every input character and clears the checkpoint',async t=>{
  const {ai,calls}=await fixture(t,(res,input,n)=>{
    if(n===1) return res.end('{"choices":[{"finish_reason":"length","message":{"content":"{}"}}]}');
    json(res,route(input));
  });
  const text='纸🌉'.repeat(150)+'终点';
  const checkpoints=[];
  const result=await ai.structureDetailed({...source,procedureHtml:'<p>'+text+'</p>'},{onCheckpoint:c=>checkpoints.push(c)});
  assert.equal(calls.length,3);
  assert.deepEqual(calls.slice(1).map(c=>c.input.items[0].sourceId),['P1.1','P1.2']);
  assert.equal(result.blocks.procedureBlocks.map(b=>b.text).join(''),text);
  assert.equal(result.blocks.procedureBlocks.every(b=>b.text.isWellFormed()),true);
  assert.equal(checkpoints[0].next,1);
  assert.equal(checkpoints.at(-1),null);
});

test('the last good polish checkpoint survives a second failure inside a newly split batch',async t=>{
  const body='fold '.repeat(120);
  const original={...source,procedureHtml:'<p>'+body+'</p>'};
  const {ai,calls}=await fixture(t,(res,input,n)=>{
    if (n===2 || n===4) return res.writeHead(400).end('Other failure');
    if (n===3) return res.writeHead(413).end();
    json(res,{items:input.map(({text,id})=>({id,text:text.replaceAll('fold','open')+'!'}))});
  });
  let checkpoint,preview;
  const options={onProgress:e=>{if(e.type==='batch_done')preview=e.bundle;},onCheckpoint:value=>{checkpoint=value;}};
  await assert.rejects(ai.organizeDetailed(original,options),e=>e.code==='BAD_REQUEST');
  assert.equal(checkpoint.next,1);
  assert.equal(preview.metadata.title,'Paper bridge!');
  assert.equal(preview.procedureHtml,original.procedureHtml);
  const previous=checkpoint;
  await assert.rejects(ai.organizeDetailed(preview,{...options,resumeFrom:checkpoint}),e=>e.code==='BAD_REQUEST');
  assert.equal(checkpoint,previous);
  assert.equal(checkpoint.entries.at(-1).parts.length,1);
  const done=await ai.organizeDetailed(preview,{...options,resumeFrom:checkpoint});
  assert.equal(checkpoint,null);
  assert.equal(calls.filter(c=>c.input[0].text==='Paper bridge').length,1);
  assert.equal(done.bundle.metadata.title,'Paper bridge!');
  assert.equal((done.bundle.procedureHtml.match(/open/g)??[]).length,120);
});

test('ID routing restores omissions in order, blocks fabricated IDs and keeps explicitly labelled plans out of results',async t=>{
  const {ai}=await fixture(t,res=>json(res,{procedure:['P1',{sourceId:'P3'},'P1',{sourceId:'P900'},{kind:'paragraph',text:'invented'}],
    results:['P4'],design:[{kind:'heading',text:'计划 1234'}]}));
  const result=await ai.structureDetailed({...source,procedureHtml:source.procedureHtml+'<p>实验设计：两座纸桥</p>'});
  assert.deepEqual(result.blocks.procedureBlocks.map(b=>b.id),['P1','P2','P3']);
  assert.equal(result.blocks.designBlocks[0].id,'P4');
  assert.doesNotMatch(JSON.stringify(result.blocks),/invented|1234|P900/);
  assert.match(result.warnings.join(' '),/漏分.*@P2/);
  assert.match(result.warnings.join(' '),/重复返回.*@P1/);
  assert.equal(result.blocks.resultsBlocks.length,0);
});

test('table routing sends a small preview and restores the original markup, links and values locally',async t=>{
  const html='<table><tr><th>组别</th><th>尺寸</th></tr>'+
    Array.from({length:500},(_,i)=>'<tr><td>Paper '+i+'</td><td><a href="/fold">'+i+'.50 mm</a></td></tr>').join('')+'</table>';
  const {ai,calls}=await fixture(t,res=>json(res,{design:['P1']}));
  const result=await ai.structureDetailed({...source,procedureHtml:html});
  const sent=calls[0].input.items[0];
  assert.equal(sent.tablePreviewOnly,true);
  assert.ok(sent.rows.length<=3);
  assert.ok(result.bundle.designHtml===html,'the complete linked table must move verbatim');
  assert.equal(result.numericCheck.reduced.length,0);
  assert.equal(allBlocks(bundleToBlocks(result.bundle)).length,1);
});

test('preserves duplicate source rows and different lots, rejects generated numbers and changed units',async t=>{
  const a=['纸','红','','','',''],b=['纸','蓝','','','',''];
  const {ai}=await fixture(t,(res,input)=>json(res,{...route(input),
    materialsRows:[a,b,['纸','','','','',''],['木','甲','','','',''],['纸','红','2 cm','','','']],
    title:'Paper 892',keywords:'999'}));
  const result=await ai.structureDetailed({...source,materialsRows:[a,b,a],procedureHtml:'<p>取纸 2 mm</p>'});
  assert.deepEqual(result.blocks.materialsRows,[a,b,a]);
  assert.deepEqual(result.bundle.metadata,source.metadata);
  assert.deepEqual(result.numericCheck,{novel:[],reduced:[],repeated:[]});
  assert.match(result.warnings.join(' '),/材料/);
});

test('routing-only mode never accepts invented prose, metadata, headings or table changes',async t=>{
  const {ai}=await fixture(t,res=>json(res,{title:'Changed',keywords:'new',materialsRows:[['invented']],
    purpose:[{kind:'heading',text:'fabricated'},'P1'],
    design:[{sourceId:'P2',kind:'table',columns:['Press'],rows:[['changed']]}],
    results:[{sourceId:'P3',text:'new text'}]}));
  const original={...source,procedureHtml:'<p>Fold <b>carefully</b>.</p><p>Press.</p><p>Look.</p>',materialsRows:[['Paper','','','','','']]};
  const result=await ai.structureDetailed(original,{routingOnly:true});
  assert.deepEqual(result.bundle.metadata,original.metadata);
  assert.deepEqual(result.bundle.materialsRows,original.materialsRows);
  assert.equal(result.bundle.purposeHtml,'<p>Fold <b>carefully</b>.</p>');
  assert.equal(result.bundle.designHtml,'<p>Press.</p>');
  assert.equal(result.bundle.resultsHtml,'<p>Look.</p>');
  assert.deepEqual(allBlocks(result.blocks),allBlocks(bundleToBlocks(original)));
});

test('routing-only mode keeps inconsistent fragments of a long paragraph together in its original location',async t=>{
  const {ai}=await fixture(t,(res,input,n)=>{
    if(n===1)return res.writeHead(413).end();
    json(res,{[n===2?'design':'results']:[input.items[0].sourceId]});
  });
  const original={...source,procedureHtml:'<p><b>'+'纸桥组'.repeat(160)+'</b></p>'};
  const result=await ai.structureDetailed(original,{routingOnly:true,onProgress:e=>{
    if(e.type==='batch_done')assert.equal(e.bundle.procedureHtml,original.procedureHtml);
  }});
  assert.match(result.warnings.join(' '),/长段/);
  assert.deepEqual(result.bundle.recordBlockIds.procedure,['P1']);
});
