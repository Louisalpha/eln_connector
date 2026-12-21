// Prepare the four public downloads. No network, Git, account or release writes.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {constants,copyFileSync,lstatSync,readFileSync,readdirSync,realpathSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {appVersion} from '../src/app-version.mjs';
import {digest} from '../integrations/workbuddy/installer/files.mjs';
import {newDistributionPath} from './distribution.mjs';
import {macFile,winFile} from './package-workbuddy-installer.mjs';
import {verifyInstallers} from './verify-workbuddy-installer.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
export const releaseFiles=Object.freeze([
  winFile,macFile,'InELN-Windows-x64.zip','InELN-macOS.zip',
]);
export const downloadBase='https://github.com/Louisalpha/eln_connector/releases/download/v'+appVersion+'/';

export function checkDownloadLinks(text){
  const links=text.match(/https:\/\/github\.com\/Louisalpha\/eln_connector\/releases\/download\/[^\s"'<>)]*/g) ?? [];
  assert.deepEqual(links.sort(),releaseFiles.map(name=>downloadBase+name).sort(),
    '下载页必须包含且仅包含四个对应当前版本的成品链接。');
}

function describe(file){
  const stat=lstatSync(file);
  assert.ok(stat.isFile()&&stat.nlink===1&&stat.size>0&&stat.size<=192*1024*1024&&
    !path.relative(file,realpathSync.native(file)),'成品必须是独立的普通文件。');
  return {size:stat.size,sha256:digest(readFileSync(file))};
}

export function stageRelease({from,installers,out}={}){
  if(![from,installers,out].every(v=>typeof v==='string'&&v.trim()))
    throw Error('用法 node scripts/stage-release.mjs --from DIR --installers DIR --out DIR');
  const folder=path.dirname(newDistributionPath(path.join(out,winFile)));
  if(readdirSync(folder).length)throw Error('请为公开成品指定单独的空目录。');
  for(const file of ['README.md','00-下载鹰谷记录.html'])
    checkDownloadLinks(readFileSync(path.join(root,file),'utf8'));

  const inputs=[path.join(installers,winFile),path.join(installers,macFile),
    path.join(from,'鹰谷记录-Windows-x64.zip'),path.join(from,'鹰谷记录-macOS.zip')];
  const files=inputs.map((input,i)=>({name:releaseFiles[i],...describe(input)}));
  execFileSync('python',['-I','-B',path.join(root,'scripts','verify-distributions.py'),'--dir',path.resolve(from)],
    {stdio:'inherit',windowsHide:true});
  verifyInstallers({from,dir:installers});

  // The sources are already built and verified. Copy directly with exclusive
  // creation, leaving no temporary directory or shared links in the downloads.
  for(const [i,{name,size,sha256}] of files.entries()){
    const target=path.join(folder,name);
    copyFileSync(inputs[i],target,constants.COPYFILE_EXCL);
    assert.deepEqual(describe(target),{size,sha256},'成品与已检查的来源不一致。');
  }
  assert.deepEqual(readdirSync(folder).sort(),[...releaseFiles].sort());
  return files;
}

if(import.meta.main){
  const {values}=parseArgs({options:{from:{type:'string'},installers:{type:'string'},out:{type:'string'}}});
  const files=stageRelease(values);
  console.log('v'+appVersion+' · 四个公开成品的 SHA-256');
  for(const {name,sha256} of files)console.log(sha256+'  '+name);
}
