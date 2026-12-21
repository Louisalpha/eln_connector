// Exercise the source ZIP guide in offline browser contexts. Every HTTP(S)
// request is intercepted locally, including the four simulated downloads.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {appVersion} from '../src/app-version.mjs';
import {winFile,macFile} from './package-workbuddy-installer.mjs';

const {chromium}=createRequire(import.meta.url)('playwright');
const url=new URL('../00-下载鹰谷记录.html',import.meta.url).href;
const tag='v'+appVersion;
const base='https://github.com/Louisalpha/eln_connector/releases';
const phrase='请调用「鹰谷记录」插件，用侧栏打开鹰谷待审。';
const choices=[
  ['plugin','Windows x64',winFile,'双击下载的 .exe'],
  ['plugin','macOS',macFile,'安装鹰谷记录.app'],
  ['desktop','Windows x64','InELN-Windows-x64.zip','鹰谷记录.exe'],
  ['desktop','macOS','InELN-macOS.zip','「鹰谷记录.app」'],
];
const targets=choices.map(([, ,file])=>base+'/download/'+tag+'/'+file);
const browser=await chromium.launch({channel:'msedge',headless:true});
try{
  for(const [os,width,height,javaScriptEnabled] of [
    ['Win32',1180,798,true],['MacIntel',390,844,true],['Win32',320,640,false],
  ]){
    const page=await browser.newPage({viewport:{width,height},offline:true,
      javaScriptEnabled,acceptDownloads:true,serviceWorkers:'block'});
    const seen=[],errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.context().route(/^https?:\/\//,async route=>{
      const address=route.request().url();
      seen.push(address);
      if(!targets.includes(address))return route.abort();
      const file=address.split('/').at(-1);
      return route.fulfill({contentType:'application/octet-stream',body:'test only',
        headers:{'Content-Disposition':'attachment;filename="'+file+'"'}});
    });
    if(javaScriptEnabled)await page.addInitScript(platform=>{
      Object.defineProperty(navigator,'platform',{value:platform});
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{
        if(platform==='MacIntel')throw Error('Mock clipboard denial');
        window.pasted=text;
      }}});
    },os);
    await page.goto(url);
    assert.deepEqual(seen,[]);
    assert.equal(await page.locator('#tag').textContent(),tag);
    assert.equal(await page.locator('#releases').getAttribute('href'),base+'/tag/'+tag);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
    assert.equal(await page.locator('#phrase').textContent(),phrase);
    const copy=page.locator('#copy');
    assert.equal(await copy.isVisible(),javaScriptEnabled);
    if(javaScriptEnabled){
      await copy.click();
      if(os==='MacIntel'){
        assert.equal(await page.evaluate(()=>getSelection().toString()),phrase);
        assert.match(await copy.textContent(),/⌘C/);
      }else assert.equal(await page.evaluate(()=>window.pasted),phrase);
    }
    assert.equal(await page.locator('a.download').count(),4);
    for(const [index,[edition,osLabel,file,instructions]] of choices.entries()){
      const link=page.locator('section[aria-labelledby="'+edition+'"] a.download').filter({hasText:osLabel});
      assert.equal(await link.count(),1);
      assert.equal(await link.getAttribute('href'),targets[index]);
      assert.ok((await link.innerText()).includes(instructions));
      const [download]=await Promise.all([page.waitForEvent('download',{timeout:6000}),link.click()]);
      assert.equal(download.suggestedFilename(),file);
      await download.delete();
    }
    assert.deepEqual(seen,targets);
    assert.deepEqual(errors,[]);
    console.log(width+'px '+(javaScriptEnabled?os:'禁用脚本')+' 源码包引导、指令和四项离线模拟下载通过。');
    await page.close();
  }
}finally{await browser.close();}
