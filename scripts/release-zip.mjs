import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

export const PORTABLE_FOLDER = '鹰谷实验记录助手-便携版';
export const MAC_FOLDER = 'InELN-macOS';
export const WORKBUDDY_FOLDER = 'ineln';
const macMode = name=>name===MAC_FOLDER+'/Start-InELN.command' ? 0o100755 : 0o100644;
const utf8 = 0x0800;
const deflate = 8;
const localSignature = 0x04034b50;
const centralSignature = 0x02014b50;
const endSignature = 0x06054b50;
const firstDosDate = Date.UTC(1980, 0, 1);
const lastDosDate = Date.UTC(2107, 11, 31, 23, 59, 58);

function fail(message) {
  throw new Error('发布 ZIP ' + message + '。');
}

function archiveFolder(macOS, workBuddy, distribution) {
  if (distribution) {
    if (macOS || workBuddy) fail('通用发布格式不能与旧格式混用');
    return null;
  }
  if (macOS && workBuddy) fail('不能同时使用 macOS 和 WorkBuddy 格式');
  return workBuddy ? WORKBUDDY_FOLDER : macOS ? MAC_FOLDER : PORTABLE_FOLDER;
}

function checkName(name, seen, folder) {
  if (typeof name !== 'string' || !name.isWellFormed() || (folder !== null && !name.startsWith(folder + '/'))) {
    fail('条目须位于便携版顶层文件夹内');
  }
  const segments = name.split('/');
  if (segments.some(part => !part || /[<>:"\\|?*\x00-\x1f]/.test(part) || /[ .]$/.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    fail('条目路径无效');
  }
  const windowsName = (folder === null ? name.normalize('NFC') : name).toLowerCase();
  if (folder === null) {
    // Distributions may include loose documentation beside the application.
    // A file cannot also serve as a directory, independent of entry order.
    if (seen.has(windowsName+'/')) fail('文件和目录同名');
    for (let i=windowsName.indexOf('/');i>=0;i=windowsName.indexOf('/',i+1)) {
      if (seen.has(windowsName.slice(0,i))) fail('文件和目录同名');
      seen.add(windowsName.slice(0,i+1));
    }
  }
  if (seen.has(windowsName)) fail('出现重复的文件名');
  seen.add(windowsName);
}

function dosStamp(mtime) {
  const millis = new Date(mtime ?? firstDosDate).getTime();
  if (!Number.isFinite(millis)) fail('条目时间无效');
  const date = new Date(Math.max(firstDosDate, Math.min(lastDosDate, millis)));
  return {
    date: ((date.getUTCFullYear() - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
    time: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1),
  };
}

function checkZip32(length) {
  if (length >= 0xffffffff) fail('超过标准 ZIP32 长度限制');
}

// Each entry has a complete archive name, file bytes and an optional modification time.
export function createZipBuffer(entries,{macOS=false,workBuddy=false,distribution=false}={}) {
  const folder = archiveFolder(macOS, workBuddy, distribution);
  if (!Array.isArray(entries) || entries.length >= 0xffff) fail('条目数无效');
  const seen = new Set();
  const sorted = entries.map(({name, data, mtime, mode=0o100644}) => {
    checkName(name, seen, folder);
    if (distribution && mode!==0o100644 && mode!==0o100755) fail('仅支持普通文件的发布权限');
    const filename = Buffer.from(name, 'utf8');
    if (filename.length > 0xffff || !(data instanceof Uint8Array)) fail('文件名过长或文件数据无效');
    checkZip32(data.byteLength);
    return {filename, data, mtime:distribution?undefined:mtime, mode};
  }).sort((a, b) => a.filename.compare(b.filename));

  const locals = [], directory = [];
  let localOffset = 0, directorySize = 0;
  for (const {filename, data, mtime, mode} of sorted) {
    const compressed = deflateRawSync(data, {level:9});
    checkZip32(compressed.length);
    const stamp = dosStamp(mtime);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(localSignature, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(utf8, 6);
    local.writeUInt16LE(deflate, 8);
    local.writeUInt16LE(stamp.time, 10);
    local.writeUInt16LE(stamp.date, 12);
    local.writeUInt32LE(crc32(data) >>> 0, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.byteLength, 22);
    local.writeUInt16LE(filename.length, 26);
    locals.push(local, filename, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(centralSignature, 0);
    central.writeUInt16LE(macOS || distribution ? 0x0314 : 20, 4);
    if (distribution) central.writeUInt16LE(mode,40);
    if (macOS) central.writeUInt16LE(macMode(filename.toString('utf8')),40);
    // Version needed through extra-field length are identical in both header layouts.
    local.copy(central, 6, 4, 30);
    central.writeUInt32LE(localOffset, 42);
    directory.push(central, filename);
    localOffset += local.length + filename.length + compressed.length;
    directorySize += central.length + filename.length;
    checkZip32(localOffset + directorySize);
  }

  const end = Buffer.alloc(22);
  end.writeUInt32LE(endSignature, 0);
  end.writeUInt16LE(sorted.length, 8);
  end.writeUInt16LE(sorted.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...locals, ...directory, end]);
}

// Inspect the single-disk, descriptor-free release format and check the actual inflated payloads.
export function inspectZipBuffer(buffer,{macOS=false,workBuddy=false,distribution=false,onEntry}={}) {
  const folder = archiveFolder(macOS, workBuddy, distribution);
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) fail('文件不完整');
  const end = buffer.length - 22;
  if (buffer.readUInt32LE(end) !== endSignature || buffer.readUInt32LE(end + 4) !== 0 ||
      buffer.readUInt16LE(end + 20) !== 0) fail('中央目录结束记录无效');
  const count = buffer.readUInt16LE(end + 10);
  const directoryStart = buffer.readUInt32LE(end + 16);
  if (count === 0xffff || count !== buffer.readUInt16LE(end + 8) ||
      directoryStart + buffer.readUInt32LE(end + 12) !== end) fail('中央目录边界或条目数无效');

  const entries = [], seen = new Set();
  const decoder = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true});
  let central = directoryStart, nextLocal = 0;
  for (let i = 0; i < count; i++) {
    if (central + 46 > end || buffer.readUInt32LE(central) !== centralSignature) fail('中央目录条目损坏');
    const flags = buffer.readUInt16LE(central + 8);
    const method = buffer.readUInt16LE(central + 10);
    const checksum = buffer.readUInt32LE(central + 16);
    const compressedSize = buffer.readUInt32LE(central + 20);
    const size = buffer.readUInt32LE(central + 24);
    const nameLength = buffer.readUInt16LE(central + 28);
    const localOffset = buffer.readUInt32LE(central + 42);
    if (buffer.readUInt16LE(central + 6) !== 20 || flags !== utf8 || method !== deflate ||
        buffer.readUInt32LE(central + 30) !== 0 || buffer.readUInt16LE(central + 34) !== 0) {
      fail('条目的 UTF-8 标志、压缩方式或版本字段无效');
    }
    if (central + 46 + nameLength > end) fail('中央目录文件名超出边界');
    const nameBytes = buffer.subarray(central + 46, central + 46 + nameLength);
    const name = decoder.decode(nameBytes);
    checkName(name, seen, folder);
    const mode=buffer.readUInt16LE(central+40);
    if (distribution && (buffer.readUInt16LE(central+4)!==0x0314 || buffer.readUInt16LE(central+38)!==0 ||
        (mode!==0o100644 && mode!==0o100755))) fail('发布文件权限无效');
    if (macOS && (buffer.readUInt16LE(central+4)!==0x0314 || buffer.readUInt16LE(central+40)!==macMode(name))) {
      fail('macOS 文件执行权限不正确');
    }

    const dataOffset = localOffset + 30 + nameLength;
    if (localOffset !== nextLocal || dataOffset + compressedSize > directoryStart ||
        buffer.readUInt32LE(localOffset) !== localSignature) fail('本地条目偏移无效');
    if (!buffer.subarray(localOffset + 4, localOffset + 30).equals(buffer.subarray(central + 6, central + 32)) ||
        !buffer.subarray(localOffset + 30, dataOffset).equals(nameBytes)) fail('本地文件头与中央目录不一致');

    const compressed = buffer.subarray(dataOffset, dataOffset + compressedSize);
    const {buffer:raw, engine} = inflateRawSync(compressed, {maxOutputLength:Math.max(1, size), info:true});
    if (engine.bytesWritten !== compressedSize || raw.length !== size || (crc32(raw) >>> 0) !== checksum) {
      fail('条目解压长度或 CRC-32 核验失败');
    }
    const entry={name, flags, method, crc32:checksum, compressedSize, size, localOffset, dataOffset};
    if (distribution) entry.mode=mode;
    onEntry?.(entry,raw);
    entries.push(entry);
    nextLocal = dataOffset + compressedSize;
    central += 46 + nameLength;
  }
  if (central !== end || nextLocal !== directoryStart) fail('条目长度与目录边界不符');
  return entries;
}
