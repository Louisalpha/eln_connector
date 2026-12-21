import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempDisposableSync,readFileSync,readdirSync,realpathSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {buildWindowsInstaller,verifyWindowsInstaller} from '../scripts/build-windows-installer.mjs';
import {buildIconPng,toolchain} from '../scripts/build-windows-launcher.mjs';
import {createZipBuffer} from '../scripts/release-zip.mjs';
import {appVersion} from '../src/app-version.mjs';

const nodeName='ineln/runtime/node.exe',entryName='setup/install.mjs';
const tiny=[{name:nodeName,data:Buffer.from('fixture only')},{name:entryName,data:Buffer.from('fixture only')}];
const zip=entries=>createZipBuffer(entries,{distribution:true});
const win={skip:process.platform!=='win32'};
const command='请调用「鹰谷记录」插件，用侧栏打开鹰谷待审。';

test('installer only accepts bounded two-root ZIPs with the exact runtime and setup paths',()=>{
  for(const name of ['other/file.txt','setup/CONIN$.txt','setup/COM².log','ineln/CON .txt','setup/'+'a'.repeat(141)])
    assert.throws(()=>buildWindowsInstaller(zip([...tiny,{name,data:Buffer.of(1)}])),/安装包/);
  for(const item of tiny)assert.throws(()=>buildWindowsInstaller(zip([item])),/安装包/);
  assert.throws(()=>buildWindowsInstaller(null),/安装包/);
  const large=zip(tiny);
  large.writeUInt32LE(193*1024*1024,large.readUInt32LE(large.length-6)+24);
  assert.throws(()=>buildWindowsInstaller(large),/安装包/);
  const corrupt=zip(tiny);
  corrupt[30+Buffer.byteLength(nodeName)]^=1;
  assert.throws(()=>buildWindowsInstaller(corrupt));
});

test('installer is a reproducible x64 asInvoker WinExe with a single byte-exact managed ZIP',win,()=>{
  const payload=zip(tiny),exe=buildWindowsInstaller(payload);
  assert.ok(exe.equals(buildWindowsInstaller(payload)));
  assert.equal(verifyWindowsInstaller(exe,payload),true);
  const pe=exe.readUInt32LE(60);
  assert.equal(exe.readUInt16LE(pe+4),0x8664);
  assert.equal(exe.readUInt16LE(pe+24+68),2);
  assert.match(exe.toString('latin1'),/requestedExecutionLevel level="asInvoker" uiAccess="false"/);
  for(const text of [command,'在 WorkBuddy 新对话中发送','复制指令',appVersion])
    assert.ok(exe.includes(Buffer.from(text,'utf16le')),text);
  for(const size of [16,32,256])assert.ok(exe.includes(buildIconPng(size)));
  assert.ok(!exe.includes(Buffer.from(tmpdir(),'utf16le')));
  assert.equal(exe.indexOf(payload),exe.lastIndexOf(payload));
  assert.throws(()=>verifyWindowsInstaller(exe,zip(tiny.slice(1))));
  const changed=Buffer.from(exe);
  changed[changed.indexOf(payload)+35]^=1;
  assert.throws(()=>verifyWindowsInstaller(changed,payload));
  const hash=Buffer.from(createHash('sha256').update(payload).digest('hex').toUpperCase(),'utf16le');
  changed.set(exe);
  changed[changed.indexOf(hash)]^=1;
  assert.throws(()=>verifyWindowsInstaller(changed,payload));
});

// The probe only exists in a disposable directory. It invokes the very same
// non-UI controller in the finished binary, never the WinForms Main method.
const probeSource=String.raw`
using System;
using System.IO;
using System.Text;
using System.Reflection;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Windows.Forms;
class Probe
{
    const BindingFlags Hidden = BindingFlags.NonPublic;
    [DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();
    [STAThread]
    static void Main(string[] args)
    {
        var type = Assembly.LoadFile(args[0]).GetType("Installer", true);
        if (args[1] == "layout") {
            SetProcessDPIAware();
            Application.EnableVisualStyles();
            var formType = type.Assembly.GetType("SetupWindow", true);
            using (var window = (Form)Activator.CreateInstance(formType, true)) {
                var handle = window.Handle;
                window.PerformAutoScale();
                window.PerformLayout();
                Func<string,Control> get = key => (Control)formType.GetField(key, Hidden | BindingFlags.Instance).GetValue(window);
                var box = get("commandBox");
                var text = get("instruction");
                float scale = window.CurrentAutoScaleDimensions.Width / 96;
                var measured = TextRenderer.MeasureText(text.Text, text.Font);
                if (box.Width < 420*scale || box.Height < 40*scale || box.ClientSize.Width-box.Padding.Horizontal < measured.Width ||
                    get("main").Height < 33*scale || get("other").Width < 100*scale)
                    throw new Exception("Installer controls do not fit at the system DPI.");
                Console.Write("fit");
            }
            return;
        }
        var run = type.GetMethod("Run", Hidden | BindingFlags.Static);
        var destination = type.GetMethod("Destination", Hidden | BindingFlags.Static);
        if (args[1] == "paths") {
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 2; i < args.Length; i++) {
                try {
                    destination.Invoke(null, new object[] { Path.GetDirectoryName(Path.GetFullPath(args[0])), args[i], seen });
                    Console.Write("Y");
                }
                catch (TargetInvocationException e) {
                    if (!(e.InnerException is InvalidDataException)) throw;
                    Console.Write("N");
                }
            }
            return;
        }
        int choices = 0, progress = 0;
        bool privateAcl = false;
        Func<string> choose = delegate {
            choices++;
            return Environment.GetEnvironmentVariable("PROBE_CHOICE");
        };
        Action<int> update = delegate(int n) {
            if (n <= progress || n > 100) throw new Exception("progress");
            progress = n;
            if (n == 80) {
                var dirs = Directory.GetDirectories(Path.GetTempPath(), "InELN-*");
                if (dirs.Length != 1) throw new Exception("workspace");
                var acl = Directory.GetAccessControl(dirs[0]);
                var sid = WindowsIdentity.GetCurrent().User;
                privateAcl = acl.AreAccessRulesProtected && sid.Equals(acl.GetOwner(typeof(SecurityIdentifier)));
                foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier)))
                    privateAcl &= sid.Equals(rule.IdentityReference);
            }
        };
        var result = run.Invoke(null, new object[] { args[1] == "yes", choose, update });
        Func<string, object> field = key => result.GetType().GetField(key, Hidden | BindingFlags.Instance).GetValue(result);
        Console.WriteLine(String.Join("|", field("Code"), choices, progress, privateAcl, field("CleanupFailed"),
            Convert.ToBase64String(Encoding.UTF8.GetBytes((string)field("Text")))));
    }
}
`;

function compileProbe(work,env) {
  const {command,prefix,framework}=toolchain();
  const refs=['mscorlib','System','System.Core','System.Drawing','System.Windows.Forms'].map(name=>'/reference:'+path.join(framework,name+'.dll'));
  writeFileSync(path.join(work,'Probe.cs'),probeSource,{flag:'wx'});
  execFileSync(command,[...prefix,'/noconfig','/nologo','/target:exe','/platform:x64','/optimize+',
    '/nostdlib+',...refs,'/out:Probe.exe','Probe.cs'],{
    cwd:work,windowsHide:true,timeout:60000,env:{...env,DOTNET_CLI_HOME:work,DOTNET_NOLOGO:'1',DOTNET_CLI_TELEMETRY_OPTOUT:'1'},
  });
  return path.join(work,'Probe.exe');
}

const syntheticSetup=String.raw`
import {appendFileSync,readFileSync} from 'node:fs';
import path from 'node:path';
const {cwd,execPath,argv,execArgv,env}=process;
const sink=env.WORKBUDDY_CONFIG_DIR;
const options=JSON.parse(readFileSync(path.join(sink,'options.json'),'utf8'));
const flags=Object.keys(env).filter(k=>/^(NODE_|OPENSSL_|SSLKEYLOGFILE|VSCODE_INSPECTOR_OPTIONS|PROBE_)/i.test(k));
const label=readFileSync(path.join(cwd(),'setup','纸卡.txt'),'utf8');
appendFileSync(path.join(sink,'calls.txt'),JSON.stringify({cwd:cwd(),execPath,argv:argv.slice(1),execArgv,flags,label})+'\n');
process.stderr.write('PRIVATE-DIAGNOSTIC'.repeat(10000));
process.stdout.write(options.output);
process.exitCode=options.choose && argv.length===2 ? 10 : options.code;
`;

test('compiled installer runs only synthetic setup after confirmation, retries a chosen app once, and cleans up',win,()=>{
  const temp=mkdtempDisposableSync(path.join(realpathSync.native(tmpdir()),'ineln-installer-probe-'));
  try {
    const work=temp.path,staging=path.join(work,'中文 & 临时 (1)'),config=path.join(work,'合成配置');
    const chosen=path.join(work,'非默认目录 & (2)','WorkBuddy.exe');
    for(const dir of [staging,config,path.dirname(chosen)])mkdirSync(dir);
    writeFileSync(chosen,'not executable, never launched',{flag:'wx'});
    const base={SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot,USERPROFILE:work,
      LOCALAPPDATA:work,APPDATA:work,TEMP:work,TMP:work};
    const probe=compileProbe(work,base);
    const payload=zip([{name:nodeName,data:readFileSync(process.execPath),mode:0o100755},
      {name:entryName,data:Buffer.from(syntheticSetup)},{name:'setup/纸卡.txt',data:Buffer.from('纸卡 2468')}]);
    const bytes=buildWindowsInstaller(payload),exe=path.join(work,'合成样本.exe');
    writeFileSync(exe,bytes,{flag:'wx'});
    assert.ok(verifyWindowsInstaller(readFileSync(exe),payload));
    const calls=path.join(config,'calls.txt');
    const invoke=(args,env={})=>execFileSync(probe,[exe,...args],{cwd:work,windowsHide:true,encoding:'utf8',timeout:45000,
      env:{...base,TEMP:staging,TMP:staging,WORKBUDDY_CONFIG_DIR:config,PATH:work,
        NODE_OPTIONS:'--invalid-test-option',NODE_PATH:work,OPENSSL_CONF:'synthetic',SSLKEYLOGFILE:'synthetic',
        VSCODE_INSPECTOR_OPTIONS:'synthetic',...env}}).trim();
    const malformed=['ineln/../x','ineln/x:y','x/y','setup/abc.','setup/NUL.x','ineln/a\\b',
      'setup/file','setup/FILE','setup/file/name','ineln/sub/file','ineln/sub'];
    assert.equal(invoke(['paths',...malformed]),'NNNNNNYNNYN');
    assert.equal(invoke(['layout']),'fit');
    function exercise({accepted=true,choose=false,app,code=0,output='安装完成。',expected=code,count=1,picks=0,env={}}={}) {
      writeFileSync(calls,'');
      writeFileSync(path.join(config,'options.json'),JSON.stringify({code,choose,output}));
      const observed=invoke([accepted?'yes':'no'],{...env,...(app?{PROBE_CHOICE:app}:{})});
      const [exit,choices,progress,privateAcl,dirty,message]=observed.split('|');
      assert.deepEqual([Number(exit),Number(choices),Number(progress),privateAcl,dirty],
        [expected,picks,accepted?100:0,count?'True':'False','False'],observed);
      assert.deepEqual(readdirSync(staging),[]);
      const events=readFileSync(calls,'utf8').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s));
      assert.equal(events.length,count);
      for(const [i,call] of events.entries()){
        assert.equal(path.dirname(call.cwd),staging);
        assert.match(path.basename(call.cwd),/^InELN-[0-9a-f]{32}$/);
        assert.equal(call.execPath,path.join(call.cwd,nodeName));
        assert.deepEqual(call.argv,[path.join(call.cwd,entryName),...(i?['--app',app]:[])]);
        assert.deepEqual(call.execArgv,['--disable-warning=ExperimentalWarning']);
        assert.deepEqual(call.flags,[]);
        assert.equal(call.label,'纸卡 2468');
      }
      return Buffer.from(message,'base64').toString('utf8');
    }
    exercise({accepted:false,expected:2,count:0});
    assert.equal(exercise(),'安装完成。');
    assert.equal(exercise({choose:true,app:chosen,count:2,picks:1}),'安装完成。');
    exercise({choose:true,expected:2,picks:1});
    exercise({choose:true,app:exe,expected:10,picks:1});
    exercise({choose:true,app:chosen,code:10,count:2,picks:1});
    for(let code=11;code<=17;code++)assert.equal(exercise({code,output:'合成状态。'}),'合成状态。');
    assert.equal(exercise({code:56,expected:19}),'');
    assert.equal(exercise({output:'敏感内容 C:\\Synthetic\\config'}),'');
    assert.equal(exercise({output:'内容'.repeat(80000)}),'');
    const alias=path.join(work,'junction');
    symlinkSync(staging,alias,'junction');
    try { exercise({count:0,expected:19,env:{TEMP:alias,TMP:alias}}); }
    finally { unlinkSync(alias); }
    bytes[bytes.indexOf(payload)+80]^=1;
    writeFileSync(exe,bytes);
    exercise({count:0,expected:12});
  } finally {temp.remove();}
});
