import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { AiError, createLocalAiAssistant } from '../src/local-ai-assistant.mjs';
import { extractTemplateSummary } from '../src/record-blocks.mjs';

const bundle={metadata:{title:'虚构折纸记录',keywords:'纸'},materialsRows:[],procedureHtml:'<p>取 2.50 张纸</p><p>测得折痕清晰</p>',
  resultsHtml:'<p><img src="media/fold.png"></p>',media:[{mediaPath:'media/fold.png',base64:'UVVMTFNFQ1JFVA=='}],auditNotes:[]};
async function fixture(t,response,stream=false) {
  const requests=[];
  const server=http.createServer(async(req,res)=>{
    const chunks=[];
    for await (const chunk of req) chunks.push(chunk);
    const request=JSON.parse(Buffer.concat(chunks));
    const input=JSON.parse(request.messages.at(-1).content);
    requests.push({request,input});
    const content=JSON.stringify(response(input));
    if (!stream) {
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({choices:[{message:{content}}]}));
    } else {
      res.setHeader('Content-Type','text/event-stream');
      for (const delta of [{reasoning_content:'虚构内部推理'},{content}]) res.write('data: '+JSON.stringify({choices:[{delta}]})+'\n\n');
      res.end('data: [DONE]\n\n');
    }
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const ai=createLocalAiAssistant({baseUrl:'http://127.0.0.1:'+server.address().port,model:'虚构排版模型'});
  return {ai,requests};
}
const structuredAnswer={explanation:'将领纸分入步骤，将折痕观察分入结果。',title:'纸样折叠',keywords:'折痕',
  materialsRows:[['纸','','','','','']],procedure:[{kind:'heading',level:3,text:'准备'},
    {kind:'table',caption:'纸样领用',columns:['名称','数量'],rows:[['纸','2.50']]}],
  results:[{kind:'paragraph',text:'观察到清晰折痕'}],notes:['纸张厂家待补']};
test('streaming structure extracts materials, separates procedure and result, retains media and gives Chinese explanations',async t=>{
  const {ai,requests}=await fixture(t,()=>structuredAnswer,true);
  const referenceTemplate=extractTemplateSummary('# 纸张结果\n旧记录取 999 张纸','虚构模板.md');
  const events=[];
  const result=await ai.structureDetailed(bundle,{referenceTemplate,supplementalNotes:'保留原图',onProgress:e=>events.push(e)});
  assert.equal(result.blocks.materialsRows[0].length,6);
  assert.match(result.bundle.procedureHtml,/class="firstRow"/);
  assert.match(result.bundle.resultsHtml,/观察到清晰折痕/);
  assert.equal(result.blocks.resultsBlocks.at(-1).mediaPath,'media/fold.png');
  assert.match(result.warnings.join(' '),/自动保留原文档配图/);
  assert.match(result.explanation,/步骤/);
  assert.deepEqual(result.notes,['纸张厂家待补']);
  assert.ok(events.some(e=>e.type==='activity'&&e.phase==='thinking'));
  assert.ok(events.every(e=>!JSON.stringify(e).includes('虚构内部推理')));
  const [{request,input}]=requests;
  assert.equal(request.stream,true);
  assert.match(request.messages[0].content,/严禁复制模板旧数值/);
  assert.match(input.referenceTemplate,/绝对禁止/);
  assert.ok(input.items.some(item=>item.text==='保留原图'));
  assert.doesNotMatch(JSON.stringify(input),/999|UVVMTFNFQ1JFVA/);
});
test('a question returns exactly the same bundle and sees all numbered sections and latest eight rounds',async t=>{
  const {ai,requests}=await fixture(t,()=>({reply:'原图在结果区。',patches:[]}));
  const history=Array.from({length:24},(_,i)=>({role:i%2?'assistant':'user',content:'记录'+i}));
  const result=await ai.chatRevise(bundle,{message:'原图在哪一块？',history,agentRules:'仅整理虚构纸张记录'});
  assert.equal(result.bundle,bundle);
  assert.equal(result.appliedCount,0);
  assert.equal(result.reply,'原图在结果区。');
  const {input,request}=requests[0];
  for(const id of ['Title/Keywords','Materials','P1','P2','R1']) assert.ok(input.outline.includes('['+id+']'));
  assert.deepEqual(input.history,history.slice(-16));
  assert.match(request.messages[0].content,/仅整理虚构纸张记录/);
});
test('targeted paragraph-to-table patch ignores cross-scope/whole-document edits and forbids forged IDs',async t=>{
  const {ai}=await fixture(t,()=>({reply:'已把领纸说明排成表格。', patches:[
    {op:'replace_block',id:'P1',block:{id:'R189',kind:'table',columns:['材料','数量'],rows:[['纸','2.50']]}},
    {op:'move_block',id:'P1',toSection:'results'}, {op:'delete_block',id:'P2'},
    {op:'update_metadata',title:'未授权标题'},{op:'replace_section',section:'procedure',blocks:[]}
  ]}));
  const out=await ai.chatRevise(bundle,{message:'把 @P1 改成表格',scope:'procedure',targetBlockIds:['P1']});
  assert.equal(out.appliedCount,1);
  assert.equal(out.blocks.procedureBlocks[0].id,'P1');
  assert.equal(out.blocks.procedureBlocks[0].kind,'table');
  assert.equal(out.blocks.procedureBlocks[1].text,'测得折痕清晰');
  assert.equal(out.bundle.metadata.title,bundle.metadata.title);
  assert.ok(out.warnings.length);
  assert.match(bundle.procedureHtml,/^<p>/);
});
test('authorized insertion, movement, deletion, section replacement, metadata and six-column material patches',async t=>{
  const {ai}=await fixture(t,()=>({reply:'已重排虚构记录',patches:[
    {op:'update_metadata',metadata:{keywords:'虚构纸样'}},{op:'update_materials',rows:[['纸','','','','','']]},
    {op:'insert_start',section:'procedure',block:{kind:'heading',level:3,text:'准备'}},
    {op:'insert_after',id:'P1',block:{kind:'paragraph',text:'核对纸样'}},
    {op:'replace_section',section:'results',blocks:[]},{op:'move_block',id:'P2',toSection:'results'},
    {op:'delete_block',id:'P1'}
  ]}));
  const result=await ai.chatRevise(bundle,{message:'重排虚构记录'});
  assert.equal(result.appliedCount,7);
  assert.equal(result.bundle.metadata.keywords,'虚构纸样');
  assert.equal(result.blocks.resultsBlocks[0].id,'P2');
  assert.equal(result.blocks.resultsBlocks.at(-1).mediaPath,'media/fold.png');
  assert.deepEqual(result.blocks.procedureBlocks.map(b=>b.text),['准备','核对纸样']);
});
test('long structure batches and full selected chat target retain the complete original input',async t=>{
  const long='虚构说明'.repeat(6800)+'尾部记录';
  const big={...bundle,procedureHtml:'<p>'+long+'</p><p>尾段</p>'};
  const {ai,requests}=await fixture(t,input=>input.message?{reply:'查看完毕',patches:[]}:structuredAnswer);
  const supplementalNotes = '纸样标题需要注明折痕，保留原图';
  await ai.structureDetailed(big,{supplementalNotes});
  assert.ok(requests.length>1);
  assert.ok(requests.every(r=>r.input.supplementalNotes===supplementalNotes));
  assert.ok(requests.some(r=>r.input.items.some(item=>item.text===supplementalNotes)));
  assert.equal(requests.flatMap(r=>r.input.items.filter(item=>item.id==='P1').map(item=>item.text)).join(''),long);
  await ai.chatRevise(big,{message:'解释这一段',targetBlockIds:['P1']});
  assert.ok(requests.at(-1).input.outline.includes(long));
});
test('raw and pre-labelled template text cannot inject old identities or measurements into the model context',async t=>{
  const {ai,requests}=await fixture(t,()=>structuredAnswer);
  for (const referenceTemplate of ['# 旧样品OLDNAME77的纯化结果\n体积为 1234 mL',
    '仅作章节架构、风格与三线表排版参考，绝对禁止把本模板中的具体数值、蛋白名、批号或实验结论复制到当前记录\n三线表列头：OLDNAME77 | 1234 mL | 体积']) {
    await ai.structureDetailed(bundle,{referenceTemplate});
  }
  for (const {request} of requests) assert.doesNotMatch(JSON.stringify(request),/OLDNAME|1234/);
});
test('explicit read-only wording discards unsolicited model edits; @-mentions constrain direct API calls',async t=>{
  const {ai}=await fixture(t,()=>({reply:'已阅读。',patches:[{op:'delete_block',id:'P2'}]}));
  const readOnly=await ai.chatRevise(bundle,{message:'仅解释 @P2 归类依据，不要修改稿件。'});
  assert.equal(readOnly.bundle,bundle);
  assert.equal(readOnly.appliedCount,0);
  const local=await ai.chatRevise(bundle,{message:'整理 @P1'});
  assert.equal(local.bundle,bundle);
  assert.match(local.warnings.join(' '),/超出选定范围/);
});
test('a qualified instruction to preserve measurements still allows the requested local table conversion',async t=>{
  const {ai}=await fixture(t,()=>({reply:'已排成三线表。',patches:[
    {op:'replace_block',id:'P1',block:{kind:'table',columns:['材料','数量'],rows:[['纸','2.50']]}},
    {op:'delete_block',id:'P2'}
  ]}));
  const local=await ai.chatRevise(bundle,{message:'请将 @P1 改成三线表，不要修改数值，也不要改动其他段落。'});
  assert.equal(local.appliedCount,1);
  assert.equal(local.blocks.procedureBlocks[0].kind,'table');
  assert.equal(local.blocks.procedureBlocks[1].text,'测得折痕清晰');
  assert.ok(!local.warnings.some(w=>w.includes('数值')));
});

test('structure accepts local model field aliases, strings, numeric heading levels and optional metadata',async t=>{
  const {ai}=await fixture(t,()=>({materials:[['虚构纸样','','','','','']],procedureBlocks:[' ',{type:'paragraph',content:'取 2.50 张纸'}],
    resultsBlocks:[{type:'heading',level:'2',content:'折痕观察'},{kind:'heading',level:'12',text:'纸样'},'测得折痕清晰'],notes:'请核对纸样'}));
  const result=await ai.structureDetailed(bundle);
  assert.deepEqual(result.bundle.metadata,bundle.metadata);
  assert.equal(result.explanation,'');
  assert.deepEqual(result.notes,['请核对纸样']);
  assert.deepEqual(result.blocks.procedureBlocks.map(b=>b.text),['取 2.50 张纸']);
  assert.deepEqual(result.blocks.resultsBlocks.slice(0,3).map(b=>[b.kind,b.level,b.text]),[
    ['heading',2,'折痕观察'],['heading',3,'纸样'],['paragraph',undefined,'测得折痕清晰']]);
  assert.deepEqual(result.blocks.materialsRows,[['虚构纸样','','','','','']]);
});

test('structure rejects a body lost from either section or a later batch, including figure-only replies',async t=>{
  let emptyFrom=1;
  const {ai}=await fixture(t,input=>input.batch<emptyFrom ? structuredAnswer :
    {title:'虚构新标题',materials:[],procedureBlocks:['  '],results:[{kind:'figure',mediaPath:'media/fold.png'}]});
  const expected={name:'AiError',message:'模型未返回有效的步骤或结果正文，已自动保留原稿，请重试或改用对话微调。'};
  for (const source of [bundle,{...bundle,procedureHtml:'',resultsHtml:'<p>观察纸面</p>'},
    {...bundle,procedureHtml:'',resultsHtml:'',materialsRows:[['纸样','','','','','']]}]) {
    const before=structuredClone(source);
    await assert.rejects(ai.structureDetailed(source),expected);
    assert.deepEqual(source,before);
  }
  emptyFrom=2;
  const long={...bundle,procedureHtml:'<p>'+'虚构纸样折痕'.repeat(6000)+'</p>'};
  const before=structuredClone(long);
  await assert.rejects(ai.structureDetailed(long),e=>e instanceof AiError && e.message===expected.message);
  assert.deepEqual(long,before);
});

test('structure can reclassify all measured prose into one section',async t=>{
  const {ai}=await fixture(t,()=>({materials:[],results:['测得虚构纸样折痕 5 mm']}));
  const result=await ai.structureDetailed({...bundle,procedureHtml:'<p>测得虚构纸样折痕 5 mm</p>',resultsHtml:'',media:[]});
  assert.equal(result.bundle.procedureHtml,'');
  assert.match(result.bundle.resultsHtml,/5 mm/);
  assert.deepEqual(result.warnings,[]);
});

test('diagnostic shortcut cannot edit; short follow-up applies only to the last user-mentioned block',async t=>{
  const question='请检查步骤与结果的归类，并说明哪些区块需要移动。 @P2';
  const {ai,requests}=await fixture(t,()=>({reply:'建议将折痕观察移至结果。',patches:[
    {op:'move_block',id:'P2',toSection:'results'},{op:'delete_block',id:'P1'}]}));
  const review=await ai.chatRevise(bundle,{message:question});
  assert.strictEqual(review.bundle,bundle);
  assert.equal(review.appliedCount,0);
  const history=[{role:'user',content:'请核对 @P1'},{role:'assistant',content:'已核对。'},
    {role:'user',content:question},{role:'assistant',content:'建议移动 @P2，保留 @P1。'}];
  for (const message of ['应用修改','按刚才说的改']) {
    const applied=await ai.chatRevise(bundle,{message,history});
    assert.deepEqual(requests.at(-1).input.targetBlockIds,['P2']);
    assert.equal(applied.appliedCount,1);
    assert.equal(applied.blocks.procedureBlocks[0].id,'P1');
    assert.equal(applied.blocks.resultsBlocks.at(-1).id,'P2');
  }
  const explicit=await ai.chatRevise(bundle,{message:'检查归类，然后将 @P2 挪到结果。'});
  assert.equal(explicit.appliedCount,1);
  const obsolete=[{role:'user',content:'请核对 @P99'}];
  await assert.rejects(ai.chatRevise(bundle,{message:'采纳建议',history:obsolete}),/区块不存在/);
});

test('editing a selected paragraph keeps an untouched three-line table hyperlink byte for byte',async t=>{
  const table='<table><tbody><tr class="firstRow"><td>虚构纸样</td></tr><tr><td><a href="#paper">纸样索引</a></td></tr></tbody></table>';
  const {ai}=await fixture(t,()=>({reply:'已修改排列说明。',patches:[{op:'replace_block',id:'P1',block:'纸样按行排列'}]}));
  const source={...bundle,procedureHtml:'<p>纸样排列</p>'+table};
  const result=await ai.chatRevise(source,{message:'修改 @P1'});
  assert.equal(result.appliedCount,1);
  assert.ok(result.bundle.procedureHtml.endsWith(table));
  assert.match(result.bundle.procedureHtml,/纸样按行排列/);
});

test('the abstract scope covers the original purpose and design but rejects unrelated procedure changes',async t=>{
  const source={...bundle,purposeHtml:'<p>目的段</p>',designHtml:'<p>设计段</p>'};
  const {ai}=await fixture(t,()=>({reply:'已更新摘要。',patches:[
    {op:'replace_block',id:'O1',block:{kind:'paragraph',text:'新目的'}},
    {op:'replace_block',id:'D1',block:{kind:'paragraph',text:'新设计'}},
    {op:'replace_block',id:'P1',block:{kind:'paragraph',text:'未经请求的修改'}},
  ]}));
  const result=await ai.chatRevise(source,{scope:'overview',message:'请修改摘要里的目的和设计。'});
  assert.match(result.bundle.purposeHtml,/新目的/);
  assert.match(result.bundle.designHtml,/新设计/);
  assert.equal(result.appliedCount,2);
  assert.match(result.bundle.procedureHtml,/取 2\.50/);
  assert.doesNotMatch(result.bundle.procedureHtml,/未经请求/);
});
