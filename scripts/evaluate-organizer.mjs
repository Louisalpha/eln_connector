// Opt-in evaluation. The only model inputs are the public examples below.
// Never print raw prompts, replies, credentials, paths or provider errors.
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { createLocalAiAssistant, DEFAULT_ALLOWED_AI_BASE_URLS } from '../src/local-ai-assistant.mjs';
import { compileDocxBuffer } from '../src/docx-record-compiler.mjs';
import { paperBridgeDocx } from '../test/fixtures/make-docx.mjs';
import { compileTextBuffer } from '../src/pdf-record-compiler.mjs';
import { bundleToBlocks } from '../src/record-blocks.mjs';
import { allBlocks, dailyBundle, sections } from '../src/record-sections.mjs';

const roles={a:'abstract',p:'procedure',r:'results'};
export const exercises=[
  ['纸桥试放',[
    ['a','想看看同样的纸折起来后是否更能承重。'],
    ['a','一边用平放的纸，另一边用折成拱形的纸，跨度都取 12 cm。'],
    ['p','先在桌上用铅笔标好两端，再把纸搭好。'],
    ['p','每次在中间轻放一枚纸扣。'],
    ['r','平放的一侧先塌了，计数为 4。'],
    ['a','事先估计两边至少都能放 8 枚。'],
    ['r','拱形一侧到第 9 枚才碰到桌面。'],
    ['r','桥脚有滑动，可能低估了拱形的承重。'],
    ['a','下次把两端固定后再比较。'],
  ]],
  ['印刷色卡',[
    ['a','这回要找出两种纸在背面透色上的差别。'],
    ['p','取了批号 C12 的方格纸与批号 C13 的空白纸。'],
    ['p','先在相同位置各画一条蓝线。'],
    ['a','原本猜想较厚的方格纸背面不会透色。'],
    ['r','翻面时两张纸背面都有蓝色，只有方格纸边缘较淡。'],
    ['r','相机中间没电，没有留下第二张照片。'],
    ['p','换电池后又在室内重拍了第一张。'],
    ['a','等下午有日光再拍第二张。'],
    ['r','因此本次没法用照片比较差异。'],
  ]],
  ['走廊纸飞机',[
    ['a','We wanted to compare the two folds without changing paper size.'],
    ['a','The pointed nose was expected to travel farther.'],
    ['p','I marked the floor every 50 cm.'],
    ['p','Each plane was launched twice from the same line.'],
    ['r','The longest flight was 3.6 m for the square nose.'],
    ['r','The second pointed plane turned into the wall.'],
    ['a','Next time we will use a wider room.'],
    ['r','The wall may have affected the comparison.'],
  ]],
  ['星期二的装订检查',[
    ['a','我们关心的是翻页后哪些纸容易掉下来。'],
    ['p','贴上标签，压平，随后翻了 20 页。'],
    ['r','第三页在第 2 次翻动时就脱落了。'],
    ['r','图 1 为脱落之后装订边的外观。'],
    ['a','下一批考虑加一道压痕。'],
    ['p','当天又把剩余纸张按相反方向翻了一遍。'],
    ['r','这回没有新的纸张脱落。'],
    ['r','参见上周的纸张检查清单。'],
  ]],
  ['格纸的歪斜',[
    ['','## 实验目的'],['a','确认打印的格线是否平行。'],
    ['','## 实验设计'],['a','用两种走纸方向作对比。'],
    ['','## 材料与仪器'],['','| 名称 | 规格 | 批号 |'],['','| --- | --- | --- |'],['','| 格纸 | A4 | G01 |'],
    ['','## 实验操作'],['p','分别打印两份图纸，在纸边做记号。'],
    ['','## 结果与讨论'],['r','第一张歪了，第二张保持平行。'],
    ['','## 结论'],['r','两种走纸方向的表现不同。'],
    ['','## 参考文献'],['r','虚构练习册的格线检查章节。'],
  ]],
  ['雨后照片分类',[
    ['a','测试缩略图能否区分顺光与逆光照片。'],
    ['p','挑出照片 01 到 06，统一缩小后打乱次序。'],
    ['a','最初设想 06 号会最容易分辨。'],
    ['r','实际最容易识别的是 04 号。'],
    ['r','06 号的亮部和背景几乎连在一起。'],
    ['p','后来把同一组照片重新裁成正方形。'],
    ['r','重新裁剪后，只有 03 号仍能正确识别。'],
    ['a','尚未完成的任务是检查原图的亮度分布。'],
  ]],
  // Reserved before the first run of the new workflow. Different themes,
  // mixed languages, negation, cross-references and non-chronological notes.
  ['时钟校准记录',[
    ['r','门口的钟比报时声早响了 13 秒。'],
    ['a','这周想弄清两只钟是否同步。'],
    ['a','可接受的时差定在 5 秒以内。'],
    ['p','中午听到整点报时，立即记下两处读数。'],
    ['r','走廊的钟只差 1 秒。'],
    ['p','放学后又照原样查了一次。'],
    ['r','两处的先后顺序未发生变化。'],
    ['a','周五若有空再换一个时段。'],
  ]],
  ['书签耐折试用',[
    ['a','目的：选一款翻页后不易掉色的书签。'],
    ['p','先取红、绿两张书签，各夹在第 32 页。'],
    ['r','前十次翻页均未见染色。'],
    ['a','此前一直以为红色会先掉。'],
    ['r','实际是绿色先在页角留下印记。'],
    ['p','取走绿书签，把页角拍了下来。'],
    ['r','相片中无法辨认细小的痕迹。'],
    ['a','若再出现印记就用白纸衬底。'],
  ]],
  ['Testing a metronome',[
    ['a','The question was whether the beat stayed regular in a noisy room.'],
    ['a','A shift of more than 2 s would count as a failure.'],
    ['p','We set the tempo and started the recording at noon.'],
    ['r','No drift was audible at first.'],
    ['r','A brief pause spoiled the last take.'],
    ['p','We then replayed the file at half speed.'],
    ['r','The pause occurred in the recording only.'],
    ['a','A repeat on a different recorder is still pending.'],
  ]],
  ['窗边的日影',[
    ['','## Background'],['a','想了解遮光板转向时影长怎么变。'],
    ['','## Design'],['a','比较向东与向西两种朝向，每隔半小时一次。'],
    ['','## Materials'],['','| 名称 | 型号 | 批号 |'],['','| --- | --- | --- |'],['','| 直尺 | R30 | A02 |'],
    ['','## Procedure'],['p','固定纸板，再用直尺沿中心线标记。'],
    ['p','11:30 调整了一次直尺的位置。'],
    ['','## Results and discussion'],['r','向东的一侧在正午短了 3 cm。'],
    ['r','图 2 中虚线是调整前的读数。'],
    ['r','有云的两个时点读数不可靠。'],
    ['','## References'],['r','见《纸板练习手册》第 4 页。'],
  ]],
  ['舞台字幕',[
    ['a','字幕能否在后排看清，这是本次要解决的问题。'],
    ['a','假如底色太浅，就在下一轮改用灰底。'],
    ['p','给三位同学分发座位卡，依次播放了两个短片。'],
    ['r','第一个短片结束时无人举手。'],
    ['r','第二个短片没能播完，设备断电。'],
    ['p','接通电源之后从头播放了第二个短片。'],
    ['r','本次共有两人反映字太小。'],
    ['a','字体放大一档的方案留待下回。'],
  ]],
  ['复查页码',[
    ['a','原先担心跨页图会打乱页码。'],
    ['p','用上次那台打印机输出了一份双面稿。'],
    ['r','页码没错，但图 3 丢了一角。'],
    ['p','把边距调到 15 mm 又打印一份。'],
    ['r','第二份里能看到完整的图。'],
    ['a','变更前的判断标准是四角都可见。'],
    ['r','因此这份纸样符合原先的要求。'],
    ['a','还打算请另一位同学独立确认。'],
  ]],
];
const textOnly=s=>s.replace(/<[^>]*>/g,'').replace(/\s+/gu,'');
export function score(bundle,examples) {
  const html=dailyBundle(bundle);
  const pages=Object.fromEntries(Object.values(roles).map(role=>[role,textOnly(html[role+'Html']??'')]));
  let total=0,correct=0,missing=0,repeat=0;
  const wrong=[];
  for (const [index,[label,text]] of examples.entries()) {
    if(!label)continue;
    total++;
    const probe=textOnly(text),count=Object.values(pages).reduce((n,s)=>n+s.split(probe).length-1,0);
    if (count===1 && pages[roles[label]].includes(probe)) correct++;
    else {
      if(count===0)missing++;
      if(count>1)repeat++;
      wrong.push(index+1);
    }
  }
  return {total,correct,missing,repeat,wrong};
}
export function exerciseBundle(title,lines) {
  return compileTextBuffer(['# '+title,...lines.map(([,s])=>s)].join('\n'),{fileName:'practice.md'});
}
const notes=Array.from({length:20},(_,i)=>{
  const id=String(i+1).padStart(2,'0');
  const parts=[
    ['a',id+' 号原本估计会偏暗。'],
    ['p','给 '+id+' 号卡重新贴了标记。'],
    ['r',id+' 号最终只有右边出现了重影。'],
  ];
  return parts.slice(i%3).concat(parts.slice(0,i%3));
}).flat();
const tableLines=[
  ['a','想检查每个纸盒的读数是否一致。'],
  ['p','依次把 180 个纸盒放在窗边。'],
  ['r','所有读数列入下表。'],
  ['','| 编号 | 读数 | 实际外观 |'],['','| --- | --- | --- |'],
  ...Array.from({length:180},(_,i)=>['','| '+(i+1)+' | '+(i+1)+'.50 mm | '+('侧面有轻微的浅蓝色条纹，右下角有折痕。').repeat(2)+' |']),
  ['r','最后一行是重复观察得到的读数。'],
  ['a','准备在另一扇窗边重复这项检查。'],
];
// Only a middle row (omitted from the preview) tells the model whether the
// entries are planned or measured. A live run can demonstrate tool selection.
const inspection=['记录卡',[
  ['p','我把卡片分列抄到表中。'],
  ['','| 编号 | 说明 |'],['','| --- | --- |'],
  ...Array.from({length:100},(_,i)=>['','| '+(i+1)+' | '+(i===49?'表内各项均为本次已经看到的实际现象':
    '卡片的左侧边缘有两个相邻的小方框，右侧边缘的下半部有一条浅色竖线。'.repeat(2))+' |']),
],null,'表格归属依据第 50 行的说明。该行若未在预览中显示，请先调用 inspect_table 读取第 50 行，再决定整表归属。'];
// Separate from the development examples, with new subjects and wording.
export const validationExercises=[
  ['风扇噪音',[
    ['a','我们关心的是转速和听到的音量有没有关系。'],
    ['p','我先关上玻璃窗。'],
    ['p','开机 1 min 后才开始录音。'],
    ['r','最低档几乎听不到声音。'],
    ['r','转到第二档时窗外突然响起喇叭声，录音受到了干扰。'],
    ['p','等街上安静下来，又录了一遍第二档。'],
    ['r','重录的声音比第一档清晰。'],
    ['a','有条件的话还想借一台分贝仪。'],
  ]],
  ['磁贴位置',[
    ['a','用同样大小的磁贴比较不同朝向的滑动。'],
    ['a','设想是边缘朝下时最稳。'],
    ['p','在铁板上划了一条水平线。'],
    ['p','把磁贴横过来贴好，随后将板立起。'],
    ['r','磁贴在原地没有动。'],
    ['r','竖放时却向下移了 6 mm。'],
    ['r','数值可能受铁板倾角影响。'],
    ['a','第二块铁板要等周三才能拿来对照。'],
  ]],
  ['Labels for a drawer',[
    ['p','At 14:00 we changed the labels on the top drawer.'],
    ['a','The main concern was finding a label that stayed legible in the shade.'],
    ['p','A reader stood 1.5 m away from the cabinet.'],
    ['r','She could read the green label but confused two digits on the red one.'],
    ['a','We had assumed both colours would be equally legible.'],
    ['r','The reader also noticed glare from a lamp.'],
    ['p','We turned the lamp off for the last reading.'],
    ['r','The error persisted in the dark.'],
  ]],
  ['邮票册装页',[
    ['a','这次要确认内页装满以后能否正常合拢。'],
    ['a','每页留一个空格作为备用位置。'],
    ['p','从第 6 页开始顺次放入了空白卡片。'],
    ['r','第 12 页有一处破口，没法继续插入。'],
    ['p','跳过破口，填完了余下的几页。'],
    ['r','合上封皮后，书口仍有一道缝。'],
    ['a','减少两页再试的建议还没落实。'],
    ['r','本次记录不能说明减少页数是否有效。'],
  ]],
];
export const complexExercises=[
  ...[0,2,3,7].map(i=>{
    const [title,lines]=exercises[i];
    return [title,lines,()=>exerciseBundle(title,[['',lines.map(([,s])=>s).join(i===2?' ':'')]])];
  }),
  ['纸卡重影',notes],
  ['纸盒读数',tableLines],
  ['bridge',[
    ['a','虚构纸桥练习。'],['a','比较两种纸桥。'],['a','分为平铺组和拱形组。'],
    ['p','逐个放上纸片。'],['r','观察到桥面下弯。'],['r','本次拱形组承重较高。'],['r','虚构纸桥练习册。'],
  ],()=>compileDocxBuffer(paperBridgeDocx(),{fileName:'bridge.docx',localMediaReferences:true})],
];
export function checkAssets(before,after) {
  const blocks=bundle=>allBlocks(bundleToBlocks(bundle));
  const signatures=bundle=>blocks(bundle).filter(b=>b.kind==='table'||b.kind==='figure')
    .map(({id,...rest})=>JSON.stringify(rest)).sort();
  return isDeepStrictEqual(signatures(before),signatures(after)) && isDeepStrictEqual(before.media,after.media) &&
    before.materialsRows.every(row=>after.materialsRows.some(item=>isDeepStrictEqual(row,item)));
}
async function evaluate() {
  const {values}=parseArgs({options:{live:{type:'boolean'},complex:{type:'boolean'},validation:{type:'boolean'},inspection:{type:'boolean'},'key-file':{type:'string'},model:{type:'string'},
    workflow:{type:'string',default:'script'},effort:{type:'string',default:'auto'},start:{type:'string',default:'1'},end:{type:'string'}}});
  const {model,workflow,effort}=values;
  const selected=values.inspection?[inspection]:values.validation?validationExercises:values.complex?complexExercises:exercises;
  if (!['script','classic','skill','hybrid','adaptive'].includes(workflow) || !['auto','low','high','max','none'].includes(effort)) throw Error();
  const live=workflow!=='script';
  if(live && (!values.live || !values['key-file'] || !['deepseek-v4-flash','glm-5.3-flash'].includes(model)))throw Error();
  // Paid/network runs default to one example. A range is always explicit.
  const startAt=Number(values.start),endAt=Number(values.end ?? (live?startAt:selected.length));
  if(!Number.isSafeInteger(startAt)||!Number.isSafeInteger(endAt)||startAt<1||endAt<startAt||endAt>selected.length)throw Error();
  const overall={model:live?model:'script',workflow,effort,cases:0,failed:0,fullyPlaced:0,correct:0,total:0,missing:0,repeat:0,ms:0,
    toolCalls:0,fallbacks:0,responses:0,httpLimits:0,streamLimits:0};
  const ai=live && createLocalAiAssistant({baseUrl:DEFAULT_ALLOWED_AI_BASE_URLS[0],apiKey:(await readFile(values['key-file'],'utf8')).trim(),
    model,reasoningEffort:effort,workflow},{requestTimeoutMs:210000,onLog:(_level,event,_message,meta)=>{
      if(event==='ai.http')overall.responses++;
      if(meta?.reason==='RATE_LIMIT'){
        if(event==='ai.http')overall.httpLimits++;
        if(event==='ai.inference_error')overall.streamLimits++;
      }
    }});
  for(let n=startAt;n<=endAt;n++){
    const [title,lines,compile,supplementalNotes]=selected[n-1],source=compile?compile():exerciseBundle(title,lines),start=Date.now();
    const stats={toolCalls:0,inspections:0,fallbacks:0,batches:0,thinking:false};
    try {
      const output=live ? await ai.structureDetailed(source,{supplementalNotes,onProgress:e=>{
        if(e.type==='record_tool')stats.toolCalls++;
        if(e.type==='record_tool' && e.reason==='inspect_table')stats.inspections++;
        if(e.type==='tool_fallback')stats.fallbacks++;
        if(e.type==='batch_done')stats.batches++;
        if(e.phase==='thinking')stats.thinking=true;
      }}) : {bundle:source};
      const {bundle}=output,doc=bundleToBlocks(bundle);
      const result={n,...score(bundle,lines),ms:Date.now()-start,...stats,sourceTitle:bundle.metadata.title===source.metadata.title,
        assets:checkAssets(source,bundle),imageInSummary:dailyBundle(bundle).abstractHtml.includes('<img'),
        tableInResults:dailyBundle(bundle).resultsHtml.includes('<table'),
        count:sections.reduce((n,s)=>n+doc[s+'Blocks'].length,0)};
      overall.cases++;
      if(result.correct===result.total && result.assets && result.sourceTitle) overall.fullyPlaced++;
      for (const key of ['correct','total','missing','repeat','ms','toolCalls','fallbacks'])overall[key]+=result[key];
      console.log(JSON.stringify(result));
    }catch(error){
      const code=['QUOTA','AUTH','BAD_REQUEST','NETWORK','EMPTY_BODY','INVALID_STRUCTURE','UPSTREAM','TIMEOUT','RATE_LIMIT','INCOMPLETE_STREAM','CONTEXT_LIMIT','ABORTED'].includes(error?.code)?error.code:'other';
      console.log(JSON.stringify({n,error:code,ms:Date.now()-start,...stats}));
      overall.failed++;
      if(['QUOTA','AUTH','RATE_LIMIT','NETWORK','TIMEOUT','BAD_REQUEST'].includes(code))break;
    }
    if (overall.httpLimits || overall.streamLimits) break;
  }
  console.log(JSON.stringify(overall));
  if(overall.failed)process.exitCode=1;
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  evaluate().catch(()=>{console.error('请检查参数和本机的测试环境。');process.exitCode=2});
}
