// Rebuild every executable and public payload from verified inputs before any
// optional local smoke test. Nothing inside the selected folder is executed
// when the bytes don't match the current checkout.
import assert from 'node:assert/strict';
import {lstatSync,readFileSync,readdirSync,realpathSync} from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {digest} from '../integrations/workbuddy/installer/files.mjs';
import {buildWindowsInstaller,verifyWindowsInstaller} from './build-windows-installer.mjs';
import {macInstallerEntries,macFile,payloadEntries,winFile} from './package-workbuddy-installer.mjs';
import {createZipBuffer,inspectZipBuffer} from './release-zip.mjs';

function checked(file,max){
  const s=lstatSync(file);
  assert.ok(s.isFile()&&s.nlink===1&&s.size>0&&s.size<=max&&!path.relative(file,realpathSync.native(file)));
  return readFileSync(file);
}
export function verifyInstallers({from,dir}){
  if(!from?.trim()||!dir?.trim())throw Error('用法 node scripts/verify-workbuddy-installer.mjs --from DIR --dir DIR [--host]');
  const folder=path.resolve(dir);
  assert.deepEqual(readdirSync(folder).sort(),[winFile,macFile,'SHA256SUMS.txt'].sort());
  const payload=createZipBuffer(payloadEntries(from),{distribution:true});
  const windows=checked(path.join(folder,winFile),128*1024*1024);
  verifyWindowsInstaller(windows,payload);
  assert.ok(buildWindowsInstaller(payload).equals(windows),'Windows 安装器与重新编译的程序不同。');
  const mac=checked(path.join(folder,macFile),192*1024*1024);
  const entries=macInstallerEntries(from);
  assert.ok(createZipBuffer(entries,{distribution:true}).equals(mac),'Mac 安装器与重新编译的程序不同。');
  const expected=new Map(entries.map(item=>[item.name,item]));
  inspectZipBuffer(mac,{distribution:true,onEntry({name,mode},raw){
    const item=expected.get(name);
    assert.ok(item?.data.equals(raw)&&item.mode===mode);
    expected.delete(name);
  }});
  assert.equal(expected.size,0);
  const sums=digest(windows)+'  '+winFile+'\n'+digest(mac)+'  '+macFile+'\n';
  assert.equal(checked(path.join(folder,'SHA256SUMS.txt'),2048).toString('utf8'),sums);
  console.log('安装器与可复现构建一致。已核对 Windows 可执行文件、Mac 双架构、权限、公开文件清单与 SHA-256。');
  return payload;
}

if(import.meta.main){
  const {values}=parseArgs({options:{from:{type:'string'},dir:{type:'string'},host:{type:'boolean'}}});
  const payload=verifyInstallers(values);
  if(values.host){
    const {probe}=await import('./probe-workbuddy-installation.mjs');
    await probe(payload);
  }
}
