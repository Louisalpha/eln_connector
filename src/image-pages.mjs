import {crc32} from 'node:zlib';
import {AiError} from './ai-transport.mjs';

// Photos are re-rendered in the browser. Accept only bounded, single-frame
// PNG/JPEG pixels from that canvas, never a path or a caller-supplied URL.
export const maxPages = 6;
export const imageBodyLimit = 24 * 1024 * 1024;
const invalid = () => { throw new AiError('图片无效或太大。请换用清晰的 PNG、JPG 或截图，每次最多 6 张。'); };
function checkSize(width,height) {
  if (!width || !height || width>4096 || height>4096 || width*height>9_000_000) invalid();
}
function cleanPng(bytes) {
  if (bytes.length<45 || bytes.readBigUInt64BE(0)!==0x89504e470d0a1a0an) invalid();
  const parts=[bytes.subarray(0,8)];
  let data=false;
  for (let start=8,n=0;start+12<=bytes.length && n<4000;n++) {
    const length=bytes.readUInt32BE(start);
    const end=start+12+length;
    if (end>bytes.length) invalid();
    const type=bytes.toString('latin1',start+4,start+8);
    if (crc32(bytes.subarray(start+4,end-4))!==bytes.readUInt32BE(end-4)) invalid();
    if (n===0) {
      if (type!=='IHDR' || length!==13) invalid();
      checkSize(bytes.readUInt32BE(start+8),bytes.readUInt32BE(start+12));
    } else if (type==='IHDR' || type==='acTL') invalid();
    if (type==='IDAT' && length) data=true;
    if (['IHDR','PLTE','tRNS','IDAT','IEND'].includes(type)) parts.push(bytes.subarray(start,end));
    if (type==='IEND') {
      if (length || !data || end!==bytes.length) invalid();
      return Buffer.concat(parts);
    }
    start=end;
  }
  invalid();
}
function cleanJpeg(bytes) {
  if (bytes.length<20 || bytes.readUInt16BE()!==0xffd8 || bytes.readUInt16BE(bytes.length-2)!==0xffd9) invalid();
  const parts=[bytes.subarray(0,2)];
  let dimensions=false;
  for (let start=2,n=0;start+4<=bytes.length && n<1000;n++) {
    if (bytes[start]!==255) invalid();
    const marker=bytes[start+1], size=bytes.readUInt16BE(start+2), end=start+2+size;
    if (size<2 || end>bytes.length) invalid();
    // Canvas JPEG encoders use a single baseline scan.
    if (marker===0xc0) {
      if (dimensions || size<8) invalid();
      checkSize(bytes.readUInt16BE(start+7),bytes.readUInt16BE(start+5));
      dimensions=true;
    } else if (marker===0xda) {
      if (!dimensions || end>=bytes.length-2) invalid();
      for (let i=end;i<bytes.length-2;i++) {
        if (bytes[i]!==255) continue;
        const m=bytes[++i];
        if (m!==0 && !(m>=0xd0 && m<=0xd7)) invalid();
      }
      return Buffer.concat([...parts,bytes.subarray(start)]);
    } else if (![0xc4,0xdb,0xdd].includes(marker) && !(marker>=0xe0 && marker<=0xef) && marker!==0xfe) invalid();
    if (marker<0xe0) parts.push(bytes.subarray(start,end));
    start=end;
  }
  invalid();
}
export function cleanPages(pages) {
  if (!Array.isArray(pages) || !pages.length || pages.length>maxPages) invalid();
  let total=0;
  return pages.map(value=>{
    if (typeof value!=='string' || value.length>7*1024*1024 || (total+=value.length)>imageBodyLimit-32768) invalid();
    const prefix=/^data:image\/(png|jpeg);base64,/.exec(value);
    if (!prefix) invalid();
    const data=value.slice(prefix[0].length), bytes=Buffer.from(data,'base64');
    if (bytes.toString('base64')!==data) invalid();
    const clean=prefix[1]==='png'?cleanPng(bytes):cleanJpeg(bytes);
    return prefix[0]+clean.toString('base64');
  });
}
