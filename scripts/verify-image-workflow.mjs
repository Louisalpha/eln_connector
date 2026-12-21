// One synthetic image only. A campus key is used only with both flags.
// The ELN endpoint, login and all uploads are replaced with test fixtures.
import {strict as assert} from 'node:assert';
import {readFile} from 'node:fs/promises';
import {startGuiServer} from '../src/local-gui-server.mjs';
import {DEFAULT_ALLOWED_AI_BASE_URLS} from '../src/local-ai-assistant.mjs';
import {publishDocxHeadless} from '../src/ineln-headless-publisher.mjs';
import {makeMock,expId,dummyValue} from '../test/fixtures/ineln-mock.mjs';

const args=process.argv.slice(2);
const live=args[0]==='--live' && args[1]==='--key-file' && args.length===3;
if (args.length && !live) throw Error('默认使用模拟视觉模型。调用校内 HTTP 模型需 --live --key-file <文件路径>。');
const apiKey=live?(await readFile(args[2],'utf8')).trim():'synthetic-key';
const ai={enabled:true,campusOnly:true,baseUrl:DEFAULT_ALLOWED_AI_BASE_URLS[0],model:'deepseek-v4-flash',apiKey};
const pages=['data:image/png;base64,'+await readFile(new URL('../examples/synthetic-handwriting.png',import.meta.url),'base64')];
const mock=makeMock();
const app=await startGuiServer({
  ...(!live?{aiFactory:()=>({reviewImage:async()=>({text:'标题：虚构纸条记录\n目的：比较纸条。\n材料：直尺、纸条\n操作：读数。\n结果\nA 12.40 mm\nB 15.60',questions:[{quote:'B 15.60',question:'单位是什么？'}]})})}:{}),
  localAppData:null,store:{has:async()=>false},
  sessionFactory:()=>({login:async()=>({authenticated:true})}),
  publish:opts=>publishDocxHeadless({bundle:opts.bundle,expId,title:opts.title,keywords:opts.keywords,
    baseUrl:'https://paper.invalid',cookieHeader:dummyValue,fetchImpl:(url,init)=>mock.handle(new Request(url,init)),
    verify:true,previewOnly:opts.previewOnly,skipUnchanged:opts.skipUnchanged}),
});
const {origin,searchParams}=new URL(app.url);
const headers={origin,'x-local-token':searchParams.get('token'),'content-type':'application/json'};
async function post(route,body) {
  const res=await fetch(origin+'/api/'+route,{method:'POST',headers,body:JSON.stringify(body)});
  if (!res.ok) throw Error(route+' '+res.status+' '+(await res.json()).error);
  if (route==='organize-stream') return (await res.text()).trim().split('\n').map(s=>JSON.parse(s)).at(-1);
  return res.json();
}
try {
  const {imageReview:read}=await post('images/read',{mode:'vision',shareImages:true,pages,ai});
  console.log('识别方式',live?'校内视觉模型':'模拟视觉模型','模型提问数',read.questions.filter(q=>!q.check).length,'文本检查提示数',read.questions.filter(q=>q.check).length);
  if (live) {
    console.log('虚构样图转录',JSON.stringify(read.text).slice(0,500));
    for (const q of read.questions) console.log(q.check?'文字检查':'模型问题',JSON.stringify(q.question).slice(0,260));
  }
  assert.ok(read.text.includes('12.40') && read.text.includes('15.60'),'请核对两个读数和小数位。');
  const unit=read.questions.find(q=>/单位/.test(q.question) && /15\.60|B/.test(q.quote));
  assert.ok(unit,'未定位到第二个读数缺失的单位。');
  const responses=read.questions.map(q=>q===unit?{id:q.id,kind:'answer',answer:'mm'}:{id:q.id,kind:'unknown'});
  const {imageReview:checked}=await post('images/check',{id:read.id,version:read.version,text:read.text,responses,
    ...(live?{shareText:true,ai}:{})});
  assert.match(checked.text,/15\.60\s*(?:mm|（补充：mm）)/);
  let final=checked;
  if (checked.questions.length) {
    const leave=checked.questions.map(q=>({id:q.id,kind:'unknown'}));
    final=(await post('images/check',{id:read.id,version:checked.version,text:checked.text,responses:leave})).imageReview;
  }
  const source=await post('images/confirm',{id:read.id,version:final.version,text:final.text,confirmed:true});
  const result=live?await post('organize-stream',{ai,mode:'structure',revision:source.revision,progressOnly:true}):source;
  if (live) assert.equal(result.type,'done',result.message);
  assert.match(result.bundle.resultsHtml,/12\.40/);
  assert.match(result.bundle.resultsHtml,/15\.60/);
  assert.doesNotMatch(result.bundle.resultsHtml,/原稿写的是什么|若没有单位|请核对/);
  console.log('单位已补入，复核后新增追问数',checked.questions.length,'两组读数均在结果栏');
  const request={title:result.bundle.metadata.title,keywords:result.bundle.metadata.keywords,rows:result.bundle.materialsRows,
    revision:result.revision,target:{type:'number',value:'DEMO0001-001'},
    credentials:{account:'fictional',password:'mock-only-123'},reuseExistingImages:true,attachSource:false,attachmentIds:[]};
  assert.ok((await post('preview-target',request)).previewOnly);
  assert.equal(mock.state.draft,null);
  const write=await post('publish',request);
  assert.ok(write.report.verified && write.report.receiptConfirmed);
  assert.ok((await post('publish',request)).unchanged);
  assert.equal(mock.state.calls.filter(c=>c.route==='experiment/save-experiment').length,1);
  console.log('模拟鹰谷保存和回读通过，第二次已跳过。栏目',mock.state.draft.module_data.map(m=>m.info.name).join('、'));
} finally {await app.close();}
