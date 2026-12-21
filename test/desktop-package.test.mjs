import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync,existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,
  realpathSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {inflateRawSync} from 'node:zlib';
import {writeDistribution} from '../scripts/distribution.mjs';
import {inspectZipBuffer} from '../scripts/release-zip.mjs';
import {desktopFiles} from '../scripts/runtime-files.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
function scratch(t) {
  const parent=realpathSync(tmpdir());
  const dir=mkdtempSync(path.join(parent,'ineln-desktop-test-'));
  t.after(()=>{
    assert.equal(realpathSync(dir),dir);
    assert.equal(path.dirname(dir),parent);
    rmSync(dir,{recursive:true,maxRetries:3});
  });
  return dir;
}

// Independent central-directory walk. In particular, check the external
// attributes Finder actually receives, not the source entries' mode fields.
function payload(file) {
  const zip=readFileSync(file);
  const end=zip.length-22,files=new Map();
  assert.equal(zip.readUInt32LE(end),0x06054b50);
  let c=zip.readUInt32LE(end+16);
  while(c<end) {
    assert.equal(zip.readUInt32LE(c),0x02014b50);
    assert.equal(zip.readUInt16LE(c+4),0x0314);
    assert.equal(zip.readUInt16LE(c+8),0x0800);
    assert.equal(zip.readUInt16LE(c+10),8);
    assert.equal(zip.readUInt16LE(c+12),0);
    assert.equal(zip.readUInt16LE(c+14),33);
    const length=zip.readUInt16LE(c+28);
    const name=zip.toString('utf8',c+46,c+46+length);
    const mode=zip.readUInt16LE(c+40);
    const start=zip.readUInt32LE(c+42)+30+length;
    const data=inflateRawSync(zip.subarray(start,start+zip.readUInt32LE(c+20)));
    assert.equal(data.length,zip.readUInt32LE(c+24));
    files.set(name,{mode,data});
    c+=46+length;
  }
  assert.equal(c,end);
  assert.equal(files.size,zip.readUInt16LE(end+10));
  return files;
}

test('distribution ZIP is deterministic, compressed and exclusive on Unicode paths',t=>{
  const dir=path.join(scratch(t),'中文 发布 (1)');
  const a=path.join(dir,'A.zip'),b=path.join(dir,'B.zip');
  const entries=[
    {name:'README.txt',data:Buffer.alloc(5000,97),mtime:new Date()},
    {name:'鹰谷记录.app/Contents/MacOS/InELN',mode:0o755,data:Buffer.from('#!/bin/zsh -f\n')},
    {name:'空文件',mode:0o644,data:Buffer.alloc(0)},
  ];
  const result=writeDistribution(a,entries);
  assert.equal(result.count,entries.length);
  assert.ok(result.size<1000);
  assert.equal(result.sha256,sha(readFileSync(a)));
  assert.equal(writeDistribution(b,entries.toReversed().map(e=>({...e,mtime:0}))).sha256,result.sha256);
  const files=payload(a);
  for(const {name,data,mode} of entries) {
    assert.equal(files.get(name).mode,mode===0o755?0o100755:0o100644);
    assert.deepEqual(files.get(name).data,data);
  }
  assert.throws(()=>writeDistribution(a,[{name:'replace',data:Buffer.of(1)}]),{code:'EEXIST'});
  assert.deepEqual(readFileSync(a),readFileSync(b));
  assert.deepEqual(readdirSync(dir).sort(),['A.zip','B.zip']);
  const damaged=readFileSync(a);
  const central=damaged.readUInt32LE(damaged.length-6);
  damaged.writeUInt16LE(0o120755,central+40);
  assert.throws(()=>inspectZipBuffer(damaged,{distribution:true}),/权限/);
});

test('distribution rejects traversal, ambiguous extraction paths, links and non-file modes',t=>{
  const dir=scratch(t),out=path.join(dir,'reject.zip');
  for(const names of [['../private'],['a/../b'],['/abs'],['A:stream'],['a\\b'],['a/CON.txt'],['a','.'],
    ['文稿','文稿/abc'],['a/b','A'],['test','TEST'],['cafe\u0301','café']]) {
    assert.throws(()=>writeDistribution(out,names.map(name=>({name,data:Buffer.of(0)}))),/发布 ZIP/);
    assert.ok(!existsSync(out));
  }
  for(const mode of [0o120755,0o100777,0o40755]) {
    assert.throws(()=>writeDistribution(out,[{name:'bad',mode,data:Buffer.of(1)}]),/权限/);
  }
  const real=path.join(dir,'real'),link=path.join(dir,'link');
  mkdirSync(real);
  symlinkSync(real,link,process.platform==='win32'?'junction':'dir');
  assert.throws(()=>writeDistribution(path.join(link,'sub','bad.zip'),[{name:'x',data:Buffer.of(1)}]),/链接/);
  assert.deepEqual(readdirSync(real),[]);
});

// The package builder always reads its adjacent pins. Exercise the real
// interface in an isolated copy with toy bytes; never replace the real pins.
function fixture(t) {
  const root=scratch(t);
  const put=(name,data)=>{
    const file=path.join(root,name);
    mkdirSync(path.dirname(file),{recursive:true});
    writeFileSync(file,data);
    return file;
  };
  const copy=name=>{
    const file=path.join(root,name);
    mkdirSync(path.dirname(file),{recursive:true});
    copyFileSync(new URL('../'+name,import.meta.url),file);
  };
  copy('scripts/distribution.mjs');
  copy('scripts/release-zip.mjs');
  const runtimeDir=path.join(root,'模拟环境');
  const license=Buffer.from('synthetic Node license\n');
  const manifest={version:'24.24.0',licenseSha256:sha(license),platforms:{}};
  put('模拟环境/LICENSE',license);
  for(const platform of ['win-x64','darwin-arm64','darwin-x64']) {
    const data=Buffer.from('simulated binary '+platform);
    const file=platform+(platform==='win-x64'?'/node.exe':'/node');
    manifest.platforms[platform]={file,size:data.length,sha256:sha(data)};
    put('模拟环境/'+file,data);
  }
  const pins=()=>put('scripts/node-runtimes.json',JSON.stringify(manifest));
  pins();
  return {root,runtimeDir,license,manifest,put,copy,pins};
}

test('runtimeFiles checks each binary and LICENSE against project pins before packaging',async t=>{
  const {root,runtimeDir,license,manifest,put,pins}=fixture(t);
  const {runtimeFiles}=await import(pathToFileURL(path.join(root,'scripts/distribution.mjs')));
  for(const [platform,item] of Object.entries(manifest.platforms)) {
    const got=runtimeFiles(runtimeDir,platform);
    assert.equal(sha(got.binary),item.sha256);
    assert.deepEqual(got.license,license);
  }
  const check=()=>runtimeFiles(runtimeDir,'win-x64');
  assert.throws(()=>runtimeFiles(runtimeDir,'../win-x64'),/平台/);
  put('模拟环境/LICENSE','fake');
  assert.throws(check,/SHA-256/);
  put('模拟环境/LICENSE',license);
  const item=manifest.platforms['win-x64'],file=path.join(runtimeDir,item.file);
  const original=readFileSync(file);
  writeFileSync(file,'short');
  assert.throws(check,/长度/);
  writeFileSync(file,Buffer.alloc(item.size));
  put('模拟环境/node-runtimes.json','{}');
  assert.throws(check,/SHA-256/);
  writeFileSync(file,original);
  const extra=path.join(root,'extra.bin');
  linkSync(file,extra);
  assert.throws(check,/链接/);
  unlinkSync(extra);
  item.file='../extra.bin';pins();
  assert.throws(check,/清单/);
});

test('desktop CLI ships a flat Finder app and one Windows folder with only the matching platform helpers',t=>{
  const {root,runtimeDir,manifest,put,copy}=fixture(t);
  for(const file of ['scripts/package-desktop.mjs','scripts/runtime-files.mjs','scripts/macos-app.mjs',
    'launcher/windows/icon.mjs'])copy(file);
  put('scripts/build-mac-launcher.mjs',[
    "export function buildMacLauncher(){const data=Buffer.alloc(48);",
    "data.writeUInt32BE(0xcafebabe); data.writeUInt32BE(2,4); return data;}",
  ].join('\n'));
  for(const file of desktopFiles)put(file,'synthetic '+file+'\r\n');
  copy('src/app-version.mjs');
  put('docs/桌面版使用说明.txt','桌面操作\r\n');
  put('private-data.txt','not for distribution');
  put('src/local-settings.json','{}');
  put('scripts/build-windows-launcher.mjs',[
    "import {writeFileSync} from 'node:fs';import path from 'node:path';",
    "export function buildWindowsLauncher(dir){const file=path.join(dir,'鹰谷记录.exe');",
    "writeFileSync(file,'MZ synthetic');return file;}",
  ].join('\n'));
  const out=path.join(root,'输出 有空格');
  const build=()=>spawnSync(process.execPath,['scripts/package-desktop.mjs','--runtimes',runtimeDir,'--out',out],
    {cwd:root,windowsHide:true,encoding:'utf8',timeout:30000});
  const winFile=path.join(out,'鹰谷记录-Windows-x64.zip'),macFile=path.join(out,'鹰谷记录-macOS.zip');
  const macRuntime=path.join(runtimeDir,'darwin-x64/node');
  const original=readFileSync(macRuntime);
  writeFileSync(macRuntime,'bad');
  assert.notEqual(build().status,0);
  assert.ok(!existsSync(winFile)&&!existsSync(macFile));
  writeFileSync(macRuntime,original);
  const result=build();
  assert.equal(result.status,0,result.stderr);
  assert.equal(readdirSync(out).length,2);
  const windows=payload(winFile),mac=payload(macFile);
  const wr='鹰谷记录/resources/',mr='鹰谷记录.app/Contents/Resources/';
  assert.ok([...windows.keys()].every(n=>n.startsWith('鹰谷记录/')));
  assert.ok([...mac.keys()].every(n=>n.startsWith('鹰谷记录.app/')||n==='桌面版使用说明.txt'));
  assert.equal(windows.get('鹰谷记录/桌面版使用说明.txt').data.toString(),'桌面操作\n');
  assert.ok(mac.has('桌面版使用说明.txt'));
  assert.equal(windows.get('鹰谷记录/鹰谷记录.exe').mode,0o100755);
  assert.equal(mac.get('鹰谷记录.app/Contents/MacOS/InELN').mode,0o100755);
  assert.ok(mac.has(mr+'InELN.icns'));
  for(const [archive,prefix] of [[windows,wr],[mac,mr]]) {
    assert.equal(sha(archive.get(prefix+'runtime/LICENSE').data),manifest.licenseSha256);
    assert.ok(archive.has(prefix+'app/src/desktop.mjs'));
    assert.doesNotMatch([...archive.keys()].join('\n'),/local-settings|private-data|\.command|\.bat/);
    for(const file of desktopFiles) {
      const valid=archive===windows?!/macos-imaging|launcher\/keychain\.js|workbuddy-images\.mjs/.test(file):!file.endsWith('.ps1');
      assert.equal(archive.has(prefix+'app/'+file),valid,file);
    }
  }
  for(const [archive,file,platform] of [[windows,wr+'runtime/node.exe','win-x64'],
    [mac,mr+'runtime/arm64/node','darwin-arm64'],[mac,mr+'runtime/x64/node','darwin-x64']]) {
    assert.equal(archive.get(file).mode,0o100755);
    assert.equal(sha(archive.get(file).data),manifest.platforms[platform].sha256);
  }
  const before=sha(readFileSync(macFile));
  unlinkSync(winFile);
  assert.notEqual(build().status,0);
  assert.ok(!existsSync(winFile));
  assert.equal(sha(readFileSync(macFile)),before);
});
