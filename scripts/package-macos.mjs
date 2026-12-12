import {createHash} from 'node:crypto';
import {lstatSync,mkdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {inflateRawSync} from 'node:zlib';
import {PORTABLE_SOURCES} from './build-portable-dist.mjs';
import {createZipBuffer,inspectZipBuffer,MAC_FOLDER} from './release-zip.mjs';

const root=realpathSync(fileURLToPath(new URL('..',import.meta.url)));
// The Mac package uses the installed Node 24 runtime and the user's Keychain.
// Keep an explicit file list and never walk a working directory into the ZIP.
export const macFiles=Object.freeze([
  'Start-InELN.command','launcher/keychain.js','docs/macOS.md','src/har-schema-sanitizer.mjs',
  ...PORTABLE_SOURCES.filter(f=>!f.startsWith('docs/')),
]);

export function buildMacArchive() {
  const entries=macFiles.map(file=>{
    const filename=path.join(root,file);
    if (!lstatSync(filename).isFile() || realpathSync(filename)!==filename) throw Error('打包源文件必须是项目内的普通文件。');
    const data=Buffer.from(readFileSync(filename,'utf8').replaceAll('\r\n','\n'));
    if (file.endsWith('.command') && !data.toString().startsWith('#!/bin/zsh\n')) throw Error('启动脚本格式无效。');
    return {name:MAC_FOLDER+'/'+file,data};
  });
  const archive=createZipBuffer(entries,{macOS:true});
  const contents=new Map(entries.map(e=>[e.name,e.data]));
  for(const entry of inspectZipBuffer(archive,{macOS:true})) {
    const {dataOffset,compressedSize,name}=entry;
    const actual=inflateRawSync(archive.subarray(dataOffset,dataOffset+compressedSize));
    if (!contents.get(name)?.equals(actual)) throw Error('压缩包内容和来源不一致。');
    contents.delete(name);
  }
  if (contents.size) throw Error('压缩包缺少源文件。');
  return archive;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url) {
  const bytes=buildMacArchive();
  const dir=path.join(root,'downloads');
  mkdirSync(dir,{recursive:true});
  const filename=path.join(dir,MAC_FOLDER+'.zip');
  const prior=lstatSync(filename,{throwIfNoEntry:false});
  if (realpathSync(dir)!==dir || (prior && (!prior.isFile() || prior.nlink!==1))) throw Error('输出位置异常。');
  writeFileSync(filename,bytes);
  if(!bytes.equals(readFileSync(filename))) throw Error('写入后的校验失败。');
  console.log('已核对 '+macFiles.length+' 个文件和启动权限。');
  console.log(createHash('sha256').update(bytes).digest('hex')+'  '+path.basename(filename));
}
