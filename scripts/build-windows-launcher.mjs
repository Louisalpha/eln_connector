import {spawnSync} from 'node:child_process';
import {constants,copyFileSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,
  rmdirSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildIconPng} from '../launcher/windows/icon.mjs';
import {appVersion} from '../src/app-version.mjs';

export {buildIconPng,icon,toolchain,versionSource};
const launcherName='鹰谷记录.exe';
const source=fileURLToPath(new URL('../launcher/windows/Launcher.cs',import.meta.url));

function icon() {
  const sizes=[16,20,24,32,40,48,64,128,256];
  const header=Buffer.alloc(6+16*sizes.length);
  header.writeUInt16LE(1,2);
  header.writeUInt16LE(sizes.length,4);
  let offset=header.length;
  const images=sizes.map((size,index)=>{
    const png=buildIconPng(size);
    const at=6+16*index;
    header[at]=header[at+1]=size===256?0:size;
    header.writeUInt16LE(1,at+4);
    header.writeUInt16LE(32,at+6);
    header.writeUInt32LE(png.length,at+8);
    header.writeUInt32LE(offset,at+12);
    offset+=png.length;
    return png;
  });
  return Buffer.concat([header,...images]);
}

function versionSource() {
  const match=/^(\d+\.\d+\.\d+)(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.exec(appVersion);
  if(!match)throw Error('桌面版本号格式无效。');
  return [
    'using System.Reflection;',
    '[assembly: AssemblyVersion("'+match[1]+'.0")]',
    '[assembly: AssemblyFileVersion("'+match[1]+'.0")]',
    '[assembly: AssemblyInformationalVersion("'+appVersion+'")]',
  ].join('\n');
}

function versions(folder) {
  if(!existsSync(folder))return [];
  return readdirSync(folder).filter(name=>/^\d+(?:\.\d+)*$/.test(name))
    .sort((a,b)=>b.localeCompare(a,'en',{numeric:true}));
}

// Prefer a deterministic compiler. Only the build machine needs the SDK or
// MSBuild. References always target the in-box .NET Framework 4 runtime.
function toolchain() {
  const framework=['Framework64','Framework'].map(dir=>
    path.join(process.env.SystemRoot,'Microsoft.NET',dir,'v4.0.30319')
  ).find(folder=>existsSync(path.join(folder,'mscorlib.dll')));
  if(!framework)throw Error('未找到 Windows 自带的 .NET Framework 4。');
  const roots=[...new Set([process.env.ProgramW6432,process.env.ProgramFiles,process.env['ProgramFiles(x86)']]
    .filter(dir=>dir&&path.isAbsolute(dir)))];
  for(const root of roots) {
    const dotnet=path.join(root,'dotnet','dotnet.exe'),sdk=path.join(root,'dotnet','sdk');
    if(!existsSync(dotnet))continue;
    for(const version of versions(sdk)) {
      const compiler=path.join(sdk,version,'Roslyn','bincore','csc.dll');
      if(existsSync(compiler))return {kind:'sdk',framework,command:dotnet,prefix:[compiler]};
    }
  }
  for(const root of roots) {
    const vs=path.join(root,'Microsoft Visual Studio');
    for(const version of versions(vs))for(const edition of ['BuildTools','Community','Professional','Enterprise']) {
      const command=path.join(vs,version,edition,'MSBuild','Current','Bin','Roslyn','csc.exe');
      if(existsSync(command))return {kind:'msbuild',framework,command,prefix:[]};
    }
  }
  const command=path.join(framework,'csc.exe');
  if(!existsSync(command))throw Error('未找到 C# 编译器。');
  return {kind:'framework',framework,command,prefix:[]};
}

export const windowsLauncherCompiler=()=>process.platform==='win32'?toolchain().kind:null;

export function buildWindowsLauncher(outputDir) {
  if(process.platform!=='win32')throw Error('请在 Windows 上编译桌面启动器。');
  if(typeof outputDir!=='string'||!outputDir.trim())throw Error('请指定启动器输出目录。');
  const {kind,framework,command,prefix}=toolchain();
  const root=path.resolve(outputDir);
  const destination=path.join(root,launcherName);
  mkdirSync(root,{recursive:true});
  if(!lstatSync(root).isDirectory()||lstatSync(destination,{throwIfNoEntry:false}))
    throw Error('请为启动器选择不含同名文件的普通目录。');
  const work=mkdtempSync(path.join(root,'.ineln-launcher-'));
  const exe=path.join(work,launcherName),ico=path.join(work,'icon.ico'),version=path.join(work,'Version.cs');
  const launcher=path.join(work,'Launcher.cs');
  try {
    writeFileSync(ico,icon());
    writeFileSync(version,versionSource());
    writeFileSync(launcher,readFileSync(source,'utf8').replaceAll('\r\n','\n'));
    const deterministic=kind==='framework'?[]:['/deterministic+','/pathmap:'+work.replace(/[=,]/g,'$&$&')+'=/_'];
    const refs=['mscorlib','System','System.Drawing','System.Windows.Forms']
      .map(name=>'/reference:'+path.join(framework,name+'.dll'));
    const result=spawnSync(command,[...prefix,
      '/noconfig','/nologo','/utf8output','/codepage:65001','/target:winexe','/platform:anycpu','/optimize+',
      '/nostdlib+',...refs,...deterministic,'/win32icon:icon.ico','/out:'+launcherName,'Version.cs','Launcher.cs',
    ],{cwd:work,windowsHide:true,encoding:'utf8',timeout:60000,env:{
      SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot,TEMP:work,TMP:work,
      DOTNET_CLI_HOME:work,DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_NOLOGO:'1',
    }});
    if(result.error)throw result.error;
    if(result.status!==0)throw Error('编译 Windows 启动器失败。\n'+result.stdout+result.stderr);
    copyFileSync(exe,destination,constants.COPYFILE_EXCL);
    return destination;
  } finally {
    for(const file of [ico,version,launcher,exe])if(existsSync(file))unlinkSync(file);
    rmdirSync(work);
  }
}

if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url) {
  if(process.argv.length!==3)throw Error('用法 node scripts/build-windows-launcher.mjs <输出目录>');
  console.log(buildWindowsLauncher(process.argv[2]));
}
