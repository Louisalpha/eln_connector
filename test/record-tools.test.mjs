import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { createLocalAiAssistant } from '../src/local-ai-assistant.mjs';
import { compileTextBuffer } from '../src/pdf-record-compiler.mjs';
import { compileDocxBuffer } from '../src/docx-record-compiler.mjs';
import { stationeryDocx } from './fixtures/make-docx.mjs';
import { bundleToBlocks } from '../src/record-blocks.mjs';
import { dailyBundle } from '../src/record-sections.mjs';
import { prepareRecordTools, recordTools, skillBody } from '../src/record-tools.mjs';
import { reasoningOptions, providerError } from '../src/ai-transport.mjs';
import { exercises,exerciseBundle,score } from '../scripts/evaluate-organizer.mjs';

const ds='deepseek-v4-flash',glm='glm-5.3-flash';
const sample=()=>compileTextBuffer('# 字卡检查\n想看两种纸的差别。\n折了 2 张纸。\n蓝纸先断了。',{fileName:'cards.md'});
const layout={abstract:[1],procedure:[2],results:[3]};
const message=content=>({content:JSON.stringify(content)});
const call=(input,name='place_record')=>({tool_calls:[{id:'call_0',type:'function',function:{name,arguments:JSON.stringify(input)}}]});
const rawReply=message=>({choices:[{finish_reason:message.tool_calls?'tool_calls':'stop',message}]});
const sse=(res,deltas,finish='tool_calls')=>{
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  for (const delta of deltas) res.write('data: '+JSON.stringify({choices:[{delta}]})+'\n\n');
  if(finish)res.write('data: '+JSON.stringify({choices:[{delta:{},finish_reason:finish}]})+'\n\n');
  res.end();
};
async function fixture(t,answer,opts={}) {
  const requests=[],events=[];
  const server=http.createServer(async(req,res)=>{
    const data=[];
    for await (const chunk of req) data.push(chunk);
    const body=JSON.parse(Buffer.concat(data));
    const input=JSON.parse(body.messages.at(-1).content);
    requests.push({...body,input});
    const reply=await answer(body,input,res,requests.length);
    if(reply)res.end(JSON.stringify(rawReply(reply)));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const ai=createLocalAiAssistant({baseUrl:'http://127.0.0.1:'+server.address().port,model:ds,workflow:'hybrid',...opts});
  const structure=(source=sample(),options={})=>ai.structureDetailed(source,{onProgress:e=>events.push(e),...options});
  return {requests,events,ai,structure};
}

test('reasoning sends only deployed controls, with automatic and other models using provider defaults',()=>{
  for(const effort of ['low','high','max']){
    assert.deepEqual(reasoningOptions(ds,effort),{chat_template_kwargs:{thinking:true,reasoning_effort:effort}});
    assert.deepEqual(reasoningOptions(glm,effort),{reasoning_effort:effort});
    assert.deepEqual(reasoningOptions('other-model',effort),{});
  }
  assert.deepEqual(reasoningOptions(ds,'none'),{chat_template_kwargs:{thinking:false}});
  for(const effort of ['auto','none',null,'bad'])assert.deepEqual(reasoningOptions(glm,effort),{});
  assert.deepEqual(reasoningOptions(ds,'auto'),{});
  assert.equal(providerError(400,'invalid parameter reasoning_effort').code,'EFFORT');
  assert.equal(providerError(422,'tools are not supported').code,'TOOLS');
  assert.equal(providerError(400,'bad payload').code,'BAD_REQUEST');
});

test('only the selected model and its effort settings reach structure, polish and chat',async t=>{
  const {ai,requests}=await fixture(t,(body,input)=>{
    if(Array.isArray(input))return message({items:input.map(({text,id})=>({text,id}))});
    if(input.blocks)return message(layout);
    return message({patches:[],reply:'是的。'});
  },{model:glm,reasoningEffort:'low',workflow:'skill'});
  await ai.structureDetailed(sample());
  await ai.chatRevise(sample(),{message:'文章中有几张纸？'});
  await ai.organizeDetailed(sample());
  assert.ok(requests.length>=3);
  for(const r of requests) {
    assert.equal(r.model,glm);
    assert.equal(r.reasoning_effort,'low');
    assert.equal(r.chat_template_kwargs,undefined);
    assert.equal(r.tools,undefined);
    assert.equal(r.tool_choice,undefined);
  }
});

test('tool argument chunks assemble completely even without a DONE marker, with no thinking in progress or preview',async t=>{
  const {requests,events,structure}=await fixture(t,(body,input,res)=>{
    const args=JSON.stringify({...layout,title:'模型标题',keywords:'折纸'});
    sse(res,[{reasoning_content:'虚构内部分析，不可显示'},
      {tool_calls:[{index:0,function:{name:'place_',arguments:''}}]},
      {tool_calls:[{index:0,function:{name:'record',arguments:args.slice(0,9)}}]},
      {tool_calls:[{index:0,function:{arguments:args.slice(9)}}]}]);
  },{reasoningEffort:'high'});
  const {bundle}=await structure();
  assert.equal(requests.length,1);
  const r=requests[0];
  assert.deepEqual(r.chat_template_kwargs,{thinking:true,reasoning_effort:'high'});
  assert.equal(r.tool_choice,undefined);
  assert.deepEqual(r.tools.map(tool=>tool.function.name),['place_record','check_layout']);
  assert.deepEqual(r.input.blocks.map(b=>b.id),[1,2,3]);
  assert.doesNotMatch(JSON.stringify(r.input),/P1|sourceId|section|mediaPath|base64/);
  assert.match(r.messages[0].content,/判断归属/);
  assert.doesNotMatch(r.messages[0].content,/^---|name: eln-organize/m);
  assert.doesNotMatch(JSON.stringify(events),/虚构内部分析|模型标题/);
  assert.equal(events.filter(e=>e.type==='record_tool').length,1);
  assert.equal(bundle.metadata.title,'字卡检查');
  assert.equal(bundle.metadata.keywords,'折纸');
  assert.match(bundle.abstractHtml,/想看/);
  assert.match(bundle.procedureHtml,/折了 2/);
  assert.match(bundle.resultsHtml,/先断/);
});

test('only the rejected option is removed; unsupported tools switch once to the same skill in JSON',async t=>{
  const {structure,requests,events}=await fixture(t,(body,input,res,n)=>{
    if(n===1){res.writeHead(400).end('unsupported chat_template_kwargs');return;}
    if(n===2){res.writeHead(422).end('function calling is not supported');return;}
    return message(layout);
  },{reasoningEffort:'max'});
  const result=await structure();
  assert.equal(requests.length,3);
  assert.ok(requests[0].chat_template_kwargs);
  assert.ok(requests[1].tools);
  assert.equal(requests[1].chat_template_kwargs,undefined);
  assert.equal(requests[2].tools,undefined);
  assert.equal(requests[2].chat_template_kwargs,undefined);
  assert.match(requests[2].messages[0].content,/判断归属/);
  assert.doesNotMatch(requests[2].messages[0].content,/独立复核/);
  assert.equal(requests[2].temperature,0.2);
  assert.match(result.bundle.resultsHtml,/蓝纸/);
  assert.deepEqual(events.filter(e=>['compatibility','tool_fallback'].includes(e.type)).map(e=>e.reason),['EFFORT','TOOLS']);
});

test('ambiguous 400s do not trigger a second request or a misleading partial preview',async t=>{
  const {structure,requests,events}=await fixture(t,(body,input,res)=>{res.writeHead(400).end('private rejection');});
  await assert.rejects(structure(),e=>e.code==='BAD_REQUEST' && !e.message.includes('private'));
  assert.equal(requests.length,1);
  assert.equal(events.some(e=>e.type==='batch_done'),false);
});

test('retry after a partial tool stream discards interrupted argument data',async t=>{
  const {structure,requests}=await fixture(t,(body,input,res,n)=>{
    if(n===1){sse(res,[{tool_calls:[{index:0,function:{name:'place_record',arguments:'{"abstract":[99'}}]}],null);return;}
    return call(layout);
  });
  const {bundle}=await structure();
  assert.equal(requests.length,2);
  assert.match(bundle.abstractHtml,/想看/);
});

test('tool schema only offers in-memory tasks and returns capped, explicit rows',()=>{
  const rows=Array.from({length:50},(_,i)=>[String(i+1),'纸'.repeat(200)]);
  const source={sourceId:'P1',section:'procedure',kind:'table',rows,caption:'样表',columns:['序号','名称']};
  const {request,invoke,tools}=prepareRecordTools({items:[{...source,tablePreviewOnly:true,rows:rows.slice(0,2)}]},[source]);
  assert.equal(request.blocks[0].totalRows,50);
  assert.deepEqual(tools,recordTools);
  assert.deepEqual(tools.map(t=>t.function.name),['place_record','inspect_table','check_layout']);
  const excerpt=invoke('inspect_table',{id:1,firstRow:8});
  assert.equal(excerpt.rows.length,6);
  assert.equal(excerpt.rows[0][0],'8');
  assert.equal(excerpt.rows[0][1].length,96);
  assert.ok(invoke('inspect_table',{id:2,firstRow:1}).error);
  assert.ok(invoke('inspect_table',{id:1,firstRow:0}).error);
  for(const name of ['eln_save_draft','read_file','constructor','__proto__'])assert.throws(()=>invoke(name,{}));
  assert.deepEqual(invoke('check_layout',{procedure:[1,1,5]}),{missing:[],duplicate:[1],unknown:[5]});
  assert.deepEqual(invoke('check_layout',{results:[]}).missing,[1]);
  assert.throws(()=>invoke('place_record',{results:[-1]}),{code:'INVALID_STRUCTURE'});
  assert.equal(skillBody('---\r\nname: x\r\n---\r\n说明'),'说明');
});

test('a model can inspect a truncated table and verify its plan without seeing credentials, file names or unrelated rows',async t=>{
  const rows=Array.from({length:200},(_,i)=>'| '+(i+1)+' | '+('长表格里的彩色纸片').repeat(3)+' |');
  const source=compileTextBuffer(['# 颜色检查','| 序号 | 本次观察 |','| --- | --- |',...rows].join('\n'));
  const {structure,requests,events}=await fixture(t,(_body,input,_res,n)=>{
    if(n===1)return call({id:1,firstRow:50},'inspect_table');
    if(n===2)return call({abstract:[],procedure:[],results:[1]},'check_layout');
    return call({abstract:[],procedure:[],results:[1]});
  });
  const {bundle}=await structure(source);
  assert.equal(requests.length,3);
  assert.equal(requests[0].input.blocks[0].rows.length,3);
  assert.equal(requests[1].input.toolResults[0].result.rows[0][0],'50');
  assert.deepEqual(requests[2].input.toolResults[1].result,{missing:[],duplicate:[],unknown:[]});
  assert.equal(bundleToBlocks(bundle).resultsBlocks[0].rows.length,200);
  assert.deepEqual(events.filter(e=>e.type==='record_tool').map(e=>e.reason),['inspect_table','check_layout','place_record']);
});

test('models that answer in JSON despite tools are accepted immediately; unknown names do not run',async t=>{
  const a=await fixture(t,()=>message(layout));
  assert.match((await a.structure()).bundle.resultsHtml,/蓝纸/);
  assert.equal(a.requests.length,1);
  const b=await fixture(t,(_body,_input,_res,n)=>n===1?call({filename:'arbitrary'},'read_file'):message(layout));
  assert.match((await b.structure()).bundle.resultsHtml,/蓝纸/);
  assert.equal(b.requests.length,2);
  assert.equal(b.requests[1].tools,undefined);
  assert.doesNotMatch(JSON.stringify(b.requests[1]),/arbitrary/);
});

test('source blocks are restored in input order with no invented prose, repeated ids or missing originals',async t=>{
  const {structure}=await fixture(t,()=>call({procedure:[2,1,2,9],results:[99],title:'编造标题',
    materialsRows:[['虚构的银纸','','','','','']],notes:['缺少生产商','建议补齐时间']}));
  const {bundle}=await structure();
  assert.equal(bundle.metadata.title,'字卡检查');
  assert.equal(bundle.materialsRows.length,0);
  for(const line of ['想看','折了','蓝纸'])assert.equal(bundle.procedureHtml.split(line).length-1,1);
  assert.ok(bundle.procedureHtml.indexOf('想看')<bundle.procedureHtml.indexOf('折了'));
  assert.doesNotMatch(JSON.stringify(bundle),/建议补齐|缺少生产商|编造标题|银纸/);
});

test('model-proposed tool arguments never echo a key, including JSON escapes',async t=>{
  const marker='fake-private-card-marker';
  const {structure,events}=await fixture(t,()=>{
    const reply=call({...layout,keywords:marker});
    const fn=reply.tool_calls[0].function;
    fn.arguments=fn.arguments.replace('fake','\\u0066ake');
    return reply;
  },{apiKey:marker});
  await assert.rejects(structure(),e=>e.code==='AI_ERROR' && !e.message.includes(marker));
  assert.ok(!JSON.stringify(events).includes(marker));
});

test('semantically mixed prose splits by sentence, preserving rich text and decimals; adjacent runs rejoin',async t=>{
  const html='<p><strong>原本估计会更厚。</strong>我叠了 3.50 mm 的纸。随后请<a href="#paper">同学</a>看了。实测面积为 7 cm<sup>2</sup>。</p>';
  const source={...sample(),procedureHtml:html};
  const expected={abstract:[1],procedure:[2,3],results:[4]};
  const {requests,structure}=await fixture(t,()=>call(expected));
  const {bundle}=await structure(source);
  assert.deepEqual(requests[0].input.blocks.map(b=>b.text),['原本估计会更厚。','我叠了 3.50 mm 的纸。','随后请同学看了。','实测面积为 7 cm2。']);
  assert.match(bundle.abstractHtml,/<strong>原本估计会更厚。<\/strong>/);
  assert.equal(bundle.procedureHtml,'<p>我叠了 3.50 mm 的纸。随后请<a href="#paper">同学</a>看了。</p>');
  assert.equal(bundle.resultsHtml,'<p>实测面积为 7 cm<sup>2</sup>。</p>');
  const whole=await fixture(t,()=>call({abstract:[],procedure:[1,2,3,4],results:[]}));
  assert.equal((await whole.structure(source)).bundle.procedureHtml,html);
});

test('the paired fictional benchmark scores what is actually in the native editors, including duplicates',()=>{
  for (const [title,lines] of exercises) {
    const source=exerciseBundle(title,lines);
    const measured=score(source,lines);
    assert.equal(measured.missing,0);
    assert.equal(measured.repeat,0);
    assert.equal(measured.total,lines.filter(([r])=>r).length);
  }
  const native=dailyBundle({abstractHtml:'<p>目的甲</p>',designHtml:'<p>计划甲</p>',procedureHtml:'<p>完成乙</p>',
    resultsHtml:'<p>完成乙</p>'});
  assert.deepEqual(score(native,[['a','计划甲'],['p','完成乙'],['r','丢失丙']]),
    {total:3,correct:1,missing:1,repeat:1,wrong:[2,3]});
});

test('adaptive workflow keeps one fast call for a short note and escalates an incomplete answer',async t=>{
  const simple=await fixture(t,()=>message(layout),{workflow:'adaptive'});
  await simple.structure();
  assert.equal(simple.requests.length,1);
  assert.equal(simple.requests[0].tools,undefined);
  const retry=await fixture(t,(_request,_input,_res,n)=>n===1?message({abstract:[1],results:[]}):call(layout),{workflow:'adaptive'});
  const result=await retry.structure();
  assert.equal(retry.requests.length,2);
  assert.ok(retry.requests[1].tools);
  assert.deepEqual(retry.requests[1].input.toolResults[0].result.missing,[2,3]);
  assert.match(result.bundle.resultsHtml,/蓝纸/);
  const mixed=await fixture(t,()=>call(layout),{workflow:'adaptive'});
  await mixed.structure({...sample(),procedureHtml:'<p>想看差别。我折了两张纸。蓝纸先断了。</p>'});
  assert.equal(mixed.requests.length,1);
  assert.ok(mixed.requests[0].tools);
});

test('a ready inventory stays local even when it exceeds a full batch, and is never regenerated',async t=>{
  const source=sample();
  source.materialsRows=Array.from({length:140},(_,i)=>['纸张名称 '+i,'本机批号-'+i,'蓝色','','','']);
  const input={...layout,materialsRows:[['蓝纸','','','','','']]};
  for(const workflow of ['adaptive','hybrid']){
    const {requests,structure}=await fixture(t,()=>workflow==='hybrid'?call(input):message(input),{workflow});
    const result=await structure(source);
    assert.equal(requests.length,1);
    const request=requests[0];
    assert.equal(request.input.inventoryHandled,true);
    assert.equal(request.input.blocks.length,3);
    assert.doesNotMatch(JSON.stringify(request),/本机批号|纸张名称/);
    if(workflow==='hybrid') assert.ok(!Object.hasOwn(request.tools[0].function.parameters.properties,'materialsRows'));
    assert.deepEqual(result.bundle.materialsRows,source.materialsRows);
    assert.match(result.bundle.resultsHtml,/蓝纸/);
  }
  const inventory=await fixture(t,()=>{assert.fail('inventory-only record should not be sent');},{workflow:'adaptive',model:''});
  const result=await inventory.structure({...source,procedureHtml:'',resultsHtml:''});
  assert.equal(inventory.requests.length,0);
  assert.deepEqual(result.bundle.materialsRows,source.materialsRows);
});

test('long instructions reach every batch and resume without appearing as source text',async t=>{
  const {requests,structure}=await fixture(t,(_body,input)=>call({
    abstract:[],procedure:input.blocks.map(block=>block.id),results:[],
  }),{workflow:'adaptive'});
  const source=compileTextBuffer(Array.from({length:60},(_,i)=>'第 '+(i+1)+' 张纸已贴好。').join('\n'));
  const supplementalNotes='把贴纸动作放进实验操作。'.repeat(130);
  let resumeFrom;
  const {bundle}=await structure(source,{supplementalNotes,onCheckpoint:value=>{if(value) resumeFrom=value;}});
  assert.ok(resumeFrom);
  assert.equal(requests.length,2);
  assert.equal((bundle.procedureHtml.match(/张纸已贴好/g) ?? []).length,60);
  assert.doesNotMatch(JSON.stringify(bundle),/贴纸动作/);
  const resumed=await structure(source,{resumeFrom});
  assert.equal(resumed.bundle.procedureHtml,bundle.procedureHtml);
  assert.deepEqual(requests.map(r=>r.input.batch),[1,2,2]);
  for (const {input} of requests) {
    assert.equal(input.supplementalNotes,supplementalNotes);
    assert.doesNotMatch(JSON.stringify(input.blocks),/贴纸动作/);
  }
  await assert.rejects(structure(source,{supplementalNotes:{}}),/补充说明/);
});

test('source order reaches the model before an automatic preview can bias interleaved sections',async t=>{
  const source=compileTextBuffer('先把卡片折好。\n观察到浅色条纹。\n随后换另一张纸。\n测得间距是 4 mm。\n原本打算留到第二天。',{fileName:'实验流水账.txt',titlePlaceholder:true});
  assert.ok(source.recordReadingOrder);
  const {structure,requests}=await fixture(t,()=>message({abstract:[5],procedure:[1,3],results:[2,4],title:'卡片折痕'}),{workflow:'adaptive'});
  const {bundle}=await structure(source);
  assert.deepEqual(requests[0].input.blocks.map(b=>b.text),['先把卡片折好。','观察到浅色条纹。','随后换另一张纸。','测得间距是 4 mm。','原本打算留到第二天。']);
  assert.equal(requests[0].input.metadata.title,'');
  assert.equal(bundle.metadata.title,'卡片折痕');
  assert.equal(bundle.titlePlaceholder,undefined);
  assert.equal(bundle.recordReadingOrder,undefined);
  assert.match(bundle.resultsHtml,/浅色条纹[\s\S]*间距/);
  assert.match(bundle.abstractHtml,/第二天/);
});

test('explicit metadata wins over suggested titles, even if its text resembles the import filename',async t=>{
  const source=compileTextBuffer('标题：实验流水账\n先折纸。\n看到了折痕。',{fileName:'实验流水账.txt',titlePlaceholder:true});
  assert.equal(source.titlePlaceholder,undefined);
  const {structure}=await fixture(t,()=>message({abstract:[],procedure:[1],results:[2],title:'不应覆盖'}),{workflow:'adaptive'});
  assert.equal((await structure(source)).bundle.metadata.title,'实验流水账');
});

test('literal section names stay anchored but ordinary language is resolved by context in the skill',async t=>{
  const source=compileTextBuffer('# 练习\n## 目的与设计\n分为两组后，已经把纸张装袋。\n记录到一次脱落。');
  const {structure}=await fixture(t,()=>call({abstract:[],procedure:[1,2],results:[3]}));
  const {bundle}=await structure(source);
  assert.match(bundle.designHtml,/目的与设计/);
  assert.match(bundle.procedureHtml,/已经把纸张装袋/);
  assert.match(bundle.resultsHtml,/一次脱落/);
});

test('a complete set of IDs cannot empty a whole illustrated results chapter across batches',async t=>{
  const source={metadata:{title:'纸卡'},materialsRows:[],media:[],auditNotes:[],
    procedureHtml:'<p>比较两种折法。</p><p>折好纸卡。</p>',
    resultsHtml:'<h3>蓝纸表面</h3><p><b>有折痕。</b>另有一处破口。没有褪色。</p>'+
      '<table><tr><td>位置</td><td>外观</td></tr><tr><td>左侧</td><td>浅色</td></tr></table>'+
      Array.from({length:60},(_,i)=>'<p>位置 '+i+' 仍可见。</p>').join('')};
  const {requests,structure}=await fixture(t,(_body,input)=>{
    const ids=input.blocks.map(b=>b.id),intro=input.batch===1?[ids.shift()]:[];
    return call({abstract:intro,procedure:ids,results:[]});
  },{workflow:'adaptive'});
  const result=await structure(source);
  assert.equal(requests.length,2);
  assert.deepEqual(result.restoredSections,['results']);
  const view=dailyBundle(result.bundle);
  assert.match(view.abstractHtml,/比较两种折法/);
  assert.match(view.procedureHtml,/折好纸卡/);
  assert.doesNotMatch(view.procedureHtml,/位置|蓝纸表面|破口|折痕/);
  assert.match(view.resultsHtml,/<b>有折痕。<\/b>另有一处破口。没有褪色。/);
  assert.deepEqual(bundleToBlocks(view).resultsBlocks,bundleToBlocks(source).resultsBlocks);
});

test('a bare results heading is not a result, and a genuine new placement is retained',async t=>{
  const source={metadata:{title:'纸卡'},materialsRows:[],media:[],auditNotes:[],
    procedureHtml:'<p>贴好纸条。</p>',resultsHtml:'<h2>结果与讨论</h2><p>正面出现折痕。</p><p>又贴了一次。</p>'};
  const collapsed=await fixture(t,()=>call({abstract:[],procedure:[1,2,3,4],results:[]}));
  const first=await collapsed.structure(source);
  assert.deepEqual(first.restoredSections,['results']);
  assert.match(dailyBundle(first.bundle).resultsHtml,/正面出现折痕/);
  const valid=await fixture(t,()=>call({abstract:[],procedure:[1,4],results:[2,3]}));
  const second=await valid.structure(source);
  assert.equal(second.restoredSections,undefined);
  assert.match(second.bundle.procedureHtml,/又贴了一次/);
  assert.doesNotMatch(second.bundle.resultsHtml,/又贴了一次/);
});

test('Word and pasted material lists are registered just once, while qualified prose is retained',()=>{
  const sources=[compileDocxBuffer(stationeryDocx(),{fileName:'practice.docx'}),
    compileTextBuffer('## 材料与仪器\n- 彩纸\n- 直尺\n仪器：直尺\n## 实验操作\n将彩纸裁成两块。\n材料：白纸未使用，改为彩纸。')];
  for(const source of sources) {
    assert.deepEqual(source.materialsRows.map(r=>r[0]),['彩纸','直尺']);
    assert.doesNotMatch(source.procedureHtml,/材料与仪器|•|直尺/);
    assert.match(source.procedureHtml,/将彩纸裁成两块/);
    assert.match(source.procedureHtml,/白纸未使用，改为彩纸。/);
  }
});
