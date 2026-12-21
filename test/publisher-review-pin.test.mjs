import assert from 'node:assert/strict';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {PublicationError,publishDocxHeadless} from '../src/ineln-headless-publisher.mjs';
import {encodeTempData} from '../src/ineln-protocol.mjs';
import {expId,imagePath,makeMock} from './fixtures/ineln-mock.mjs';

const view='experiment/view-exp',save='experiment/save-experiment',resolve='experiment/get-exp-id-by-exp-num';
const original={base_data:{title:'原纸卡',keywords:'浅蓝'},module_data:[
  {info:{exp_module_relay_id:416},data:{html:'<p>纸卡背面有浅色标记。</p>'}},
  {info:{exp_module_relay_id:952},data:{html:'<p>边缘平整。</p>'}},
]};
const paper={metadata:{title:'纸卡归类',keywords:'蓝色'},procedureHtml:'<p>按颜色整理。</p>',
  resultsHtml:'<p>蓝色纸卡。</p>',materialsRows:[],media:[]};

// All routes terminate in the existing in-memory paper fixture.
function fixture({empty=false}={}){
  const mock=makeMock({existing:!empty,initialDraft:empty?null:original});
  const calls=[],logs=[];
  const sim={mock,calls,logs,id:expId,noWrite:0};
  const fetchImpl=async(url,init)=>{
    const route=new URL(url).searchParams.get('r');
    calls.push(route);
    if(new URL(url).pathname===imagePath)return sim.image();
    if(route===resolve)return Response.json({status:1,data:sim.id});
    if(route==='experiment/new-exp')return Response.json({status:1,data:{id:sim.id}});
    const response=await mock.handle(new Request(url,init));
    if(route==='experiment/reload-module'&&sim.reload)return sim.reload(response);
    if(route!==view)return response;
    const json=await response.json();
    const {data}=json;
    data.expId=sim.id;
    data.exp_version=3;
    data.contentHtml='<input type="hidden" name="nonce" value="n'+calls.length+'">'+
      data.contentHtml.replace('1712345671',String(calls.length)).replaceAll('<script ','<script nonce="s'+calls.length+'" ');
    sim.change?.(json,calls.length);
    return Response.json(json);
  };
  sim.publish=options=>publishDocxHeadless({
    baseUrl:'https://fiction.invalid/',cookieHeader:'fiction=fictional-private',fetchImpl,expId,
    bundle:structuredClone(paper),onLog:(...args)=>logs.push(args),onNoWrite:()=>sim.noWrite++,...options,
  });
  sim.preview=async (options={})=>{
    let pin;
    const preview=await sim.publish({...options,previewOnly:true,onReviewTarget:value=>{pin=value;}});
    assert.ok(pin);
    assert.equal(preview.saved,false);
    return {pin,preview};
  };
  return sim;
}

test('one async review of the original page precedes the first mutation and survives clock and nonce changes',async()=>{
  const sim=fixture(),{pin,preview}=await sim.preview();
  assert.deepEqual(sim.calls,[view]);
  assert.deepEqual(Object.keys(pin).sort(),['expId','fingerprint','title']);
  assert.equal(pin.expId,expId);
  assert.equal(pin.title,original.base_data.title);
  assert.match(pin.fingerprint,/^[a-f0-9]{64}$/);
  const observed=[];
  const result=await sim.publish({reuseExistingImages:true,async onReviewTarget(target){
    await new Promise(resolve=>setImmediate(resolve));
    observed.push({target,calls:[...sim.calls]});
    return target.fingerprint===pin.fingerprint;
  }});
  assert.deepEqual(observed,[{target:pin,calls:[view,view]}]);
  assert.equal(result.verified,true);
  assert.equal(sim.calls.indexOf(save),2,'no extra read when there was no image to compare');
  assert.equal(sim.calls.filter(r=>r===save).length,1);
  assert.equal(sim.noWrite,0);
  const visible=JSON.stringify({result,preview,logs:sim.logs});
  assert.doesNotMatch(visible,/fictional-private|原纸卡|浅色标记|fingerprint/);
  assert.ok(!visible.includes(pin.fingerprint));
});

test('page, version, text, table, column, attachment and hidden control changes invalidate the approved preview',async()=>{
  const sim=fixture(),{pin}=await sim.preview();
  const cases=[
    json=>json.data.exp_version++,json=>json.draft_revision='r2',json=>json.data.tabName='另一册',
    ...[
      ['2&#x39;','30'],['原纸卡','另一张纸卡'],['浅蓝','白色'],['浅色标记','绿色标记'],
      ['边缘平整','边缘卷曲'],['Experimental Procedure','纸片整理'],['Name','纸色'],
      ['Mock drawing.svg','另一张.svg'],['6581','7581'],['Mock caption.','另一条说明。'],
      ['<input id="template_id"','<input type="hidden" name="exp_version" value="2"><input id="template_id"'],
    ].map(([before,after])=>json=>{json.data.contentHtml=json.data.contentHtml.replace(before,after);}),
  ];
  for(const [index,change] of cases.entries()){
    sim.change=change;
    const seen=[];
    await assert.rejects(sim.publish({onReviewTarget:target=>{
      seen.push(target);
      return target.fingerprint===pin.fingerprint;
    }}),/确认已失效/);
    assert.equal(seen.length,1,'check '+index);
    assert.notEqual(seen[0].fingerprint,pin.fingerprint);
    assert.equal(sim.noWrite,index+1);
    assert.ok(sim.calls.every(r=>r===view));
    assert.deepEqual(sim.mock.state.draft,original);
  }
});

test('resolving the same number to a different editable ID cannot apply the previous pin',async()=>{
  const sim=fixture(),number={expId:undefined,expNum:'P2026-01'};
  const {pin}=await sim.preview(number);
  sim.id='709';
  let received;
  await assert.rejects(sim.publish({...number,onReviewTarget:next=>{
    received=next;return next.fingerprint===pin.fingerprint;
  }}),PublicationError);
  assert.equal(received.expId,'709');
  assert.notEqual(received.fingerprint,pin.fingerprint);
  assert.deepEqual(sim.calls,[resolve,view,resolve,view]);
  assert.equal(sim.noWrite,1);
});

test('a failed guard never adds missing sections, uploads files or images, saves or replays its exception',async()=>{
  const media={mimeType:'image/png',base64:'AQID',mediaPath:'media/paper.png'};
  const changes={bundle:{...paper,media:[media],resultsHtml:'<p><img src="media/paper.png"></p>'},
    extraAttachmentPaths:[fileURLToPath(new URL('../examples/synthetic-record.docx',import.meta.url))]};
  for(const empty of [true,false]){
    const sim=fixture({empty});
    const {preview}=await sim.preview(changes);
    assert.equal(preview.imagesToUpload,1);
    assert.equal(preview.attachmentsToUpload,1);
    assert.equal(preview.add.length>0,empty);
    let count=0;
    await assert.rejects(sim.publish({...changes,async onReviewTarget(){
      count++;
      await new Promise(resolve=>setImmediate(resolve));
      throw Error('fictional-private');
    }}),e=>e instanceof PublicationError&&!e.message.includes('fictional-private'));
    assert.equal(count,1);
    assert.equal(sim.noWrite,1);
    assert.deepEqual(sim.calls,[view,view]);
    assert.doesNotMatch(JSON.stringify(sim.logs),/fictional-private/);
  }
});

test('invalid, uneditable or incomplete pages never issue a usable pin, and early module repair is refused',async()=>{
  for(const change of [
    json=>json.data.expId='602',json=>json.data.edit=0,
    json=>json.editable=false,json=>json.experiment_id='888',
    json=>json.data.contentHtml+='<input name="title" value="第二个标题">',
    json=>json.data.contentHtml+='<input id="keywords" value="第二组关键词">',
    json=>json.data.contentHtml=json.data.contentHtml.replace('name="title"','name="unknown"'),
    json=>json.data.contentHtml=json.data.contentHtml.replace('class="tinymce_textarea"','class="other"'),
  ]){
    const sim=fixture();sim.change=change;
    let count=0;
    await assert.rejects(sim.publish({onReviewTarget:()=>count++}));
    assert.equal(count,0);
    assert.deepEqual(sim.calls,[view]);
    assert.equal(sim.noWrite,1);
  }
  const sim=fixture();
  await assert.rejects(sim.publish({repairMaterialsRelayId:'839',onReviewTarget:()=>true}),PublicationError);
  assert.deepEqual(sim.calls,[]);
  assert.equal(sim.noWrite,1);
});

test('ID-only metadata is read consistently for the preview, keep-original save and verification',async()=>{
  const sim=fixture();
  sim.change=json=>{
    json.data.contentHtml=json.data.contentHtml.replace('name="title"','id="title"')
      .replace('name="keywords"','id="keywords"');
  };
  const options={keepTargetMetadata:true};
  const {pin,preview}=await sim.preview(options);
  assert.equal(pin.title,original.base_data.title);
  assert.deepEqual(preview.metadata,[]);
  const report=await sim.publish({...options,onReviewTarget:value=>value.fingerprint===pin.fingerprint});
  assert.equal(report.verified,true);
  assert.equal(sim.mock.state.draft.base_data.title,original.base_data.title);
  assert.equal(sim.mock.state.draft.base_data.keywords,original.base_data.keywords);
});

test('raw and compressed views bind the same complete wire data and retain stable version markers',async()=>{
  const sim=fixture();
  const wire={editable:true,tabName:'纸卡册',base_data:{experiment_id:expId,book_id:'413',exp_page:'21',
    title:'纸卡',keywords:'蓝',draft_revision:'r1'},module_data:[
    {info:{real_id:'416',component_id:2},data:{html:'<p>nonce 也是正文。</p>'}},
    {info:{real_id:'274',component_id:7},data:{file_data:[{file_id:'102',file_name:'纸卡.txt',file_size:8}]}},
  ]};
  let encoded=false;
  sim.change=(json,n)=>{
    const data=structuredClone(wire);
    data.base_data.last_tab_open_time=String(n);
    data.base_data.nonce='n'+n;
    if(encoded)data.base_data=Object.fromEntries(Object.entries(data.base_data).reverse());
    json.data=encoded?{tempData:encodeTempData(data)}:data;
  };
  const {pin}=await sim.preview();
  encoded=true;
  assert.deepEqual((await sim.preview()).pin,pin);
  for(const change of [
    ()=>wire.base_data.draft_revision='r2',
    ()=>wire.module_data[1].data.file_data[0].file_size++,
    ()=>wire.module_data[0].data.html='<p>nonce 变了。</p>',
  ]){
    const old=(await sim.preview()).pin;
    change();
    await assert.rejects(sim.publish({onReviewTarget:next=>next.fingerprint===old.fingerprint}),/确认已失效/);
  }
  assert.ok(sim.calls.every(r=>r===view));
});

test('new-page publishing bypasses existing-page review entirely',async()=>{
  const sim=fixture({empty:true});
  let count=0;
  const result=await sim.publish({expId:undefined,createNewPage:true,bookId:'413',onReviewTarget:()=>{count++;return false;}});
  assert.equal(count,0);
  assert.equal(result.verified,true);
  assert.equal(sim.calls.filter(route=>route==='experiment/new-exp').length,1);
  assert.equal(sim.calls.filter(route=>route===save).length,1);
});

const authenticated={cookieHeader:undefined,authSession:{
  baseUrl:'https://fiction.invalid/',login:async()=>({authenticated:true}),
  headerFor:()=>'fiction=paper',ingest(){},assertSafeResult:value=>value,
}};
const reload='experiment/reload-module';
test('an edit or remapped number during independent reloads stops before the first write without reissuing approval',async()=>{
  for(const change of ['late title','reload only','remapped number','unchanged']){
    const sim=fixture(),options={...authenticated,expId:undefined,expNum:'P2026-01'};
    const {pin}=await sim.preview(options);
    assert.deepEqual(sim.calls,[resolve,view]);
    sim.calls.length=0;
    let count=0;
    sim.reload=async response=>{
      if(change==='late title')sim.mock.state.draft.base_data.title='另一个窗口已修改';
      if(change==='remapped number')sim.id='709';
      if(change==='reload only'){
        const reply=await response.json();
        return Response.json({...reply,data:reply.data.replace('浅色标记','绿色标记')});
      }
      return response;
    };
    const attempt=sim.publish({...options,onReviewTarget:target=>{
      count++;
      const match=target.fingerprint===pin.fingerprint;
      target.fingerprint='0'.repeat(64); // a client copy cannot alter the publisher's evidence
      return match;
    }});
    if(change==='unchanged'){
      assert.equal((await attempt).verified,true);
      assert.deepEqual(sim.calls.slice(0,sim.calls.indexOf(save)),[resolve,view,reload,reload,resolve,view]);
      assert.equal(sim.noWrite,0);
    }else{
      await assert.rejects(attempt,/确认已失效/);
      assert.ok(sim.calls.every(route=>[resolve,view,reload].includes(route)));
      assert.equal(sim.noWrite,1);
    }
    assert.equal(count,1);
  }
});

test('an intervening change during image comparison blocks both the image upload and any section creation',async()=>{
  for(const missing of [true,false]){
    const sim=fixture();
    if(missing)sim.mock.state.modules=sim.mock.state.modules.filter(m=>m.id!==7);
    sim.mock.state.draft.module_data[0].data.html='<p><img src="'+imagePath+'"></p>';
    const options={reuseExistingImages:true,bundle:{...paper,procedureHtml:'<p><img src="media/card.png"></p>',
      media:[{mediaPath:'media/card.png',mimeType:'image/png',base64:'AQID'}]}};
    sim.image=()=>new Response(Buffer.of(9),{headers:{'Content-Type':'image/png'}});
    const {pin}=await sim.preview(options);
    assert.deepEqual(sim.calls,[view,null]);
    sim.calls.length=0;
    sim.image=()=>{
      sim.mock.state.draft.base_data.keywords='已调整';
      return new Response(Buffer.of(9),{headers:{'Content-Type':'image/png'}});
    };
    let count=0;
    await assert.rejects(sim.publish({...options,onReviewTarget:value=>{
      count++;return value.fingerprint===pin.fingerprint;
    }}),/确认已失效/);
    assert.equal(count,1);
    assert.deepEqual(sim.calls,[view,null,view]);
    assert.equal(sim.noWrite,1);
  }
});

test('omitting the hook leaves the normal existing-page request sequence unchanged',async()=>{
  const sim=fixture();
  await sim.publish({...authenticated,previewOnly:true});
  assert.deepEqual(sim.calls,[view]);
  sim.calls.length=0;
  assert.equal((await sim.publish(authenticated)).verified,true);
  assert.deepEqual(sim.calls.slice(0,sim.calls.indexOf(save)),[view,reload,reload]);
});
