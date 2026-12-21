// Local MCP App transport acceptance. The host is a synthetic Chromium page,
// never a WorkBuddy session. Only the fixture's read-only endpoints can run.
import assert from 'node:assert/strict';

export async function verifyReviewShell({browser,api,server,summary,items}) {
  const endpoint=new URL(server.origin);
  assert.equal(endpoint.hostname,'127.0.0.1');
  const shellURL=endpoint.origin+'/mock-review';
  const resource=await api.resource();
  const profile=await browser.newContext({locale:'zh-CN',serviceWorkers:'block',acceptDownloads:false});
  profile.setDefaultTimeout(10000);
  const failures=[];
  let entries=0,blocked=0,restricted;
  try {
    await profile.route('**/*',route=>{
      const request=route.request(),url=new URL(request.url());
      if(url.href===shellURL)return route.fulfill({contentType:'text/html',body:resource.text});
      // Simulate a webview which refuses to embed the local page. Do not
      // weaken browser policy or let this navigation reach the fixture.
      if(url.origin===endpoint.origin&&url.pathname==='/'&&url.searchParams.get('open')===restricted){
        blocked++;return route.abort('blockedbyclient');
      }
      const allowed=/^\/api\/(?:credentials\/status|ai-key\/status|workbench|library\/(?:list|open|events|attachment-choice))$/;
      if(url.origin===endpoint.origin && (allowed.test(url.pathname) ||
         request.method()==='GET' && /^\/(?:[\w-]+\.(?:css|js))?$/.test(url.pathname))){
        if(url.pathname==='/')entries++;
        return route.continue();
      }
      if(url.origin!==endpoint.origin)summary.externalRequests++;
      failures.push('blocked '+url.pathname);return route.abort();
    });
    await profile.routeWebSocket('**/*',socket=>{summary.externalRequests++;return socket.close();});
    async function host(mode='text') {
      const page=await profile.newPage();
      page.on('pageerror',error=>failures.push(error.name));
      page.on('response',r=>{if(r.status()>=400)failures.push(new URL(r.url()).pathname+' '+r.status());});
      await page.addInitScript(mode=>{
        if(window!==parent)return;
        window.intents=[];
        if(mode==='absent')return;
        addEventListener('message',e=>{
          if(e.source!==window||e.data?.jsonrpc!=='2.0')return;
          const {method,id,params}=e.data;
          const reply=body=>postMessage({jsonrpc:'2.0',id,...body},'*');
          if(method==='ui/initialize')reply({result:{hostCapabilities:mode==='disabled'?{}:{message:{text:{}}}}});
          if(method==='ui/notifications/initialized')window.initialized=true;
          if(method==='ui/message'){
            window.intents.push(params);
            reply(mode==='reject'?{error:{code:-32601}}:{result:{}});
          }
        });
      },mode);
      await page.goto(shellURL);
      if(mode!=='absent')await page.waitForFunction(()=>window.initialized);
      return page;
    }
    const send=(page,id,result)=>page.evaluate(({id,result})=>{
      const tell=(name,params)=>postMessage({jsonrpc:'2.0',method:'ui/notifications/'+name,params},'*');
      tell('tool-input',{arguments:{id}});tell('tool-result',result);
    },{id,result});
    const open=async(id,sidebar=false)=>{
      const {data,meta}=await api.call('eln_review',{id,sidebar},{apps:true});
      assert.equal(data.record.id,id);
      return {structuredContent:data,_meta:meta};
    };
    const [a,b,c]=items.map(item=>item.id);
    const first=await open(a),second=await open(b),again=await open(a),sidebar=await open(c,true);
    const grant=first._meta['ineln/review'];
    assert.equal(grant.context,first.structuredContent.context);
    assert.equal((await api.resource()).text,resource.text);
    assert.ok(!resource.text.includes(grant.ticket));
    const absent=await host('absent');
    const fallback=page=>page.locator('main span').filter({hasText:'侧栏'}).waitFor();
    const limited=await host();
    restricted=again._meta['ineln/review'].ticket;
    await send(limited,a,again);
    const instruction=[{role:'user',content:[{type:'text',text:'用侧栏打开这份鹰谷记录 '+a}]}];
    const changed=fields=>({...first,_meta:{'ineln/review':{...grant,...fields}}});
    const noGrant={structuredContent:first.structuredContent};
    for(const [id,result,mode,canContinue] of [
      [a,noGrant,'text',true], [a,noGrant,'disabled',false],
      [a,changed({origin:'https://wrong.invalid'}),'reject',true],
      [a,changed({id:b}),'text',true], [a,changed({ticket:'invalid'}),'text',true],
      [a,{...first,_meta:again._meta},'text',true],
      [b,first,'text',false], [c,sidebar,'text',false],
    ]) {
      const page=await host(mode);
      await send(page,id,result);
      await fallback(page);
      assert.equal(await page.locator('iframe').getAttribute('src'),null);
      const button=page.locator('main button');
      assert.equal(await button.isVisible(),canContinue);
      await button.evaluate(node=>node.click());
      assert.deepEqual(await page.evaluate(()=>window.intents),[]);
      if(canContinue) {
        await button.click();
        await page.waitForFunction(()=>window.intents.length>0);
        await button.evaluate(node=>node.click());
        assert.ok(await button.isHidden());
        assert.deepEqual(await page.evaluate(()=>window.intents),instruction);
      }
      await page.close();
    }
    await fallback(absent);
    assert.ok(await absent.locator('main button').isHidden());
    await absent.close();
    assert.equal(entries,0);

    // B is mounted first. The older A grant must still open A, and must not
    // acquire editing rights while the other review holds the origin lock.
    const right=await host('disabled'),left=await host();
    const connected=page=>page.waitForResponse(r=>new URL(r.url()).pathname==='/api/library/events');
    async function active(page,result) {
      const {record,context}=result.structuredContent;
      const frame=page.frameLocator('iframe');
      await frame.locator('#libraryCurrent').waitFor();
      assert.equal(await frame.locator('#title').inputValue(),record.title);
      assert.equal((await api.call('eln_record',{context})).data.id,record.id);
      assert.deepEqual(await page.evaluate(()=>window.intents),[]);
    }
    await Promise.all([connected(right),send(right,b,{_meta:second._meta,
      content:[{type:'text',text:JSON.stringify(second.structuredContent)}]})]);
    await active(right,second);
    await send(right,a,first);
    await send(left,a,first);
    const dialog=left.frameLocator('iframe').locator('#otherWindow');
    await dialog.waitFor();
    assert.equal(server.resolveContext(first.structuredContent.context),null);
    await active(right,second);
    await right.close();
    await Promise.all([connected(left),dialog.locator('#retryWindow').click()]);
    await active(left,first);
    assert.equal(server.resolveContext(second.structuredContent.context),null);
    await fallback(limited);
    assert.equal(blocked,1);
    assert.ok(await limited.locator('iframe').isHidden());
    assert.deepEqual(await limited.evaluate(()=>window.intents),[]);
    await limited.locator('main button').click();
    await limited.waitForFunction(()=>window.intents.length>0);
    assert.deepEqual(await limited.evaluate(()=>window.intents),instruction);
    assert.equal(entries,2);
    assert.deepEqual(failures,[]);
    summary.reviewShell={fallbacks:8,offline:true,blockedEmbed:true,reversed:true,resumed:true};
  } finally {
    await profile.close();
  }
}
