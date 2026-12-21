import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync,mkdirSync,mkdtempDisposableSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {inflateRawSync} from 'node:zlib';
import {buildMacArchive,macFiles} from '../scripts/package-macos.mjs';
import {inspectZipBuffer,createZipBuffer,MAC_FOLDER} from '../scripts/release-zip.mjs';
import {desktopFiles} from '../scripts/runtime-files.mjs';

test('Mac package is reproducible, includes the shared model and section code, and keeps UNIX launcher permissions',()=>{
  const zip=buildMacArchive();
  assert.ok(buildMacArchive().equals(zip));
  const entries=inspectZipBuffer(zip,{macOS:true});
  assert.deepEqual(entries.map(e=>e.name).sort(),macFiles.map(f=>MAC_FOLDER+'/'+f).sort());
  assert.ok(macFiles.includes('src/ai-transport.mjs') && macFiles.includes('src/record-sections.mjs'));
  assert.ok(macFiles.includes('launcher/keychain.js'));
  assert.doesNotMatch(macFiles.join(' '),/\.exe|\.bat|\.ps1|\.cmd|api\.txt|base_url|password|\.docx|\.log|\.har\b|\.sqlite|binding\.json/i);
  for(const file of desktopFiles.filter(f=>!f.endsWith('.ps1')))assert.ok(macFiles.includes(file),file);
  for(const file of ['src/desktop.mjs','src/personal-workspace.mjs','src/desktop-provider.mjs','ui/desktop.js',
    'src/macos-imaging.js','src/macos-imaging-check.mjs','src/workbuddy-images.mjs','src/windows-ocr.mjs',
    'src/docx-record-compiler.mjs','src/har-schema-sanitizer.mjs','src/ineln-mcp-server.mjs',
    'src/ineln-headless-publisher.mjs','Start-InELN.command','docs/macOS.md'])assert.ok(macFiles.includes(file),file);
  let central=zip.readUInt32LE(zip.length-6);
  for (const e of entries) {
    const launcher=e.name.endsWith('.command');
    assert.equal(zip.readUInt16LE(central+4),0x0314);
    assert.equal(zip.readUInt16LE(central+40),launcher?0o100755:0o100644);
    if (launcher) {
      const body=inflateRawSync(zip.subarray(e.dataOffset,e.dataOffset+e.compressedSize)).toString('utf8');
      assert.match(body,/^#!\/bin\/zsh\n/);
      assert.doesNotMatch(body,/\r/);
      assert.match(body,/exec "\$runtime" .*"\$project_dir\/src\/desktop\.mjs"/);
      assert.match(body,/src\/docx-record-compiler\.mjs" "\$2" --out "\$3"/);
      assert.doesNotMatch(body,/--open|local-gui-server\.mjs|--workspace/);
      const corrupt=Buffer.from(zip);
      corrupt.writeUInt16LE(0o100644,central+40);
      assert.throws(()=>inspectZipBuffer(corrupt,{macOS:true}),/权限/);
    }
    central+=46+Buffer.byteLength(e.name);
  }
  assert.throws(()=>inspectZipBuffer(zip));
  assert.throws(()=>createZipBuffer([{name:MAC_FOLDER+'/../personal.txt',data:Buffer.of(0)}],{macOS:true}));
});

function scratch(t) {
  const temp=mkdtempDisposableSync(path.join(tmpdir(),'ineln-mac-source-'));
  t.after(()=>temp.remove());
  return temp.path;
}

function run(cwd,args) {
  const env={HOME:cwd,USERPROFILE:cwd,TEMP:cwd,TMP:cwd,TMPDIR:cwd,LOCALAPPDATA:cwd};
  if(process.env.SystemRoot)env.SystemRoot=process.env.SystemRoot;
  const result=spawnSync(process.execPath,args,{cwd,env,encoding:'utf8',windowsHide:true,timeout:30000});
  assert.equal(result.status,0,result.error?.message||result.stderr);
  return result.stdout;
}

test('a clean temporary export reproduces every ZIP byte and its extracted desktop and CLI tools resolve offline',t=>{
  const temp=scratch(t);
  const source=path.join(temp,'源码 导出');
  // Only the temporary copy of the release script can write its dist/.
  for(const file of [...macFiles,'scripts/package-macos.mjs','scripts/release-zip.mjs','scripts/runtime-files.mjs']){
    const to=path.join(source,file);
    mkdirSync(path.dirname(to),{recursive:true});
    copyFileSync(new URL('../'+file,import.meta.url),to);
  }
  writeFileSync(path.join(source,'private.txt'),'synthetic unlisted file',{flag:'wx'});
  run(source,['scripts/package-macos.mjs']);
  const zip=readFileSync(path.join(source,'dist',MAC_FOLDER+'-source.zip'));
  assert.ok(zip.equals(buildMacArchive()),'临时导出的压缩包与当前源码不一致。');
  const dir=path.join(temp,MAC_FOLDER);
  for(const entry of inspectZipBuffer(zip,{macOS:true})){
    const bytes=inflateRawSync(zip.subarray(entry.dataOffset,entry.dataOffset+entry.compressedSize));
    const file=entry.name.slice(MAC_FOLDER.length+1);
    const original=readFileSync(new URL('../'+file,import.meta.url));
    const expected=file.endsWith('.png')?original:Buffer.from(original.toString('utf8').replaceAll('\r\n','\n'));
    assert.ok(bytes.equals(expected),file);
    if(file.startsWith('ui/')&&file.endsWith('.js')){
      for(const [,ref] of bytes.toString().matchAll(/\b(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+\.js)['"]/g))
        assert.ok(macFiles.includes(path.posix.join(path.posix.dirname(file),ref)),file+' -> '+ref);
    }
    const out=path.join(temp,entry.name);
    mkdirSync(path.dirname(out),{recursive:true});
    writeFileSync(out,bytes,{flag:'wx'});
  }
  // Import entry modules without invoking main(), the default workspace or
  // a browser. Keep argv[1] distinct from every CLI's entrypoint.
  run(dir,['--disable-warning=ExperimentalWarning','--input-type=module','-e',
    'for(const name of process.argv.slice(2))await import("./"+name);','check-only',...macFiles.filter(f=>f.endsWith('.mjs'))]);
  const input='纸卡 原稿.docx',output='纸卡 预览';
  copyFileSync(new URL('../examples/synthetic-record.docx',import.meta.url),path.join(dir,input));
  run(dir,['src/docx-record-compiler.mjs',input,'--out',output]);
  assert.match(readFileSync(path.join(dir,output,'preview.html'),'utf8'),/<html\b/i);
  assert.ok(JSON.parse(readFileSync(path.join(dir,output,'bundle.json'),'utf8')).metadata);
});

test('native zsh dispatches only the desktop, self-check and legacy preview forms',{skip:process.platform!=='darwin'},t=>{
  const cwd=scratch(t),root=path.join(cwd,'源码 包'),entry=path.join(root,'Start-InELN.command');
  mkdirSync(path.join(root,'src'),{recursive:true});
  copyFileSync(new URL('../Start-InELN.command',import.meta.url),entry);
  writeFileSync(path.join(cwd,'caller-marker.txt'),'synthetic',{flag:'wx'});
  // Both targets are harmless reporters in this disposable fixture.
  for(const name of ['desktop.mjs','docx-record-compiler.mjs']){
    writeFileSync(path.join(root,'src',name),[
      'import {existsSync} from "node:fs";',
      'if(!existsSync("caller-marker.txt"))throw Error("Changed caller directory");',
      'if(process.env.NODE_OPTIONS||process.env.OPENSSL_TEST_MARKER)throw Error("Inherited runtime overrides");',
      'console.log(JSON.stringify(process.argv.slice(1)));',
    ].join('\n'),{flag:'wx'});
  }
  const launch=args=>spawnSync('/bin/zsh',['-f',entry,...args],{cwd,encoding:'utf8',timeout:10000,
    env:{HOME:cwd,PATH:path.dirname(process.execPath)+':/usr/bin:/bin',NODE_OPTIONS:'--no-warnings',OPENSSL_TEST_MARKER:'synthetic'}});
  for(const [args,expected] of [
    [[],['desktop.mjs']],
    [['--self-check'],['desktop.mjs','--self-check']],
    [['--preview','纸卡 A.docx','新 目录'],['docx-record-compiler.mjs','纸卡 A.docx','--out','新 目录']],
  ]){
    const result=launch(args);
    assert.equal(result.status,0,result.stderr);
    const [script,...rest]=JSON.parse(result.stdout);
    assert.deepEqual([path.basename(script),...rest],expected);
  }
  assert.equal(launch(['--open']).status,2);
  assert.equal(launch(['--preview','缺少输出目录.docx']).status,2);
});
