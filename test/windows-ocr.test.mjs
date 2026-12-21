import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {EventEmitter} from 'node:events';
import {readFile} from 'node:fs/promises';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {readWindowsPages} from '../src/windows-ocr.mjs';

// A neutral 160 x 96 baseline grayscale JPEG, composed entirely of zero DC
// deltas and end-of-block codes. Neither fixture contains private material.
const blank='data:image/jpeg;base64,'+Buffer.from(
  'ffd8ffdb004300'+'01'.repeat(64)+'ffc0000b08006000a001011100'+
  'ffc400260001'+'00'.repeat(16)+'1001'+'00'.repeat(16)+
  'ffda0008010100003f00'+'00'.repeat(60)+'ffd9','hex').toString('base64');
const frame=text=>'P'+Buffer.from(text,'utf8').toString('base64')+'\r\n';
const privateDetail='private-ocr-input';
function only(code) {
  return error=>{
    assert.equal(error.code,code);
    assert.doesNotMatch(error.stack+JSON.stringify(error),/private-ocr-input|powershell|base64|[a-z]:\\|\/src\/|\.ps1/i);
    return true;
  };
}

function helper(t) {
  t.mock.property(process,'platform','win32');
  const calls=[];
  t.mock.method(childProcess,'spawn',(exe,args,options)=>{
    const child=new EventEmitter();
    child.stdin=new PassThrough();
    child.stdout=new PassThrough();
    child.exitCode=null;
    const call={exe,args,options,child,input:'',killed:false};
    child.stdin.on('data',chunk=>{call.input+=chunk.toString('ascii');});
    child.kill=()=>{call.killed=true;return true;};
    call.close=(code,output='')=>{
      child.stdout.write(output);
      child.exitCode=code;
      child.emit('close',code);
    };
    calls.push(call);
    return child;
  });
  return calls;
}

test('the offline worker receives only image bytes through stdin, and supports up to six ordered pages',async t=>{
  const calls=helper(t);
  const pending=readWindowsPages(Array(6).fill(blank));
  assert.equal(calls.length,1);
  const call=calls[0];
  assert.match(call.exe,/powershell\.exe$/i);
  assert.deepEqual(call.args.slice(0,-1),['-NoLogo','-NoProfile','-NonInteractive','-File']);
  assert.match(call.args.at(-1),/windows-ocr\.ps1$/);
  assert.equal(call.options.shell,false);
  assert.equal(call.options.windowsHide,true);
  assert.deepEqual(call.options.stdio,['pipe','pipe','ignore']);
  assert.ok(!call.args.join(' ').includes(blank.slice(-40)));
  assert.ok(call.input===(blank.split(',')[1]+'\n').repeat(6));
  const raw=['纸片 A\n12.40 mm','','B 15.60','','空白对照',''].map(frame).join('');
  call.child.stdout.write(raw.slice(0,3));
  call.close(0,raw.slice(3));
  const result=await pending;
  assert.equal(result.text,'纸片 A\n12.40 mm\n\nB 15.60\n\n空白对照');
  assert.equal(result.pages.length,6);
  assert.deepEqual(result.pages.map(p=>p.lines),[2,0,1,0,1,0]);
  assert.deepEqual(result.pages[1],{text:'',lines:0});
});

test('unsafe image input and an already cancelled request never start a process',async t=>{
  const calls=helper(t);
  for (const pages of [null,[],Array(1),Array(7).fill(blank),['file:///'+privateDetail],['https://paper.invalid/'],
    ['data:image/png;base64,AAAA'],[blank+'!'],[blank.replace('jpeg','png')]]) {
    await assert.rejects(readWindowsPages(pages),only('LOCAL_OCR_INVALID'));
  }
  await assert.rejects(readWindowsPages([blank],{signal:{}}),only('LOCAL_OCR_FAILED'));
  await assert.rejects(readWindowsPages([blank],{signal:AbortSignal.abort(Error(privateDetail))}),only('ABORT_ERR'));
  assert.equal(calls.length,0);
});

test('blank output is distinguishable from unavailable OCR or a failed decoder',async t=>{
  const calls=helper(t);
  const blankPage=readWindowsPages([blank]);
  calls.at(-1).close(0,frame(''));
  assert.deepEqual(await blankPage,{text:'',pages:[{text:'',lines:0}]});
  for (const [code,expected] of [[1,'UNAVAILABLE'],[11,'UNAVAILABLE'],[12,'FAILED'],[13,'LIMIT'],[null,'FAILED']]) {
    const pending=readWindowsPages([blank]);
    calls.at(-1).close(code,frame(privateDetail));
    await assert.rejects(pending,only('LOCAL_OCR_'+expected));
  }
  const pending=readWindowsPages([blank]);
  calls.at(-1).child.emit('error',Error(privateDetail));
  await assert.rejects(pending,only('LOCAL_OCR_UNAVAILABLE'));
});

test('unexpected stdout, malformed UTF-8, missing or extra pages and incomplete output are rejected',async t=>{
  const calls=helper(t);
  for (const output of ['',privateDetail+'\n','P/wo=\n','Pinvalid!\n',frame('a\0b'),frame('a')+frame('b'),frame('a').trim()]) {
    const pending=readWindowsPages([blank]);
    calls.at(-1).close(0,output);
    await assert.rejects(pending,only('LOCAL_OCR_FAILED'));
  }
});

test('transcript limit includes page separators, with no silent truncation or partial results',async t=>{
  const calls=helper(t);
  const exact=readWindowsPages([blank,blank]);
  calls.at(-1).close(0,frame('字'.repeat(49997))+frame('文'));
  assert.equal((await exact).text.length,50000);
  const excess=readWindowsPages([blank,blank]);
  calls.at(-1).close(0,frame('字'.repeat(49998))+frame('文'));
  await assert.rejects(excess,only('LOCAL_OCR_LIMIT'));
  const overflow=readWindowsPages([blank]);
  calls.at(-1).child.stdout.write(Buffer.alloc(256*1024+1,65));
  await assert.rejects(overflow,only('LOCAL_OCR_LIMIT'));
  assert.equal(calls.at(-1).killed,true);
});

test('cancellation and timeout stop the worker even after receiving a partial page',async t=>{
  const calls=helper(t);
  t.mock.timers.enable({apis:['setTimeout']});
  const controller=new AbortController();
  const pending=readWindowsPages([blank,blank],{signal:controller.signal});
  calls.at(-1).child.stdout.write(frame(privateDetail));
  controller.abort(Error(privateDetail));
  await assert.rejects(pending,only('ABORT_ERR'));
  assert.ok(calls.at(-1).killed);
  calls.at(-1).close(0,frame('late'));
  const slow=readWindowsPages([blank]);
  t.mock.timers.tick(95000);
  await assert.rejects(slow,only('LOCAL_OCR_TIMEOUT'));
  assert.ok(calls.at(-1).killed);
});

test('other platforms do not attempt to launch a Windows process',async t=>{
  t.mock.property(process,'platform','linux');
  const spy=t.mock.method(childProcess,'spawn',()=>{throw Error(privateDetail);});
  await assert.rejects(readWindowsPages([blank]),only('LOCAL_OCR_UNAVAILABLE'));
  assert.equal(spy.mock.callCount(),0);
});

test('real Windows OCR accepts the synthetic handwriting and a blank JPEG, or reports the missing engine',async t=>{
  if (process.platform!=='win32') return t.skip('Windows only');
  const png='data:image/png;base64,'+await readFile(new URL('../examples/synthetic-handwriting.png',import.meta.url),'base64');
  let result;
  try { result=await readWindowsPages([png,blank]); }
  catch (error) {
    if (error.code!=='LOCAL_OCR_UNAVAILABLE') throw error;
    only('LOCAL_OCR_UNAVAILABLE')(error);
    t.diagnostic('Windows OCR is unavailable in this environment. Verified the offline fallback only.');
    return;
  }
  assert.equal(result.pages.length,2);
  const [first,second]=result.pages;
  assert.equal(first.lines,first.text?first.text.split('\n').length:0);
  assert.deepEqual(second,{text:'',lines:0});
  assert.equal(result.text,first.text);
  t.diagnostic('Synthetic page recognized by Windows. Lines returned: '+first.lines);
});
