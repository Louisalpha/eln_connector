import {crc32,deflateSync} from 'node:zlib';

// Native-size rasterization of integrations/workbuddy/ineln/ai.workbuddy/assets/icon.svg.
// Use the same artwork for .ico and .icns without a browser or graphics package.
const green=0x066b60;
function stroke(x,y,x0,y0,dx,dy) {
  const t=Math.max(0,Math.min(1,((x-x0)*dx+(y-y0)*dy)/(dx*dx+dy*dy)));
  return (x-x0-t*dx)**2+(y-y0-t*dy)**2<=9;
}
function colorAt(x,y) {
  if(Math.max(0,Math.abs(x-64)-34)**2+Math.max(0,Math.abs(y-64)-34)**2>30**2)return 0;
  if((x-89)**2+(y-88)**2<=24**2)
    return stroke(x,y,77,88,8,8)||stroke(x,y,85,96,16,-17)?green:0xc5f5de;
  if(x<28||x>95||y<22||y>107||y<22+(x-75)*19/20)return green;
  if(x>=75&&y<=42&&y>=x-53)return 0xadddd2;
  if(stroke(x,y,41,45,21,0)||stroke(x,y,41,60,36,0)||stroke(x,y,41,75,20,0))return 0x167369;
  return 0xffffff;
}

function chunk(type,data=Buffer.alloc(0)) {
  const buf=Buffer.alloc(data.length+12);
  buf.writeUInt32BE(data.length);
  buf.write(type,4,'ascii');
  data.copy(buf,8);
  buf.writeUInt32BE(crc32(buf.subarray(4,-4)),buf.length-4);
  return buf;
}

export function buildIconPng(size) {
  if(!Number.isInteger(size)||size<1||size>1024)throw new RangeError('图标尺寸应为 1 到 1024 之间的整数。');
  const samples=size<=64?8:size<=256?4:2;
  const scale=128/(size*samples),stride=1+size*4;
  const rgba=Buffer.alloc(stride*size);
  for(let y=0;y<size;y++)for(let x=0;x<size;x++) {
    let red=0,green=0,blue=0,count=0;
    for(let j=0;j<samples;j++)for(let i=0;i<samples;i++) {
      const color=colorAt((x*samples+i+0.5)*scale,(y*samples+j+0.5)*scale);
      if(color) {
        red+=color>>16;
        green+=(color>>8)&255;
        blue+=color&255;
        count++;
      }
    }
    if(!count)continue;
    const at=y*stride+1+4*x;
    rgba[at]=Math.round(red/count);
    rgba[at+1]=Math.round(green/count);
    rgba[at+2]=Math.round(blue/count);
    rgba[at+3]=Math.round(255*count/(samples*samples));
  }
  const header=Buffer.alloc(13);
  header.writeUInt32BE(size,0);
  header.writeUInt32BE(size,4);
  header.set([8,6],8); // 8-bit RGBA
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT',deflateSync(rgba,{level:9})),chunk('IEND')]);
}
