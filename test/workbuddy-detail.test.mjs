import assert from 'node:assert/strict';
import {test} from 'node:test';
import {crc32, deflateSync, inflateSync} from 'node:zlib';
import {LibraryError} from '../src/library-store.mjs';
import {readWorkBuddyImage} from '../src/workbuddy-images.mjs';

const windows = {skip: process.platform !== 'win32'};
const center = {x: 500, y: 500};
function rejected(status) {
  return error => {
    assert.ok(error instanceof LibraryError);
    assert.equal(error.status, status);
    assert.doesNotMatch(error.stack, /[A-Z]:\\|private-camera|powershell|\/src\//i);
    return true;
  };
}

function chunk(type, data) {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), data.length + 8);
  return out;
}

// Generate pixels in memory. The first three channels encode both coordinates
// exactly, making even a one-pixel crop offset or any resampling detectable.
function png(w, h, mode) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 6], 8);
  const stride = 1 + w * 4;
  const rows = Buffer.alloc(stride * h);
  let seed = 123456789;
  for (let y = 0; y < h; y++) {
    for (let x = 0, i = y * stride + 1; x < w; x++, i += 4) {
      if (mode === 'noise') {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        rows.writeUInt32LE(seed >>> 0, i);
      } else {
        rows[i] = x;
        rows[i + 1] = y;
        rows[i + 2] = (x >> 8) * 16 + (y >> 8);
      }
      rows[i + 3] = mode === 'alpha' ? (x + y * w) * 37 : 255;
    }
  }
  const bytes = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr),
    chunk('tEXt', Buffer.from('Comment\0private-camera')),
    chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0)),
  ]);
  return {w, h, stride, rows, bytes};
}

// Decode WinRT's RGBA PNG independently of the implementation. Reversing all
// five PNG filters lets us compare the returned pixels, not just the header.
function decode(page) {
  assert.ok(page.startsWith('data:image/png;base64,'));
  const bytes = Buffer.from(page.split(',')[1], 'base64');
  assert.ok(bytes.length <= 2800 * 1024);
  assert.equal(bytes.includes('private-camera'), false);
  const w = bytes.readUInt32BE(16), h = bytes.readUInt32BE(20);
  assert.deepEqual([...bytes.subarray(24, 29)], [8, 6, 0, 0, 0]);
  const idat = [];
  for (let pos = 8; pos < bytes.length;) {
    const size = bytes.readUInt32BE(pos);
    const kind = bytes.toString('ascii', pos + 4, pos + 8);
    assert.ok(['IHDR', 'IDAT', 'IEND'].includes(kind), 'Unexpected chunk ' + kind);
    if (kind === 'IDAT') idat.push(bytes.subarray(pos + 8, pos + 8 + size));
    pos += 12 + size;
  }
  const stride = 1 + w * 4;
  const rows = inflateSync(Buffer.concat(idat), {maxOutputLength: h * stride});
  assert.equal(rows.length, h * stride);
  for (let i = 0; i < rows.length; i += stride) {
    const filter = rows[i];
    assert.ok(filter <= 4);
    if (!filter) continue;
    for (let j = i + 1; j < i + stride; j++) {
      const left = j > i + 4 ? rows[j - 4] : 0;
      const up = i ? rows[j - stride] : 0;
      const corner = i && j > i + 4 ? rows[j - 4 - stride] : 0;
      if (filter === 1) rows[j] += left;
      if (filter === 2) rows[j] += up;
      if (filter === 3) rows[j] += (left + up) >> 1;
      if (filter === 4) {
        const a = Math.abs(up - corner), b = Math.abs(left - corner);
        const c = Math.abs(left + up - 2 * corner);
        rows[j] += a <= b && a <= c ? left : b <= c ? up : corner;
      }
    }
  }
  return {w, h, stride, rows};
}

function checkCrop(input, page, left, top, width, height) {
  const result = decode(page);
  assert.deepEqual([result.w, result.h], [width, height]);
  for (let y = 0; y < height; y++) {
    const from = (y + top) * input.stride + 1 + left * 4;
    const start = y * result.stride + 1;
    const row = result.rows.subarray(start, start + 4 * width);
    assert.ok(row.equals(input.rows.subarray(from, from + 4 * width)), 'Different pixels on row ' + y);
  }
}

test('detail permits only two bounded integer coordinates and no paths, inherited keys or accessors', async () => {
  const {bytes} = png(3, 3);
  let accessed = false;
  for (const detail of [null, false, 0, [], {}, {x: 0}, {y: 1},
    {...center, path: 'private-camera'}, {...center, [Symbol('private-camera')]: 1}, Object.create(center),
    Object.defineProperty({...center}, 'secret', {value: 0}),
    {get x() { accessed = true; return 1; }, y: 0},
    ...[-1, 1001, 0.01, NaN, Infinity, '1', true, null, {}, [1], 'private-camera'].flatMap(n => [{x: n, y: 1}, {x: 1, y: n}]),
  ]) await assert.rejects(readWorkBuddyImage(bytes, {detail}), rejected(400));
  assert.equal(accessed, false);
  await assert.rejects(readWorkBuddyImage(bytes, {path: 'private-camera', detail: center}), rejected(400));
  await assert.rejects(readWorkBuddyImage('private-camera', {detail: center}), rejected(422));
  await assert.rejects(readWorkBuddyImage(bytes, {signal: AbortSignal.abort('private-camera'), detail: center}), rejected(409));
});

test('detail leaves a small translucent image at its native size and strips the camera comment', windows, async () => {
  const small = png(17, 19, 'alpha');
  checkCrop(small, await readWorkBuddyImage(small.bytes, {detail: {x: 1000, y: 0}}), 0, 0, 17, 19);
});

test('detail is centered on the full page, clamps to each edge, and preserves every pixel', windows, async () => {
  const large = png(2624, 1920);
  const overview = decode(await readWorkBuddyImage(large.bytes));
  assert.equal(overview.w, 2560);
  for (const [detail, left, top] of [[center, 544, 448], [{x: 0, y: 0}, 0, 0], [{x: 1000, y: 1000}, 1088, 896]]) {
    checkCrop(large, await readWorkBuddyImage(large.bytes, {detail}), left, top, 1536, 1024);
  }
});

test('a high-entropy image retries with a smaller field of view without downsampling', windows, async () => {
  const noise = png(1780, 1250, 'noise');
  const detail = {x: 430, y: 610};
  const page = await readWorkBuddyImage(noise.bytes, {detail});
  const bytes = Buffer.from(page.split(',')[1], 'base64');
  const w = bytes.readUInt32BE(16), h = bytes.readUInt32BE(20);
  assert.ok(w >= 768 && h >= 512 && w < 1536 && h < 1024);
  checkCrop(noise, page, Math.floor(765.4 - w / 2), Math.floor(762.5 - h / 2), w, h);
});

// Encode a grayscale 2048 x 1792 JPEG containing unequal gray tiles. With
// quantizer 8 each constant 8x8 block needs just its DC difference and EOB.
// The EXIF orientation of 6 turns this into a 1792 x 2048 portrait.
const shade = (x, y) => 40 + Math.floor(x / 512) * 45 + Math.floor(y / 448) * 7;
function rotatedJpeg() {
  const compressed = [];
  let current = 0, pending = 0, previous = 128;
  function write(bits, length) {
    for (let n = length - 1; n >= 0; n--) {
      current = (current << 1) | ((bits >> n) & 1);
      if (++pending === 8) {
        compressed.push(current);
        if (current === 255) compressed.push(0);
        current = pending = 0;
      }
    }
  }
  for (let y = 0; y < 1792; y += 8) {
    for (let x = 0; x < 2048; x += 8) {
      const pixel = shade(x, y);
      const delta = pixel - previous;
      previous = pixel;
      const length = 32 - Math.clz32(Math.abs(delta));
      write(length, 4);
      write(delta < 0 ? (1 << length) - 1 + delta : delta, length);
      write(0, 1);
    }
  }
  if (pending) write(255, 8 - pending);
  return Buffer.concat([
    Buffer.from('ffd8ffe100224578696600004d4d002a00000008000101120003000000010006000000000000', 'hex'),
    Buffer.from('fffe0010', 'hex'), Buffer.from('private-camera'),
    Buffer.from('ffdb004300' + '08'.repeat(64) + 'ffc0000b080700080001011100' +
      'ffc4002e0000000009' + '00'.repeat(12) + '0001020304050607081001' + '00'.repeat(16) +
      'ffda0008010100003f00', 'hex'),
    Buffer.from(compressed), Buffer.from('ffd9', 'hex'),
  ]);
}

test('an EXIF-rotated JPEG uses the visible bottom right and never re-encodes that region as JPEG', windows, async () => {
  const image = decode(await readWorkBuddyImage(rotatedJpeg(), {detail: {x: 1000, y: 1000}}));
  assert.deepEqual([image.w, image.h], [1536, 1024]);
  for (const y of [0, 511, 512, 1023]) {
    for (const x of [0, 191, 192, 639, 640, 1087, 1088, 1535]) {
      const start = image.stride * y + 1 + x * 4;
      const expected = shade(y + 1024, 1791 - (x + 256));
      assert.deepEqual([...image.rows.subarray(start, start + 4)], [expected, expected, expected, 255]);
    }
  }
});

test('a third simultaneous image request is rejected and completed work releases the slots', windows, async () => {
  const small = png(3, 5);
  const read = () => readWorkBuddyImage(small.bytes, {detail: center});
  const [first, second] = await Promise.all([read(), read(), assert.rejects(read(), rejected(409))]);
  assert.equal(first, second);
  checkCrop(small, await read(), 0, 0, 3, 5);
});
