import assert from 'node:assert/strict';
import test from 'node:test';
import { bundleToBlocks, blocksToBundle, extractTemplateSummary } from '../src/record-blocks.mjs';

const base = {
  metadata:{title:'虚构纸样',keywords:'纸',researcher:'示例甲'},
  procedureHtml:'<h3>准备</h3><p>1. 取 <b>2.50</b> 张纸</p><p><img src="media/paper.png" alt="原图" /></p>',
  resultsHtml:'<p>观察到折痕</p><h3>Purification Step Overview</h3><table><tr><td>自动总览</td></tr></table><h3>Record Cross-Check Notes</h3><ul><li>说明</li></ul>',
  materialsRows:[['纸','','','','','']],media:[{mediaPath:'media/paper.png',fileName:'paper.png'}],auditNotes:['原始提示'],
};
test('block round trip strips generated tails, retains original typography, figure and stable IDs across moves',()=>{
  const doc = bundleToBlocks(base);
  assert.deepEqual(doc.procedureBlocks.map(b=>b.id),['P1','P2','P3']);
  assert.deepEqual(doc.resultsBlocks.map(b=>b.id),['R1']);
  doc.resultsBlocks.push(doc.procedureBlocks.splice(1,1)[0]);
  const {bundle,blocks,warnings} = blocksToBundle(doc,base);
  assert.deepEqual(warnings,[]);
  assert.match(bundle.resultsHtml,/<b>2\.50<\/b>/);
  assert.deepEqual(bundleToBlocks(bundle),blocks);
  doc.procedureBlocks.push({kind:'paragraph',text:'对照观察'});
  const next = blocksToBundle(doc,bundle);
  assert.deepEqual(next.bundle.recordBlockIds.procedure,['P1','P3','P4']);
});
test('three-line table serialization, exact decimal cross-check and recovery of removed original images',()=>{
  const doc = bundleToBlocks(base);
  doc.procedureBlocks = [{kind:'table',caption:'纸样规格',columns:['样品','数量'],rows:[['纸','2.5'],['未知']]},
    {kind:'figure',mediaPath:'https://example.invalid/missing.png'}];
  const {bundle,blocks,warnings} = blocksToBundle(doc,base);
  assert.match(bundle.procedureHtml,/<tr class="firstRow"/);
  assert.match(bundle.procedureHtml,/<caption>/);
  assert.match(bundle.procedureHtml,/colspan="2"/);
  assert.match(warnings.join(' '),/原记录数值减少或遗漏：2\.50/);
  assert.match(warnings.join(' '),/原记录未记载或重复的数值：2\.5/);
  assert.doesNotMatch(warnings.join(' '),/遗漏：1/);
  assert.equal(blocks.resultsBlocks.at(-1).mediaPath,base.media[0].mediaPath);
  assert.match(bundle.auditNotes.join(' '),/已自动保留原文档配图/);
  assert.doesNotMatch(bundle.procedureHtml,/example\.invalid/);
  assert.deepEqual(bundleToBlocks(bundle).procedureBlocks,blocks.procedureBlocks);
});
test('images in a table with a data URI retain their original slot and stable path',()=>{
  const sample={...base,procedureHtml:'<table><tr><th>图片</th></tr><tr><td><img src="data:image/png;base64,QUJD"></td></tr></table>',
    media:[{mediaPath:'media/paper.png',mimeType:'image/png',base64:'QUJD'}]};
  const doc=bundleToBlocks(sample);
  assert.equal(doc.procedureBlocks[0].cellFigures[0].mediaPath,'media/paper.png');
  const result=blocksToBundle(doc,sample);
  assert.match(result.bundle.procedureHtml,/<img src="media\/paper.png"/);
  assert.deepEqual(result.warnings,[]);
  assert.deepEqual(bundleToBlocks(result.bundle),result.blocks);
});
test('unchanged standard table retains cell links but never retains inline or unlisted image bytes',()=>{
  const table=src=>'<table><tr class="firstRow"><td>图片</td></tr><tr><td><a href="#fold">纸样</a><img src="'+src+'"></td></tr></table>';
  const media=[{mediaPath:'media/fold.png',mimeType:'image/png',base64:'QUJD'}];
  for (const [src,mapped] of [['data:image/png;base64,QUJD',true],['data:image/png;base64,REVG',false]]) {
    const sample={...base,media,procedureHtml:'<p>虚构观察</p>'+table(src)};
    const doc=bundleToBlocks(sample);
    doc.procedureBlocks[0].text+='完成';
    const {bundle}=blocksToBundle(doc,sample);
    assert.doesNotMatch(bundle.procedureHtml,/data:image/);
    if (mapped) assert.ok(bundle.procedureHtml.endsWith(table('media/fold.png')));
    else {
      assert.doesNotMatch(bundle.procedureHtml,/<img\b/);
      assert.match(bundle.resultsHtml,/media\/fold\.png/);
    }
  }
});
test('template summary contains structural conventions only and respects the 4500 character budget',()=>{
  const template='# 虚构旧样品QX77的验证结果\n| 组分 | 体积 |\n|---|---|\n| 虚构批次ZZ999 | 125.00 mL |\n虚构旧结论';
  const summary=extractTemplateSummary(template.repeat(180),'旧模板QQ9393.md');
  assert.match(summary,/绝对禁止把本模板中的具体数值、蛋白名、批号或实验结论复制到当前记录/);
  assert.match(summary,/验证 结果/);
  assert.match(summary,/三线表列头/);
  assert.doesNotMatch(summary,/77|ZZ999|125|旧结论|9393/);
  assert.ok(summary.length<=4500);
});
test('restores the missing occurrence and caption when one original picture is used twice',()=>{
  const same='<img src="media/paper.png">';
  const sample={...base,procedureHtml:'<figure>'+same+'<figcaption>原始纸样</figcaption></figure>',
    resultsHtml:'<figure>'+same+'<figcaption>成品纸样</figcaption></figure>'};
  const doc=bundleToBlocks(sample);
  doc.procedureBlocks=[];
  const {blocks,warnings}=blocksToBundle(doc,sample);
  assert.deepEqual(blocks.resultsBlocks.map(b=>[b.id,b.caption]),[['R1','成品纸样'],['P1','原始纸样']]);
  assert.match(warnings.join(' '),/已自动保留原文档配图/);
  doc.resultsBlocks.push(doc.resultsBlocks[0],doc.resultsBlocks[0]);
  assert.equal(blocksToBundle(doc,sample).blocks.resultsBlocks.length,2);
});
test('a second revision still compares decimal precision with the actual source record',()=>{
  const doc=bundleToBlocks(base);
  doc.procedureBlocks[1].text='1. 取 2.5 张纸';
  const first=blocksToBundle(doc,base);
  const second=blocksToBundle(bundleToBlocks(first.bundle),first.bundle);
  assert.match(second.warnings.join(' '),/遗漏：2\.50/);
});
test('titles matching the compiler tail inside original prose or in procedure remain in the numeric baseline',()=>{
  const real='<h3>Purification Step Overview</h3><table><tr><td>数量</td></tr><tr><td>48.0</td></tr></table>';
  const sample={...base,procedureHtml:real,resultsHtml:'<h3>Record Cross-Check Notes</h3><p>纸样 71.0 张</p><p>记录继续。</p>'+base.resultsHtml};
  const doc=bundleToBlocks(sample);
  assert.equal(doc.procedureBlocks[1].rows[0][0],'48.0');
  assert.match(doc.resultsBlocks[1].text,/71\.0/);
  doc.resultsBlocks.splice(1,1);
  const result=blocksToBundle(doc,sample);
  assert.match(result.warnings.join(' '),/遗漏：71\.0/);
});
test('identical embedded image bytes resolve to separate manifest paths across procedure and results',()=>{
  const uri='data:image/png;base64,QUJD';
  const media=['first','second'].map(name=>({fileName:name+'.png',mediaPath:'media/'+name+'.png',mimeType:'image/png',base64:'QUJD'}));
  for (const [later,first,second] of [[uri,'first','second'],['media/first.png','second','first']]) {
    const sample={...base,media,procedureHtml:'<p><img src="'+uri+'" alt="示意"></p>',resultsHtml:'<p><img src="'+later+'" alt="示意"></p>'};
    const result=blocksToBundle(bundleToBlocks(sample),sample);
    assert.deepEqual(result.blocks.procedureBlocks.map(b=>b.mediaPath),['media/'+first+'.png']);
    assert.deepEqual(result.blocks.resultsBlocks.map(b=>b.mediaPath),['media/'+second+'.png']);
    assert.deepEqual(result.warnings,[]);
  }
});
