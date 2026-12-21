import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempDisposableSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {buildMacLauncher,universalLauncher} from '../scripts/build-mac-launcher.mjs';
import {crc32,inflateSync} from 'node:zlib';
import {buildMacAppEntries,buildIcns,MAC_APP_NAME,MAC_BUNDLE_ID,MAC_EXECUTABLE} from '../scripts/macos-app.mjs';
import {appVersion} from '../src/app-version.mjs';

function slice(cpu,subtype){
  const bytes=Buffer.alloc(40);
  [0xfeedfacf,cpu,subtype,2].forEach((n,i)=>bytes.writeUInt32LE(n,i*4));
  return bytes;
}
const intel=slice(0x1000007,3),arm=slice(0x100000c,0);
const launcher=universalLauncher([intel,arm]);
const entries=buildMacAppEntries({launcher});
const prefix=MAC_APP_NAME+'/Contents/';

function fields(xml) {
  const pairs=[...xml.matchAll(/<key>(\w+)<\/key><string>([^<]*)<\/string>/g)].map(m=>[m[1],m[2]]);
  assert.equal(new Set(pairs.map(([name])=>name)).size,pairs.length);
  return Object.fromEntries(pairs);
}

test('Finder app has deterministic bundle metadata and Unix modes, without a machine path or build date',()=>{
  assert.equal(MAC_APP_NAME,'鹰谷记录.app');
  assert.equal(MAC_EXECUTABLE,'InELN');
  assert.deepEqual(buildMacAppEntries({launcher}),entries);
  assert.deepEqual(entries.map(({name,mode})=>[name,mode]),[
    [prefix+'Info.plist',0o100644],
    [prefix+'MacOS/InELN',0o100755],
    [prefix+'Resources/InELN.icns',0o100644],
  ]);
  const xml=entries[0].data.toString();
  assert.match(xml,/^<\?xml version="1\.0" encoding="UTF-8"\?>\n/);
  assert.match(xml,/<key>LSUIElement<\/key><true\/>/);
  const meta=fields(xml);
  assert.equal(meta.CFBundleExecutable,MAC_EXECUTABLE);
  assert.equal(meta.CFBundleIdentifier,MAC_BUNDLE_ID);
  assert.equal(meta.CFBundleIdentifier,'local.ineln.assistant');
  assert.equal(meta.CFBundleName,'鹰谷记录');
  assert.equal(meta.CFBundlePackageType,'APPL');
  assert.equal(meta.CFBundleIconFile,'InELN.icns');
  assert.equal(meta.LSMinimumSystemVersion,'13.5.0');
  assert.equal(meta.CFBundleShortVersionString,appVersion.split('-')[0]);
  assert.equal(meta.InELNVersion,appVersion);
  assert.match(meta.CFBundleVersion,/^\d+\.\d+\.\d+$/);
  assert.doesNotMatch(xml,/[\r\0]|\/Users\/|[A-Z]:\\|xattr|spctl|sudo\b|curl\b|npm\b|brew\b/);
  assert.deepEqual(entries[1].data,launcher);
  assert.throws(()=>buildMacAppEntries({launcher:Buffer.from('#!/bin/zsh')}),/原生/);
});

test('beta and release builds keep their identity and sort numerically, invalid versions are rejected',()=>{
  const versions=['1.4.0-beta.2','1.4.0-beta.10','1.4.0','1.4.1-beta.1'];
  let previous=0;
  for(const version of versions) {
    const meta=fields(buildMacAppEntries({version,launcher})[0].data.toString());
    assert.equal(meta.InELNVersion,version);
    assert.equal(meta.CFBundleIdentifier,MAC_BUNDLE_ID);
    const build=meta.CFBundleVersion.split('.').reduce((n,c)=>n*100+Number(c),0);
    assert.ok(build>previous);
    previous=build;
  }
  for(const version of ['1.2','1.2.3</string>','1.2.3-beta.0','1.2.3\n','',null]) {
    assert.throws(()=>buildMacAppEntries({version,launcher}),/版本号/);
  }
});

test('ICNS has all ten 1x and 2x slots with valid PNG dimensions, pixels and checksums',()=>{
  const icon=entries[2].data;
  assert.deepEqual(buildIcns(),icon);
  assert.equal(icon.toString('ascii',0,4),'icns');
  assert.equal(icon.readUInt32BE(4),icon.length);
  const expected=new Map(Object.entries({icp4:16,ic11:32,icp5:32,ic12:64,ic07:128,
    ic13:256,ic08:256,ic14:512,ic09:512,ic10:1024}));
  let at=8;
  while(at<icon.length) {
    const type=icon.toString('ascii',at,at+4),size=expected.get(type);
    assert.ok(expected.delete(type),'unexpected icon type '+type);
    const end=at+icon.readUInt32BE(at+4);
    assert.ok(end>at+8&&end<=icon.length);
    const png=icon.subarray(at+8,end);
    assert.equal(png.toString('hex',0,8),'89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16),size);
    assert.equal(png.readUInt32BE(20),size);
    assert.equal(png[25],6);
    let pos=8;
    const data=[];
    while(pos<png.length) {
      const next=pos+png.readUInt32BE(pos)+12;
      assert.ok(next<=png.length);
      assert.equal(crc32(png.subarray(pos+4,next-4)),png.readUInt32BE(next-4));
      if(png.toString('ascii',pos+4,pos+8)==='IDAT')data.push(png.subarray(pos+8,next-4));
      pos=next;
    }
    assert.equal(png.toString('ascii',png.length-8,png.length-4),'IEND');
    const pixels=inflateSync(Buffer.concat(data));
    assert.equal(pixels.length,(1+4*size)*size);
    assert.equal(pixels[4],0);
    assert.equal(pixels[(size/2)*(1+size*4)+size*2+4],255);
    at=end;
  }
  assert.equal(expected.size,0);
});

test('universal entry uses aligned unmodified x86_64 and arm64 Mach-O slices in that order',()=>{
  assert.equal(launcher.readUInt32BE(0),0xcafebabe);
  assert.equal(launcher.readUInt32BE(4),2);
  for(const [i,data] of [intel,arm].entries()){
    const start=8+i*20;
    const offset=launcher.readUInt32BE(start+8);
    assert.equal(launcher.readUInt32BE(start),data.readUInt32LE(4));
    assert.equal(launcher.readUInt32BE(start+4),data.readUInt32LE(8));
    assert.equal(offset,(i+1)*16384);
    assert.equal(launcher.readUInt32BE(start+12),data.length);
    assert.equal(launcher.readUInt32BE(start+16),14);
    assert.deepEqual(launcher.subarray(offset,offset+data.length),data);
  }
  for(const pair of [[arm,intel],[intel,intel],[arm],[intel,Buffer.alloc(32)]]){
    assert.throws(()=>universalLauncher(pair),/启动器/);
  }
});

test('native launcher build and simulated Finder paths use the same C entry',
  {skip:!process.env.INELN_ZIG,timeout:240000},t=>{
    const app=buildMacLauncher();
    assert.deepEqual(buildMacLauncher(),app);
    assert.equal(app.readUInt32BE(4),2);
    assert.ok(app.includes('/Resources/runtime/arm64/node'));
    assert.ok(app.includes('/Resources/runtime/x64/node'));
    assert.ok(app.includes('/src/desktop.mjs'));
    assert.ok(!app.includes('Launcher.c'));
    const scratch=mkdtempDisposableSync(path.join(tmpdir(),'ineln-finder-'));
    t.after(()=>scratch.remove());
    const executable=path.join(scratch.path,process.platform==='win32'?'harness.exe':'harness');
    const file=fileURLToPath(new URL('fixtures/launcher-mac-harness.c',import.meta.url));
    const options={cwd:scratch.path,timeout:120000,encoding:'utf8',windowsHide:true};
    const build=spawnSync(process.env.INELN_ZIG,['cc','-std=c11','-O2','-Wall','-Wextra','-Werror',file,'-o',executable],options);
    assert.equal(build.status,0,build.stderr);
    const result=spawnSync(executable,[],options);
    assert.equal(result.status,0,result.stderr);
    assert.match(result.stdout,/checks passed/);
  });
