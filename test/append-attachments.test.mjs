import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,open,rm,stat,utimes,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {AppendError,prepareAppend,commitAppend,verifyAppend} from '../src/append-attachments.mjs';
import {MfaRequiredError} from '../src/ineln-auth.mjs';
import {createInElnClient,encodeTempData} from '../src/ineln-protocol.mjs';
import {chunkSize} from '../src/ineln-targets-attachments.mjs';
import {expId,makeAttachmentEcho,makeMock} from './fixtures/ineln-mock.mjs';

const baseUrl='https://fiction.invalid/';
const original={base_data:{title:'Paper models',keywords:'folding'},module_data:[
  {info:{exp_module_relay_id:416},data:{html:'<p>Private procedure.</p>'}},
  {info:{exp_module_relay_id:952},data:{html:'<p>Private result.</p>'}},
]};
const safe=error=>error instanceof AppendError&&!/private|\.txt|[a-z]:\\|\/tmp|secret/i.test(error.message);
const progress=(attempted,transferred,verified,...fileIds)=>({attempted,transferred,verified,fileIds});
const json=value=>JSON.parse(JSON.stringify(value));
async function temp(t){
  const dir=await mkdtemp(path.join(tmpdir(),'append-synthetic-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return dir;
}

// The only transport here is an injected, in-memory Request handler. An
// unexpected route is counted even when the caller masks a protocol error.
async function fixture(t,names=['paper.txt']){
  const dir=await temp(t);
  const files=new Map(),extraAttachmentPaths=[];
  for(const [i,name] of names.entries()){
    const file=path.join(dir,name),bytes=Buffer.from('fold '+i);
    files.set(name,bytes);extraAttachmentPaths.push(file);
    await writeFile(file,bytes);
  }
  const mock=makeMock({existing:true,initialDraft:original});
  const relay=makeAttachmentEcho({files,handle:mock.handle});
  const calls=[],writes=[],unexpected=[];
  const sim={mock,relay,calls,writes,extraAttachmentPaths,target:expId};
  const fetchImpl=async(url,init)=>{
    const req=new Request(url,init);
    const route=new URL(url).searchParams.get('r');
    calls.push(route);
    if(route==='experiment/get-exp-id-by-exp-num')return Response.json({status:1,data:sim.target});
    if(!['experiment/view-exp','upload/create-log','upload/upload-file'].includes(route)){
      unexpected.push(route);
      throw new Error('prohibited');
    }
    const form=await req.clone().formData();
    if(route==='experiment/view-exp')assert.deepEqual(Object.fromEntries(form),{id:expId,isPerson:'1'});
    else{
      writes.push(route);
      if(route==='upload/create-log'){
        assert.equal([...form].length,1);
        const info=JSON.parse([...form.values()][0]);
        assert.equal(info.parent_id,'274');
        assert.deepEqual(Object.keys(info).sort(),['fileFlag','name','chunks','parent_id','saveType','isNew','fileSize'].sort());
      }else{
        assert.equal(form.get('from'),'moduleFile');
        assert.deepEqual([...form.keys()].sort(),['id','name','fileType','lastModifiedDate','lastModified','size','type','from','chunkSize','fileFlag','fileId','file'].sort());
      }
    }
    const intercepted=await sim.intercept?.(route,form);
    if(intercepted)return intercepted;
    const reply=await relay.handle(req);
    if(!sim.change)return reply;
    const body=await reply.json();
    sim.change(route,body);
    return Response.json(body);
  };
  t.after(()=>{assert.deepEqual(unexpected,[]);assert.deepEqual(mock.state.draft,original);});
  const client=createInElnClient({baseUrl,cookieHeader:'fake=nonexistent-session-327',fetchImpl});
  const options={client,expId,extraAttachmentPaths};
  return Object.assign(sim,{client,options,fetchImpl,prepare:()=>prepareAppend(options)});
}

test('one-shot append journals before each file, checks every transfer and never sends the record',async t=>{
  const app=await fixture(t,['paper.txt','diagram.snc']);
  const {plan,summary}=await app.prepare();
  assert.deepEqual(app.writes,[]);
  assert.deepEqual(summary,{expId,title:'Paper models',tabName:'Mock binder',relayId:'274',
    existing:[{fileId:'6581',fileName:'Mock drawing.svg'}],
    adding:[{fileName:'paper.txt',fileSize:6},{fileName:'diagram.snc',fileSize:6}],skipped:[]});
  assert.equal(plan.site,'https://fiction.invalid');
  assert.match(plan.signature,/^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(plan),/private|procedure|fold 0|nonexistent-session|append-synthetic|filePath|keywords/i);
  const marks=[];
  const result=await commitAppend({client:app.client,plan,onProgress:async item=>{
    marks.push([app.writes.length,json(item)]);
    item.fileIds.push('ignored');
  }});
  assert.deepEqual(marks,[
    [0,progress(1,0,0)],[1,progress(1,0,0,'9001')],[2,progress(1,1,0,'9001')],[2,progress(1,1,1,'9001')],
    [2,progress(2,1,1,'9001')],[3,progress(2,1,1,'9001','9002')],[4,progress(2,2,1,'9001','9002')],[4,progress(2,2,2,'9001','9002')],
  ]);
  assert.equal(result.status,'verified');
  assert.deepEqual(result.progress,marks.at(-1)[1]);
  assert.deepEqual(app.relay.uploaded,['paper.txt','diagram.snc']);
  await assert.rejects(commitAppend({plan,client:app.client}),safe);
  assert.equal(app.writes.length,4);
  for(const [index,route] of app.calls.entries())
    if(route.startsWith('upload/'))assert.equal(app.calls[index-1],'experiment/view-exp');
});

test('same names are never replaced, even on a case-insensitive workstation',async t=>{
  const app=await fixture(t,['mock DRAWING.svg']);
  const {plan,summary}=await app.prepare();
  assert.deepEqual(summary.adding,[]);
  assert.deepEqual(summary.skipped,[{fileName:'mock DRAWING.svg',fileSize:6}]);
  assert.equal((await commitAppend({client:app.client,plan})).status,'unchanged');
  assert.deepEqual(app.writes,[]);
});

test('an unresolved or changed page number, a new actor and a changed plan never authorize a write',async t=>{
  const app=await fixture(t);
  const options={...app.options,expId:undefined,expNum:'S-002'};
  const {plan}=await prepareAppend(options);
  assert.equal(plan.expNum,'S-002');
  app.target='999';
  await assert.rejects(commitAppend({client:app.client,plan}),safe);
  const fresh=(await app.prepare()).plan;
  await assert.rejects(commitAppend({client:{...app.client},plan:fresh}),safe);
  const second=(await app.prepare()).plan;
  second.summary.relayId='173';
  await assert.rejects(commitAppend({client:app.client,plan:second}),safe);
  await assert.rejects(commitAppend({client:app.client,plan:json((await app.prepare()).plan)}),safe);
  for(const extra of [{createNewPage:true},{expNum:'S-002'},{expId:''},{extraAttachmentPaths:[]},{client:undefined}]){
    await assert.rejects(prepareAppend({...app.options,...extra}),safe);
  }
  assert.deepEqual(app.writes,[]);
});

test('missing, ambiguous or locked upload targets stop before allocating an attachment',async t=>{
  const app=await fixture(t);
  for(const change of [
    d=>{delete d.edit;},d=>{d.edit=0;},d=>{d.expId='999';},
    d=>{d.contentHtml=d.contentHtml.replace('modul_line_274','modul_line_111');},
    d=>{d.contentHtml=d.contentHtml.replace('id="modul_line_274"','id="modul_line_274" component_id="2"');},
    d=>{d.contentHtml+='<input id="title" value="Another page">';},
    d=>{d.contentHtml=d.contentHtml.replace('module_7','module_3');},
    d=>{d.contentHtml=d.contentHtml.replace('data-id="6581"','data-id=""');},
    d=>{d.contentHtml=d.contentHtml.replace('data-id="6581"','data-id="6581" data-file-id="2468"');},
    d=>{d.contentHtml=d.contentHtml.replace('data-id="6581"','data-file-id="6581" data-fileid="2468"');},
    d=>{d.contentHtml=d.contentHtml.replace('name="file_name"','name="other"').replace('Mock caption.','caption.txt');},
    d=>{d.contentHtml=d.contentHtml.replace('name="keywords"','name="other"');},
    d=>{d.contentHtml=d.contentHtml.replace('data-id="416"','data-id="274"');},
  ]){
    app.change=(_,body)=>change(body.data);
    await assert.rejects(app.prepare(),safe);
  }
  app.change=undefined;
  const modules=app.mock.state.modules;
  const upload=modules.pop();
  await assert.rejects(app.prepare(),safe);
  modules.push(upload,{...upload,relay:275});
  await assert.rejects(app.prepare(),safe);
  assert.deepEqual(app.writes,[]);
});

test('a title supplied by ID is visible during confirmation',async t=>{
  const app=await fixture(t);
  app.change=(_,body)=>{body.data.contentHtml=body.data.contentHtml.replace('name="title"','id="title"');};
  const {summary}=await app.prepare();
  assert.equal(summary.title,'Paper models');
});

test('only a late new file gets two extra reads, with no repeat writes',async t=>{
  for(const mode of ['late','missing','body','old file','other ID']){
    const app=await fixture(t);
    const {plan}=await app.prepare();
    let reads=0;
    app.change=(route,body)=>{
      if(route!=='experiment/view-exp'||!app.relay.uploaded.length)return;
      reads++;
      let html=body.data.contentHtml;
      const row=/<div class="file_up_box" data-id="9001">.*?<\/div>/;
      if(mode!=='late'||reads<3)html=html.replace(row,'');
      if(mode==='body')html=html.replace('Private procedure.','Private  procedure.');
      if(mode==='old file')html=html.replace('Mock caption.','Mock  caption.');
      if(mode==='other ID')html=html.replace('data-id="6581"','data-id="6789"');
      body.data.contentHtml=html;
    };
    const result=await commitAppend({client:app.client,plan});
    assert.equal(result.status,mode==='late'?'verified':'uncertain',mode);
    assert.equal(reads,['late','missing'].includes(mode)?3:1,mode);
    assert.deepEqual(app.writes,['upload/create-log','upload/upload-file']);
  }
});

test('indentation at attachment boundaries is harmless, changes inside existing rows are not',async t=>{
  for(const change of ['indent','empty','caption','other control']){
    const app=await fixture(t,['a.txt','b.txt']);
    if(change==='empty')app.mock.state.filePresent=false;
    const {plan}=await app.prepare();
    app.change=(route,body)=>{
      if(route!=='experiment/view-exp'||!app.relay.uploaded.length)return;
      let html=body.data.contentHtml.replace(/<div class="file_up_box".*?<\/div>/g,'\r\n  $&\n\t');
      if(change==='caption')html=html.replace('Mock caption.','Mock caption. ');
      if(change==='other control')html=html.replace('data-id="274"','data-id="274" value2="changed"');
      body.data.contentHtml=html;
    };
    const result=await commitAppend({client:app.client,plan});
    const success=['indent','empty'].includes(change);
    assert.equal(result.status,success?'verified':'uncertain',change);
    assert.equal(app.writes.length,success?4:2);
  }
});

test('contradictory upload receipts stop before the next write, even if a matching row appears',async t=>{
  for(const [route,fields] of [
    ['upload/create-log',{parent_id:'700'}],['upload/create-log',{file_size:8}],
    ['upload/create-log',{parentId:'701'}],['upload/create-log',{fileSize:0}],
    ['upload/upload-file',{fileId:'7007'}],['upload/upload-file',{error:'failed'}],
    ['upload/upload-file',{code:500,message:'上传失败'}],['upload/upload-file',{result:false}],
    ['upload/upload-file',{fileSize:0}],['upload/upload-file',{errcode:403}],
    ['upload/upload-file',{state:'failed'}],['upload/upload-file',{message:'附件上传失败'}],
    ['upload/upload-file',{status:500}],['upload/upload-file',{fileInfo:{fileSize:'0'}}],
    ['upload/upload-file',{errorMessage:'declined'}],['upload/upload-file',{code:1}],
    ['upload/upload-file',{status:0}],['upload/upload-file',{fileInfo:{id:'7007'}}],
  ]){
    const app=await fixture(t,['a.txt','b.txt']);
    const {plan}=await app.prepare();
    app.change=(event,body)=>{
      if(event!==route)return;
      if(route==='upload/create-log')Object.assign(Object.values(body.data)[0].fileInfo,fields);
      else body.data=fields;
    };
    const result=await commitAppend({client:app.client,plan});
    assert.equal(result.status,'uncertain',JSON.stringify(fields));
    assert.equal(result.progress.transferred,0);
    assert.equal(app.writes.length,route==='upload/create-log'?1:2);
    assert.equal((await verifyAppend({client:app.client,plan,progress:result.progress})).status,'uncertain');
    assert.equal(app.writes.length,route==='upload/create-log'?1:2);
  }
});

test('explicit byte counts must agree even if the new row echoes the allocated ID',async t=>{
  for(const [attr,field,ok] of [['0',null,false],[null,'0',false],['6','0',false],['6','6',true]]){
    const app=await fixture(t,['a.txt','b.txt']);
    const {plan}=await app.prepare();
    assert.equal(plan.summary.adding[0].fileSize,6);
    app.change=(route,body)=>{
      if(route!=='experiment/view-exp'||!app.relay.uploaded.length)return;
      const size=attr==null?'':' data-file-size="'+attr+'"';
      const input=field==null?'':'<input name="file_size" value="'+field+'">';
      body.data.contentHtml=body.data.contentHtml.replace('data-id="9001">','data-id="9001"'+size+'>'+input);
    };
    const result=await commitAppend({client:app.client,plan});
    assert.equal(result.status,ok?'verified':'uncertain');
    assert.equal(result.progress.verified,ok?2:0);
    assert.equal(app.writes.length,ok?4:2);
  }
});

test('a change in text, title, hidden fields, old attachments or editability invalidates confirmation',async t=>{
  const app=await fixture(t);
  for(const [before,after] of [
    ['Private procedure.','unexpected'],['Paper models','updated'],['Mock caption.','different'],
    ['value="413"','value="414"'],['value="Mock drawing.svg"','value="other.svg"'],
  ]){
    app.change=undefined;
    const {plan}=await app.prepare();
    app.change=(_,body)=>{body.data.contentHtml=body.data.contentHtml.replace(before,after);};
    await assert.rejects(commitAppend({client:app.client,plan}),safe);
  }
  assert.deepEqual(app.writes,[]);
  app.change=undefined;
  const {plan}=await app.prepare();
  app.change=(route,body)=>{
    if(route==='experiment/view-exp')body.data.contentHtml=body.data.contentHtml.replace('1712345671',String(app.calls.length));
  };
  assert.equal((await commitAppend({client:app.client,plan})).status,'verified');
});

test('a same-size byte replacement with the same mtime is caught before allocation or before upload',async t=>{
  for(const afterAllocation of [false,true]){
    const app=await fixture(t);
    const {plan}=await app.prepare();
    const [file]=app.extraAttachmentPaths;
    const previous=await stat(file);
    const replace=async()=>{
      await writeFile(file,'fold 9');
      await utimes(file,previous.atime,previous.mtime);
    };
    if(afterAllocation){
      const result=await commitAppend({client:app.client,plan,onProgress:item=>item.fileIds.length&&replace()});
      assert.equal(result.status,'uncertain');
      assert.deepEqual(app.writes,['upload/create-log']);
    }else{
      await replace();
      await assert.rejects(commitAppend({client:app.client,plan}),safe);
      assert.deepEqual(app.writes,[]);
    }
  }
});

test('zero chunks, a reused file ID or a changed relay cannot produce a confirmed transfer',async t=>{
  for(const fault of ['no chunks','reused','relay']){
    const app=await fixture(t);
    const {plan}=await app.prepare();
    app.change=(route,body)=>{
      if(route==='upload/create-log'){
        const ticket=Object.values(body.data)[0];
        if(fault==='no chunks')ticket.notUploaded=[];
        if(fault==='reused')ticket.fileInfo.id='6581';
      }
      if(route==='experiment/view-exp'&&app.writes.length&&fault==='relay')
        body.data.contentHtml=body.data.contentHtml.replaceAll('274','281');
    };
    const result=await commitAppend({client:app.client,plan});
    assert.equal(result.status,'uncertain');
    assert.equal(result.progress.transferred,0);
    assert.deepEqual(app.writes,['upload/create-log']);
    app.change=(route,body)=>{
      if(route==='experiment/view-exp')body.data.contentHtml=body.data.contentHtml.replace('<div class="file_up_box"',
        '<div class="file_up_box" data-id="9001"><input name="file_name" value="paper.txt"></div><div class="file_up_box"');
    };
    assert.equal((await verifyAppend({client:app.client,plan,progress:result.progress})).status,'uncertain');
    assert.deepEqual(app.writes,['upload/create-log']);
  }
});

test('partial completion survives a restart and readback needs no local path or retransmission',async t=>{
  const app=await fixture(t,['paper.txt','notes.txt']);
  const {plan}=await app.prepare();
  app.intercept=route=>{
    if(route==='experiment/view-exp'&&app.relay.uploaded.length===2)throw new Error('secret private network details');
  };
  const partial=await commitAppend({client:app.client,plan});
  assert.equal(partial.status,'partial');
  assert.deepEqual(partial.progress,progress(2,2,1,'9001','9002'));
  assert.doesNotMatch(JSON.stringify(partial),/secret|private|append-synthetic/i);
  for(const file of app.extraAttachmentPaths)await rm(file);
  app.intercept=undefined;
  const args={plan:json(plan),progress:json(partial.progress),client:{...app.client}};
  const recovered=await verifyAppend(args);
  assert.equal(recovered.status,'verified');
  assert.deepEqual(recovered.progress,progress(2,2,2,'9001','9002'));
  assert.equal(args.progress.verified,1);
  assert.equal(app.writes.length,4);
  await assert.rejects(verifyAppend({...args,progress:progress(2,2,1,'9001','9001')}),safe);
  await assert.rejects(verifyAppend({...args,client:{...app.client,baseUrl:'https://other.invalid'}}),safe);
});

test('ambiguous binding, prior attachment loss and changed text stop the batch at the first file',async t=>{
  for(const [from,to] of [['9001','9876'],['paper.txt','other.txt'],['6581','6868'],['Private result.','changed']]){
    const app=await fixture(t,['paper.txt','next.txt']);
    const {plan}=await app.prepare();
    app.change=(route,body)=>{
      if(route==='experiment/view-exp'&&app.relay.uploaded.length)
        body.data.contentHtml=body.data.contentHtml.replace(from,to);
    };
    const result=await commitAppend({client:app.client,plan});
    assert.equal(result.status,'uncertain');
    assert.deepEqual(result.progress,progress(1,1,0,'9001'));
    assert.deepEqual(app.relay.uploaded,['paper.txt']);
    assert.equal((await verifyAppend({client:app.client,plan,progress:result.progress})).status,'uncertain');
    assert.equal(app.writes.length,2);
  }
});

test('progress persistence fails closed before first write and never proceeds after a lost allocation receipt',async t=>{
  const app=await fixture(t);
  const fail=async()=>{throw new Error('secret private path.txt');};
  await assert.rejects(commitAppend({client:app.client,plan:(await app.prepare()).plan,onProgress:fail}),safe);
  assert.deepEqual(app.writes,[]);
  const result=await commitAppend({client:app.client,plan:(await app.prepare()).plan,onProgress:p=>p.fileIds.length&&fail()});
  assert.equal(result.status,'uncertain');
  assert.deepEqual(app.writes,['upload/create-log']);
});

test('MFA is returned only while preparing and a login expiry never repeats a write',async t=>{
  const app=await fixture(t);
  const challenge={mfaRequired:true};
  let loggedIn=false;
  const authSession={baseUrl,headerFor:()=> 'fake=fixture',ingest(){},assertSafeResult:v=>v,
    async ensureLogin(){if(!loggedIn)throw new MfaRequiredError(challenge);},
    async renew(){throw new Error('forbidden automatic login');}};
  const opts={authSession,expId,extraAttachmentPaths:app.extraAttachmentPaths,fetchImpl:app.fetchImpl};
  assert.deepEqual(await prepareAppend(opts),challenge);
  loggedIn=true;
  const {plan}=await prepareAppend(opts);
  app.intercept=route=>route==='upload/create-log'?Response.json({status:302}):undefined;
  const result=await commitAppend({...opts,plan});
  assert.equal(result.status,'uncertain');
  assert.deepEqual(result.progress,progress(1,0,0));
  assert.deepEqual(app.writes,['upload/create-log']);
  const receipt=json(result);
  for(const expired of [()=>new Response('private response',{status:401}),()=>Response.json({status:302})]){
    app.intercept=expired;
    await assert.rejects(verifyAppend({...opts,plan:json(plan),progress:result.progress}),
      error=>safe(error)&&error.status===401);
    assert.deepEqual(result,receipt);
    assert.deepEqual(app.writes,['upload/create-log']);
  }
  app.intercept=undefined;
  const another=await prepareAppend(opts);
  app.intercept=()=>Response.json({status:302});
  await assert.rejects(commitAppend({...opts,plan:another.plan}),error=>safe(error)&&error.status===401);
  assert.equal(app.writes.length,1);
});

test('a session change before confirmation, while allocating or during readback never authorizes another write',async t=>{
  for(const phase of ['before','allocate','read']){
    const app=await fixture(t);
    let cookie='fake=fixture-original';
    const authSession={baseUrl,headerFor:()=>cookie,assertSafeResult:v=>v,ingest(url){
      const route=url.searchParams.get('r');
      if(phase==='allocate'&&route==='upload/create-log'||phase==='read'&&route==='experiment/view-exp'&&app.relay.uploaded.length)
        cookie='fake=fixture-changed';
    }};
    const opts={authSession,expId,extraAttachmentPaths:app.extraAttachmentPaths,fetchImpl:app.fetchImpl};
    const {plan}=await prepareAppend(opts);
    assert.doesNotMatch(JSON.stringify(plan),/fixture-original/);
    if(phase==='before'){
      cookie='fake=fixture-changed';
      await assert.rejects(commitAppend({...opts,plan}),e=>safe(e)&&e.status===401);
      assert.deepEqual(app.writes,[]);
    }else{
      const result=await commitAppend({...opts,plan});
      assert.equal(result.status,'uncertain');
      assert.equal(result.progress.verified,0);
      assert.equal(app.writes.length,phase==='allocate'?1:2);
    }
  }
});

test('a reflected session token, an empty file and a missing local file fail without disclosing details',async t=>{
  const app=await fixture(t);
  app.change=(_,body)=>{body.data.tabName='nonexistent-session-327';};
  await assert.rejects(app.prepare(),e=>safe(e)&&!e.message.includes('nonexistent-session'));
  app.change=undefined;
  await writeFile(app.extraAttachmentPaths[0],'');
  await assert.rejects(app.prepare(),safe);
  await rm(app.extraAttachmentPaths[0]);
  await assert.rejects(app.prepare(),safe);
  assert.deepEqual(app.writes,[]);
});

function wire(files){
  return {editable:true,tabName:'Paper binder',base_data:{book_id:'413',experiment_id:expId,title:'Sample',keywords:''},
    module_data:[
      {info:{component_id:2,real_id:'416'},data:{html:'<p>Private procedure.</p>'}},
      {info:{component_id:7,real_id:'274',exp_module_relay_id:274},data:{file_data:files}},
    ]};
}

test('raw and compressed wire readback must contain an explicit, unambiguous file list',async t=>{
  for(const encoded of [false,true]){
    const app=await fixture(t);
    let tamper;
    app.intercept=route=>{
      if(route!=='experiment/view-exp')return;
      const data=wire(app.relay.uploaded.map(name=>({file_id:'9001',file_name:name})));
      tamper?.(data.module_data[1]);
      return Response.json({status:1,data:encoded?{tempData:encodeTempData(data)}:data});
    };
    tamper=row=>{delete row.data.file_data;};
    await assert.rejects(app.prepare(),safe);
    tamper=row=>{row.info.exp_module_relay_id=999;};
    await assert.rejects(app.prepare(),safe);
    tamper=row=>{row.component_id=2;};
    await assert.rejects(app.prepare(),safe);
    tamper=row=>{row.data.file_data.push({file_id:'6611',id:'9911',file_name:'old.svg'});};
    await assert.rejects(app.prepare(),safe);
    tamper=undefined;
    const {plan}=await app.prepare();
    assert.equal((await commitAppend({client:app.client,plan})).status,'verified');
    assert.deepEqual(app.writes,['upload/create-log','upload/upload-file']);
  }
});

test('new wire rows must agree with the selected file size and upload relay if provided',async t=>{
  for(const fields of [{parent_id:274,file_size:'6'},{file_size:61},{parent_id:999}]){
    const app=await fixture(t);
    app.intercept=route=>{
      if(route==='experiment/view-exp')return Response.json({status:1,data:wire(
        app.relay.uploaded.map(name=>({file_id:'9001',file_name:name,...fields})))});
    };
    const {plan}=await app.prepare();
    const result=await commitAppend({client:app.client,plan});
    assert.equal(result.status,fields.parent_id===274?'verified':'uncertain');
  }
});

test('multi-part append sends every pinned chunk, rechecks before merge, and requires completed verification',async t=>{
  const file=path.join(await temp(t),'diagram.bin');
  const handle=await open(file,'w');
  try{await handle.write(Buffer.from('end'),0,3,chunkSize);}
  finally{await handle.close();}
  const calls=[],chunks=[],bound=[];
  const client={baseUrl,
    async viewExperiment(){calls.push('view');return wire([...bound]);},
    async requestDraftRoute(route,{body}){
      calls.push(route);
      if(route==='upload/create-log'){
        const [key]=body.keys();
        assert.equal(JSON.parse(body.get(key)).chunks,'2');
        return {data:{[key]:{status:1,fileInfo:{id:'9023'},notUploaded:[0,1]}}};
      }
      assert.equal(body.get('fileId'),'9023');
      if(route==='upload/upload-file'){
        assert.equal(body.get('chunk'),String(chunks.length));
        chunks.push(body.get('file').size);
        if(chunks.length===2)assert.equal(await body.get('file').text(),'end');
      }else if(route==='upload/verify-file'){
        bound.push({file_id:'9023',file_name:'diagram.bin'});
        return {data:{status:4}};
      }else assert.equal(route,'upload/merge-chunks');
      return {status:1};
    }};
  const {plan}=await prepareAppend({client,expId,extraAttachmentPaths:[file]});
  assert.equal((await commitAppend({client,plan})).status,'verified');
  assert.deepEqual(chunks,[chunkSize,3]);
  assert.deepEqual(calls,['view','view','upload/create-log','view','upload/upload-file','view',
    'upload/upload-file','view','upload/merge-chunks','upload/verify-file','view']);
});
