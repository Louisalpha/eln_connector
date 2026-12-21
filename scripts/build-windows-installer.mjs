import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempDisposableSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {icon,toolchain,versionSource} from './build-windows-launcher.mjs';
import {inspectZipBuffer} from './release-zip.mjs';

const source=new URL('../launcher/windows/WorkBuddyInstaller.cs',import.meta.url);
const digest=data=>createHash('sha256').update(data).digest('hex').toUpperCase();
const MiB=1024*1024;
const fail=()=>{throw Error('Windows 安装包内容、路径或大小无效。');};

function checkPayload(payload) {
  if(!Buffer.isBuffer(payload)||payload.length<22||payload.length>128*MiB)fail();
  // Bound declared sizes before asking the release reader to inflate any entry.
  const end=payload.length-22,count=payload.readUInt16LE(end+10);
  if(!count||count>1024)fail();
  let pos=payload.readUInt32LE(end+16),total=0;
  for(let i=0;i<count;i++) {
    if(pos+46>end||payload.readUInt32LE(pos)!==0x02014b50)fail();
    const size=payload.readUInt32LE(pos+24);
    if(size>192*MiB||(total+=size)>256*MiB)fail();
    pos+=46+payload.readUInt16LE(pos+28);
  }
  const files=inspectZipBuffer(payload,{distribution:true});
  for(const {name} of files) {
    if(!/^(?:ineln|setup)\//.test(name)||name.length>140||
       name.split('/').some(part=>/^(?:conin\$|conout\$|clock\$|con|prn|nul|aux|(?:com|lpt)[0-9¹²³])(?:[ .]|$)/iu.test(part)))fail();
  }
  for(const expected of ['ineln/runtime/node.exe','setup/install.mjs']) {
    if(!files.some(f=>f.name===expected&&f.size))fail();
  }
}

// Inspect the managed resource itself, without loading or executing the EXE.
// Offsets are relative to the PE32+ optional header, then IMAGE_COR20_HEADER.
export function verifyWindowsInstaller(exe,payload) {
  if(!Buffer.isBuffer(exe)||!Buffer.isBuffer(payload)||exe.length<256||exe.readUInt16LE(0)!==0x5a4d)fail();
  const pe=exe.readUInt32LE(60),opt=pe+24;
  if(opt+240>exe.length||exe.readUInt32LE(pe)!==0x4550||exe.readUInt16LE(pe+4)!==0x8664||
     exe.readUInt16LE(opt)!==0x20b||exe.readUInt16LE(opt+68)!==2||exe.readUInt32LE(opt+108)<15)fail();
  const table=opt+exe.readUInt16LE(pe+20),count=exe.readUInt16LE(pe+6);
  if(!count||table+40*count>exe.length)fail();
  function raw(rva,length) {
    for(let i=0;i<count;i++) {
      const section=table+i*40,delta=rva-exe.readUInt32LE(section+12);
      if(delta<0||delta+length>exe.readUInt32LE(section+16))continue;
      const start=exe.readUInt32LE(section+20)+delta;
      if(start+length>exe.length)fail();
      return start;
    }
    fail();
  }
  const clr=raw(exe.readUInt32LE(opt+112+14*8),72);
  const metadataLength=exe.readUInt32LE(clr+12);
  const metadata=raw(exe.readUInt32LE(clr+8),metadataLength);
  const length=exe.readUInt32LE(clr+28);
  if(length<payload.length+4||length>payload.length+11)fail();
  const resource=raw(exe.readUInt32LE(clr+24),length);
  if(exe.readUInt32LE(resource)!==payload.length||
     !exe.subarray(resource+4,resource+4+payload.length).equals(payload)||
     !exe.subarray(metadata,metadata+metadataLength).includes(Buffer.from(digest(payload),'utf16le')))fail();
  return true;
}

export function buildWindowsInstaller(payload) {
  checkPayload(payload);
  if(process.platform!=='win32')throw Error('请在 Windows 上编译 WorkBuddy 安装器。');
  const {kind,framework,command,prefix}=toolchain();
  if(kind==='framework')throw Error('可复现编译需要带 Roslyn 的 .NET SDK 或 Visual Studio 构建工具。');
  const temp=mkdtempDisposableSync(path.join(tmpdir(),'ineln-build-installer-'));
  const work=temp.path;
  try {
    const write=(name,body)=>writeFileSync(path.join(work,name),body,{flag:'wx'});
    write('Payload.zip',payload);
    write('Installer.cs',readFileSync(source,'utf8').replaceAll('\r\n','\n'));
    write('Version.cs',versionSource()+'\ninternal static class Payload { internal static readonly string Sha256 = "'+digest(payload)+'"; }\n');
    write('icon.ico',icon());
    const refs=['mscorlib','System','System.Core','System.IO.Compression','System.Drawing','System.Windows.Forms']
      .map(name=>'/reference:'+path.join(framework,name+'.dll'));
    const result=spawnSync(command,[...prefix,'/noconfig','/nologo','/utf8output','/codepage:65001',
      '/target:winexe','/platform:x64','/optimize+','/nostdlib+','/deterministic+',
      '/pathmap:'+work.replace(/[=,]/g,'$&$&')+'=/_',...refs,'/win32icon:icon.ico',
      '/resource:Payload.zip,InELN.Payload.zip,private','/out:WorkBuddyInstaller.exe','Version.cs','Installer.cs'],
      {cwd:work,windowsHide:true,encoding:'utf8',timeout:120000,env:{
        SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot,TEMP:work,TMP:work,
        DOTNET_CLI_HOME:work,DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_NOLOGO:'1',
      }});
    if(result.error)throw result.error;
    if(result.status!==0)throw Error('编译 Windows 安装器失败。\n'+result.stdout+result.stderr);
    const exe=readFileSync(path.join(work,'WorkBuddyInstaller.exe'));
    verifyWindowsInstaller(exe,payload);
    return exe;
  } finally {temp.remove();}
}
