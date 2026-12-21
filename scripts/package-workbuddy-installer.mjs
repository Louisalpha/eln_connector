// Reuse only the checked public plugin. Nothing is collected from a running
// WorkBuddy installation, a user's library, a private binding or a local clone.
import assert from 'node:assert/strict';
import {linkSync,lstatSync,mkdtempDisposableSync,readFileSync,readdirSync,realpathSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import {appVersion} from '../src/app-version.mjs';
import {digest,encoded} from '../integrations/workbuddy/installer/files.mjs';
import {newDistributionPath,writeDistribution} from './distribution.mjs';
import {createZipBuffer} from './release-zip.mjs';
import {buildWindowsInstaller,verifyWindowsInstaller} from './build-windows-installer.mjs';
import {buildMacInstaller} from './build-mac-installer.mjs';
import {buildIcns,infoPlist} from './macos-app.mjs';
import {checkZip} from './verify-workbuddy-launch.mjs';

export const winFile='InELN-WorkBuddy-Windows-x64.exe';
export const macFile='InELN-WorkBuddy-macOS.zip';
export const macApp='安装鹰谷记录.app';
export const macExecutable='InELNInstall';
export const setupFiles=['install.mjs','files.mjs','market.mjs','host.mjs','locate.mjs'];
const text=new TextDecoder('utf8',{fatal:true});
function installerFile(name){
  const file=fileURLToPath(new URL('../integrations/workbuddy/installer/'+name,import.meta.url));
  const info=lstatSync(file);
  assert.ok(info.isFile()&&info.nlink===1&&info.size>0&&info.size<256*1024&&!path.relative(file,realpathSync.native(file)));
  return Buffer.from(text.decode(readFileSync(file)).replaceAll('\r\n','\n'));
}

export function payloadEntries(from,mac=false) {
  const zip=path.join(from,'WorkBuddy-鹰谷记录-'+(mac?'macOS':'Windows-x64')+'.zip');
  const {files}=checkZip(zip,mac,{keepRuntimes:true});
  const entries=[],contents={version:appVersion,os:mac?'darwin':'win32',files:[]};
  for(const [name,data] of files){
    if(name==='安装说明.txt')continue;
    assert.ok(name.startsWith('ineln/'));
    const executable=/^ineln\/runtime\/(?:(?:x64|arm64)\/)?node(?:\.exe)?$/.test(name);
    entries.push({name,data,mode:executable?0o100755:0o100644});
    contents.files.push({name:name.slice(6),size:data.length,sha256:digest(data),executable});
  }
  contents.files.sort((a,b)=>Buffer.compare(Buffer.from(a.name),Buffer.from(b.name)));
  entries.push({name:'setup/contents.json',data:encoded(contents),mode:0o100644});
  for(const name of setupFiles)entries.push({name:'setup/'+name,data:installerFile(name),mode:0o100644});
  return entries;
}

export function macInstallerEntries(from) {
  const home=macApp+'/Contents/';
  const launcher=buildMacInstaller();
  assert.equal(launcher.readUInt32BE(0),0xcafebabe);
  assert.equal(launcher.readUInt32BE(4),2);
  return [
    {name:home+'Info.plist',data:infoPlist(appVersion,{app:macApp,bundle:'local.ineln.workbuddy.install',executable:macExecutable}),mode:0o100644},
    {name:home+'Resources/InELN.icns',data:buildIcns(),mode:0o100644},
    {name:home+'MacOS/'+macExecutable,data:launcher,mode:0o100755},
    ...payloadEntries(from,true).map(item=>({...item,name:home+'Resources/'+item.name})),
  ];
}

function buildWindows(from,folder) {
  const payload=createZipBuffer(payloadEntries(from),{distribution:true});
  const exe=buildWindowsInstaller(payload);
  const file=path.join(folder,winFile);
  writeFileSync(file,exe,{mode:0o755,flag:'wx'});
  const stored=readFileSync(file);
  assert.ok(stored.equals(exe));
  verifyWindowsInstaller(stored,payload);
  return {file,size:stored.length,sha256:digest(stored)};
}

export function packageInstallers({from,out}={}) {
  if(!from?.trim()||!out?.trim())throw Error('用法 node scripts/package-workbuddy-installer.mjs --from DIR --out DIR');
  const destination=path.dirname(newDistributionPath(path.join(out,winFile)));
  if(readdirSync(destination).length)throw Error('请为一键安装包指定单独的空文件夹。');
  const stage=mkdtempDisposableSync(path.join(destination,'.setup-'));
  try{
    const packages=[
      buildWindows(from,stage.path),
      writeDistribution(path.join(stage.path,macFile),macInstallerEntries(from)),
    ];
    const sums=packages.map(({file,sha256})=>sha256+'  '+path.basename(file)+'\n').join('');
    writeFileSync(path.join(stage.path,'SHA256SUMS.txt'),sums,{flag:'wx'});
    for(const name of [winFile,macFile,'SHA256SUMS.txt'])linkSync(path.join(stage.path,name),path.join(destination,name));
    return packages.map(item=>({...item,file:path.join(destination,path.basename(item.file))}));
  }finally{stage.remove();}
}

if(import.meta.main){
  try{
    const {values}=parseArgs({options:{from:{type:'string'},out:{type:'string'}}});
    for(const item of packageInstallers(values))console.log(item.sha256+'  '+path.basename(item.file));
  }catch(error){console.error('安装器构建失败。'+error.message);process.exitCode=1;}
}
