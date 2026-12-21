import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { inflateSync, deflateSync, crc32 } from 'node:zlib';
import { inventoryNames, isInventoryTable, materialColumnIndices, renderTable } from './table-renderer.mjs';

const maxBytes = 128 * 1024 * 1024;
const maxObjects = 250000;
function invalid(message) { throw new Error('PDF 解析失败：' + message); }
function limit(number, max = maxBytes) {
  if (!Number.isSafeInteger(number) || number < 0 || number > max) invalid('文件结构超出支持范围。');
  return number;
}
const ws = /[\x00\t\n\f\r ]/;
const atom = /[^\x00\t\n\f\r ()<>\[\]{}/%]+/y;
const numberPattern = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const refTail = /^[\x00\t\n\f\r ]+(\d+)[\x00\t\n\f\r ]+R\b/;

// Strings are bytes until a text font or the PDF document encoding is known.
class Reader {
  constructor(text, pos = 0) { this.text = text; this.pos = pos; }
  skip() {
    while (this.pos < this.text.length) {
      const c = this.text[this.pos];
      if (ws.test(c)) this.pos++;
      else if (c === '%') {
        while (this.pos < this.text.length && !/[\r\n]/.test(this.text[this.pos])) this.pos++;
      } else break;
    }
  }
  value(depth = 0) {
    this.skip();
    const s = this.text;
    if (depth > 100) invalid('嵌套层级过深。');
    if (this.pos >= s.length) return undefined;
    const c = s[this.pos++];
    if (c === '[') {
      const list = [];
      for (;;) {
        this.skip();
        if (s[this.pos] === ']') { this.pos++; return list; }
        if (this.pos >= s.length || list.length >= maxObjects) invalid('无效数组。');
        list.push(this.value(depth + 1));
      }
    }
    if (c === '<' && s[this.pos] === '<') {
      this.pos++;
      const dict = Object.create(null);
      for (;;) {
        this.skip();
        if (s.startsWith('>>', this.pos)) { this.pos += 2; return dict; }
        if (s[this.pos] !== '/') invalid('无效对象字典。');
        const key = this.value(depth + 1).slice(1);
        dict[key] = this.value(depth + 1);
      }
    }
    if (c === '<') {
      const end = s.indexOf('>', this.pos);
      if (end < 0) invalid('十六进制字符串未闭合。');
      const hex = s.slice(this.pos, end).replace(/\s/g,'');
      if (/[^a-f\d]/i.test(hex)) invalid('无效十六进制字符串。');
      this.pos = end + 1;
      return Buffer.from(hex + (hex.length % 2 ? '0' : ''), 'hex');
    }
    if (c === '(') {
      let level = 1;
      const bytes = [];
      while (this.pos < s.length) {
        let ch = s[this.pos++];
        if (ch === '\\') {
          ch = s[this.pos++];
          if (ch === '\n') continue;
          if (ch === '\r') { if (s[this.pos] === '\n') this.pos++; continue; }
          if (/[0-7]/.test(ch)) {
            let oct = ch;
            while (oct.length < 3 && this.pos < s.length && /[0-7]/.test(s[this.pos])) oct += s[this.pos++];
            bytes.push(parseInt(oct, 8) & 255); continue;
          }
          ch = ({n:'\n', r:'\r', t:'\t', b:'\b', f:'\f'})[ch] ?? ch;
        } else if (ch === '(') level++;
        else if (ch === ')' && --level === 0) return Buffer.from(bytes);
        else if (ch === '\r') { if (s[this.pos] === '\n') this.pos++; ch = '\n'; }
        if (ch === undefined) break;
        bytes.push(ch.charCodeAt(0));
      }
      invalid('文字字符串未闭合。');
    }
    if (c !== '/') this.pos--;
    atom.lastIndex = this.pos;
    const match = atom.exec(s);
    if (!match) {
      if (c === '/') return '/';
      invalid('无法识别的标记。');
    }
    this.pos = atom.lastIndex;
    const word = match[0];
    if (c === '/') return '/' + word.replace(/#([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex,16)));
    if (numberPattern.test(word)) {
      const tail = /^\d+$/.test(word) && refTail.exec(s.slice(this.pos, this.pos + 40));
      if (tail) { this.pos += tail[0].length; return {ref:Number(word), gen:Number(tail[1])}; }
      return Number(word);
    }
    if (word === 'null') return null;
    return word;
  }
}

function undoPredictor(bytes, parms = {}) {
  if (!parms || !(parms.Predictor > 1)) return bytes;
  const {Predictor, Columns = 1, Colors = 1, BitsPerComponent = 8} = parms;
  const stride = limit(Math.ceil(Columns * Colors * BitsPerComponent / 8));
  const pixel = Math.max(1, Math.ceil(Colors * BitsPerComponent / 8));
  if (Predictor < 10 || Predictor > 15 || !stride || bytes.length % (stride + 1)) invalid('不支持此预测器或行宽。');
  const out = Buffer.alloc(bytes.length / (stride + 1) * stride);
  for (let p = 0, i = 0; p < bytes.length;) {
    const mode = bytes[p++];
    if (mode > 4) invalid('PNG 预测器无效。');
    for (let x = 0; x < stride; x++, i++) {
      const left = x >= pixel ? out[i-pixel] : 0;
      const up = i >= stride ? out[i-stride] : 0;
      const corner = x >= pixel && i >= stride ? out[i-stride-pixel] : 0;
      const guess = left + up - corner;
      const dl = Math.abs(guess-left), du = Math.abs(guess-up), dc = Math.abs(guess-corner);
      const paeth = dl <= du && dl <= dc ? left : du <= dc ? up : corner;
      out[i] = bytes[p++] + [0,left,up,(left+up)>>1,paeth][mode];
    }
  }
  return out;
}
function ascii85(bytes) {
  const text = bytes.toString('latin1').replace(/\s/g,'').replace(/^<~/,'').replace(/~>$/,'');
  const output = [], digits = [];
  function group(n) {
    let value = 0;
    for (const digit of digits) value = value * 85 + digit;
    if (value > 0xffffffff) invalid('ASCII85 组无效。');
    for (let i = 0; i < n; i++) output.push((value >>> (24-8*i)) & 255);
    digits.length = 0;
  }
  for (const c of text) {
    if (c === 'z' && !digits.length) { output.push(0,0,0,0); continue; }
    const digit = c.charCodeAt(0)-33;
    if (digit < 0 || digit > 84) invalid('ASCII85 编码无效。');
    digits.push(digit);
    if (digits.length === 5) group(4);
  }
  if (digits.length === 1) invalid('ASCII85 尾组无效。');
  if (digits.length) {
    const n = digits.length - 1;
    while (digits.length < 5) digits.push(84);
    group(n);
  }
  return Buffer.from(output);
}
function streamData(object, resolve = value => value, jpeg = false) {
  let bytes = object?.bytes;
  if (!bytes) invalid('缺少数据流。');
  const filters = [].concat(resolve(object.dict.Filter) ?? []);
  const parms = [].concat(resolve(object.dict.DecodeParms) ?? []);
  for (const [index, filter] of filters.entries()) {
    if (filter === '/FlateDecode' || filter === '/Fl') {
      bytes = undoPredictor(inflateSync(bytes,{maxOutputLength:maxBytes}),resolve(parms[index]));
    } else if (filter === '/ASCII85Decode' || filter === '/A85') bytes = ascii85(bytes);
    else if (filter === '/ASCIIHexDecode' || filter === '/AHx') {
      const hex = bytes.toString('latin1').replace(/\s/g,'').replace(/>$/,'');
      if (/[^a-f\d]/i.test(hex)) invalid('ASCIIHex 编码无效。');
      bytes = Buffer.from(hex + (hex.length % 2 ? '0' : ''),'hex');
    } else if (!(jpeg && filter === filters.at(-1) && ['/DCTDecode','/DCT'].includes(filter))) invalid('不支持此数据流过滤器。');
  }
  return bytes;
}

function openPdf(bytes, notes) {
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
  limit(bytes.length);
  const text = bytes.toString('latin1');
  if (!/^%PDF-1\.[3-7]\b/.test(text)) invalid('文档不是支持的 PDF 1.3–1.7。');
  const entries = new Map(), cache = new Map(), reading = new Set(), containers = new Map();
  let root;
  function indirect(pos, readLength) {
    const r = new Reader(text, limit(pos, text.length));
    const id = r.value(), gen = r.value();
    if (!Number.isInteger(id) || !Number.isInteger(gen) || r.value() !== 'obj') invalid('对象引用无效。');
    const dict = r.value();
    r.skip();
    if (!text.startsWith('stream', r.pos)) return {id,gen,value:dict,end:r.pos};
    const eol = /^stream[ \t]*(?:\r\n|\n|\r)/.exec(text.slice(r.pos,r.pos+32));
    if (!eol) invalid('缺少流起始换行。');
    const start = r.pos + eol[0].length;
    const length = Number.isInteger(dict.Length) ? dict.Length : readLength?.(dict.Length);
    let end;
    if (Number.isSafeInteger(length) && length >= 0) end = start + length;
    else {
      end = text.indexOf('endstream',start);
      if (end < 0) invalid('缺少流长度。');
      if (text[end-1] === '\n') end--;
      if (text[end-1] === '\r') end--;
    }
    if (end > bytes.length || !/^[\r\n ]*endstream\b/.test(text.slice(end,end+32))) invalid('数据流长度不符。');
    return {id,gen,value:{dict,bytes:bytes.subarray(start,end)},end:text.indexOf('endstream',end)+9};
  }
  function resolve(ref) {
    if (!ref || !Object.hasOwn(ref,'ref')) return ref;
    const entry = entries.get(ref.ref);
    if (!entry || !entry.type || ref.gen !== (entry.type === 2 ? 0 : entry.b)) return null;
    if (cache.has(ref.ref)) return cache.get(ref.ref);
    if (reading.has(ref.ref) || reading.size > 100) invalid('对象引用成环。');
    reading.add(ref.ref);
    try {
      let value;
      if (entry.type === 1) {
        const object = indirect(entry.a, resolve);
        if (object.id !== ref.ref || object.gen !== ref.gen) invalid('交叉引用指向错误对象。');
        value = object.value;
      } else {
        if (!containers.has(entry.a)) {
          const object = resolve({ref:entry.a,gen:0});
          if (object?.dict?.Type !== '/ObjStm') invalid('对象流无效。');
          const s = streamData(object,resolve).toString('latin1');
          const first = limit(object.dict.First,s.length), count = limit(object.dict.N,maxObjects);
          const hdr = new Reader(s.slice(0,first)), offsets = [];
          for (let i=0;i<count;i++) offsets.push([limit(hdr.value(),maxObjects),limit(hdr.value(),s.length-first)]);
          containers.set(entry.a,{s,first,offsets});
        }
        const {s,first,offsets} = containers.get(entry.a);
        if (offsets[entry.b]?.[0] !== ref.ref) invalid('压缩对象索引无效。');
        value = new Reader(s,first + offsets[entry.b][1]).value();
      }
      cache.set(ref.ref,value);
      return value;
    } finally { reading.delete(ref.ref); }
  }
  const visited = new Set();
  function xref(pos, hybridSlots) {
    if (visited.has(pos)) return;
    if (visited.size > 256) invalid('交叉引用链过长。');
    visited.add(pos);
    const r = new Reader(text, limit(pos,text.length));
    let trailer;
    const freeSlots = new Set();
    if (r.value() === 'xref') {
      for (;;) {
        const first = r.value();
        if (first === 'trailer') { trailer = r.value(); break; }
        const count = limit(r.value(),maxObjects);
        limit(first + count,maxObjects);
        for (let i=first;i<first+count;i++) {
          const a = r.value(), b = r.value(), flag = r.value();
          if (!['n','f'].includes(flag)) invalid('交叉引用表无效。');
          if (!entries.has(i)) {
            entries.set(i,{type:flag === 'n' ? 1 : 0,a,b});
            if (flag === 'f') freeSlots.add(i);
          }
        }
      }
    } else {
      const stream = indirect(pos).value;
      trailer = stream?.dict;
      if (trailer?.Type !== '/XRef' || trailer.W?.length !== 3) invalid('交叉引用流无效。');
      const data = streamData(stream);
      const ranges = trailer.Index ?? [0,trailer.Size];
      let cursor = 0;
      function field(w, fallback) {
        limit(w,8);
        let n = 0;
        for (let j=0;j<w;j++) n = n*256 + data[cursor++];
        if (!Number.isSafeInteger(n)) invalid('交叉引用偏移量无效。');
        return w ? n : fallback;
      }
      for (let j=0;j<ranges.length;j+=2) {
        const first = limit(ranges[j],maxObjects), end = limit(first+ranges[j+1],maxObjects);
        for (let id=first;id<end;id++) {
          const type = field(trailer.W[0],1), a = field(trailer.W[1],0), b = field(trailer.W[2],0);
          if (!entries.has(id) || (type === 2 && hybridSlots?.has(id))) entries.set(id,{type,a,b});
        }
      }
    }
    if (trailer?.Encrypt) invalid('请先在本机导出未加密的 PDF。');
    root ??= trailer?.Root;
    if (Number.isInteger(trailer?.XRefStm)) xref(trailer.XRefStm,freeSlots);
    if (Number.isInteger(trailer?.Prev)) xref(trailer.Prev);
  }
  const tail = text.lastIndexOf('startxref');
  if (tail >= 0) xref(new Reader(text,tail+9).value());
  else {
    // Some locally generated files omit their index. Skip the bytes of each parsed stream.
    notes.add('PDF 缺少交叉引用表，已按可辨识的间接对象读取，请核对。');
    const headers = /(?:^|[\r\n])(\d+)\s+(\d+)\s+obj\b/g;
    for (let m; (m = headers.exec(text));) {
      const pos = m.index + (/[\r\n]/.test(m[0][0]) ? 1 : 0);
      const object = indirect(pos);
      entries.set(object.id,{type:1,a:pos,b:object.gen});
      if (object.value?.Type === '/Catalog') root = {ref:object.id,gen:object.gen};
      headers.lastIndex = object.end;
    }
    if (/\/Encrypt\b/.test(text.slice(text.lastIndexOf('trailer')))) invalid('不支持加密的 PDF。');
  }
  const catalog = resolve(root);
  if (catalog?.Type !== '/Catalog') invalid('缺少文档目录。');
  return {resolve,catalog};
}

const utf16 = new TextDecoder('utf-16be');
// Some Node 24 builds decode windows-1252 as Latin-1. A PDF font maps
// one byte at a time, so keep the C1 range deterministic across runtimes.
const winAnsi = '€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ';
const ansiGlyph = byte => winAnsi[byte - 0x80] ?? String.fromCharCode(byte);
const docSpecial = new Map([
  ...Array.from('˘ˇˆ˙˝˛˚˜', (s,i) => [i+24,s]),
  ...Array.from('•†‡…—–ƒ⁄‹›−‰„“”‘’‚™ﬁﬂŁŒŠŸŽıłœšž', (s,i) => [i+128,s]),
  [160,'€'], [127,'\uFFFD'], [159,'\uFFFD'], [173,'\uFFFD'],
]);
function docString(bytes) {
  if (!Buffer.isBuffer(bytes)) return '';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return utf16.decode(bytes.subarray(2));
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  return Array.from(bytes, byte => docSpecial.get(byte) ?? String.fromCharCode(byte)).join('');
}
function richText(html) {
  const entities = {amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' '};
  return html.replace(/<\/(?:p|div)>|<br\s*\/?>/gi,'\n').replace(/<[^>]*>/g,'')
    .replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi,(original,key) => {
      if (!key.startsWith('#')) return entities[key.toLowerCase()];
      const hex = /^#x/i.test(key);
      const code = parseInt(key.slice(hex ? 2 : 1),hex ? 16 : 10);
      return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : original;
    });
}
function cmap(bytes) {
  const s = bytes.toString('latin1').replace(/%[^\r\n]*/g,'');
  const map = new Map();
  const sizes = new Set();
  function put(src,dst) {
    if (!src.length || map.size >= maxObjects) invalid('字体映射过大。');
    sizes.add(src.length);
    map.set(src.toString('hex'),utf16.decode(dst));
  }
  for (const m of s.matchAll(/begin(bfchar|bfrange|codespacerange)\b([\s\S]*?)end\1/g)) {
    const reader = new Reader(m[2]);
    for (let from; (from = reader.value()) !== undefined;) {
      const to = reader.value();
      if (!Buffer.isBuffer(from) || !Buffer.isBuffer(to)) invalid('字体字符映射无效。');
      if (m[1] === 'codespacerange') { sizes.add(from.length); continue; }
      if (m[1] === 'bfchar') { put(from,to); continue; }
      if (!from.length || from.length > 4 || to.length !== from.length) invalid('字体字符范围无效。');
      const dest = reader.value(), begin = from.readUIntBE(0,from.length), end = to.readUIntBE(0,to.length);
      limit(end-begin,maxObjects);
      let next = Buffer.isBuffer(dest) ? Buffer.from(dest) : null;
      for (let n = begin; n <= end; n++) {
        const target = next ?? dest?.[n-begin];
        if (!Buffer.isBuffer(target)) invalid('缺少字体映射值。');
        const code = Buffer.alloc(from.length);
        code.writeUIntBE(n,0,code.length);
        put(code,target);
        if (next) {
          for (let k=next.length-1;k>=0;k--) { next[k]++; if (next[k]) break; }
        }
      }
    }
  }
  return {map,sizes:[...sizes].filter(n=>n>=1 && n<=4).sort((a,b)=>b-a)};
}
const glyphNames = {
  space:' ', exclam:'!', quotedbl:'"', numbersign:'#', dollar:'$', percent:'%', ampersand:'&',
  quotesingle:"'", parenleft:'(', parenright:')', asterisk:'*', plus:'+', comma:',', hyphen:'-',
  period:'.', slash:'/', colon:':', semicolon:';', less:'<', equal:'=', greater:'>', question:'?',
  at:'@', bracketleft:'[', backslash:'\\', bracketright:']', asciicircum:'^', underscore:'_',
  grave:'\x60', braceleft:'{', bar:'|', braceright:'}', asciitilde:'~', nonbreakingspace:'\u00a0',
  zero:'0', one:'1', two:'2', three:'3', four:'4', five:'5', six:'6', seven:'7', eight:'8', nine:'9',
  minus:'−', multiply:'×', divide:'÷', plusminus:'±', lessequal:'≤', greaterequal:'≥', notequal:'≠',
  approxequal:'≈', degree:'°', bullet:'•', endash:'–', emdash:'—', ellipsis:'…', infinity:'∞',
  quotedblleft:'“', quotedblright:'”', quoteleft:'‘', quoteright:'’', fi:'ﬁ', fl:'ﬂ', micro:'µ',
  copyright:'©', registered:'®', trademark:'™', Euro:'€', sterling:'£', yen:'¥', partialdiff:'∂',
  integral:'∫', summation:'∑', product:'∏', radical:'√', arrowright:'→', arrowleft:'←',
  sigma1:'ς', theta1:'ϑ', phi1:'ϕ', omega1:'ϖ',
};
const greekNames = 'Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho Sigma Tau Upsilon Phi Chi Psi Omega'.split(' ');
for (const [index, name] of greekNames.entries()) {
  const upper = 'ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩ'[index];
  glyphNames[name] = upper;
  glyphNames[name.toLowerCase()] = upper.toLowerCase();
}

function glyphText(pdfName) {
  const name = pdfName.slice(1).split('.')[0];
  if (/^[A-Za-z0-9]$/.test(name)) return name;
  if (Object.hasOwn(glyphNames,name)) return glyphNames[name];
  if (/^uni(?:[\da-f]{4})+$/i.test(name)) {
    const units = Buffer.from(name.slice(3),'hex');
    return utf16.decode(units);
  }
  if (/^u[\da-f]{4,6}$/i.test(name)) {
    const code = parseInt(name.slice(1),16);
    if (code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) return String.fromCodePoint(code);
  }
  return '\uFFFD';
}

function fontCodec(font, resolve, notes) {
  const mapping = resolve(font?.ToUnicode);
  const codeMap = mapping?.bytes && cmap(streamData(mapping,resolve));
  const encoding = resolve(font?.Encoding);
  const base = encoding?.BaseEncoding ?? encoding;
  const differences = new Map();
  const remapped = resolve(encoding?.Differences);
  if (Array.isArray(remapped)) {
    let code = -1;
    for (const item of remapped) {
      if (Number.isInteger(item)) code = item;
      else if (typeof item === 'string' && item.startsWith('/') && code >= 0 && code <= 255) {
        differences.set(code++,glyphText(item));
      }
    }
  }
  const cid = resolve(resolve(font?.DescendantFonts)?.[0]);
  const widths = resolve(font?.Widths) ?? [];
  const cidWidths = new Map(), source = resolve(cid?.W) ?? [];
  for (let j=0;j<source.length;) {
    const first = source[j++], ranges = resolve(source[j++]);
    if (Array.isArray(ranges)) ranges.forEach((w,i) => cidWidths.set(first+i,w));
    else {
      const width = source[j++];
      limit(ranges-first,maxObjects);
      for (let i=first;i<=ranges;i++) cidWidths.set(i,width);
    }
  }
  return function decode(bytes) {
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      const text = docString(bytes);
      return {text,units:500*[...text].length};
    }
    let text = '', units = 0;
    for (let i=0;i<bytes.length;) {
      let n = 1, glyph;
      if (codeMap) {
        for (const size of codeMap.sizes) {
          if (i+size > bytes.length) continue;
          glyph = codeMap.map.get(bytes.toString('hex',i,i+size));
          if (glyph !== undefined) { n = size; break; }
        }
        if (glyph === undefined) {
          n = Math.min(bytes.length-i, codeMap.sizes.at(-1) || 1);
          notes.add('部分 PDF 字形缺少 Unicode 映射，已标出替代字符，请对照原件。');
          glyph = '\uFFFD';
        }
      } else if (cid) {
        n = Math.min(2,bytes.length-i);
        notes.add('部分复合字体缺少 ToUnicode 映射，请对照原件核对文字。');
        glyph = '\uFFFD';
      } else {
        const b = bytes.subarray(i,i+1);
        glyph = differences.get(b[0]) ?? (base === '/PDFDocEncoding' ? docString(b) : ansiGlyph(b[0]));
        if (glyph.includes('\uFFFD')) notes.add('部分 PDF 字形缺少 Unicode 映射，已标出替代字符，请对照原件。');
      }
      const code = bytes.readUIntBE(i,n);
      units += (cid ? (cidWidths.get(code) ?? cid.DW ?? 1000) : widths[code-(font?.FirstChar ?? 0)]) ?? 500;
      text += glyph;
      i += n;
    }
    return {text,units};
  };
}
const identity = [1,0,0,1,0,0];
function multiply([a,b,c,d,e,f],[g,h,i,j,k,l]) {
  return [a*g+c*h,b*g+d*h,a*i+c*j,b*i+d*j,a*k+c*l+e,b*k+d*l+f];
}
function translate(matrix, x, y) { return multiply(matrix,[1,0,0,1,x,y]); }
function pngChunk(type,payload) {
  const body = Buffer.concat([Buffer.from(type),payload]);
  const record = Buffer.alloc(payload.length+12);
  record.writeUInt32BE(payload.length,0);
  body.copy(record,4);
  record.writeUInt32BE(crc32(body),body.length+4);
  return record;
}
function pngImage(width,height,channels,pixels) {
  const stride = width * channels;
  limit((stride+1)*height);
  if (!width || !height || pixels.length !== stride*height) invalid('图像尺寸与像素数不一致。');
  const rows = Buffer.alloc((stride+1)*height);
  for (let y=0;y<height;y++) pixels.copy(rows,y*(stride+1)+1,y*stride,(y+1)*stride);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width,0); header.writeUInt32BE(height,4);
  header[8] = 8; header[9] = channels===1 ? 0 : 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),pngChunk('IHDR',header),
    pngChunk('IDAT',deflateSync(rows)),pngChunk('IEND',Buffer.alloc(0))]);
}
function extractPages(pdf, notes) {
  const {resolve,catalog} = pdf;
  const media = [], pages = [], seenPages = new Set(), fontCache = new Map(), imageCache = new Map();
  const reachableImages = new Set();
  function readTree(node, resources, rotate = 0, depth = 0) {
    node = resolve(node);
    if (!node || seenPages.has(node) || seenPages.size >= maxObjects || depth > 100) invalid('页面树无效。');
    seenPages.add(node);
    resources = resolve(node.Resources) ?? resources;
    rotate = node.Rotate ?? rotate;
    if (node.Type === '/Pages') {
      for (const child of resolve(node.Kids)) readTree(child,resources,rotate,depth+1);
    } else if (node.Type === '/Page') pages.push({node,resources,rotate,items:[]});
  }
  readTree(catalog.Pages,{});
  if (!pages.length) invalid('未找到页面。');
  function image(object) {
    if (imageCache.has(object)) return imageCache.get(object);
    const dict = object.dict;
    const filters = [].concat(resolve(dict.Filter) ?? []);
    const jpeg = ['/DCTDecode','/DCT'].includes(filters.at(-1));
    const color = resolve(dict.ColorSpace);
    let entry = null;
    if (jpeg || (['/DeviceGray','/DeviceRGB'].includes(color) && dict.BitsPerComponent === 8)) {
      const bytes = streamData(object,resolve,jpeg);
      const data = jpeg ? bytes : pngImage(limit(dict.Width),limit(dict.Height),color === '/DeviceGray' ? 1 : 3,bytes);
      const relId = 'pdf-image-' + (media.length+1);
      const fileName = relId + (jpeg ? '.jpg' : '.png');
      entry = {relId, fileName, mediaPath:'media/' + fileName, mimeType:'image/' + (jpeg ? 'jpeg' : 'png'),
        bytes:data.length, base64:data.toString('base64')};
      media.push(entry);
    } else notes.add('部分 PDF 图像使用不支持的色彩空间或位深，请对照原件。');
    imageCache.set(object,entry);
    return entry;
  }
  function draw(text, resources, items, ctm = identity, visited = new Set()) {
    const reader = new Reader(text);
    const objects = resolve(resources?.XObject) ?? {};
    for (const ref of Object.values(objects)) {
      const obj = resolve(ref);
      if (obj?.dict?.Subtype === '/Image') reachableImages.add(obj);
    }
    let state = {ctm, font:null, size:12, leading:0, charSpace:0, wordSpace:0, scale:1, rise:0};
    let matrix = identity, line = identity, inText = false;
    const stack = [], args = [];
    const shiftLine = (x,y) => { line = translate(line,x,y); matrix = line; };
    function show(value) {
      if (!inText || !Buffer.isBuffer(value)) return;
      if (!fontCache.has(state.font)) fontCache.set(state.font,fontCodec(state.font,resolve,notes));
      const {text,units} = fontCache.get(state.font)(value);
      const transformation = multiply(state.ctm,matrix);
      const start = translate(transformation,0,state.rise);
      const advance = (units / 1000 * state.size + [...text].length * state.charSpace +
        (text.match(/ /g) ?? []).length * state.wordSpace) * state.scale;
      if (text) items.push({text,x:start[4],y:start[5],end:start[4]+transformation[0]*advance,
        size:Math.abs(state.size*Math.hypot(transformation[2],transformation[3]))});
      matrix = translate(matrix,advance,0);
    }
    for (let op; (op = reader.value()) !== undefined;) {
      if (typeof op !== 'string' || op.startsWith('/')) { args.push(op); continue; }
      const last = args.at(-1);
      switch (op) {
        case 'q': stack.push({...state}); break;
        case 'Q': state = stack.pop() ?? state; break;
        case 'cm': if (args.length===6) state.ctm = multiply(state.ctm,args); break;
        case 'BT': matrix = line = identity; inText = true; break;
        case 'ET': inText = false; break;
        case 'Tm': if (args.length===6) matrix = line = [...args]; break;
        case 'TD': state.leading = -args[1]; shiftLine(args[0],args[1]); break;
        case 'Td': shiftLine(args[0],args[1]); break;
        case 'T*': shiftLine(0,-state.leading); break;
        case 'Tf': state.font = resolve(resolve(resources?.Font)?.[args[0]?.slice(1)]); state.size = last; break;
        case 'TL': state.leading = last; break;
        case 'Ts': state.rise = last; break;
        case 'Tz': state.scale = last/100; break;
        case 'Tc': state.charSpace = last; break;
        case 'Tw': state.wordSpace = last; break;
        case 'Tj': show(last); break;
        case "'": shiftLine(0,-state.leading); show(last); break;
        case '"': state.wordSpace = args[0]; state.charSpace = args[1]; shiftLine(0,-state.leading); show(last); break;
        case 'TJ':
          if (Array.isArray(last)) for (const v of last) {
            if (typeof v === 'number') matrix = translate(matrix,-v/1000*state.size*state.scale,0);
            else show(v);
          }
          break;
        case 'Do': {
          const obj = resolve(objects[last?.slice(1)]);
          if (obj?.dict?.Subtype === '/Image') {
            const entry = image(obj);
            if (entry) items.push({entry,x:state.ctm[4],y:state.ctm[5]});
          } else if (obj?.dict?.Subtype === '/Form' && !visited.has(obj) && visited.size < 32) {
            visited.add(obj);
            draw(streamData(obj,resolve).toString('latin1'),resolve(obj.dict.Resources) ?? resources,items,
              multiply(state.ctm,obj.dict.Matrix ?? identity),visited);
            visited.delete(obj);
          }
          break;
        }
        case 'BI': {
          const end = /\sEI(?=\s|$)/g;
          end.lastIndex = reader.pos;
          if (!end.exec(reader.text)) invalid('内联图片未闭合。');
          reader.pos = end.lastIndex;
          notes.add('页面含内联图像，请在原 PDF 核对该图。');
          break;
        }
      }
      args.length = 0;
      if (items.length > maxObjects) invalid('页面内容过长。');
    }
  }
  const fields = new Map(), annotated = new Set();
  const acro = resolve(catalog.AcroForm);
  function walkField(ref,parent = {},depth = 0) {
    const node = resolve(ref);
    if (!node || fields.has(node)) return;
    if (depth > 100 || fields.size >= maxObjects) invalid('表单层级过深或字段过多。');
    const field = {...parent,...node};
    fields.set(node,field);
    for (const child of resolve(node.Kids) ?? []) walkField(child,field,depth+1);
  }
  for (const ref of resolve(acro?.Fields) ?? []) walkField(ref);
  function annotation(node, page) {
    if (!node || annotated.has(node)) return;
    const field = fields.get(node) ?? node;
    const tx = field.FT === '/Tx';
    if (!tx && !['/FreeText','/Text','/Highlight','/StrikeOut','/Replace','/Caret','/Popup','/Stamp'].includes(node.Subtype)) return;
    annotated.add(node);
    const popupParent = node.Subtype === '/Popup' && resolve(node.Parent);
    if (popupParent && !node.Contents && !node.RC) { annotation(popupParent,page); return; }
    const contents = docString(resolve(node.Contents));
    const rich = resolve(node.RC);
    const richBytes = rich?.bytes ? streamData(rich,resolve) : null;
    const richHtml = richBytes && !(richBytes[0] === 0xfe || richBytes[0] === 0xff)
      ? richBytes.toString('utf8') : docString(richBytes ?? rich);
    const values = [contents, richText(richHtml)];
    if (tx) values.push(docString(resolve(field.V)));
    const appearance = resolve(resolve(node.AP)?.N);
    const ap = appearance?.bytes ? appearance : resolve(appearance?.[node.AS?.slice(1)]);
    const apItems = [];
    if (ap?.bytes) {
      draw(streamData(ap,resolve).toString('latin1'),resolve(ap.dict.Resources) ?? resolve(acro?.DR) ?? page.resources,apItems);
      if (apItems.some(i=>i.text)) values.push(layout(apItems.filter(i=>i.text)).map(row => row.cells.map(c=>c.text).join(' ')).join('\n'));
    }
    const rect = resolve(node.Rect) ?? [0,-1,0,-1];
    const raw = [...new Set(values.map(v=>v.trim()).filter(Boolean))].join(' / ');
    if (raw) {
      const text = '【PDF批注/手动修改】：' + raw;
      page.items.push({annotation:text,x:rect[0],y:Math.max(rect[1],rect[3])});
      notes.add(text);
    }
    for (const item of apItems.filter(i=>i.entry)) page.items.push({...item,x:rect[0],y:rect[3]});
  }
  for (const page of pages) {
    const contents = [].concat(resolve(page.node.Contents) ?? []).map(ref => streamData(resolve(ref),resolve).toString('latin1'));
    const rotations = [[1,0,0,1,0,0],[0,-1,1,0,0,0],[-1,0,0,-1,0,0],[0,1,-1,0,0,0]];
    const rot = rotations[((page.rotate % 360 + 360) % 360)/90] ?? identity;
    draw(contents.join('\n'),page.resources,page.items,rot);
    for (const ref of resolve(page.node.Annots) ?? []) {
      const before = page.items.length;
      annotation(resolve(ref),page);
      for (const item of page.items.slice(before)) {
        const at = translate(rot,item.x,item.y);
        item.x = at[4]; item.y = at[5];
      }
    }
  }
  for (const [node,field] of fields) {
    if (!node.Kids && !annotated.has(node)) annotation(node,pages.find(p=>p.node === resolve(field.P)) ?? pages[0]);
  }
  for (const obj of reachableImages) {
    if (!imageCache.has(obj)) {
      const entry = image(obj);
      if (entry) {
        pages.at(-1).items.push({entry,x:0,y:-Number.MAX_VALUE});
        notes.add('PDF 图像资源未标明页内位置，已保留配图，请核对。');
      }
    }
  }
  return {pages,media};
}

function layout(items) {
  const lines = [];
  for (const item of items.filter(i => i.text?.trim() || i.text === ' ').sort((a,b)=>b.y-a.y || a.x-b.x)) {
    let line = lines.at(-1);
    if (!line || Math.abs(line.y-item.y) > Math.max(1,Math.min(3,item.size*0.3))) {
      line = {y:item.y,spans:[]};
      lines.push(line);
    }
    line.spans.push(item);
  }
  for (const line of lines) {
    line.cells = [];
    for (const span of line.spans.sort((a,b)=>a.x-b.x)) {
      const previous = line.cells.at(-1);
      const gap = previous ? span.x-previous.end : 0;
      if (!previous || gap > Math.max(9, span.size * 1.1)) {
        line.cells.push({x:span.x,end:span.end,text:span.text});
      } else {
        const space = gap > span.size * 0.2 && !/\s$/.test(previous.text) && !/^\s/.test(span.text);
        previous.text += (space ? ' ' : '') + span.text;
        previous.end = Math.max(previous.end,span.end);
      }
    }
    delete line.spans;
  }
  return lines;
}
const esc = value => String(value).replace(/[&<>"']/g,c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
import { bySection, lineRole, readingOrder, renderSections, sectionHeading } from './record-sections.mjs';
const resultLine = /^(?:实验)?结果(?:与讨论|分析)?[:：]|观察到|可见|测得|(?:洗脱峰|出峰)(?:位于|出现|为|在|[:：]|\s*\d)|(?:纯度|收率)(?:为|约|[:：]|\s*\d)|(?:SDS-PAGE|Western|电泳|蛋白浓度).*(?:显示|可见|测得|为|[:：]|\d)/i;
const plannedLine = /(?:拟|准备|计划|用于|以便|待|将要|预计|预期)(?:进一步)?(?:观察|测|检测|确认|记录|分析)|观察(?:有无|是否)|(?:能否|是否)(?:观察到|可见|检测到)/;
function record(fileName, media, notes, {imageUrlMap,localMediaReferences,fromPicture,resultsOnly} = {}) {
  const metadata = {title:path.parse(fileName).name,keywords:'',researcher:'',startDate:'',endDate:''};
  const materialsRows = [], output = bySection(()=>[]), order=[];
  const rowsByName = new Map();
  let section = resultsOnly?'results':'procedure', last = section, materialTitle;
  function emit(html) { output[last].push(html);order.push(last); }
  function consumeInventoryTitle() {
    if (materialTitle && output[last].at(-1)===materialTitle) { output[last].pop();order.pop(); }
    materialTitle=null;
  }
  const span = text => '<span style="font-family: Times New Roman, SimSun, serif;">' + esc(text) + '</span>';
  function material(row) {
    if (!row[0]) return;
    const existing = rowsByName.get(row[0]) ?? [];
    if (existing.length && (!row.slice(1).some(Boolean) || existing.some(old => old.every((v,i) => row[i] === v)))) return;
    const nameOnly = existing.find(old => !old.slice(1).some(Boolean));
    if (nameOnly) Object.assign(nameOnly,row);
    else {
      existing.push(row);
      rowsByName.set(row[0],existing);
      materialsRows.push(row);
    }
  }
  return {
    metadata,
    line(line, headingLevel = 0) {
      line = line.trim();
      if (!line) return;
      const label = sectionHeading(line), role = lineRole(line);
      if (label && !label.inline) {
        section = role;
        headingLevel ||= 3;
      }
      const names=inventoryNames(line,section==='materials');
      if (names) {
        for (const value of names) material([value,'','','','','']);
        consumeInventoryTitle();
        return;
      }
      if (!role && section === 'materials' && !headingLevel && !/[。！？]/.test(line)) material([line.replace(/^[-*•]\s*/,'').trim(),'','','','','']);
      last = role || (section==='procedure' && resultLine.test(line) && !plannedLine.test(line) ? 'results' : section);
      if (last === 'materials') last = 'procedure';
      const tag = headingLevel ? 'h'+Math.min(6,Math.max(2,headingLevel)) : 'p';
      emit('<'+tag+'>'+span(line)+'</'+tag+'>');
      materialTitle=label?.role==='materials' && !label.inline ? output[last].at(-1) : null;
    },
    table(cells) {
      if (cells.length < 2) return;
      const width = Math.max(...cells.map(row=>row.length));
      const columns = Array.from({length:width},(_,i) => cells[0][i] ?? '');
      const indices = materialColumnIndices(columns);
      if (indices.includes(0) && (section === 'materials' || indices.some(i => i > 0))) {
        for (const row of cells.slice(1)) {
          const fields = Array(6).fill('');
          indices.forEach((index,i) => { if (index >= 0 && row[i]) fields[index] = row[i]; });
          material(fields);
        }
        if (isInventoryTable(indices,cells.slice(1),section==='materials')) {
          consumeInventoryTitle();
          return;
        }
      }
      const {html,warnings} = renderTable({columns,rows:cells.slice(1),defaultEmptyHeader:fromPicture?'':'Components',shortRowMode:'colspan',allowEmptyHeaders:true});
      for (const warning of warnings) notes.add(warning);
      emit(html);
    },
    figure(entry) {
      let mapped = imageUrlMap instanceof Map ? imageUrlMap.get(entry.mediaPath) : imageUrlMap?.[entry.mediaPath];
      if (typeof mapped !== 'string' || !/^(?:https?:\/\/|\/(?!\/)|media\/)/i.test(mapped)) mapped = '';
      const src = mapped || (localMediaReferences ? entry.mediaPath : 'data:'+entry.mimeType+';base64,'+entry.base64);
      emit('<p><img src="'+esc(src)+'" alt="'+esc(entry.fileName)+'" style="max-width:100%;height:auto" /></p>');
    },
    annotation(text) { emit('<p>'+span(text)+'</p>'); },
    finish() { return {metadata,materialsRows,...renderSections(output),...readingOrder(order),media,auditNotes:[...notes]}; },
  };
}

function renderPage(page, rec) {
  const rows = layout(page.items);
  const entries = [...rows,...page.items.filter(i => i.entry || i.annotation)].sort((a,b)=>b.y-a.y);
  let groups = [], textLines = 0;
  function flush() {
    if (groups.length > 1) rec.table(groups.map(g=>g.map(cell=>cell.text.trim())));
    else if (groups.length) rec.line(groups[0].map(c=>c.text.trim()).join(' '));
    groups = [];
  }
  for (const [index,entry] of entries.entries()) {
    if (!entry.cells) {
      flush();
      if (entry.entry) rec.figure(entry.entry);
      else rec.annotation(entry.annotation);
      continue;
    }
    const line = entry.cells.map(c=>c.text).join(' ').trim();
    if (/^(?:记录本页码|创建人|创建时间)\s*[:：]|^\d+\s*\/\s*\d+$/.test(line)) continue;
    textLines++;
    const first = groups[0];
    // For a lone cell, require another aligned row below it to distinguish prose after the table.
    const next = entries[index+1]?.cells;
    const inTable = entry.cells.length > 1 || (!sectionHeading(line) && !resultLine.test(line) &&
      next?.length > 1 && next.every(cell => first?.some(header => Math.abs(cell.x-header.x) <= 8)));
    if (first && inTable && first.length > entry.cells.length && materialColumnIndices(first.map(c => c.text)).includes(0)) {
      // Empty PDF cells have no text run. Use the header coordinates to retain column identity.
      const positions = entry.cells.map(cell => first.findIndex(header => Math.abs(header.x-cell.x) <= 8));
      if (positions.every(i => i >= 0) && new Set(positions).size === positions.length) {
        const aligned = first.map(header => ({x:header.x,text:''}));
        positions.forEach((position,i) => { aligned[position] = entry.cells[i]; });
        groups.push(aligned);
        continue;
      }
    }
    if (entry.cells.length > 1) {
      if (first && (first.length !== entry.cells.length || first.some((c,i)=>Math.abs(c.x-entry.cells[i].x)>8))) flush();
      groups.push(entry.cells);
    } else { flush(); rec.line(line); }
  }
  flush();
  return textLines;
}

export function compilePdfBuffer(bytes, {fileName='record.pdf',imageUrlMap={},localMediaReferences=false} = {}) {
  const notes = new Set();
  const pdf = openPdf(bytes,notes);
  const {pages,media} = extractPages(pdf,notes);
  const rec = record(fileName,media,notes,{imageUrlMap,localMediaReferences});
  const textLines = pages.reduce((count,page)=>count + renderPage(page,rec),0);
  if (!textLines && media.length) notes.add('页面仅有图像，可能为纯扫描件；请人工核对或先做 OCR 后重新导入。');
  else if (!textLines) notes.add('未提取到可读正文，请核对原 PDF。');
  return rec.finish();
}

export function compileTextBuffer(text, {fileName='实验记录.txt', titlePlaceholder=false,fromPicture=false,resultsOnly=false} = {}) {
  if (typeof text !== 'string') text = new TextDecoder('utf-8',{fatal:true}).decode(text);
  text = text.replace(/^\uFEFF/,'');
  if (!text.trim()) throw new Error('文本记录为空。');
  if (text.length > 16*1024*1024) throw new Error('文本记录过大。');
  const rec = record(fileName,[],new Set(),{fromPicture,resultsOnly});
  let titled=false;
  const lines = text.split(/\r\n?|\n/);
  const cells = line => line.trim().replace(/^\||\|$/g,'').split('|').map(s=>s.trim());
  for (let index=0;index<lines.length;index++) {
    const line = lines[index].trim();
    if (!line) continue;
    const divider = line.includes('|') && lines[index+1]?.includes('|') && cells(lines[index+1]).every(c=>/^:?-{3,}:?$/.test(c));
    // Some vision models omit the Markdown separator. Do not consume the first
    // data row as a delimiter, and only recognize explicitly delimited rows.
    const pictureTable=fromPicture && /^\|.+\|$/.test(line) && /^\|.+\|$/.test(lines[index+1]?.trim()) &&
      cells(line).length>1 && cells(line).length===cells(lines[index+1]).length;
    if (divider || pictureTable) {
      const table = [cells(line)];
      if (divider) index++;
      while (index+1 < lines.length && lines[index+1].includes('|')) table.push(cells(lines[++index]));
      if (table.length > 1) rec.table(table);
      else rec.line(line);
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)/.exec(line);
    if (heading?.[1] === '#' && !sectionHeading(heading[2]) && rec.metadata.title === path.parse(fileName).name &&
        !lines.slice(0,index).some(s=>s.trim()) && lines.slice(index+1).some(s=>s.trim())) {
      rec.metadata.title = heading[2];
      titled=true;
      continue;
    }
    const meta = /^(标题|关键词|title|keywords)\s*[:：]\s*(.+)/i.exec(line);
    if (meta) {
      const key=/标题|title/i.test(meta[1]) ? 'title' : 'keywords';
      rec.metadata[key]=meta[2];
      if (key==='title') titled=true;
    }
    else rec.line(heading?.[2] ?? line,heading ? heading[1].length+1 : 0);
  }
  const result=rec.finish();
  if (!titled && titlePlaceholder) result.titlePlaceholder=result.metadata.title;
  return result;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const [input,output,...rest] = process.argv.slice(2);
    if (!input || rest.length || !/\.(pdf|md|txt)$/i.test(input)) throw new Error('用法：node src/pdf-record-compiler.mjs <input.pdf|input.txt|input.md> [bundle.json]');
    const options = {fileName:path.basename(input),localMediaReferences:true};
    const bytes = await readFile(input);
    const bundle = path.extname(input).toLowerCase() === '.pdf' ? compilePdfBuffer(bytes,options) : compileTextBuffer(bytes,options);
    const json = JSON.stringify(bundle,null,2)+'\n';
    if (output) await writeFile(output,json);
    else process.stdout.write(json);
  } catch (error) { process.stderr.write(error.message+'\n'); process.exitCode = 1; }
}
