import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {EventEmitter} from 'node:events';
import {readFileSync} from 'node:fs';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
import {cleanPages} from '../src/image-pages.mjs';
import {paperCard,portrait} from '../src/macos-imaging-check.mjs';
import {readPictureDraft} from '../src/recognition.mjs';
import {readWindowsPages} from '../src/windows-ocr.mjs';
import {readWorkBuddyImage} from '../src/workbuddy-images.mjs';

const script=fileURLToPath(new URL('../src/macos-imaging.js',import.meta.url));
const check=fileURLToPath(new URL('../src/macos-imaging-check.mjs',import.meta.url));
const png=readFileSync(new URL('../examples/synthetic-photo.png',import.meta.url));
const card=paperCard(),jpeg=portrait();
const url=bytes=>'data:image/'+(bytes[0]===0x89?'png':'jpeg')+';base64,'+bytes.toString('base64');
const frame=text=>'P'+Buffer.from(text).toString('base64')+'\n';
const privateValue='fictional-personal-value';
const safe=expected=>error=>{
  assert.equal(error.code??error.status,expected);
  assert.doesNotMatch(error.stack+JSON.stringify(error),/fictional-personal-value|base64|osascript|\.js|\/src\/|[a-z]:\\/i);
  return true;
};

// Exercise the real host adapters, including their stream protocol. This is
// not a substitute for the native test at the end of this file.
function darwin(t,respond){
  t.mock.property(process,'platform','darwin');
  const calls=[];
  t.mock.method(childProcess,'spawn',(exe,args,options)=>{
    const child=Object.assign(new EventEmitter(),{
      stdin:new PassThrough(),stdout:new PassThrough(),exitCode:null,
      kill(){this.killed=true;},
    });
    const input=[];
    child.stdin.on('data',part=>input.push(part));
    const call={exe,args,options,child,get input(){return Buffer.concat(input);},close(code,output){
      if(output)child.stdout.write(output);
      child.exitCode=code;
      child.emit('close',code);
    }};
    calls.push(call);
    if(respond)setImmediate(()=>respond(call));
    return child;
  });
  return calls;
}

function command(call,...args){
  assert.equal(call.exe,'/usr/bin/osascript');
  assert.deepEqual(call.args,['-l','JavaScript',script,...args]);
  assert.equal(call.options.shell,false);
  assert.deepEqual(call.options.stdio,['pipe','pipe','ignore']);
  assert.deepEqual(call.options.env,{PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8'});
}

test('simulated Mac image jobs use fixed commands, isolated stdin, bounded concurrency and metadata removal',async t=>{
  const calls=darwin(t);
  const overview=readWorkBuddyImage(jpeg);
  const detail=readWorkBuddyImage(card,{detail:{x:1000,y:0}});
  await assert.rejects(readWorkBuddyImage(png),safe(409));
  command(calls[0],'image');
  command(calls[1],'image','1000','0');
  assert.deepEqual(calls[0].input,jpeg);
  assert.deepEqual(calls[1].input,card);
  calls[0].close(0,jpeg);
  calls[1].close(0,png);
  assert.deepEqual(await Promise.all([overview,detail]),cleanPages([url(jpeg),url(png)]));
  for(const output of [jpeg,card,Buffer.from(privateValue),Buffer.alloc(2800*1024+1)]){
    const invalid=readWorkBuddyImage(png,{detail:{x:500,y:500}});
    calls.at(-1).close(0,output);
    await assert.rejects(invalid,safe(422));
  }
});

test('invalid coordinates, frames and cancelled work never launch a Mac helper',async t=>{
  const calls=darwin(t);
  let invoked=false;
  for(const detail of [{x:0,y:1001},{x:0,y:1,url:privateValue},{get x(){invoked=true;return 1;},y:0}]){
    await assert.rejects(readWorkBuddyImage(png,{detail}),safe(400));
  }
  assert.equal(invoked,false);
  await assert.rejects(readWorkBuddyImage(Buffer.from(privateValue)),safe(422));
  await assert.rejects(readWorkBuddyImage(png,{signal:AbortSignal.abort(privateValue)}),safe(409));
  await assert.rejects(readWindowsPages([privateValue]),safe('LOCAL_OCR_INVALID'));
  await assert.rejects(readWindowsPages(Array(7).fill(url(jpeg))),safe('LOCAL_OCR_INVALID'));
  await assert.rejects(readWindowsPages([url(png)],{signal:AbortSignal.abort(privateValue)}),safe('ABORT_ERR'));
  assert.equal(calls.length,0);
});

test('the simulated Vision worker receives cleaned pages in order and must return one complete frame per input',async t=>{
  const calls=darwin(t);
  const pages=[jpeg,png,jpeg,png,jpeg,png].map(url);
  const reading=readWindowsPages(pages);
  command(calls[0],'ocr');
  assert.equal(calls[0].input.toString('ascii'),cleanPages(pages).map(page=>page.split(',')[1]+'\n').join(''));
  const lines=['纸卡甲\n2.40','','PAPER 2468','卡 2','','末页'];
  calls[0].close(0,lines.map(frame).join(''));
  const result=await reading;
  assert.equal(result.text,lines.filter(Boolean).join('\n\n'));
  assert.deepEqual(result.pages.map(page=>page.lines),[2,0,1,1,0,1]);
  for(const [code,body,reason] of [[11,privateValue,'UNAVAILABLE'],[12,privateValue,'FAILED'],[13,'','LIMIT'],
    [0,frame('A')+frame('B'),'FAILED'],[0,'P/wo=\n','FAILED'],[0,frame('文'.repeat(50001)),'LIMIT']]){
    const failing=readWindowsPages([url(jpeg)]);
    calls.at(-1).close(code,body);
    await assert.rejects(failing,safe('LOCAL_OCR_'+reason));
  }
});

test('abort and timeout terminate simulated Mac workers without exposing partial data',async t=>{
  const calls=darwin(t);
  t.mock.timers.enable({apis:['setTimeout']});
  const controller=new AbortController();
  const detail=readWorkBuddyImage(png,{signal:controller.signal});
  const ocr=readWindowsPages([url(jpeg)]);
  calls[1].child.stdout.write(frame(privateValue));
  controller.abort(Error(privateValue));
  t.mock.timers.tick(40000);
  await assert.rejects(detail,safe(409));
  await assert.rejects(ocr,safe('LOCAL_OCR_TIMEOUT'));
  for(const call of calls){
    assert.ok(call.child.killed);
    call.close(null);
  }
});

test('the standalone review flow keeps the chosen AI first and invokes simulated Vision only as an allowed fallback',async t=>{
  const events=[];
  const calls=darwin(t,call=>{events.push('local');call.close(0,frame('纸卡原文'));});
  const body={mode:'vision',pages:[url(jpeg)],shareImages:true,ai:{enabled:true,campusOnly:true},localFallback:true};
  const options={allowLocal:true,assistantFor:async()=>({reviewImage:async()=>{
    events.push('ai');
    if(events.length>1)throw Object.assign(Error('synthetic'),{code:'NETWORK'});
    return {text:'纸卡文字',questions:[]};
  }})};
  assert.equal((await readPictureDraft(body,options)).text,'纸卡文字');
  assert.equal(calls.length,0);
  await assert.rejects(readPictureDraft({...body,localFallback:false},options),{code:'NETWORK'});
  assert.equal(calls.length,0);
  const result=await readPictureDraft(body,options);
  assert.equal(result.text,'纸卡原文');
  assert.deepEqual(events,['ai','ai','ai','local']);
  command(calls[0],'ocr');
});

// Run the helper's geometry and language policy as JavaScript on any OS.
// No native symbols are resolved here.
test('the JXA helper clamps original-size crops and selects only supported languages',()=>{
  const $=Object.assign(value=>value,{NSMakeRect:(x,y,w,h)=>[x,y,w,h]});
  const context={$,ObjC:{import(){},deepUnwrap:value=>value},Ref:()=>null};
  runInNewContext(readFileSync(script,'utf8'),context);
  assert.deepEqual(context.cropRect(1792,2048,1536,1000,1000),[256,1024,1536,1024]);
  assert.deepEqual(context.cropRect(3200,1600,1536,0,0),[0,0,1536,1024]);
  assert.deepEqual(context.cropRect(3200,1600,768,500,500),[1216,544,768,512]);
  assert.deepEqual(context.cropRect(96,160,1536,500,500),[0,0,96,160]);
  const request={supportedRecognitionLanguagesAndReturnError:()=>['fr-FR','en-US','zh-Hans','zh-Hant']};
  assert.deepEqual([...context.languages(request)],['zh-Hans','zh-Hant','en-US']);
  $.VNRecognizeTextRequest={supportedRecognitionLanguagesForTextRecognitionLevelRevisionError:()=>['en-US']};
  assert.deepEqual([...context.languages({})],['en-US']);
});

test('JXA policy rejects extra frames and oversized inputs before rasterizing, and retries a crop without scaling',()=>{
  // Stub the native boundary, not the production render loop. Orientation 6
  // interchanges the image axes, making a raw-coordinate crop detectable.
  const calls=[],crops=[];
  const image={width:4096,height:3000,frames:1};
  const $=Object.assign(v=>v,{
    kCGImagePropertyPixelWidth:'width',kCGImagePropertyPixelHeight:'height',
    kCGImageSourceCreateThumbnailFromImageAlways:'force',kCGImageSourceCreateThumbnailWithTransform:'orient',
    kCGImageSourceThumbnailMaxPixelSize:'edge',
    NSMutableDictionary:{get dictionary(){return {setObjectForKey(v,k){this[k]=v;}};}},
    NSMutableData:{get data(){return {};}},
    CGImageSourceCreateWithData:()=>image,CGImageSourceGetCount:i=>i.frames,CGImageSourceGetType:()=>'public.jpeg',
    CGImageSourceCopyPropertiesAtIndex:i=>({objectForKey:k=>i[k]}),
    CGImageSourceGetStatus:i=>i.status,CGImageSourceGetStatusAtIndex:()=>-1,
    CGImageSourceCreateThumbnailAtIndex(i,index,options){
      calls.push([index,options.force,options.orient,options.edge]);
      return {width:i.height,height:i.width};
    },
    CGImageGetWidth:i=>i.width,CGImageGetHeight:i=>i.height,
    NSMakeRect:(x,y,width,height)=>({x,y,size:{width,height}}),
    CGImageCreateWithImageInRect(i,rect){crops.push(rect);return rect.size;},
    CGImageDestinationCreateWithData:(data,type)=>({data,type}),
    CGImageDestinationAddImage(output,i){output.data.length=i.width===1536?2800*1024+1:123;},
    CGImageDestinationFinalize:output=>output.type==='public.png',
  });
  const context={$,ObjC:{import(){},unwrap:value=>value,castRefToObject:value=>value}};
  runInNewContext(readFileSync(script,'utf8'),context);
  const render=()=>context.render(jpeg,['image','1000','1000']);
  image.frames=2;
  assert.throws(render,e=>e===12);
  image.frames=1;
  image.width=22000;
  assert.throws(render,e=>e===12);
  assert.deepEqual(calls,[]);
  image.width=4096;
  image.status=-1;
  assert.throws(render,e=>e===12);
  assert.deepEqual(crops,[]);
  calls.length=0;
  image.status=0;
  assert.equal(render().length,123);
  assert.deepEqual(calls,[[0,true,true,4096]]);
  assert.deepEqual(crops,[
    {x:1464,y:3072,size:{width:1536,height:1024}},
    {x:1720,y:3243,size:{width:1280,height:853}},
  ]);
});

test('the built-in check refuses input arguments and never reports native success on a non-Mac',()=>{
  const tested=childProcess.spawnSync(process.execPath,[check,privateValue],{encoding:'utf8',timeout:10000});
  assert.equal(tested.status,2);
  assert.equal(tested.stdout,'');
  assert.ok(!tested.stderr.includes(privateValue));
});

test('native macOS ImageIO, EXIF, crop and Vision process only generated pixels',{skip:process.platform!=='darwin'},()=>{
  const result=childProcess.spawnSync(process.execPath,[check],{encoding:'utf8',timeout:220000});
  assert.equal(result.status,0,result.stdout+result.stderr);
  assert.match(result.stdout,/本机文字识别通过/);
});
