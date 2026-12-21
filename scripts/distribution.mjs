import {createHash} from 'node:crypto';
import {linkSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmdirSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {createZipBuffer,inspectZipBuffer} from './release-zip.mjs';

const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const manifestFile=new URL('./node-runtimes.json',import.meta.url);
const targets=new Map([
  ['win-x64','node.exe'],['darwin-arm64','node'],['darwin-x64','node'],
]);
const plain=name=>lstatSync(name,{throwIfNoEntry:false});
function physicalDirectory(directory,create=false) {
  if(typeof directory!=='string'||!directory.trim())throw Error('请指定目录。');
  const root=path.resolve(directory);
  let parent=root;
  // Validate the existing ancestor before making a new output directory.
  while(create&&!plain(parent)&&path.dirname(parent)!==parent)parent=path.dirname(parent);
  if(!plain(parent)?.isDirectory()||path.relative(realpathSync(parent),parent))
    throw Error('请使用真实目录，不能经由链接。');
  if(parent!==root)mkdirSync(root,{recursive:true});
  if(!plain(root)?.isDirectory()||path.relative(realpathSync(root),root))
    throw Error('目标目录无效。');
  return root;
}

function pinned(root,name,digest,expectedSize) {
  const file=path.join(root,name);
  const info=plain(file);
  if(!info?.isFile()||info.nlink!==1||path.relative(realpathSync(file),file))
    throw Error('运行时文件缺失或含链接：'+name);
  if(!info.size||(expectedSize===undefined?info.size>4*1024*1024:info.size!==expectedSize))
    throw Error('运行时文件长度异常：'+name);
  const bytes=readFileSync(file);
  if(bytes.length!==info.size||sha256(bytes)!==digest)throw Error('运行时 SHA-256 不匹配：'+name);
  return bytes;
}

// Pins come exclusively from this checkout. The supplied directory contains
// bytes, never a substitute manifest or an executable to run during packaging.
export function runtimeFiles(runtimeDir,platform) {
  if(!targets.has(platform))throw Error('未知的 Node.js 目标平台。');
  const manifest=JSON.parse(readFileSync(manifestFile,'utf8'));
  const entry=manifest.platforms?.[platform];
  const name=platform+'/'+targets.get(platform);
  if(typeof manifest.version!=='string'||!/^24\.\d+\.\d+$/.test(manifest.version)||entry?.file!==name||
     !Number.isSafeInteger(entry.size)||entry.size<1||entry.size>256*1024*1024||
     ![entry.sha256,manifest.licenseSha256].every(value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)))
    throw Error('Node.js 运行时清单无效。');
  const root=physicalDirectory(runtimeDir);
  const license=pinned(root,'LICENSE',manifest.licenseSha256);
  const binary=pinned(root,name,entry.sha256,entry.size);
  return {binary,license};
}

export function newDistributionPath(file) {
  if(typeof file!=='string'||!file.trim())throw Error('请指定发布文件。');
  const destination=path.resolve(file);
  physicalDirectory(path.dirname(destination),true);
  if(plain(destination))throw Object.assign(Error('发布文件已存在，拒绝覆盖：'+path.basename(destination)),{code:'EEXIST'});
  return destination;
}

function checkArchive(bytes,source) {
  const remaining=new Map(source.map(entry=>[entry.name,entry]));
  inspectZipBuffer(bytes,{distribution:true,onEntry({name,mode},raw) {
    const item=remaining.get(name);
    if(!item||mode!==item.mode||!raw.equals(item.data))throw Error('发布包内容或权限与来源不符：'+name);
    remaining.delete(name);
  }});
  if(remaining.size)throw Error('发布包缺少文件。');
}

// Fixed timestamps, bytewise UTF-8 ordering and explicit modes make successive
// archives comparable. Only an already verified file gets its public name.
// A hard link is atomic and fails on an existing destination, even in a race.
export function writeDistribution(file,entries) {
  const destination=newDistributionPath(file);
  if(!Array.isArray(entries)||!entries.length)throw Error('发布文件列表不能为空。');
  const source=entries.map(({name,data,mode=0o100644})=>({
    name,data,mode:mode===0o755?0o100755:mode===0o644?0o100644:mode,
  }));
  const archive=createZipBuffer(source,{distribution:true});
  const temp=mkdtempSync(path.join(path.dirname(destination),'.ineln-zip-'));
  const stage=path.join(temp,'archive.zip');
  try {
    writeFileSync(stage,archive,{flag:'wx',mode:0o644});
    const disk=readFileSync(stage);
    if(!archive.equals(disk))throw Error('发布包写入后校验失败。');
    checkArchive(disk,source);
    const result={file:destination,count:source.length,size:disk.length,sha256:sha256(disk)};
    linkSync(stage,destination);
    return result;
  } finally {
    if(plain(stage))unlinkSync(stage);
    rmdirSync(temp);
  }
}
