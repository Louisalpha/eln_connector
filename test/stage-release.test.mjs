import assert from 'node:assert/strict';
import {mkdtempDisposableSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {appVersion} from '../src/app-version.mjs';
import {checkDownloadLinks,downloadBase,releaseFiles,stageRelease} from '../scripts/stage-release.mjs';

const read=file=>readFileSync(new URL('../'+file,import.meta.url),'utf8');

test('源码、工作台、WorkBuddy 与两个下载页使用同一版本',()=>{
  for(const file of ['package.json','integrations/workbuddy/ineln/.codebuddy-plugin/plugin.json'])
    assert.equal(JSON.parse(read(file)).version,appVersion);
  assert.equal(releaseFiles.length,4);
  assert.equal(new Set(releaseFiles).size,4);
  for(const file of ['README.md','00-下载鹰谷记录.html']){
    const page=read(file);
    checkDownloadLinks(page);
    for(const name of releaseFiles){
      const link=downloadBase+name;
      for(const bad of ['',link+' '+link,downloadBase+'source.zip',link.replace('/v'+appVersion+'/','/v0.0.0/')])
        assert.throws(()=>checkDownloadLinks(page.replace(link,bad)));
    }
  }
});

test('分发命令拒绝覆盖已有成品，缺少输入时保持目录为空',()=>{
  const tmp=mkdtempDisposableSync(path.join(tmpdir(),'ineln-release-'));
  try{
    const out=path.join(tmp.path,'release');
    const args={from:path.join(tmp.path,'raw'),installers:path.join(tmp.path,'installers'),out};
    assert.throws(()=>stageRelease({}),/用法/);
    assert.throws(()=>stageRelease(args),{code:'ENOENT'});
    assert.deepEqual(readdirSync(out),[]);
    const keep=path.join(out,'keep.txt');
    writeFileSync(keep,'keep');
    assert.throws(()=>stageRelease(args),/空目录/);
    assert.equal(readFileSync(keep,'utf8'),'keep');
    assert.deepEqual(readdirSync(out),['keep.txt']);
  }finally{tmp.remove();}
});
