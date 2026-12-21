import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createReviewStream} from '../ui/review-stream.js';

const settle=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(t,change=()=>{}){
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const headers={'X-Local-Token':'synthetic','X-Workbench-Window':'one-pane'};
  const requests=[],statuses=[],state={ready:0,changes:0};
  // Deliberately ignore abort while fetching so late responses can be tested.
  t.mock.method(globalThis,'fetch',(url,options)=>{
    const answer=Promise.withResolvers();
    const request={url,options,signal:options.signal,fail:()=>answer.reject(Error('offline')),
      respond(status=200,first='\n'){
        const body=new ReadableStream({
          start(controller){
            request.send=text=>controller.enqueue(new TextEncoder().encode(text));
            request.end=()=>controller.close();
            if(first)request.send(first);
          },
          cancel(){request.cancelled=true;},
        });
        answer.resolve({status,ok:status===200,body});
      }};
    requests.push(request);
    return answer.promise;
  });
  const stream=createReviewStream({headers,onReady(){state.ready++;},onStatus(code){statuses.push(code);},
    onChange(){state.changes++;return change();}});
  t.after(()=>{
    stream.stop();
    for(const {url,options} of requests){
      assert.equal(url,'/api/library/events');
      assert.deepEqual(options,{headers,credentials:'omit',redirect:'error',signal:options.signal});
    }
  });
  const tick=async ms=>{t.mock.timers.tick(ms);await settle();};
  return {stream,state,statuses,requests,tick};
}

test('review stream consumes heartbeats and split changes even while the previous list read is waiting',async t=>{
  const gate=Promise.withResolvers();
  const {stream,state,statuses,requests,tick}=fixture(t,()=>gate.promise);
  stream.start();stream.start();
  assert.deepEqual(statuses,[]);
  const [first]=requests;
  first.respond();await settle();
  assert.deepEqual(state,{ready:1,changes:0});
  first.send('{"id":"A",');await settle();
  assert.equal(state.changes,0);
  first.send('"v":2}\n');await settle();
  for(let i=0;i<4;i++){await tick(15000);first.send('\n');await settle();}
  assert.equal(state.changes,1);
  first.send('{"id":"B","v":3}\n');await settle();
  assert.equal(state.changes,2);
  gate.resolve();
  stream.wake();await settle();
  stream.retry();await settle();
  assert.equal(state.changes,4);
  assert.equal(requests.length,1);
  assert.deepEqual(statuses,['online']);
});

test('a short disconnect recovers quietly, while silence after a partial line expires the stream',async t=>{
  const {stream,state,statuses,requests,tick}=fixture(t);
  stream.start();
  requests[0].respond();await settle();
  requests[0].end();await settle();
  await tick(500);
  requests[1].respond();await settle();
  await tick(2000);
  assert.deepEqual(statuses,['online']);
  assert.equal(state.changes,1);
  await tick(30000);
  requests[1].send('{"id":');await settle();
  await tick(3000);
  assert.equal(requests[1].signal.aborted,true);
  await tick(1500);
  assert.deepEqual(statuses,['online','retrying']);
  requests[2].respond();await settle();
  assert.equal(state.changes,2);
  await tick(1000);
  assert.equal(statuses.at(-1),'online');
});

test('repeated immediate closes keep backing off without flashing an online status',async t=>{
  const {stream,statuses,requests,tick}=fixture(t);
  stream.start();
  requests[0].fail();await settle();await tick(500);
  requests[1].fail();await settle();await tick(1000);
  assert.deepEqual(statuses,['retrying']);
  for(const delay of [2000,4000,8000]){
    const count=requests.length,request=requests.at(-1);
    request.respond();await settle();
    request.send('\n');await settle();
    request.end();await settle();
    await tick(delay-1);
    assert.equal(requests.length,count);
    await tick(1);
    assert.equal(requests.length,count+1);
  }
  assert.deepEqual(statuses,['retrying','offline']);
});

test('a stalled handshake times out before headers or before the first line, then retries at a capped interval',async t=>{
  const {stream,state,statuses,requests,tick}=fixture(t);
  stream.start();
  for(const delay of [500,1000,2000,4000,8000,15000,15000]){
    const count=requests.length,attempt=requests.at(-1);
    if(count%2===0){attempt.respond(200,'');await settle();}
    await tick(5000);
    assert.equal(attempt.signal.aborted,true);
    await tick(delay-1);
    assert.equal(requests.length,count);
    await tick(1);
    assert.equal(requests.length,count+1);
  }
  assert.deepEqual(statuses,['retrying','offline']);
  assert.equal(state.ready,1);
  requests.at(-1).respond();await settle();
  await tick(1000);
  assert.equal(statuses.at(-1),'online');
  assert.equal(state.changes,1);
  await tick(14000);
  requests.at(-1).send('\n');await settle();
  requests.at(-1).end();await settle();
  await tick(500);
  assert.equal(requests.length,9);
});

test('wake repairs a suspended stream, stop releases it and a restored page reconciles once',async t=>{
  const {stream,state,requests,tick}=fixture(t);
  stream.start();
  requests[0].respond();await settle();
  t.mock.timers.setTime(Date.now()+60000);
  stream.wake();stream.wake();
  assert.equal(requests.length,2);
  assert.ok(requests[0].signal.aborted);
  requests[1].respond();await settle();
  assert.equal(state.changes,1);
  stream.stop();stream.wake();stream.retry();
  await tick(60000);
  assert.ok(requests[1].signal.aborted&&requests[1].cancelled);
  assert.equal(requests.length,2);
  stream.start(true);
  requests[2].respond();await settle();
  assert.equal(state.changes,2);
});

test('late responses from an abandoned handshake cannot expire or update its replacement',async t=>{
  const {stream,state,statuses,requests,tick}=fixture(t);
  stream.start();
  requests[0].fail();await settle();
  stream.wake();
  stream.retry();stream.retry();
  requests[3].respond();await settle();
  requests[1].respond(403);
  requests[2].respond(200,'{"id":"stale","v":4}\n');
  await tick(2000);
  assert.ok(requests[1].cancelled&&requests[2].cancelled);
  assert.deepEqual(statuses,['online']);
  assert.equal(state.changes,1);
  assert.equal(requests.length,4);
});

for(const status of [401,403,412]){
  test('review stream never reclaims an expired window after HTTP '+status,async t=>{
    const {stream,state,statuses,requests,tick}=fixture(t);
    stream.start();
    requests[0].respond(503);await settle();
    await tick(500);
    requests[1].respond(status);await settle();
    stream.retry();stream.wake();stream.start(true);
    await tick(60000);
    assert.deepEqual(statuses,['expired']);
    assert.deepEqual(state,{ready:1,changes:0});
    assert.equal(requests.length,2);
  });
}

test('visibility never tears down a healthy stream and a failed update is recovered on a new handshake',async t=>{
  const posted=[],requests=[],headers={'X-Workbench-Window':'fixture'};
  t.mock.method(globalThis,'fetch',async(url,{method,signal,headers,keepalive})=>{
    assert.equal(url,'/api/library/events');
    const visibility=headers['X-Review-Visibility'];
    if(method==='POST'){
      assert.ok(keepalive);
      posted.push(visibility);
      if(posted.length===2)throw Error('no ack');
      return {ok:true};
    }
    requests.push({signal,visibility});
    return {ok:true,status:200,body:new ReadableStream({start(c){c.enqueue(new Uint8Array([10]));}})};
  });
  const stream=createReviewStream({headers,onReady(){},onStatus(){},onChange(){}});
  t.after(()=>stream.stop());
  stream.start();
  await settle();
  stream.visibility(true);
  stream.visibility(true);
  await settle();
  assert.equal(requests.length,1);
  assert.equal(requests[0].signal.aborted,false);
  stream.visibility(false);
  await settle();
  assert.deepEqual(posted,['1:hidden','2:visible']);
  assert.equal(requests.length,2);
  assert.equal(requests[0].signal.aborted,true);
  assert.equal(requests[1].visibility,'2:visible');
});
