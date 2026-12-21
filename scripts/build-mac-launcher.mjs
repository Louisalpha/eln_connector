import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const project=fileURLToPath(new URL('..',import.meta.url));
const cpus=[['x86_64',0x1000007,3],['aarch64',0x100000c,0]];
const alignment=14; // Both slices start on 16 KiB boundaries, including arm64.
const align=n=>Math.ceil(n/(1<<alignment))*(1<<alignment);

// Put complete linker outputs in a FAT container without altering their load
// commands or arm64 code signature. The formal release verifier checks these
// slices independently against the clean build.
export function universalLauncher(slices) {
  if(!Array.isArray(slices)||slices.length!==2)throw Error('Mac 启动器需要两个架构。');
  const table=Buffer.alloc(8+20*slices.length);
  table.writeUInt32BE(0xcafebabe);
  table.writeUInt32BE(slices.length,4);
  let length=table.length;
  const offsets=slices.map((data,i)=>{
    const [name,cpu,subtype]=cpus[i];
    if(!Buffer.isBuffer(data)||data.length<32||data.length>1024*1024||
       data.readUInt32LE(0)!==0xfeedfacf||data.readUInt32LE(4)!==cpu||
       data.readUInt32LE(8)!==subtype||data.readUInt32LE(12)!==2){
      throw Error(name+' 启动器格式错误。');
    }
    const offset=align(length);
    [cpu,subtype,offset,data.length,alignment].forEach((n,j)=>table.writeUInt32BE(n,8+20*i+4*j));
    length=offset+data.length;
    return offset;
  });
  const result=Buffer.alloc(length);
  table.copy(result);
  slices.forEach((data,i)=>data.copy(result,offsets[i]));
  return result;
}

export function buildMacLauncher({compiler=process.env.INELN_ZIG||'zig'}={}) {
  const base=realpathSync.native(tmpdir());
  const work=mkdtempSync(path.join(base,'ineln-mac-exe-'));
  try{
    const compile=args=>execFileSync(compiler,args,{cwd:project,timeout:120000,windowsHide:true,stdio:'pipe'});
    let version;
    try{version=compile(['version']).toString().trim();}catch{/* handled below */}
    if(version!=='0.17.1')throw Error('请将 INELN_ZIG 指向 Zig 0.17.1，用于构建 Mac 原生启动器。');
    return universalLauncher(cpus.map(([name])=>{
      const folder=path.join(work,name),exe=path.join(folder,'InELN');
      mkdirSync(folder);
      compile(['cc','-target',name+'-macos.13.5','-std=c11','-Os','-g0','-Wall','-Wextra','-Werror','-fno-ident',
        'launcher/macos/Launcher.c','-o',exe]);
      return readFileSync(exe);
    }));
  }finally{
    if(path.dirname(work)===base&&realpathSync.native(work)===work)rmSync(work,{recursive:true,maxRetries:5});
  }
}
