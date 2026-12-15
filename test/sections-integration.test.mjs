import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {Readable,Writable} from 'node:stream';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {runServer} from '../src/ineln-mcp-server.mjs';
import {compileDocxBuffer} from '../src/docx-record-compiler.mjs';
import {bundleToBlocks,blocksToBundle} from '../src/record-blocks.mjs';
import {sections,sectionHeading,compactBundle,lineRole,allBlocks} from '../src/record-sections.mjs';
import {publishDocxHeadless} from '../src/ineln-headless-publisher.mjs';
import {createInElnClient} from '../src/ineln-protocol.mjs';
import {paperBridgeDocx} from './fixtures/make-docx.mjs';
import {components,dummyValue,expId,imagePath,makeMock} from './fixtures/ineln-mock.mjs';

const compile = ()=>compileDocxBuffer(paperBridgeDocx(),{fileName:'bridge.docx',localMediaReferences:true});
const classic = {metadata:{title:'Folded paper'},materialsRows:[],procedureHtml:'<p>Fold.</p>',resultsHtml:'<p>Stable.</p>',media:[]};
const endpoint='https://paper.invalid';
const context = mock=>({expId,baseUrl:endpoint,cookieHeader:dummyValue,fetchImpl:(url,init)=>mock.handle(new Request(url,init))});
const save = (mock,bundle,opts={})=>publishDocxHeadless({...context(mock),bundle,verify:true,...opts});
const writes = mock=>mock.state.calls.filter(c=>/save-|add-|upload/.test(c.route));
const editor = (title,relay=810)=>({id:11,type:'lite_data',title,relay});

test('seven bilingual headings, inline labels and design intent remain distinct from measurements',()=>{
  const bundle=compile(),doc=bundleToBlocks(bundle);
  assert.deepEqual(sections.map(s=>doc[s+'Blocks'][0].id),['A1','O1','D1','P1','R1','C1','F1']);
  assert.deepEqual(doc.designBlocks.map(b=>b.kind),['heading','paragraph','table','figure']);
  assert.equal(sectionHeading('（三）实验分组：甲组和乙组').role,'design');
  assert.equal(sectionHeading('2.4 Purpose').role,'purpose');
  assert.equal(sectionHeading('实验结果与讨论').role,'results');
  assert.equal(sectionHeading('Expected results').role,'design');
  assert.equal(sectionHeading('Experiment Design').role,'design');
  assert.equal(sectionHeading('Experimental Design').role,'design');
  assert.equal(lineRole('计划比较两组纸桥。'),'design');
  assert.equal(lineRole('本次实验表明两种纸桥有差异。'),'conclusion');
  assert.equal(lineRole('拱桥 Design 号纸片的结果很好。'),undefined);
  assert.equal(sectionHeading('Result of a test'),undefined);
  const roundtrip=blocksToBundle(doc,bundle);
  assert.deepEqual(allBlocks(bundleToBlocks(roundtrip.bundle)),allBlocks(doc));
  assert.deepEqual(roundtrip.numericCheck,{reduced:[],novel:[],repeated:[]});
  const moved=doc.designBlocks.splice(1,1)[0];
  doc.resultsBlocks.push(moved);
  doc.designBlocks.pop();
  const changed=blocksToBundle(doc,bundle);
  const final=bundleToBlocks(changed.bundle);
  assert.equal(final.resultsBlocks.at(-1).id,'D2');
  assert.equal(final.designBlocks.at(-1).id,'D4');
  assert.equal(final.designBlocks.at(-1).kind,'figure');
  assert.equal(new Set(allBlocks(final).map(b=>b.id)).size,allBlocks(doc).length+1);
});

test('seven document roles produce one native abstract, operations and results with no text editor',async()=>{
  const mock=makeMock({existing:true}),bundle=compile();
  const saved=await save(mock,bundle);
  assert.ok(saved.verified && saved.receiptConfirmed);
  assert.deepEqual(saved.sections,['abstract','procedure','results']);
  assert.equal(saved.modulesAdded,1);
  assert.equal(saved.readback.images,1);
  assert.equal(saved.readback.editors.abstract.tables,1);
  assert.equal(saved.readback.attachments,1);
  const modules=mock.state.draft.module_data, summary=modules[0];
  assert.deepEqual(modules.map(m=>m.info.component_id),[12,13,2,3,7]);
  assert.deepEqual(modules.map(m=>m.info.name),['摘要','材料与仪器','实验操作','结果与讨论','上传文件']);
  assert.match(summary.data.html,/虚构纸桥练习[^]*比较两种纸桥[^]*平铺组[^]*diagram-41/);
  assert.doesNotMatch(summary.data.html,/Experimental Design|<h2>[^<]*摘要/);
  assert.match(modules[3].data.html,/观察到桥面下弯[^]*本次拱形组[^]*练习册/);
  assert.doesNotMatch(modules[3].data.html,/References|Cross-Check/);
  await save(mock,{...bundle,conclusionHtml:'<p>新的纸桥小结</p>'});
  assert.equal(mock.state.draft.module_data[0].info.real_id,summary.info.real_id);
  assert.match(mock.state.draft.module_data[3].data.html,/新的纸桥小结/);
  const next=await save(mock,classic);
  assert.equal(next.verified,true);
  assert.equal(mock.state.draft.module_data[0].data.html,'');
  assert.equal(mock.state.draft.module_data[3].data.html,classic.resultsHtml);
});

test('overwrite puts purpose and design only in the abstract and clears previously mounted copies',async()=>{
  const mock=makeMock({existing:true});
  mock.state.modules.push(editor('Experimental Purpose',810),editor('Experimental Design',811));
  mock.state.draft={module_data:[810,811].map(relay=>({info:{exp_module_relay_id:relay},data:{html:'<p>旧稿。</p>'}}))};
  const original={...classic,purposeHtml:'<p>对比两种纸。</p>',designHtml:'<p>同样的折法。</p>'};
  const preview=await save(mock,original,{previewOnly:true});
  assert.deepEqual(preview.add,['abstract']);
  assert.deepEqual(preview.clear,['purpose','design']);
  assert.deepEqual(writes(mock),[]);
  assert.ok((await save(mock,original)).verified);
  const content=mock.state.draft.module_data;
  assert.deepEqual(content.filter(m=>m.info.component_id===11).map(m=>m.data.html),['','']);
  assert.equal(content.find(m=>m.info.component_id===12).data.html,'<p>对比两种纸。</p>\n<p>同样的折法。</p>');
  assert.equal((JSON.stringify(content).match(/同样的折法/g)||[]).length,1);
  assert.ok(!JSON.stringify(content).includes('旧稿'));
  assert.ok(writes(mock).every(c=>c.fields?.get('componentId')!=='11'));
});

test('compact mode keeps all source prose and figures, writes only the original four components',async()=>{
  const mock=makeMock({existing:true}),bundle=compile();
  const compact=compactBundle(bundle);
  assert.equal(compact.designHtml,undefined);
  assert.match(compact.procedureHtml,/平铺组/);
  assert.match(compact.resultsHtml,/练习册/);
  const result=await save(mock,bundle,{compactSections:true});
  assert.equal(result.modulesAdded,0);
  assert.equal(result.readback.images,1);
  assert.deepEqual(result.sections,['procedure','results']);
  assert.deepEqual(mock.state.modules.map(m=>m.id),[13,2,3,7]);
  assert.ok(bundle.designHtml);
});

test('ambiguous editors, references and custom tables fail before any mutation',async()=>{
  const [material,...rest]=components;
  for (const modules of [
    [editor('Unrelated notes')], [editor('Experimental Design'),editor('实验设计',811)],
    [material,editor('Design',material.relay)], [...components,editor('Procedure')], [{...editor('Design'),id:1}],
    [{...editor('Conclusion'),id:12,type:'abstract_data'}],
    [{...material,componentType:'3'},...rest], [{...material,componentType:'1'},...rest],
  ]) {
    const mock=makeMock();
    mock.state.modules=modules;
    await assert.rejects(save(mock,compile()),/duplicate|cannot be safely|Conflicting|Ambiguous|Unrecognized/i);
    assert.equal(writes(mock).length,0);
  }
});

test('moved pictures reuse verified same-origin bytes across editors without another upload',async()=>{
  const mock=makeMock({existing:true}),bundle=compile();
  await save(mock,bundle,{compactSections:true});
  let loads=0;
  const bytes=Buffer.from(bundle.media[0].base64,'base64');
  const fetchImpl=async(url,init)=>{
    if (new URL(url).pathname!==imagePath) return mock.handle(new Request(url,init));
    loads++;
    assert.equal(init.redirect,'error');
    return new Response(bytes,{headers:{'Content-Type':'image/png'}});
  };
  const result=await save(mock,bundle,{reuseExistingImages:true,fetchImpl});
  assert.equal(result.imagesUploaded,0);
  assert.equal(result.verified,true);
  assert.equal(result.readback.editors.abstract.images,1);
  assert.equal(loads,1);
  const client=createInElnClient({...context(mock),fetchImpl});
  assert.equal(await client.imageMatches('https://other.invalid'+imagePath,bytes),false);
  assert.equal(await client.imageMatches(imagePath+'?r=experiment/view-exp',bytes),false);
  assert.equal(loads,1);
  for (const other of [bytes.subarray(1),Buffer.concat([bytes,Buffer.of(0)])]) {
    assert.equal(await client.imageMatches(imagePath,other),false);
  }
  const candidates=[{bytes:bytes.subarray(0,-1)},{bytes},{bytes:bytes.subarray(1)}];
  assert.deepEqual(await client.matchEditorImage(imagePath,candidates),[candidates[1]]);
  assert.equal(loads,4);
});

test('tampering with a design image fails independent readback without resubmitting the draft',async()=>{
  const mock=makeMock({existing:true,tamper:'image'});
  await assert.rejects(save(mock,compile()),/Readback editor/);
  assert.equal(writes(mock).filter(c=>c.route==='experiment/save-experiment').length,1);
});

test('read-only plans predict changed fields and blank modules and cannot create, repair, upload or save',async()=>{
  const mock=makeMock({existing:true});
  const base=await save(mock,classic,{previewOnly:true});
  assert.ok(base.previewOnly);
  assert.ok(!base.saved && !base.verified);
  assert.deepEqual(base.metadata,['title']);
  assert.deepEqual(base.changed,['procedure','results']);
  assert.deepEqual(writes(mock),[]);
  const bundle=compile();
  const plan=await save(mock,bundle,{previewOnly:true,keepTargetMetadata:true});
  assert.deepEqual(plan.add,['abstract']);
  assert.deepEqual(plan.metadata,[]);
  assert.equal(plan.imagesToUpload,1);
  assert.equal(plan.attachmentsToUpload,0);
  await assert.rejects(save(mock,bundle,{previewOnly:true,createNewPage:true,bookId:1}),/Read-only preview/);
  await assert.rejects(save(mock,bundle,{previewOnly:true,repairMaterialsRelayId:839}),/Read-only preview/);
  await assert.rejects(save(mock,bundle,{previewOnly:'true'}),/Invalid preview/);
  assert.deepEqual(writes(mock),[]);
  await save(mock,classic);
  const count=writes(mock).length;
  const same=await save(mock,classic,{previewOnly:true});
  assert.deepEqual(same.changed,[]);
  const clear=await save(mock,{...classic,procedureHtml:''},{previewOnly:true});
  assert.deepEqual(clear.clear,['procedure']);
  assert.equal(writes(mock).length,count);
  await save(mock,bundle,{keepTargetMetadata:true});
  assert.equal(mock.state.draft.base_data.title,classic.metadata.title);
});

test('CLI and MCP accept existing-draft controls and never create pages during a preview',async()=>{
  const file=fileURLToPath(new URL('../src/ineln-headless-publisher.mjs',import.meta.url));
  const cli=spawnSync(process.execPath,[file,'--skip-unchanged','--preview-only','--keep-target-metadata',
    '--compact-sections','--reuse-existing-images','--create-new-page'],{encoding:'utf8',windowsHide:true});
  assert.equal(cli.status,1);
  assert.match(cli.stderr,/Read-only preview requires an existing draft/);
  const params={name:'eln_publish_docx_headless',arguments:{bundle:classic,exp_id:expId,
    preview_only:true,skip_unchanged:true,keep_target_metadata:true,compact_sections:true,reuse_existing_images:true}};
  const message={jsonrpc:'2.0',method:'tools/call',id:1,params};
  const calls=[];
  await runServer({input:Readable.from([JSON.stringify(message)+'\n']),
    output:new Writable({write(buf,_,done){done();}}),
    publishDocxHeadless:async options=>{calls.push(options);return {saved:false,previewOnly:true};}});
  assert.deepEqual(calls,[{bundle:classic,expId,previewOnly:true,skipUnchanged:true,keepTargetMetadata:true,
    compactSections:true,reuseExistingImages:true}]);
});

test('a repeated upload with the same content verifies every editor but sends no save',async()=>{
  const mock=makeMock({existing:true});
  const bundle={...classic,purposeHtml:'<p>练习。</p>',designHtml:'<p>纸卡分组。</p>'};
  await save(mock,bundle);
  const count=writes(mock).length, before=mock.state.calls.length;
  const skipped=await save(mock,bundle,{skipUnchanged:true});
  assert.equal(skipped.unchanged,true);
  assert.equal(skipped.saved,false);
  assert.equal(skipped.verified,true);
  assert.equal(skipped.receiptConfirmed,false);
  assert.equal(skipped.readback.attachments,1);
  const checks=mock.state.calls.slice(before);
  assert.equal(checks.filter(c=>c.route==='experiment/reload-module').length,3);
  assert.equal(checks.filter(c=>c.route==='experiment/view-exp').length,2);
  assert.equal(writes(mock).length,count);
  const changed=await save(mock,{...bundle,procedureHtml:'<p><strong>Fold.</strong></p>'},{skipUnchanged:true});
  assert.equal(changed.saved,true);
  assert.equal(writes(mock).length,count+1);
  const retitled=await save(mock,{...bundle,procedureHtml:'<p><strong>Fold.</strong></p>'},
    {skipUnchanged:true,title:'Updated title'});
  assert.equal(retitled.saved,true);
  assert.equal(writes(mock).length,count+2);
  await assert.rejects(save(mock,bundle,{skipUnchanged:'false'}),/Invalid duplicate-save/);
});

test('inconsistent independent readback on a repeated upload fails without trying to replace the page',async()=>{
  const mock=makeMock({existing:true});
  await save(mock,classic);
  const count=writes(mock).length;
  const fetchImpl=async(url,init)=>{
    const response=await mock.handle(new Request(url,init));
    if(new URL(url).searchParams.get('r')!=='experiment/reload-module')return response;
    const data=await response.json();
    data.data=data.data.replace('Fold.','Newer edit.');
    return Response.json(data);
  };
  await assert.rejects(save(mock,classic,{skipUnchanged:true,fetchImpl}),/view and reload disagree/);
  assert.equal(writes(mock).length,count);
});

test('after a rejected save, empty optional slots are reused and returned to reading order',async()=>{
  const mock=makeMock({existing:true,failRoute:'experiment/save-experiment',failOnCall:1});
  const bundle=compile();
  await assert.rejects(save(mock,bundle),/unconfirmed/);
  const before=mock.state.modules.map(m=>m.relay).sort();
  assert.equal(before.length,5);
  assert.equal(mock.state.draft,null);
  const result=await save(mock,bundle);
  assert.equal(result.verified,true);
  assert.equal(result.modulesAdded,0);
  assert.deepEqual(mock.state.modules.map(m=>m.relay).sort(),before);
  assert.deepEqual(mock.state.modules.map(m=>m.id),[12,13,2,3,7]);
});

test('HTTP 500 after committing an editor layout reports unconfirmed status and exact readback, without retry',async()=>{
  const mock=makeMock({existing:true});
  const result=await save(mock,compile(),{fetchImpl:async(url,init)=>{
    const reply=await mock.handle(new Request(url,init));
    return new URL(url).searchParams.get('r')==='experiment/save-experiment' ?
      Response.json({status:0,message:'fictional-private-content'},{status:500}) : reply;
  }});
  assert.equal(result.verified,true);
  assert.equal(result.saved,null);
  assert.equal(result.receiptConfirmed,false);
  assert.equal(result.receiptHttpStatus,500);
  assert.equal(result.readback.editors.abstract.tables,1);
  assert.equal(writes(mock).filter(c=>c.route==='experiment/save-experiment').length,1);
  assert.doesNotMatch(JSON.stringify(result),/fictional-private-content/);
});
