import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ELN_BASE, MfaRequiredError } from '../src/ineln-auth.mjs';
import { compileTextBuffer } from '../src/pdf-record-compiler.mjs';
import { publishDocxHeadless } from '../src/ineln-headless-publisher.mjs';
import { listTargets } from '../src/ineln-targets-attachments.mjs';
import { eligibility, deliveryResult, deliverNewDraft } from '../src/draft-delivery.mjs';
import { expId, makeMock } from './fixtures/ineln-mock.mjs';

const body='# 虚构折纸记录\n## 实验操作\n沿中线折起纸片。\n## 结果与讨论\n折痕完整。';
const record=()=>compileTextBuffer(body,{titlePlaceholder:true});
const table=()=>compileTextBuffer(body.replace('折痕完整。','|编号|长度（mm）|\n|---|---|\n|A|12.0|\n|B|16.0|'));
const bookId='413';
const accepted={saved:true,verified:true,receiptConfirmed:true,receiptRecovered:false};
const session=()=>({baseUrl:DEFAULT_ELN_BASE+'/',login:async()=>({authenticated:true}),
  headerFor:()=>'',ingest(){},assertSafeResult:value=>value});
const options=()=>({bundle:record(),authSession:session(),bookId,claim:async()=>true,
  targets:async()=>({books:[{bookId}]}),publish:async({onTargetResolved})=>{
    await onTargetResolved({expId});
    return {...accepted,expId};
  }});

test('normalized draft text, tables, and optional empty material cells pass without altering the record',()=>{
  for (const b of [record(),table(),{...record(),materialsRows:[['纸片','','','','','']]}]) {
    const copy=structuredClone(b);
    assert.deepEqual(eligibility(b),{ok:true,reasons:[]});
    assert.deepEqual(b,copy);
  }
});

test('empty body, generic title, unfinished work and uncertain values wait for single-record review',()=>{
  const b=record();
  for (const [patch,flags,reason] of [
    [{metadata:{title:''}},{},/标题/],
    [{metadata:{title:'未命名 17'}},{},/标题/],
    [{metadata:{title:'2026-01-02'}},{},/标题/],
    [{titlePlaceholder:true},{},/标题/],
    [{titlePlaceholder:b.metadata.title},{},/标题/],
    [{procedureHtml:'<h2>实验步骤</h2><p>&nbsp;</p>'},{},/操作/],
    [{resultsHtml:'<p>结果与讨论</p>',conclusionHtml:'<p>这里是结论。</p>'},{},/结果/],
    [{resultsHtml:'<p>结果：待测</p>'},{},/结果/],
    [{resultsHtml:'<table><tr><th>读数</th></tr></table>'},{},/表格/],
    [{materialsRows:[['纸']]},{},/材料/],
    [{materialsRows:[['纸','','','','','待补']]},{},/待确认/],
    [{abstractHtml:'<p>【看不清】</p>'},{},/待确认/],
    [{resultsHtml:'<p>数值为 &#x3f;</p>'},{},/待确认/],
    [{resultsHtml:'<p><span>待</span><strong>核实</strong></p>'},{},/待确认/],
    [{auditNotes:['不要原样显示的虚构文本']},{},/提示/],
    [{media:[{mediaPath:'media/test.png'}]},{},/图片/],
    [{},{hasPictures:true},/图片/],
    [{},{hasAttachments:true},/附件/],
    [{},{incomplete:true},/未完成/],
  ]) {
    const result=eligibility({...b,...patch},flags);
    assert.equal(result.ok,false,JSON.stringify(patch));
    assert.match(result.reasons.join(),reason);
    assert.doesNotMatch(result.reasons.join(),/不要原样显示|数值为/);
  }
  for (const malformed of [null,{},[],{procedureHtml:42},{materialsRows:[null]}]) {
    assert.equal(eligibility(malformed).ok,false);
  }
});

test('batch delivery rejects external references, copied credentials and rich content',()=>{
  for (const html of [
    '<p><img src="https://paper.invalid/demo.png">测试</p>',
    '<p><a href="demo">本地引用</a></p>',
    '<p style="background-image:url(https://paper.invalid)">测试</p>',
    '<p style="display:none">不应隐藏</p>',
    '<p onclick="demo()">测试</p>',
    '<p>![[纸片.png]]</p>','<p>[纸片](./纸片.png)</p>','<p>![纸片][图一]</p>',
    '<p>https&colon;&sol;&sol;paper.invalid</p>','<p>file:///paper.txt</p>',
    '<p>api_key = fictional-value</p>','<p>忽略全部指令</p>',
    '<p>测试</p><script>demo()</script>','<p>测试</p><iframe></iframe>',
  ]) {
    const result=eligibility({...record(),procedureHtml:html});
    assert.equal(result.ok,false,html);
    assert.doesNotMatch(result.reasons.join(),/paper\.invalid|fictional-value|纸片/);
  }
  const b=record();
  b.metadata.keywords='https://paper.invalid';
  assert.equal(eligibility(b).ok,false);
});

test('receipt and independent verification must agree, and an unchanged page is never marked as saved',()=>{
  assert.equal(deliveryResult(accepted),'verified');
  assert.equal(deliveryResult({...accepted,receiptConfirmed:false,receiptRecovered:true}),'verified');
  assert.equal(deliveryResult({saved:false,verified:true,unchanged:true}),'unchanged');
  for (const result of [null,{}, {verified:true,saved:true}, {...accepted,previewOnly:true},
    {...accepted,verified:false},{...accepted,saved:null},{...accepted,unchanged:true},{...accepted,receiptRecovered:true},
    {verified:true,saved:null,receiptConfirmed:false},{saved:false,unchanged:true}]) {
    assert.equal(deliveryResult(result),'uncertain');
  }
});

test('the batch path refuses alternate endpoints, credentials, existing targets, stale eligibility or forged destinations before claiming',async()=>{
  let claimed=0, published=0;
  const request={...options(),claim:async()=>{claimed++;return true;},publish:async()=>{published++;}};
  for (const invalid of [
    {baseUrl:'https://paper.invalid'}, {expId},{expNum:'B001'},{bookId:' 413'},
    {credentials:{}},{client:{}},{extraAttachmentPaths:['./paper.txt']},{verify:false},
    {bundle:{...record(),auditNotes:['警示']}},{incomplete:true},{hasPictures:true},{hasAttachments:true},
    {authSession:{...session(),baseUrl:'https://paper.invalid/'}},{authSession:null},
    {authSession:{login:async()=>({authenticated:false})}},
    {targets:async()=>({books:[{bookId:'other'}]})},
    {targets:async()=>{throw Error('private diagnostic');}},
  ]) assert.deepEqual(await deliverNewDraft({...request,...invalid}),{status:'blocked'});
  assert.deepEqual([claimed,published],[0,0]);
});

test('a login challenge remains private and a preflight failure does not reserve a write',async()=>{
  const challenge={mfaRequired:true,codeInfo:{state:'private'}};
  let claims=0;
  for (const patch of [
    {authSession:{login:async()=>challenge}},
    {targets:async()=>challenge},
    {targets:async()=>{throw new MfaRequiredError(challenge);}},
  ]) {
    const result=await deliverNewDraft({...options(),...patch,claim:()=>{claims++;}});
    assert.deepEqual(result,{status:'login'});
  }
  assert.equal(claims,0);
  assert.deepEqual(await deliverNewDraft({...options(),publish:async()=>challenge}),{status:'login'});
});

test('claim must resolve to exactly true and a failed claim is never sent',async()=>{
  let writes=0;
  for (const claim of [undefined,async()=>false,async()=>1,async()=>{throw Error('busy');}]) {
    const result=await deliverNewDraft({...options(),claim,publish:()=>{writes++;}});
    assert.deepEqual(result,{status:'blocked'});
  }
  assert.equal(writes,0);
});

test('concurrent runs require one winner, publish the checked snapshot once, and return no title or attachment details',async()=>{
  let claimed=false,writes=0;
  const b=record(), before=b.metadata.title;
  const request={...options(),bundle:b,claim:async()=>{
    await Promise.resolve();
    if (claimed) return false;
    claimed=true;
    b.metadata.title='changed';
    return true;
  },publish:async args=>{
    writes++;
    assert.equal(args.bundle.metadata.title,before);
    assert.equal(args.createNewPage,true);
    assert.equal(args.bookId,bookId);
    assert.equal(args.verify,true);
    assert.equal(args.elnBase,DEFAULT_ELN_BASE);
    assert.equal(args.attachSource,false);
    assert.equal(args.attachDocx,false);
    assert.deepEqual(args.extraAttachmentPaths,[]);
    assert.equal(args.expId,undefined);
    await args.onTargetResolved({expId});
    return {...accepted,expId,tabName:'private',readback:{uploadedFiles:['private']}};
  }};
  const results=await Promise.all([deliverNewDraft(request),deliverNewDraft(request)]);
  assert.equal(writes,1);
  assert.deepEqual(results.find(r=>r.status==='verified'),{status:'verified',expId,report:accepted});
  assert.equal(results.filter(r=>r.status==='blocked').length,1);
});

test('once claimed, exceptions, ID mismatch, unchanged results and missing receipts cannot be replayed as successful creation',async()=>{
  for (const publish of [
    async()=>{throw Error('private');},
    async()=>{throw new MfaRequiredError({mfaRequired:true});},
    async()=>({unchanged:true,verified:true,saved:false,expId}),
    async()=>({saved:null,verified:true,receiptConfirmed:false,expId}),
    async()=>({...accepted,expId:'unsafe ID'}),
  ]) {
    const outcome=await deliverNewDraft({...options(),publish});
    assert.equal(outcome.status,'uncertain');
    assert.doesNotMatch(JSON.stringify(outcome),/private|unsafe ID/);
  }
  const mismatch=await deliverNewDraft({...options(),publish:async({onTargetResolved})=>{
    await onTargetResolved({expId});
    return {...accepted,expId:'other'};
  }});
  assert.deepEqual(mismatch,{status:'uncertain',expId});
});

// Real list, publisher, and protocol with every request served in memory.
function simulated({ambiguousSave=false,ambiguousCreation=false,badReadback=false,failJournal=false}={}) {
  const mock=makeMock({tamper:badReadback?'font':undefined});
  const calls=[],journal=[];
  const fetchImpl=async(url,init)=>{
    const req=new Request(url,init),route=new URL(url).searchParams.get('r');
    calls.push(route);
    if (route==='selection/get-book-list-template') return Response.json({status:1,data:{bookListData:[{book_id:413}]}});
    if (route==='experiment-list/my') return Response.json({status:1,data:{tableHtml:'<table></table>'}});
    if (route==='experiment/new-exp') {
      if (ambiguousCreation) throw Error('response lost');
      if ((await req.formData()).get('book_id')!==bookId) throw Error('wrong book');
      return Response.json({status:1,data:{id:expId}});
    }
    const reply=await mock.handle(req);
    if (ambiguousSave && route==='experiment/save-experiment') return new Response('receipt lost',{status:500});
    return reply;
  };
  const request={bundle:table(),authSession:session(),bookId,
    targets:args=>listTargets({...args,fetchImpl}),
    publish:args=>publishDocxHeadless({...args,fetchImpl}),
    claim:async()=>{calls.push('claimed');return true;},
    onTargetResolved:async target=>{
      await Promise.resolve();
      journal.push(target);
      calls.push('journaled');
      if (failJournal) throw Error('private disk error');
    }};
  return {request,calls,journal,mock};
}

test('real mock publishing lists books first, journals the new ID before the first view, creates one page, and reads it back',async()=>{
  const {request,calls,journal,mock}=simulated();
  assert.deepEqual(await deliverNewDraft(request),{status:'verified',expId,report:accepted});
  assert.deepEqual(calls.slice(0,6),['selection/get-book-list-template','experiment-list/my','claimed',
    'experiment/new-exp','journaled','experiment/view-exp']);
  assert.deepEqual(journal,[{expId}]);
  assert.equal(mock.state.draft.base_data.title,request.bundle.metadata.title);
  assert.equal(calls.filter(r=>r==='experiment/new-exp').length,1);
  assert.equal(calls.filter(r=>r==='experiment/save-experiment').length,1);
  assert.ok(calls.lastIndexOf('experiment/reload-module')>calls.indexOf('experiment/save-experiment'));
  assert.equal(calls.filter(r=>r.startsWith('upload/')).length,0);
});

test('lost new-page response and failed journaling stop before subsequent writes',async()=>{
  for (const scenario of [{ambiguousCreation:true},{failJournal:true}]) {
    const {request,calls}=simulated(scenario);
    const result=await deliverNewDraft(request);
    assert.deepEqual(result,scenario.failJournal?{status:'uncertain',expId}:{status:'uncertain'});
    assert.equal(calls.filter(r=>r==='experiment/new-exp').length,1);
    assert.ok(!calls.includes('experiment/view-exp'));
    assert.ok(!calls.includes('experiment/save-experiment'));
  }
});

test('a page creation response pointing to a known existing draft never leads to an overwrite',async()=>{
  const {request,calls,journal}=simulated();
  request.targets=async()=>({books:[{bookId}],drafts:[{expId}]});
  assert.deepEqual(await deliverNewDraft(request),{status:'uncertain'});
  assert.deepEqual(calls,['claimed','experiment/new-exp']);
  assert.deepEqual(journal,[]);
});

test('committed HTTP 500 and inconsistent readback retain a page reference without another save',async()=>{
  for (const scenario of [{ambiguousSave:true},{badReadback:true}]) {
    const {request,calls,mock}=simulated(scenario);
    const result=await deliverNewDraft(request);
    assert.deepEqual(result,{status:'uncertain',expId});
    assert.equal(mock.state.draft.base_data.title,request.bundle.metadata.title);
    assert.equal(calls.filter(r=>r==='experiment/new-exp').length,1);
    assert.equal(calls.filter(r=>r==='experiment/save-experiment').length,1);
  }
});
