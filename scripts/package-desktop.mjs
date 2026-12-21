import {lstatSync,mkdtempSync,readFileSync,realpathSync,rmdirSync,unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {buildWindowsLauncher} from './build-windows-launcher.mjs';
import {buildMacAppEntries,MAC_APP_NAME} from './macos-app.mjs';
import {newDistributionPath,runtimeFiles,writeDistribution} from './distribution.mjs';
import {desktopFiles} from './runtime-files.mjs';

const project=realpathSync(fileURLToPath(new URL('..',import.meta.url)));
const instructions='桌面版使用说明.txt';
const windowsRoot='鹰谷记录/';
const macOnly=new Set(['src/macos-imaging.js','src/macos-imaging-check.mjs',
  'src/workbuddy-images.mjs','launcher/keychain.js']);
const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});

function sourceBytes(relative) {
  const file=path.join(project,relative);
  if(file!==path.resolve(project,relative)||!file.startsWith(project+path.sep)||
     !lstatSync(file).isFile()||realpathSync(file)!==file)
    throw Error('打包源必须是项目内的普通文件。');
  const raw=readFileSync(file);
  if(relative.endsWith('.png'))return raw;
  return Buffer.from(decoder.decode(raw).replaceAll('\r\n','\n'));
}

function resources(prefix,files,mac) {
  return files.filter(({name})=>mac?!name.endsWith('.ps1'):!macOnly.has(name))
    .map(({name,data})=>({name:prefix+'app/'+name,data}));
}

function windowsEntries(files,guide,runtime) {
  const scratch=mkdtempSync(path.join(tmpdir(),'ineln-windows-'));
  const output=path.join(scratch,'鹰谷记录.exe');
  try {
    if(buildWindowsLauncher(scratch)!==output)throw Error('Windows 启动器输出位置无效。');
    const launcher=readFileSync(output);
    if(launcher.toString('ascii',0,2)!=='MZ')throw Error('Windows 启动器无效。');
    const prefix=windowsRoot+'resources/';
    return [
      {name:windowsRoot+'鹰谷记录.exe',data:launcher,mode:0o100755},
      {name:windowsRoot+instructions,data:guide},
      {name:prefix+'runtime/node.exe',data:runtime.binary,mode:0o100755},
      {name:prefix+'runtime/LICENSE',data:runtime.license},
      ...resources(prefix,files,false),
    ];
  } finally {
    if(lstatSync(output,{throwIfNoEntry:false}))unlinkSync(output);
    rmdirSync(scratch);
  }
}

function macEntries(files,guide,arm,intel) {
  const prefix=MAC_APP_NAME+'/Contents/Resources/';
  if(!arm.license.equals(intel.license))throw Error('Mac 运行时许可不一致。');
  return [
    ...buildMacAppEntries(),
    {name:instructions,data:guide},
    {name:prefix+'runtime/arm64/node',data:arm.binary,mode:0o100755},
    {name:prefix+'runtime/x64/node',data:intel.binary,mode:0o100755},
    {name:prefix+'runtime/LICENSE',data:arm.license},
    ...resources(prefix,files,true),
  ];
}

// Both targets are built offline on Windows. No file is collected from an
// installation, a local library, a user's profile, or a directory traversal.
export function packageDesktop({runtimes,out}={}) {
  if(!runtimes?.trim()||!out?.trim())throw Error('用法 node scripts/package-desktop.mjs --runtimes DIR --out DIR');
  const windows=newDistributionPath(path.join(out,'鹰谷记录-Windows-x64.zip'));
  const mac=newDistributionPath(path.join(out,'鹰谷记录-macOS.zip'));
  const guide=sourceBytes('docs/'+instructions);
  const files=desktopFiles.map(name=>({name,data:sourceBytes(name)}));
  // Finish validating both payloads before publishing either artifact.
  const win=runtimeFiles(runtimes,'win-x64');
  const arm=runtimeFiles(runtimes,'darwin-arm64');
  const intel=runtimeFiles(runtimes,'darwin-x64');
  const winPayload=windowsEntries(files,guide,win);
  const macPayload=macEntries(files,guide,arm,intel);
  return [writeDistribution(windows,winPayload),writeDistribution(mac,macPayload)];
}

if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url) {
  try {
    const {values}=parseArgs({options:{runtimes:{type:'string'},out:{type:'string'}}});
    for(const result of packageDesktop(values))
      console.log(result.sha256+'  '+path.basename(result.file)+'  '+result.count+' 个文件');
  } catch(error) {
    console.error('桌面版打包失败。'+error.message);
    process.exitCode=1;
  }
}
