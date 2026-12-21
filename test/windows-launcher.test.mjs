import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {inflateSync} from 'node:zlib';
import {buildIconPng,buildWindowsLauncher,windowsLauncherCompiler} from '../scripts/build-windows-launcher.mjs';
import {appVersion} from '../src/app-version.mjs';

test('the desktop icon has transparent corners, the shared green and the paper checkmark',()=>{
  for(const size of [0,2.5,1025])assert.throws(()=>buildIconPng(size),RangeError);
  for(const size of [16,128,1024]){
    const png=buildIconPng(size);
    assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16),size);
    assert.equal(png.readUInt32BE(20),size);
    const pixels=inflateSync(png.subarray(41,41+png.readUInt32BE(33)));
    assert.equal(pixels.length,size*(1+4*size));
    assert.equal(pixels[4],0);
    if(size===128) {
      const pixel=(x,y)=>pixels.readUInt32BE(y*(1+4*size)+1+4*x);
      assert.equal(pixel(14,66),0x066b60ff);
      assert.equal(pixel(37,33),0xffffffff);
      assert.equal(pixel(84,95),0x066b60ff);
      assert.equal(pixel(90,73),0xc5f5deff);
    }
  }
});

function scratch(t) {
  const base=realpathSync.native(tmpdir()),work=mkdtempSync(path.join(base,'ineln-winexe-'));
  t.after(()=>{
    assert.equal(realpathSync.native(work),work);
    assert.equal(path.dirname(work),base);
    assert.match(path.basename(work),/^ineln-winexe-[a-z0-9]+$/i);
    rmSync(work,{recursive:true,maxRetries:6});
  });
  return work;
}

// Exercise startup failures through the compiled non-UI method. No test
// should open a warning dialog or start the actual desktop server.
function probe(exe,root,options) {
  const shell=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const command=[
    "$ErrorActionPreference='Stop'",
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
    '$type=[Reflection.Assembly]::LoadFile($env:TEST_EXE).GetType("Launcher")',
    '$method=$type.GetMethod("Start",[Reflection.BindingFlags]"NonPublic,Static")',
    '$method.Invoke($null,[object[]]@($env:TEST_ROOT))',
  ].join(';');
  return execFileSync(shell,['-NoLogo','-NonInteractive','-NoProfile','-Command',command],
    {...options,env:{...options.env,TEST_ROOT:root,TEST_EXE:exe},encoding:'utf8'}).trim();
}

test('the Windows GUI launcher needs only its shipped runtime and application',{skip:process.platform!=='win32'},async t=>{
  const work=scratch(t),root=path.join(work,'鹰谷记录 & 测试 (中文)');
  const exe=buildWindowsLauncher(root);
  const options={cwd:work,windowsHide:true,timeout:15000,env:{
    SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot,
    TEMP:work,TMP:work,USERPROFILE:work,APPDATA:work,LOCALAPPDATA:work,
    PATH:path.join(work,'empty'),TEST_MARK:'synthetic',
    NoDe_OpTiOnS:'--trace-warnings',NODE_PATH:'test-only',NODE_DEBUG:'test-only',
    OPENSSL_CONF:path.join(work,'test-only.cnf'),SSLKEYLOGFILE:path.join(work,'unused'),
    VSCODE_INSPECTOR_OPTIONS:'{}',
  }};
  await t.test('the build is a non-elevated WinExe with embedded version and icon resources',()=>{
    assert.equal(exe,path.join(root,'鹰谷记录.exe'));
    assert.deepEqual(readdirSync(root),['鹰谷记录.exe']);
    const data=readFileSync(exe),pe=data.readUInt32LE(0x3c);
    assert.equal(data.subarray(0,2).toString(),'MZ');
    assert.equal(data.readUInt32LE(pe),0x4550);
    assert.equal(data.readUInt16LE(pe+24+68),2);
    assert.match(data.toString('latin1'),/requestedExecutionLevel level="asInvoker" uiAccess="false"/);
    assert.ok(data.includes(Buffer.from(appVersion,'utf16le')));
    for(const size of [16,32,48,256])assert.ok(data.includes(buildIconPng(size)));
    assert.throws(()=>buildWindowsLauncher(root),/同名/);
    assert.ok(readFileSync(exe).equals(data));
  });

  await t.test('Roslyn rebuilds the exact same executable in an unrelated output path',st=>{
    if(windowsLauncherCompiler()==='framework')return st.skip('Legacy Framework csc lacks /deterministic.');
    const second=buildWindowsLauncher(path.join(work,'另一份 构建,第2版=完成'));
    const bytes=readFileSync(second);
    assert.ok(readFileSync(exe).equals(bytes));
    for(const encoding of ['utf8','utf16le'])assert.ok(!bytes.includes(Buffer.from(work,encoding)));
  });

  await t.test('the original Framework compiler can still build on machines with no SDK or MSBuild',()=>{
    const output=path.join(work,'仅系统编译器');
    const entry=new URL('../scripts/build-windows-launcher.mjs',import.meta.url).href;
    const code='import {buildWindowsLauncher,windowsLauncherCompiler} from '+JSON.stringify(entry)+';'+
      'buildWindowsLauncher(process.argv[1]);process.stdout.write(windowsLauncherCompiler());';
    const kind=execFileSync(process.execPath,['--input-type=module','--eval',code,output],{
      cwd:work,windowsHide:true,timeout:15000,encoding:'utf8',
      env:{SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot,TEMP:work,TMP:work},
    });
    assert.equal(kind,'framework');
    const bytes=readFileSync(path.join(output,'鹰谷记录.exe'));
    assert.equal(bytes.readUInt16LE(bytes.readUInt32LE(0x3c)+24+68),2);
  });

  const runtime=path.join(root,'resources','runtime','node.exe');
  const entry=path.join(root,'resources','app','src','desktop.mjs');
  const receipt=path.join(work,'receipt.json'),release=path.join(work,'release'),finished=path.join(work,'finished');
  mkdirSync(path.dirname(entry),{recursive:true});
  mkdirSync(path.dirname(runtime),{recursive:true});
  await t.test('missing files and early nonzero exits have a short message without paths or diagnostics',()=>{
    const missing=probe(exe,root,options);
    assert.match(missing,/解压/);
    assert.ok(!missing.includes(work));
    copyFileSync(process.execPath,runtime);
    assert.equal(probe(exe,root,options),missing);
    writeFileSync(entry,"process.exitCode=17;");
    const failed=probe(exe,root,options);
    assert.match(failed,/未能启动/);
    assert.ok(!failed.includes(work));
    assert.doesNotMatch(failed,/desktop\.mjs|node\.exe|17/);
    writeFileSync(entry,"process.exitCode=3;");
    const library=probe(exe,root,options);
    assert.match(library,/记录库/);
    assert.doesNotMatch(library,/重新解压/);
    assert.ok(!library.includes(work));
  });

  await t.test('a quick handoff to an existing instance needs no warning',()=>{
    writeFileSync(entry,"process.exitCode=0;");
    assert.equal(probe(exe,root,options),'');
  });

  await t.test('the launcher resolves its own directory and exits while the synthetic service continues',async()=>{
    assert.ok(existsSync(runtime));
    writeFileSync(entry,[
      "import {existsSync,writeFileSync} from 'node:fs';",
      "import {setTimeout as delay} from 'node:timers/promises';",
      "const {env,execArgv,execPath,argv}=process;",
      "const flags=Object.keys(env).filter(k=>/^(NODE_|OPENSSL_|SSLKEYLOGFILE|VSCODE_INSPECTOR_OPTIONS)/i.test(k));",
      "const result={cwd:process.cwd(),execPath,execArgv,argv:argv.slice(1),flags,marker:env.TEST_MARK};",
      "writeFileSync("+JSON.stringify(receipt)+",JSON.stringify(result));",
      "const release="+JSON.stringify(release)+", deadline=Date.now()+10000;",
      "while(!existsSync(release)&&Date.now()<deadline)await delay(25);",
      "writeFileSync("+JSON.stringify(finished)+",existsSync(release)?'released':'timeout');",
    ].join('\n'));
    try {
      execFileSync(exe,['--trace-warnings','unused.md'],{...options,stdio:'ignore'});
      assert.deepEqual(JSON.parse(readFileSync(receipt,'utf8')),{
        cwd:root,execPath:runtime,execArgv:['--disable-warning=ExperimentalWarning'],
        argv:[entry],flags:[],marker:'synthetic',
      });
      assert.equal(existsSync(finished),false);
    } finally {
      writeFileSync(release,'');
    }
    for(let n=0;n<100&&!existsSync(finished);n++)await delay(30);
    assert.equal(readFileSync(finished,'utf8'),'released');
  });
});
