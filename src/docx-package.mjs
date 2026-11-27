import { inflateRawSync } from 'node:zlib';

const maxPartBytes = 64 * 1024 * 1024;
const maxExpandedBytes = 256 * 1024 * 1024;
const checksumTable = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value >>> 0;
});

function checksum(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) value = (value >>> 8) ^ checksumTable[(value ^ byte) & 0xff];
  return (value ^ 0xffffffff) >>> 0;
}

function badPackage() {
  throw new Error('DOCX ZIP package is invalid or unsupported.');
}

// Index the central directory. Decompress only parts used by the main document.
export function openPackage(bytes) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) throw new TypeError('Expected DOCX bytes.');
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (data.length > maxExpandedBytes) badPackage();
  let end = data.length - 22;
  const lowerBound = Math.max(0, end - 65535);
  while (end >= lowerBound) {
    if (data.readUInt32LE(end) === 0x06054b50 && end + 22 + data.readUInt16LE(end + 20) === data.length) break;
    end--;
  }
  if (end < lowerBound || data.readUInt32LE(end + 4) !== 0) badPackage();
  const count = data.readUInt16LE(end + 10);
  if (data.readUInt16LE(end + 8) !== count || count > 20000) badPackage();
  let pos = data.readUInt32LE(end + 16);
  const directory = pos;
  if (pos + data.readUInt32LE(end + 12) !== end) badPackage();
  const entries = new Map();
  for (let n = 0; n < count; n++) {
    if (pos + 46 > end || data.readUInt32LE(pos) !== 0x02014b50) badPackage();
    const nameLength = data.readUInt16LE(pos + 28);
    const next = pos + 46 + nameLength + data.readUInt16LE(pos + 30) + data.readUInt16LE(pos + 32);
    if (next > end) badPackage();
    const name = data.toString('utf8', pos + 46, pos + 46 + nameLength);
    if (entries.has(name)) badPackage();
    entries.set(name, {
      method: data.readUInt16LE(pos + 10), flags: data.readUInt16LE(pos + 8), crc: data.readUInt32LE(pos + 16),
      compressed: data.readUInt32LE(pos + 20), size: data.readUInt32LE(pos + 24), offset: data.readUInt32LE(pos + 42),
    });
    pos = next;
  }
  if (pos !== end) badPackage();
  let expanded = 0;
  return function readPart(name) {
    const entry = entries.get(name);
    if (!entry) return null;
    const { offset, size, flags, method, compressed, crc } = entry;
    if (offset + 30 > directory || data.readUInt32LE(offset) !== 0x04034b50 ||
        data.readUInt16LE(offset + 8) !== method || data.readUInt16LE(offset + 6) !== flags ||
        (flags & 1) || size > maxPartBytes || expanded + size > maxExpandedBytes) badPackage();
    const nameEnd = offset + 30 + data.readUInt16LE(offset + 26);
    const start = nameEnd + data.readUInt16LE(offset + 28);
    if (start + compressed > directory || data.toString('utf8', offset + 30, nameEnd) !== name) badPackage();
    const content = data.subarray(start, start + compressed);
    let decoded;
    if (method === 0) decoded = content;
    else if (method === 8) decoded = inflateRawSync(content, { maxOutputLength: Math.max(1, size) });
    else badPackage();
    if (decoded.length !== size || checksum(decoded) !== crc) badPackage();
    expanded += size;
    return decoded;
  };
}

function badXml() {
  throw new Error('Invalid or unsupported XML in DOCX.');
}

function decode(text) {
  return text.replace(/&([^;&\s]{1,20});/g, (_, entity) => {
    const names = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    if (Object.hasOwn(names, entity)) return names[entity];
    if (!/^#(?:[0-9]+|x[0-9a-f]+)$/i.test(entity)) badXml();
    const code = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) badXml();
    return String.fromCodePoint(code);
  });
}

const local = name => name.slice(name.lastIndexOf(':') + 1);

// This parser accepts package XML only. It has no DTD, entity resolver or network hooks.
export function parseXml(bytes) {
  if (!bytes) return null;
  if (bytes.length > 24 * 1024 * 1024) badXml();
  let encoding = 'utf-8';
  if (bytes[0] === 255 && bytes[1] === 254) encoding = 'utf-16le';
  if (bytes[0] === 254 && bytes[1] === 255) encoding = 'utf-16be';
  const xml = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  const root = { name: '', children: [] };
  const stack = [root];
  const tokens = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<(?:[^<>"']|"[^"]*"|'[^']*')+>|[^<]+/gy;
  const attribute = /\s+([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gy;
  let pos = 0;
  let count = 0;
  while (pos < xml.length) {
    const match = tokens.exec(xml);
    if (!match || ++count > 1000000) badXml();
    pos = tokens.lastIndex;
    const token = match[0];
    const parent = stack.at(-1);
    if (token.startsWith('<!--') || token.startsWith('<?')) continue;
    if (!token.startsWith('<') || token.startsWith('<![CDATA[')) {
      const content = token.startsWith('<') ? token.slice(9, -3) : decode(token);
      if (stack.length === 1 && content.trim()) badXml();
      parent.children.push(content);
      continue;
    }
    if (token.startsWith('<!')) badXml();
    if (token.startsWith('</')) {
      if (stack.length < 2 || stack.pop().tag !== token.slice(2, -1).trim()) badXml();
      continue;
    }
    const start = /^<([^\s/>]+)/.exec(token);
    if (!start || stack.length > 180) badXml();
    const node = { tag: start[1], name: local(start[1]), attrs: Object.create(null), children: [] };
    let cursor = start[0].length;
    attribute.lastIndex = cursor;
    for (let attr; (attr = attribute.exec(token));) {
      node.attrs[attr[1]] = decode(attr[2] ?? attr[3]);
      cursor = attribute.lastIndex;
    }
    if (!/^\s*\/?>$/.test(token.slice(cursor))) badXml();
    parent.children.push(node);
    if (!token.endsWith('/>')) stack.push(node);
  }
  const elements = root.children.filter(item => typeof item !== 'string');
  if (stack.length !== 1 || elements.length !== 1) badXml();
  return elements[0];
}

export function attr(node, key) {
  if (!node) return '';
  return node.attrs[key] ?? Object.entries(node.attrs).find(([name]) => local(name) === key)?.[1] ?? '';
}

export function children(node, name) {
  return (node?.children ?? []).filter(item => typeof item !== 'string' && (!name || item.name === name));
}

export function* descend(node, name) {
  for (const item of children(node)) {
    if (item.name === name) yield item;
    yield* descend(item, name);
  }
}
