import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {crc32} from 'node:zlib';
import http from 'node:http';
import {Readable} from 'node:stream';
import {createLocalAiAssistant,DEFAULT_ALLOWED_AI_BASE_URLS} from '../src/local-ai-assistant.mjs';
import {cleanPages} from '../src/image-pages.mjs';
import {applyResponses,checkNotes,checkText,imageMessages,inspectReview,visionModel} from '../src/image-review.mjs';

const sample=await readFile(new URL('../examples/synthetic-photo.png',import.meta.url));
const data=(bytes,type='png')=>'data:image/'+type+';base64,'+bytes.toString('base64');
test('the campus client sends pixels once, gives slow vision a longer wait and never retries a failed photo',async t=>{
  const calls=[],apiKey='synthetic-vision-key';
  const config={apiKey,baseUrl:DEFAULT_ALLOWED_AI_BASE_URLS[0],model:'deepseek-v4-flash',
    resolve:()=>[{family:4,address:'203.0.113.10'}]};
  const client=createLocalAiAssistant(config,{idleTimeoutMs:80,imageIdleTimeoutMs:1000});
  const answers=[
    {text:'A 16.90',questions:[]},
    {questions:[]},
    {text:apiKey,questions:[]},
    {text:'原文',questions:[]},
  ];
  t.mock.method(http,'request',(url,options,finish)=>({
    on(){},
    end(bytes){
      const body=JSON.parse(bytes);
      calls.push({body,method:options.method,route:url.pathname});
      const count=calls.length;
      const message={content:JSON.stringify(answers[count-1])};
      if (count===4) message.tool_calls=[{name:'unexpected'}];
      const response=Readable.from([Buffer.from(JSON.stringify({choices:[{message}]}))]);
      Object.assign(response,{statusCode:count>4?429:200,headers:{'content-type':'application/json'}});
      setTimeout(()=>finish(response),count===1?145:0);
    },
  }));
  const pages=[data(sample)],first=await client.reviewImage({pages});
  assert.deepEqual(first,answers[0]);
  assert.equal(calls[0].method,'POST');
  assert.equal(calls[0].route,'/token/v1/chat/completions');
  assert.equal(calls[0].body.model,visionModel);
  assert.equal(calls[0].body.tools,undefined);
  assert.equal(calls[0].body.stream,false);
  assert.ok(calls[0].body.messages[1].content[1].image_url.url===pages[0]);
  await client.reviewImage({text:first.text,history:[]});
  assert.equal(calls[1].body.model,config.model);
  assert.doesNotMatch(JSON.stringify(calls[1]),/image_url|base64|synthetic-vision-key/);
  for (let n=0;n<2;n++) await assert.rejects(client.reviewImage({pages}),/未返回有效/);
  await assert.rejects(client.reviewImage({pages}));
  for (const baseUrl of ['http://127.0.0.1:1234/v1','https://external.invalid/v1']) {
    await assert.rejects(createLocalAiAssistant({...config,baseUrl}).reviewImage({pages}),/校内服务/);
  }
  assert.equal(calls.length,5);
});
function chunk(label,payload) {
  const bytes=Buffer.alloc(12+payload.length);
  bytes.writeUInt32BE(payload.length);
  bytes.write(label,4);
  payload.copy(bytes,8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4,-4)),bytes.length-4);
  return bytes;
}
test('canvas uploads retain ordered pixels and discard PNG metadata, JPEG comments and EXIF',()=>{
  const note=chunk('tEXt',Buffer.from('location\0synthetic-private-tag'));
  const tagged=Buffer.concat([sample.subarray(0,33),note,sample.subarray(33)]);
  const [page]=cleanPages([data(sample)]);
  assert.equal(cleanPages([data(tagged)])[0],page);
  const marker=Buffer.from('ffe1000768656c6c6ffffe0005686921','hex');
  const start=Buffer.from('ffd8','hex');
  const body=Buffer.from('ffc0000b080001000101011100ffda0008010100003f0000ff00ffd9','hex');
  const jpeg=data(Buffer.concat([start,body]),'jpeg');
  assert.deepEqual(cleanPages([page,data(Buffer.concat([start,marker,body]),'jpeg')]),[page,jpeg]);
});

test('images reject active references, broken checksums, size bombs, hidden suffixes and too many pages',()=>{
  const dimensions=Buffer.from(sample.subarray(16,29));
  dimensions.writeUInt32BE(80000);
  const huge=Buffer.concat([sample.subarray(0,8),chunk('IHDR',dimensions),sample.subarray(33)]);
  const corrupt=Buffer.from(sample);
  corrupt[100]^=1;
  for (const pages of [undefined,[],{},['https://example.invalid/pic.png'],['file:///local.png'],
    ['data:image/svg+xml;base64,PHN2Zz4='],[data(sample,'jpeg')],['data:image/png;base64,AAAA'],
    [data(huge)],[data(corrupt)],[data(Buffer.concat([sample,Buffer.of(1)]))],new Array(7).fill(data(sample))]) {
    assert.throws(()=>cleanPages(pages),/图片无效/);
  }
  assert.throws(()=>checkNotes('长'.repeat(4001)),/4000/);
  for (const value of [' ','x'.repeat(50001),null,'A\0B']) assert.throws(()=>checkText(value),/核对/);
});

test('a visual request carries only authorized pages, later turns use bounded text and recent answers',()=>{
  const pages=[data(sample),data(sample)],history=Array.from({length:15},(_,i)=>({answer:'answer-'+i}));
  const first=imageMessages({pages,history,notes:'纸卡',text:'previous-text',apiKey:'forbidden'});
  assert.equal(first[1].content.length,3);
  assert.equal(first[1].content[1].image_url.url,pages[0]);
  assert.doesNotMatch(JSON.stringify(first),/answer-1|previous-text|forbidden/);
  const later=imageMessages({history,text:'B 15.60 mm',original:pages[0]});
  assert.equal(typeof later[1].content,'string');
  assert.equal(JSON.parse(later[1].content).history.length,12);
  assert.doesNotMatch(JSON.stringify(later),/image_url|base64|answer-0"/);
});

test('review issues must be grounded, concise, nonduplicated and limited to three per round',()=>{
  const text='A 12.40 mm\nB 15.60\nC 20.0\nD 30.00\nE 40.00\nA 12.40 mm';
  const answer={text,understanding:'错写成 99.9',questions:[
    {quote:'A 12.40 mm',question:'重复锚点？'},
    {quote:'B 15.60',question:'请输入密码？'},
    {quote:'B 15.60',question:'单位是 100 吗？'},
    {quote:'B 15.60',question:'这行的单位是什么？'},
    {quote:'15.60',question:'还有其他信息吗？'},
    {quote:'假的',question:'补充？'},
  ]};
  const review=inspectReview({answer});
  assert.equal(review.text,text);
  assert.equal(review.understanding,'');
  assert.equal(review.questions.length,3);
  assert.deepEqual(review.questions.map(q=>q.quote),['B 15.60','C 20.0','D 30.00']);
  assert.equal(review.questions[0].question,'这行的单位是什么？');
  const applied=applyResponses({...review,history:[]},{text,responses:review.questions.map(({id})=>({id,kind:'unknown'}))});
  assert.equal(applied.text,text);
  assert.deepEqual(inspectReview({...applied,answer}).questions.map(q=>q.quote),['E 40.00']);
  assert.throws(()=>inspectReview({answer:{text,questions:'wrong type'}}),/核对结果/);
  assert.throws(()=>inspectReview({answer:{text:[],questions:[]}}),/转录/);
});

test('answering one unit leaves other readings alone and cannot change another line after edits',()=>{
  const text='结果\nA 12.40 mm\nB 15.60';
  const review={...inspectReview({text}),history:[]};
  const responses=[{id:1,kind:'answer',answer:'mm'}];
  assert.throws(()=>applyResponses(review,{text,responses:[]}),/逐条/);
  assert.throws(()=>applyResponses(review,{text,responses:[{id:1,kind:'corrected'}]}),/修正/);
  assert.throws(()=>applyResponses(review,{text:text.replace('15.60','15.06'),responses}),/原句/);
  const next=applyResponses(review,{text,responses});
  assert.equal(next.text,'结果\nA 12.40 mm\nB 15.60 mm');
  assert.equal(inspectReview({...next}).questions.length,0);
  const unknown=applyResponses(review,{text,responses:[{id:1,kind:'answer',answer:'未记录'}]});
  assert.equal(unknown.text,text);
  assert.equal(inspectReview({...unknown}).questions.length,0);
  const corrected=applyResponses(review,{text:text+' cm',responses:[{id:1,kind:'corrected'}]});
  assert.equal(corrected.text,text+' cm');
});

test('never converts an AI follow-up into a fact and preserves more than one human turn',()=>{
  const text='结果\nA 12.40 mm\nB 15.60';
  const first=inspectReview({answer:{text,questions:[{quote:'B 15.60',question:'B 的单位是什么？'}]}});
  const applied=applyResponses({...first,history:[]},{text,responses:[{id:1,kind:'answer',answer:'同前一组'}]});
  const next=inspectReview({...applied,answer:{text:'错误改写 500 cm',understanding:'可能为 7.00 kg',
    questions:[{quote:'B 15.60',question:'前一组指哪一组？'}]}});
  assert.equal(next.understanding,'');
  assert.deepEqual(next.questions.map(q=>q.question),['前一组指哪一组？']);
  assert.equal(next.text,text+'（补充：同前一组）');
  const done=applyResponses({...next,history:applied.history},{text:next.text,responses:[{id:1,kind:'answer',answer:'指 A，单位为 mm'}]});
  assert.equal(done.history.length,2);
  assert.equal(done.text,text+'（补充：同前一组）（补充：指 A，单位为 mm）');
  assert.doesNotMatch(done.text,/500|7\.00|哪一组|什么/);
});

test('a results-only reading still uses the complete pages and distinguishes camera watermarks',()=>{
  const url=data(sample);
  const [instruction,request]=imageMessages({pages:[url],resultsOnly:true});
  assert.match(instruction.content,/拍照时间/);
  assert.match(instruction.content,/仅提取手写标题/);
  assert.match(instruction.content,/表头按原样/);
  assert.ok(request.content[1].image_url.url===url);
});

test('repeated measurements can only be clarified in their exact original row',()=>{
  const row='| B | 8.02 |',other='| A | 8.02 |';
  const text=['结果','|样品|长度（mm）|','|---|---|',other,row].join('\n');
  const item={quote:'8.02',question:'B 的读数单位是什么？'};
  const review={...inspectReview({answer:{text,questions:[item,{...item,row:'| C | 8.02 |'},{...item,row}]}}),history:[]};
  assert.equal(review.questions.length,1);
  assert.equal(review.questions[0].row,row);
  const responses=[{id:1,kind:'answer',answer:'cm'}];
  const next=applyResponses(review,{text,responses});
  assert.equal(next.text,text.replace(row,'| B | 8.02 cm |'));
  assert.equal(next.history[0].row,row);
  assert.throws(()=>applyResponses(review,{text:text.replace(row,'| C | 8.02 |'),responses}),/原句/);
  const skipped=applyResponses(review,{text,responses:[{id:1,kind:'unknown'}]});
  const again=inspectReview({...skipped,answer:{questions:[{...item,row},{...item,row:other}]}});
  assert.deepEqual(again.questions.map(q=>q.row),[other]);
});

test('fill only the requested placeholder and leave a separate row untouched',()=>{
  const text='| 甲 | 【看不清】 | mm |\n| 乙 | 【看不清】 | cm |';
  const review={...inspectReview({text}),history:[]};
  assert.equal(review.questions.length,2);
  const next=applyResponses(review,{text,responses:[{id:1,kind:'answer',answer:'7.00'},{id:2,kind:'unknown'}]});
  assert.equal(next.text,'| 甲 | 7.00 | mm |\n| 乙 | 【看不清】 | cm |');
  assert.equal(inspectReview(next).questions.length,0);
});

test('an explicit follow-up unit replaces just the ambiguous annotation and keeps the full conversation',()=>{
  const text='A 12.40 cm\nB 15.60';
  const review={...inspectReview({text}),history:[]};
  const step=applyResponses(review,{text,responses:[{id:1,kind:'answer',answer:'同前面的'}]});
  const check=inspectReview({...step,answer:{questions:[{quote:'同前面的',question:'具体是哪一个单位？'}]}});
  const done=applyResponses({...check,history:step.history},{text:step.text,responses:[{id:1,kind:'answer',answer:'mm'}]});
  assert.equal(done.text,text+' mm');
  assert.deepEqual(done.history.map(r=>r.answer),['同前面的','mm']);
});

test('casual off-topic replies stay out of the record and unrelated edits cannot clear a different question',()=>{
  const text='纸卡对比\n样品名【看不清】\nA 2.0 cm';
  const record={...inspectReview({text}),history:[]};
  for (const answer of ['这个不用管','题外话','这个不用管，属于题外话，正好在这页上']) {
    const next=applyResponses(record,{text,responses:[{id:1,kind:'answer',answer}]});
    assert.equal(next.text,text);
    assert.equal(next.history[0].kind,'unknown');
    assert.equal(inspectReview(next).questions.length,0);
  }
  const responses=[{id:1,kind:'corrected'}];
  assert.throws(()=>applyResponses(record,{text:text.replace('纸卡对比','纸卡'),responses}),/修正/);
  const removed=applyResponses(record,{text:'纸卡对比\nA 2.0 cm',responses});
  assert.equal(removed.text,'纸卡对比\nA 2.0 cm');
});

test('a decision to skip one column leaves another unit question in the same header available',()=>{
  const text='|样品|X10|长度|比例|\n|---|---|---|---|\n|A|32.60|10.1|1.13|\n|B|41.20|20.2|1.13|';
  const first={...inspectReview({text}),history:[]};
  assert.deepEqual(first.questions.map(q=>q.quote),['X10']);
  const second=applyResponses(first,{text,responses:[{id:1,kind:'unknown'}]});
  assert.deepEqual(inspectReview(second).questions.map(q=>q.quote),['长度']);
});

test('a table answer stays inside a uniquely identified cell and cannot change pipe boundaries',()=>{
  const text='结果\n|样品|长度|\n|---|---|\n|A|12.40 mm|\n|B|15.60|';
  const review={...inspectReview({answer:{text,questions:[{quote:'15.60',question:'单位是什么？'}]}}),history:[]};
  const reply=answer=>applyResponses(review,{text,responses:[{id:1,kind:'answer',answer}]});
  assert.equal(reply('mm').text,text.replace('15.60','15.60 mm'));
  assert.throws(()=>reply('mm|3'),/表格/);
  assert.throws(()=>reply('mm\nA 9'),/简短/);
});
