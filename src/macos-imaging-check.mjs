// Standalone, offline check for the bundled Node runtime. No file arguments,
// example assets, library or credentials are needed.
import {crc32, deflateSync} from 'node:zlib';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readWorkBuddyImage} from './workbuddy-images.mjs';
import {readWindowsPages} from './windows-ocr.mjs';

function chunk(type, data) {
  const bytes = Buffer.alloc(data.length + 12);
  bytes.writeUInt32BE(data.length);
  bytes.write(type, 4, 'ascii');
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), data.length + 8);
  return bytes;
}

// Draw a fixed test label in the bottom right of an oversized paper card.
// The opposite detail window is entirely white. No system font is needed.
export function paperCard() {
  const w = 3200, h = 1600, stride = w + 1;
  const rows = Buffer.alloc(stride * h, 255);
  for (let i = 0; i < h; i++) rows[i * stride] = 0;
  const glyphs = {
    P: [[0,8,0,0,4,0,5,1,5,3,4,4,0,4]],
    A: [[0,8,2.5,0,5,8],[1,5,4,5]],
    E: [[5,0,0,0,0,8,5,8],[0,4,4,4]],
    R: [[0,8,0,0,4,0,5,1,5,3,4,4,0,4],[2.5,4,5,8]],
    2: [[0,1,1,0,4,0,5,1,5,2.5,0,8,5,8]],
    4: [[4,8,4,0,0,5.5,5,5.5]],
    6: [[4.5,.5,3.5,0,2,0,.5,1.5,0,4,0,7,1,8,4,8,5,7,5,5,4,4,1.5,4,0,5.5]],
    8: [[1,4,0,3,0,1,1,0,4,0,5,1,5,3,4,4,1,4,0,5,0,7,1,8,4,8,5,7,5,5,4,4]],
  };
  let x = 1830;
  for (const char of 'PAPER 2468') {
    for (const stroke of glyphs[char] ?? []) {
      for (let i = 2; i < stroke.length; i += 2) {
        const x0 = x + 16 * stroke[i - 2], y0 = 1024 + 16 * stroke[i - 1];
        const dx = 16 * (stroke[i] - stroke[i - 2]), dy = 16 * (stroke[i + 1] - stroke[i - 1]);
        const length = Math.ceil(Math.hypot(dx, dy));
        for (let k = 0; k <= length; k++) {
          const px = Math.round(x0 + dx * k / length), py = Math.round(y0 + dy * k / length);
          for (let offset = -7; offset <= 7; offset++) {
            const center = (py + offset) * stride + 1 + px, r = Math.round(Math.sqrt(49 - offset * offset));
            rows.fill(0, center - r, center + r + 1);
          }
        }
      }
    }
    x += 124;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w);
  header.writeUInt32BE(h, 4);
  header[8] = 8;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('tEXt', Buffer.from('Comment\0synthetic-camera')), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

// A 160 x 96 gray JPEG, EXIF orientation 6 (portrait once displayed).
export function portrait() {
  return Buffer.from('ffd8ffe100224578696600004d4d002a00000008000101120003000000010006000000000000' +
    'ffdb004300' + '01'.repeat(64) + 'ffc0000b08006000a001011100' +
    'ffc400260001' + '00'.repeat(16) + '1001' + '00'.repeat(16) +
    'ffda0008010100003f00' + '00'.repeat(60) + 'ffd9', 'hex');
}

function verify(page, w, h, format = 'png') {
  if (!page.startsWith('data:image/' + format + ';base64,')) throw Error();
  const data = Buffer.from(page.split(',')[1], 'base64');
  if (data.includes('synthetic-camera') || data.includes('Exif')) throw Error();
  if (format === 'png') {
    if (data.readUInt32BE(16) !== w || data.readUInt32BE(20) !== h) throw Error();
  } else {
    const start = data.indexOf(Buffer.from('ffc0', 'hex'));
    if (start < 0 || data.readUInt16BE(start + 7) !== w || data.readUInt16BE(start + 5) !== h) throw Error();
  }
}

async function check() {
  let step = '图片预览';
  try {
    const card = paperCard();
    verify(await readWorkBuddyImage(card), 2560, 1280);
    step = '拒绝截断的图片';
    let rejected = false;
    try { await readWorkBuddyImage(card.subarray(0, 40)); } catch { rejected = true; }
    if (!rejected) throw Error();
    step = '照片方向';
    verify(await readWorkBuddyImage(portrait()), 96, 160, 'jpeg');
    verify(await readWorkBuddyImage(portrait(), {detail: {x: 0, y: 0}}), 96, 160);
    console.log('图片预览、照片方向和元数据清理通过。');
    step = '原图局部核对';
    const right = await readWorkBuddyImage(card, {detail: {x: 1000, y: 1000}});
    const left = await readWorkBuddyImage(card, {detail: {x: 0, y: 0}});
    for (const page of [right, left]) verify(page, 1536, 1024);
    console.log('原图局部尺寸通过。');
    step = '本机文字识别与局部位置';
    const {pages} = await readWindowsPages([right, left]);
    if (!/PAPER|2468/i.test(pages[0].text.replace(/\s/g, '')) || pages[1].text.trim()) throw Error();
    console.log('本机文字识别通过。已按页序读到合成纸卡标签和空白区域。');
    const script=fileURLToPath(new URL('macos-imaging.js',import.meta.url));
    const checkLanguages=spawnSync('/usr/bin/osascript',['-l','JavaScript',script,'languages'],{
      encoding:'ascii',maxBuffer:4096,timeout:15000,env:{PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8'},
    });
    if(checkLanguages.status===0&&checkLanguages.stdout.trim().split(',').includes('zh-Hans')){
      console.log('本机 Vision 报告支持简体中文。手写内容仍需核对。');
    }else{
      console.warn('尚未确认本机 Vision 支持简体中文。中文材料请优先使用 AI 识图或手动核对。');
    }
  } catch {
    console.error(step + '未通过。请保留原图，在审阅页核对。');
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  if (process.platform !== 'darwin' || process.argv.length !== 2) {
    console.error('请在 Mac 上直接运行图片自测，无需传入文件。');
    process.exitCode = 2;
  } else await check();
}
