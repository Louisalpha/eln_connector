import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempDisposableSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {universalLauncher} from './build-mac-launcher.mjs';

const project=fileURLToPath(new URL('..',import.meta.url));

export function buildMacInstaller({compiler=process.env.INELN_ZIG||'zig'}={}) {
  const run=args=>execFileSync(compiler,args,{cwd:project,timeout:120000,windowsHide:true,stdio:'pipe'});
  let version;
  try {version=run(['version']).toString().trim();} catch { /* report one actionable error below */ }
  if(version!=='0.17.1')throw Error('请将 INELN_ZIG 指向 Zig 0.17.1，用于构建 Mac 插件安装器。');
  const work=mkdtempDisposableSync(path.join(tmpdir(),'ineln-mac-installer-'));
  try {
    return universalLauncher(['x86_64','aarch64'].map(cpu=>{
      const dir=path.join(work.path,cpu),exe=path.join(dir,'InELNInstall');
      mkdirSync(dir);
      run(['cc','-target',cpu+'-macos.13.5','-std=c11','-Os','-g0','-Wall','-Wextra','-Werror','-fno-ident',
        'launcher/macos/WorkBuddyInstaller.c','-o',exe]);
      return readFileSync(exe);
    }));
  } finally { work.remove(); }
}
