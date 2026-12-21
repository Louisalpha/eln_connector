import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { parseHtml } from '../src/ineln-view.mjs';

const [page, appScript, imageScript,libraryScript,networkScript,attachmentScript,streamScript,appendScript] = await Promise.all(['index.html', 'app.js', 'image-panel.js','library-panel.js','network-ai.js','attachment-panel.js','review-stream.js','append-panel.js'].map(name =>
  readFile(new URL('../ui/' + name, import.meta.url), 'utf8')));
// Run all of the browser modules in the fixture's DOM context.
const sources={'image-panel':imageScript,'library-panel':libraryScript,'network-ai':networkScript,'attachment-panel':attachmentScript,'review-stream':streamScript,'append-panel':appendScript};
const script=appScript.replace(/^import .* from '\.\/([\w-]+)\.js';/gm,(_,key)=>sources[key].replace(/^export /gm,''));

// A local DOM for this page's controls. Drive their actual handlers, including input bubbling.
class Element {
  constructor(tag, attrs = {}) {
    this.tag = tag;
    this.attrs = {...attrs};
    this.dataset = {step:attrs['data-step'], go:attrs['data-go']};
    this.hidden = 'hidden' in attrs;
    this.disabled = 'disabled' in attrs;
    this.checked = 'checked' in attrs;
    this.inert = false;
    this.value = attrs.value || '';
    this.children = [];
    this.listeners = new Map();
    this.textContent = '';
    if (tag === 'template') this.content = new Element('#fragment');
  }
  matches(selector) {
    if (selector === '.layout') return this.attrs.class === 'layout';
    if (selector.startsWith('#')) return this.attrs.id === selector.slice(1);
    const attr = /^\[([\w-]+)(?:=["']?([^\]"']+)["']?)?\](:checked)?$/.exec(selector);
    if (attr) return attr[1] in this.attrs && (!attr[2] || this.attrs[attr[1]] === attr[2]) && (!attr[3] || this.checked);
    return selector === this.tag;
  }
  querySelectorAll(selectors) {
    const found = [];
    const alternatives = selectors.split(',').map(s => s.trim());
    for (const child of this.children) {
      if (alternatives.some(s => child.matches(s))) found.push(child);
      found.push(...child.querySelectorAll(selectors));
    }
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  append(...elements) {
    for (const element of elements) {
      if (element.tag === '#fragment') this.append(...element.children);
      else { element.parent = this; this.children.push(element); }
    }
  }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  remove() { this.parent.children = this.parent.children.filter(item => item !== this); }
  setAttribute(key, value) { this.attrs[key] = value; }
  removeAttribute(key) { delete this.attrs[key]; }
  insertRow() { const tr = new Element('tr'); this.append(tr); return tr; }
  insertCell() { const td = new Element('td'); this.append(td); return td; }
  get rows() { return this.children; }
  get nodeType() { return this.tag === '#text' ? 3 : 1; }
  get childNodes() { return this.children; }
  get localName() { return this.tag; }
  get data() { return this.textContent; }
  getAttribute(key) { return this.attrs[key] ?? null; }
  set innerHTML(html) { this.content = elementTree(parseHtml(html)); }
  get text() { return this.textContent + this.children.map(el => el.text).join(' '); }
  showModal() { this.open = true; }
  close() { this.open = false; }
  focus() {}
  click() { if (!this.disabled) return this.onclick?.({target:this,preventDefault(){}}); }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }
  input(value) {
    this.value = value;
    const event = {target:this};
    for (let current = this; current; current = current.parent) {
      current.oninput?.(event);
      for (const handler of current.listeners.get('input') || []) handler(event);
    }
  }
}
function elementTree(node) {
  if (typeof node === 'string') {
    const leaf = new Element('#text');
    leaf.textContent = node;
    return leaf;
  }
  const element = new Element(node.tag, node.attrs);
  for (const child of node.children) {
    if (typeof child !== 'string' || child.trim()) element.append(elementTree(child));
  }
  return element;
}
function workspace(mockFetch, state = {current:false}, {enableApi=true}={}) {
  const document = elementTree(parseHtml(page));
  document.body = document.querySelector('body');
  const downloads = [], blobs = new Map(), revoked = [];
  let nextBlob = 0;
  class PageURL extends URL {
    static createObjectURL(blob) {
      const url = 'blob:test/' + (++nextBlob);
      blobs.set(url,blob);
      return url;
    }
    static revokeObjectURL(url) {
      assert.ok(blobs.delete(url));
      revoked.push(url);
    }
  }
  document.createElement = tag => {
    const element = new Element(tag);
    if (tag === 'a') element.onclick = () => {
      assert.equal(element.parent,document.body);
      downloads.push({name:element.download,url:element.href,blob:blobs.get(element.href)});
    };
    return element;
  };
  document.createTextNode = text => elementTree(String(text));
  document.createDocumentFragment = () => new Element('#fragment');
  const get = document.getElementById = id => {
    const element = document.querySelector('#' + id);
    assert.ok(element, 'missing page control: ' + id);
    return element;
  };
  get('aiBase').value='http://console.cfff.fudan.edu.cn/token/v1';
  get('targetType').value='number';
  const calls = [];
  const fetch = async (url, options) => {
    assert.ok(url.startsWith('/api/'));
    assert.equal(options.headers['X-Local-Token'], 'synthetic-local-token');
    const body = options.headers['Content-Type'] ? JSON.parse(options.body) : undefined;
    calls.push({url, body, method:options.method});
    if (url === '/api/ai-key/status') return Response.json(state.keyStatus ?? {saved:false,available:true});
    if (url === '/api/credentials/status') return Response.json({saved:false});
    if (url === '/api/workbench') return typeof state === 'function' ? state(options) : Response.json(state);
    return mockFetch(url, body, options);
  };
  runInNewContext(script, {document, fetch, URL:PageURL, Blob, location:{href:'http://127.0.0.1/?token=synthetic-local-token'},
    scrollTo() {}, setInterval, clearInterval, clearTimeout, setTimeout, TextDecoderStream, AbortController}, {filename:'ui/app.js'});
  if(enableApi) {
    get('aiKey').value='fictional-key';
    get('useCustomApi').onclick();
  }
  return {get, document, calls, downloads, revoked};
}
async function until(check) {
  for (let n = 0; n < 200; n++) {
    if (check()) return;
    await nextTurn();
  }
  assert.fail('page did not receive the expected event');
}

test('the same status line shows a cancellable retry countdown and clears once data arrives',async()=>{
  let stream;
  const {get}=workspace(async url=>{
    assert.equal(url,'/api/organize-stream');
    return new Response(new ReadableStream({start(controller){stream=controller;}}));
  },{current:true,name:'纸卡.txt',revision:1,bundle:paperBundle,blocks:paperBlocks});
  await until(()=>get('document').text);
  get('aiKey').value='fictional-key';
  const processing=get('retryAi').click();
  const send=value=>stream.enqueue(new TextEncoder().encode(JSON.stringify(value)+'\n'));
  try {
    await until(()=>stream && !get('stopAi').disabled);
    send({type:'retry_wait',waitMs:15000,reason:'RATE_LIMIT'});
    await until(()=>get('aiActivity').textContent==='暂时限流，15 秒后重试');
    assert.equal(get('stopAi').disabled,false);
    send({type:'retry_wait',waitMs:0,reason:'RATE_LIMIT'});
    await until(()=>get('aiActivity').textContent==='正在重试');
    send({type:'activity',phase:'thinking'});
    await until(()=>get('aiActivity').textContent==='正在思考');
  } finally {
    send({type:'done'});stream.close();await processing;
  }
});

test('both log downloads stay active while a streaming AI job holds the workbench controls', async () => {
  let stream;
  const stamp = '2026-01-01T12-34-56-000Z';
  const names = {all:'鹰谷助手日志-全部-'+stamp+'.log',warn:'鹰谷助手日志-告警与错误-'+stamp+'.log'};
  const summary = {total:9,warnCount:2,errorCount:1};
  const lines = {all:'info and warnings',warn:'warnings only'};
  const {get,downloads,revoked,document} = workspace(async (url,body,options) => {
    if (url === '/api/organize-stream') return new Response(new ReadableStream({start(controller){stream=controller;}}));
    const scope = new URL(url,'http://127.0.0.1').searchParams.get('scope');
    assert.equal(url,'/api/logs?scope='+scope);
    assert.equal(options.method,'GET');
    return Response.json({ok:true,scope,fileName:names[scope],summary,content:lines[scope]});
  },{current:true,name:'纸卡.txt',revision:1,bundle:paperBundle,blocks:paperBlocks,logSummary:{total:1,warnCount:0,errorCount:0}});
  await until(()=>get('document').text);
  assert.match(get('logStats').textContent,/已记录 1 条/);
  get('aiKey').value='fictional-key';
  const processing = get('retryAi').click();
  try {
    await until(()=>stream && !get('stopAi').disabled);
    stream.enqueue(new TextEncoder().encode(JSON.stringify({type:'activity',phase:'thinking',logSummary:summary})+'\n'));
    await until(()=>get('logStats').textContent.includes('告警/错误 3 条'));
    for (const [button,scope] of [['exportAllLogs','all'],['exportWarnLogs','warn']]) {
      assert.equal(get('publish').disabled,true);
      assert.equal(get(button).disabled,false);
      await get(button).click();
      const download=downloads.at(-1);
      assert.equal(download.name,names[scope]);
      assert.equal(await download.blob.text(),lines[scope]);
    }
    await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(revoked.length,2);
    assert.equal(document.body.querySelectorAll('a').length,0);
  } finally {
    stream.enqueue(new TextEncoder().encode('{"type":"done"}\n'));
    stream.close();
    await processing;
  }
});

test('workbench renders each NDJSON batch while allowing manual edits, stop and retry', async () => {
  const original = {metadata:{title:'Paper',keywords:'lamp'}, materialsRows:[['card','','','','','']],
    media:[], procedureHtml:'<p>Fold.</p>', resultsHtml:'<p>Ready.</p>'};
  const revision = {...original, metadata:{title:'Origami',keywords:'lantern'}, procedureHtml:'<p>Fold carefully.</p>'};
  let stream;
  const event = value => stream.enqueue(new TextEncoder().encode(JSON.stringify(value) + '\n'));
  const done = value => { event(value); stream.close(); };
  const {get, document, calls} = workspace(async url => {
    if (url === '/api/import') return Response.json({bundle:original});
    if (url === '/api/organize-stream') return new Response(new ReadableStream({start(controller) { stream = controller; }}));
    if (url === '/api/organize/cancel') { done({type:'cancelled'}); return Response.json({cancelled:true}); }
    assert.fail('unexpected API call: ' + url);
  });
  get('aiKey').value='fictional-key';
  get('docx').files = [{name:'fictional.docx', lastModified:1}];
  get('docx').onchange();
  const processing = get('preview').onclick();
  try {
    await until(() => stream && !get('stopAi').disabled);
    assert.equal(get('step2').hidden, false);
    assert.equal(document.querySelector('.layout').inert, false);
    assert.equal(get('aiPanel').hidden, false);
    assert.match(get('document').text, /Fold\./);
    assert.ok(document.querySelectorAll('[data-step]').every(button => button.disabled));
    assert.match(get('aiTime').textContent, /已耗时/);
    get('title').input('Manual title');
    get('rows').querySelector('input').input('Edited card');
    assert.equal(get('publish').disabled, true);
    const progress = {batch:1, totalBatches:2, section:'实验步骤', completed:0, total:2};
    event({type:'batch_start', ...progress});
    event({type:'activity',phase:'thinking',chars:15});
    await until(() => /思考/.test(get('aiActivity').textContent));
    event({type:'activity',phase:'writing',chars:40,preview:'Fold carefully.'});
    await until(() => get('aiActivity').textContent === '正在生成');
    event({type:'batch_done', ...progress, completed:1, bundle:revision,resume:{completedBatches:1,totalBatches:2},
      changes:[{section:'实验步骤',before:'Fold.',after:'Fold carefully.',status:'updated'},
        {section:'实验结果',before:'2 cards',after:'2 cards',status:'kept_original',reason:'数值发生变化'}]});
    await until(() => get('document').text.includes('Fold carefully.'));
    assert.equal(get('title').value, 'Manual title');
    assert.equal(get('keywords').value, 'lantern');
    assert.equal(get('rows').querySelector('input').value, 'Edited card');
    assert.equal(get('aiProgress').value, 1);
    assert.equal(get('resumeRow').hidden,true);
    assert.doesNotMatch(get('aiPanel').text,/剩余内容|未处理|保留原文/);
    await get('stopAi').onclick();
  } finally {
    try { stream?.close(); } catch (error) { if (error.code !== 'ERR_INVALID_STATE') throw error; }
    await processing;
  }
  assert.match(get('aiProgressLabel').textContent, /暂停/);
  assert.equal(get('resumeRow').hidden,false);
  assert.match(get('continueAi').textContent,/继续第 2 批/);
  assert.equal(get('publish').disabled, false);
  stream = undefined;
  const retry = get('continueAi').onclick();
  await until(() => stream);
  done({type:'done',summary:{updated:0,kept_original:0}});
  await retry;
  assert.equal(calls.filter(call => call.url === '/api/organize/cancel').length, 1);
  const edits = calls.filter(call => call.url === '/api/organize-stream').at(-1).body.edits;
  assert.deepEqual(edits, {title:'Manual title', keywords:'lantern', rows:[['Edited card','','','','','']]});
  assert.match(get('document').text, /Fold carefully\./);
  assert.match(get('message').textContent, /整理完成/);
});

test('workbench connection test opens MFA, displays typed errors, resends and clears credentials after verification', async () => {
  const {get, document, calls} = workspace(async (url, body) => {
    const challenge = {mfaRequired:true,isVerifyCodeSend:true,email:'f***@example.invalid'};
    if (url === '/api/auth/test') return Response.json(challenge);
    if (url === '/api/mfa/resend') return Response.json(challenge);
    if (url === '/api/mfa' && body.code === '1111') return Response.json({error:'邮箱验证码不正确，请重新输入四位验证码。'}, {status:401});
    if (url === '/api/mfa') return Response.json({connected:true,bookCount:3,draftCount:6});
    assert.fail('unexpected API call: ' + url);
  },{current:true,name:'纸卡.txt',revision:2,bundle:paperBundle,blocks:paperBlocks});
  assert.equal(document.querySelector('[data-step="3"]').disabled,true);
  await until(()=>get('document').text);
  assert.equal(document.querySelector('[data-step="3"]').disabled,false);
  document.querySelector('[data-step="3"]').onclick();
  assert.equal(get('step3').hidden,false);
  get('account').input('fictional-account');
  get('password').input('paper-secret');
  await get('testAuth').onclick();
  assert.ok(get('mfa').open);
  assert.match(get('mfaInfo').textContent, /f\*\*\*@example\.invalid/);
  get('code').value = '1111';
  await get('mfaForm').onsubmit();
  assert.ok(get('mfa').open);
  assert.match(get('mfaStatus').textContent, /验证码不正确/);
  await get('resendMfa').onclick();
  assert.equal(get('code').value, '');
  get('code').value = '0222';
  await get('mfaForm').onsubmit();
  assert.equal(get('mfa').open, false);
  assert.equal(get('password').value, '');
  assert.match(get('message').textContent, /3 个记录本.*6 项/);
  assert.deepEqual(calls.map(call => call.url),
    ['/api/credentials/status','/api/ai-key/status','/api/workbench','/api/auth/test','/api/mfa','/api/mfa/resend','/api/mfa']);
});

const paperBundle = {
  metadata:{title:'虚构折纸记录',keywords:'纸卡'}, materialsRows:[['纸卡','','','','','']],
  media:[], auditNotes:[], procedureHtml:'<p>折叠纸卡。</p>', resultsHtml:'<p>末端齐平。</p>'
};
const paperBlocks = {
  procedureBlocks:[{id:'P1',kind:'paragraph',text:'折叠纸卡。'}],
  resultsBlocks:[{id:'R1',kind:'paragraph',text:'末端齐平。'}]
};
const answerStream = event => new Response(JSON.stringify({type:'done',...event}) + '\n');

test('restored handwritten records ask about missing units, recheck text alone and require sign-off', async()=>{
  const text='结果\nA 12.40 mm\nB 15.60',page='data:image/jpeg;base64,eA==';
  const record={id:'pic',version:1,count:1,history:[],text,understanding:'纸卡读数',
    questions:[{id:1,quote:'B 15.60',question:'单位是什么？'}]};
  const final={...record,version:2,questions:[],text:text+' mm',history:[
    {kind:'answer',quote:'B 15.60',question:'单位是什么？',answer:'mm'}]};
  const {get,calls}=workspace(async (url,body,options)=>{
    if (url==='/api/images/pages') {
      assert.equal(options.headers['X-Picture-Id'],'pic');
      return Response.json({pages:[page]});
    }
    if (url==='/api/images/check') {
      assert.equal(body.shareText,true);
      assert.deepEqual(body.responses,[{id:1,kind:'answer',answer:'mm'}]);
      assert.doesNotMatch(JSON.stringify(body),/base64|pages|image_url/);
      return Response.json({imageReview:final});
    }
    if (url==='/api/images/confirm') {
      assert.deepEqual(body,{id:record.id,version:2,text:final.text,confirmed:true});
      return Response.json({current:true,revision:1,name:'图片记录',sourceId:'photo',bundle:paperBundle,blocks:paperBlocks,pictures:final});
    }
    assert.fail(url);
  },{current:false,imageReview:record});
  await until(()=>get('photoQuestions').children.length===1);
  assert.equal(get('photoImg').src,page);
  assert.match(get('photoQuestions').text,/自选 API · 「B 15.60」/);
  assert.equal(get('photoDone').hidden,true);
  assert.equal(get('fileTab').disabled,true);
  get('aiKey').value='fictional-key';
  await get('photoAi').click();
  assert.match(get('message').textContent,/逐项回答/);
  assert.equal(get('photoApply').hidden,false);
  assert.equal(calls.some(c=>c.url==='/api/images/check'),false);
  get('photoQuestions').querySelector('input').input('mm');
  await get('photoAi').click();
  assert.equal(get('photoText').value,final.text);
  assert.equal(get('photoDone').hidden,false);
  assert.equal(get('photoApply').disabled,true);
  assert.equal(get('photoAi').disabled,true);
  get('photoVerified').checked=true;get('photoVerified').onchange();
  assert.equal(get('photoApply').disabled,false);
  get('photoText').input(final.text);
  assert.equal(get('photoVerified').checked,false);
  get('photoVerified').checked=true;get('photoVerified').onchange();
  await get('photoApply').click();
  assert.equal(get('step2').hidden,false);
  assert.equal(get('pictureCopyText').textContent,final.text);
  assert.equal(get('attachWord').checked,false);
  assert.equal(calls.some(c=>/publish|organize|preview-target/.test(c.url)),false);
});

test('image-only mode does not offer a local reader and explicitly allows retaining an unknown value',async()=>{
  const text='X 12.00',record={id:'original',count:1,version:1,text,history:[],questions:[
    {id:1,question:'单位是什么？',quote:text,check:true}]};
  const {get,calls}=workspace(async (url,body)=>{
    if (url==='/api/images/pages') return Response.json({pages:['data:image/png;base64,eA==']});
    if (url==='/api/images/check') {
      assert.equal(body.shareText,false);
      assert.equal(body.ai,undefined);
      assert.deepEqual(body.responses,[{id:1,kind:'unknown'}]);
      return Response.json({imageReview:{...record,questions:[],version:2}});
    }
    assert.fail(url);
  },{current:false,imageReview:record});
  await until(()=>get('photoQuestions').children.length===1);
  assert.equal(get('normalActions').hidden,true);
  assert.match(get('photoQuestions').text,/文字检查 · 「X 12.00」/);
  get('aiKey').value='';
  await get('photoAi').click();
  assert.match(get('message').textContent,/API Key/);
  assert.equal(get('networkSettings').open,true);
  assert.equal(get('settings').open,true);
  get('closeSettings').click();
  assert.doesNotMatch(get('message').textContent,/仅本机预览/);
  const keep=get('photoQuestions').querySelectorAll('button').find(el=>el.textContent.includes('保留原文'));
  await keep.click();
  await get('photoApply').click();
  assert.equal(get('photoDone').hidden,false);
  assert.equal(get('photoText').value,text);
  assert.equal(calls.filter(c=>c.url==='/api/images/check').length,1);
});

test('preview paints text, merged cells and manifest images as page content', async () => {
  const inline = 'data:image/png;base64,YQ==';
  const rich = {...paperBundle, media:[{mediaPath:'media/paper.png',mimeType:'image/png',base64:'YQ=='}],
    procedureHtml:'<p>纸卡<sup>A</sup></p><table><tr><td colspan="2">对折</td></tr></table>',
    resultsHtml:'<figure><img src="media/paper.png" alt="折痕"><figcaption>折痕清晰</figcaption></figure>' +
      '<img src="' + inline + '"><img src="https://example.invalid/paper.png">'};
  const {get} = workspace(async () => assert.fail(), {current:true,revision:1,name:'纸卡.md',bundle:rich,blocks:paperBlocks});
  await until(() => get('resultsDocument').text.includes('折痕清晰'));
  assert.equal(get('document').localName,'div');
  assert.equal(get('document').querySelector('sup').text,'A');
  assert.equal(get('document').querySelector('td').getAttribute('colspan'),'2');
  assert.deepEqual(get('resultsDocument').querySelectorAll('img').map(img=>img.src),[inline,inline,undefined]);
});

test('text input drives structured preview, cited scope-limited chat, block move and undo', async () => {
  const explanation = '按操作与观察分区。请确认纸张来源。';
  const history = [{role:'assistant',content:explanation}];
  const moved = {procedureBlocks:[],resultsBlocks:[...paperBlocks.resultsBlocks,{...paperBlocks.procedureBlocks[0],id:'R2'}]};
  const {get, calls} = workspace(async (url, body) => {
    if (url === '/api/import-text') {
      assert.equal(body.text, '折叠纸卡。末端齐平。');
      return Response.json({name:'虚构流水账.txt',revision:1,bundle:paperBundle,blocks:paperBlocks});
    }
    if (url === '/api/organize-stream') {
      assert.equal(body.mode, 'structure');
      assert.equal(body.supplementalNotes, '以最后一句观察为准。');
      assert.equal(body.revision,1);
      return answerStream({revision:2,bundle:paperBundle,blocks:paperBlocks,explanation,history,canUndo:true});
    }
    if (url === '/api/ai/chat-stream') {
      assert.deepEqual(body.targetBlockIds, ['P1']); assert.equal(body.scope,'procedure');
      assert.match(body.message, /@P1/); assert.equal(body.edits.title,'纸卡人工标题');
      return answerStream({bundle:{...paperBundle, metadata:{...paperBundle.metadata,title:body.edits.title}},blocks:paperBlocks,
        reply:'已核对。',appliedCount:0,canUndo:true,history:[...history,{role:'user',content:body.message},{role:'assistant',content:'已核对。'}]});
    }
    if (url === '/api/blocks/move') {
      assert.equal(body.revision,2); assert.equal(body.section,'results'); assert.equal(body.blockId,'P1'); assert.equal(body.edits.title,'纸卡人工标题');
      return Response.json({revision:3,bundle:{...paperBundle,procedureHtml:'',resultsHtml:'<p>折叠纸卡。末端齐平。</p>'},blocks:moved,canUndo:true});
    }
    if (url === '/api/bundle/undo') {
      assert.equal(body.revision,3);
      return Response.json({revision:4,bundle:paperBundle,blocks:paperBlocks,canUndo:false});
    }
    assert.fail('unexpected API call ' + url);
  });
  get('rawNotes').value = '折叠纸卡。末端齐平。';
  get('aiKey').value='fictional-key';
  get('supplementalNotes').value = '以最后一句观察为准。';
  get('textTab').onclick(); await get('preview').onclick();
  assert.equal(get('step2').hidden,false);
  assert.equal(get('filename').textContent,'虚构流水账.txt');
  assert.match(get('conversation').text,/确认纸张来源/);
  assert.match(get('document').text,/折叠纸卡/);
  assert.doesNotMatch(get('document').text,/末端齐平/);
  assert.match(get('resultsDocument').text,/末端齐平/);
  assert.equal(get('audit').hidden,true);
  get('openEditor').onclick(); get('findBlock').input('P1'); assert.equal(get('blockList').children.length,1);
  get('blockList').querySelectorAll('button')[1].onclick();
  get('chatScope').value = 'procedure'; get('title').input('纸卡人工标题');
  get('chatInput').value+=' 检查归类'; await get('sendChat').onclick();
  assert.match(get('conversation').text,/已核对/); assert.equal(get('chatStatus').textContent,'');
  assert.equal(get('chatInput').value,'');
  get('closeChat').onclick();
  get('openEditor').onclick();
  assert.ok(get('blockList').querySelector('details').open);
  await get('blockList').querySelector('[aria-label="P1 移至"]').onclick();
  assert.match(get('resultsDocument').text,/折叠纸卡。末端齐平/);
  assert.match(get('document').text,/（本栏暂无内容）/);
  assert.equal(get('undo').disabled,false);
  await get('undo').onclick();
  assert.match(get('document').text,/折叠纸卡/); assert.equal(get('undo').disabled,true);
  assert.ok(calls.every(call => !call.url.includes('auth/')));
});

test('rules and template are editable, and refreshing restores in-session chat and document state', async () => {
  const builtIn = '虚构纸卡规范', custom = '请保留原表头。';
  const template = {name:'虚构模板.md',headingCount:3,tableCount:2};
  const state = {current:true,name:'纸卡.pdf',template,bundle:paperBundle,blocks:paperBlocks,canUndo:true,
    history:[{role:'assistant',content:'核对虚构纸卡。'}],attachments:[{id:'opaque-id',name:'附录.txt'}]};
  const {get,calls} = workspace(async (url, body, options) => {
    if (url === '/api/agent-rules') {
      if (options.method === 'GET' || body.reset) return Response.json({rules:builtIn,custom:false,defaultRules:builtIn});
      assert.deepEqual(body,{rules:custom,saveLocal:false});
      return Response.json({rules:custom,custom:true,defaultRules:builtIn});
    }
    if (url === '/api/template/clear') return Response.json({cleared:true});
    if (url === '/api/attachment/remove') {
      assert.deepEqual(body,{id:'opaque-id'});
      return Response.json({removed:true});
    }
    if (url === '/api/template') {
      assert.equal(decodeURIComponent(options.headers['X-File-Name']),template.name);
      return Response.json(template);
    }
    assert.fail('unexpected API call ' + url);
  }, state);
  await until(() => !get('step2').hidden);
  assert.equal(get('filename').textContent,state.name); assert.match(get('files').text,/附录/);
  await get('files').querySelector('button').onclick(); assert.equal(get('files').children.length,0);
  assert.match(get('conversation').text,/核对虚构/); assert.equal(get('undo').disabled,false);
  assert.match(get('templateStatus').textContent,/3 个标题，2 张表格/);
  get('rulesPanel').open = true; await get('rulesPanel').ontoggle(); assert.equal(get('agentRules').value,builtIn);
  get('agentRules').value = custom; await get('saveRules').onclick(); assert.match(get('rulesStatus').textContent,/自定义/);
  await get('resetRules').onclick(); assert.equal(get('agentRules').value,builtIn);
  await get('clearTemplate').onclick(); assert.equal(get('clearTemplate').hidden,true);
  get('templateFile').files = [{name:template.name,lastModified:1}]; await get('templateFile').onchange();
  assert.equal(get('clearTemplate').hidden,false); assert.match(get('templateStatus').textContent,/虚构模板/);
  assert.equal(calls.find(call => call.url === '/api/workbench').method,'GET');
});

test('re-entering the visible preview repaints both sections and keeps the manual title', async () => {
  const {get,document} = workspace(async () => assert.fail(), {
    current:true,revision:1,name:'纸卡.md',bundle:paperBundle,blocks:paperBlocks
  });
  await until(() => get('document').text);
  get('title').input('人工标题');
  document.querySelector('[data-step="1"]').onclick();
  // Simulate clearing the preview between visits.
  get('document').replaceChildren();
  get('resultsDocument').replaceChildren();
  document.querySelector('[data-step="2"]').onclick();
  assert.match(get('document').text,/折叠纸卡/);
  assert.match(get('resultsDocument').text,/末端齐平/);
  assert.equal(get('title').value,'人工标题');
});

test('lost NDJSON terminal keeps publishing locked until the authoritative document has been painted', async () => {
  const original = {current:true,name:'纸卡.txt',sourceId:'paper-card',revision:21,bundle:paperBundle,blocks:paperBlocks};
  const updated = {...original, revision:22, bundle:{...paperBundle,resultsHtml:'<p>已保存的观察。</p>'}};
  const loading = Promise.withResolvers();
  let reads = 0;
  const {get,document} = workspace(async (url, body) => {
    assert.equal(url,'/api/organize-stream');
    assert.equal(body.revision,21);
    return new Response('{"type":"activity","phase":"writing"}\n');
  }, options => {
    if (++reads === 1) return Response.json(original);
    assert.equal(options.headers['X-Wait-For-AI'],'1');
    return loading.promise;
  });
  await until(() => get('document').text);
  get('aiKey').value='fictional-key';
  const task = get('retryAi').onclick();
  await until(() => reads === 2);
  assert.equal(get('publish').disabled,true);
  assert.ok(document.querySelectorAll('[data-step]').every(el => el.disabled));
  loading.resolve(Response.json(updated));
  await task;
  assert.equal(get('publish').disabled,false);
  assert.match(get('aiProgressLabel').textContent,/连接中断/);
  assert.match(get('resultsDocument').text,/已保存的观察/);
});

test('failed stream resync keeps upload disabled even when a form input invalidates the report', async () => {
  let reads = 0;
  const {get} = workspace(async () => new Response(''),() => {
    if (++reads === 1) return Response.json({current:true,name:'纸卡.txt',revision:11,bundle:paperBundle,blocks:paperBlocks});
    throw new Error('fixture connection closed');
  });
  await until(() => get('document').text);
  get('aiKey').value='fictional-key';
  await get('retryAi').onclick();
  get('title').input('保留人工标题');
  assert.equal(get('publish').disabled,true);
  assert.match(get('aiProgressLabel').textContent,/无法同步最新预览/);
});

test('cancelled full structure reports retention of the original draft', async () => {
  const state = {current:true,name:'纸卡.md',revision:5,bundle:paperBundle,blocks:paperBlocks};
  let stream;
  const {get} = workspace(async (url, body) => {
    if (url === '/api/organize-stream') {
      assert.equal(body.mode,'structure');
      return new Response(new ReadableStream({start(controller) { stream = controller; }}));
    }
    if (url === '/api/organize/cancel') {
      stream.enqueue(new TextEncoder().encode(JSON.stringify({type:'cancelled',...state})+'\n'));
      stream.close();
      return Response.json({cancelled:true});
    }
    assert.fail(url);
  },state);
  await until(() => get('document').text);
  get('aiKey').value='fictional-key';
  const task = get('retryAi').onclick();
  await until(() => stream && !get('stopAi').disabled);
  assert.ok(!get('stopAi').hidden);
  await get('stopAi').onclick();
  await task;
  assert.equal(get('aiProgressLabel').textContent,'已停止整理');
  assert.match(get('resumeInfo').textContent,/原稿已保留/);
  assert.match(get('document').text,/折叠纸卡/);
});

test('a numbered warning locates exactly one block and the move filter shows its prior section',async()=>{
  const blocks={...paperBlocks,procedureBlocks:[{kind:'paragraph',text:'其他纸片',id:'P10'}],designBlocks:[{kind:'paragraph',text:'纸桥分组',id:'P1'}]};
  const bundle={...paperBundle,designHtml:'<p>纸桥分组</p>',auditNotes:['模型漏分，请核对 @P1 的位置。'],
    recordBlockIds:{procedure:['P10'],design:['P1']}};
  const {get}=workspace(async()=>assert.fail(),{current:true,name:'纸卡.txt',sourceId:'paper',revision:1,bundle,blocks,
    displayFields:{abstractHtml:bundle.designHtml},issues:[{title:'记录有冲突',details:['请核对 @P1。']}]});
  await until(()=>get('abstractDocument').text);
  assert.equal(get('audit').hidden,false);
  get('audit').querySelector('button').onclick();
  assert.equal(get('findBlock').value,'@P1');
  assert.equal(get('blockList').children.length,1);
  assert.match(get('blockList').text,/实验操作 → 摘要/);
  get('findBlock').input('');
  get('sectionFilter').value='moved';
  get('sectionFilter').onchange();
  assert.equal(get('blockList').children.length,1);
  assert.doesNotMatch(get('blockList').text,/P10/);
});

test('read-only check uses its own URL, renders planned clears, and never triggers publish',async()=>{
  const {get,calls}=workspace(async(url,body)=>{
    assert.equal(url,'/api/preview-target');
    assert.ok(!body.keepTargetMetadata);
    assert.equal(body.reuseExistingImages,true);
    return Response.json({previewOnly:true,revision:3,report:{tabName:'虚构纸卡',add:['design'],changed:['results'],
      clear:['results'],metadata:[],preservedSections:['abstract'],imagesToUpload:1,attachmentsToUpload:0,attachmentsSkipped:0}});
  },{current:true,revision:3,name:'纸卡.txt',bundle:paperBundle,blocks:paperBlocks});
  await until(()=>get('document').text);
  get('targetType').value='number';get('targetLabel').hidden=true;
  get('expNum').value='DEMO0001-001';
  await get('checkTarget').onclick();
  assert.match(get('targetPreview').text,/设计/);
  assert.match(get('targetPreview').text,/结果与讨论/);
  assert.match(get('targetPreview').text,/清空/);
  assert.equal(get('targetPreview').hidden,false);
  assert.equal(calls.some(c=>c.url==='/api/publish'),false);
  get('expNum').input('DEMO0001-002');
  assert.equal(get('targetPreview').hidden,true);
});

test('publish forwards snapshot revision, skips duplicates by default and distinguishes receipt reports', async () => {
  const receipts = [
    [{saved:true,receiptConfirmed:true},'已确认'],
    [{saved:true,receiptConfirmed:false,receiptRecovered:true},'会话重连后已通过完整回读确认'],
    [{saved:null,receiptConfirmed:false},'服务端未返回标准回执，已通过完整回读确认内容一致'],
    [{saved:null,receiptConfirmed:false,receiptHttpStatus:500},'鹰谷返回 HTTP 500'],
    [{saved:false,unchanged:true},'未发送保存请求。']
  ];
  let publishes = 0;
  const metrics = {tables:0,images:0,mergedCells:0,thickBorders:0,thinBorders:0,fontSpans:0};
  const {get} = workspace(async (url,body) => {
    assert.equal(url,'/api/publish'); assert.equal(body.revision,14+publishes);
    assert.ok(!body.allowDuplicateAttachmentNames);
    const unchanged=receipts[publishes][0].unchanged===true;
    return Response.json({published:!unchanged,unchanged,revision:15+publishes,report:{...receipts[publishes++][0],
      modulesAdded:0,imagesUploaded:0,attachmentsSkipped:body.allowDuplicateAttachmentNames ? [] : ['纸卡.txt'],
      attachmentsUploaded:body.allowDuplicateAttachmentNames ? 1 : 0,
      readback:{materialRows:1,tables:0,images:0,attachments:1,editors:{procedure:metrics,results:metrics}}}});
  },{current:true,name:'纸卡.txt',revision:14,bundle:paperBundle,blocks:paperBlocks});
  await until(() => get('document').text);
  get('targetLabel').hidden = true;
  get('targetType').value = 'number';
  get('expNum').value = 'N999001-001';
  for (const [i,[,label]] of receipts.entries()) {

    get('expNum').input('N999001-001');
    await get('publish').onclick();
    assert.ok(get('report').text.includes(label),get('message').textContent);
    if(receipts[i][0].unchanged)assert.match(get('reportTitle').text,/未重复保存/);
    assert.ok(get('report').text.includes('已跳过同名文件 纸卡.txt'));
    if(receipts[i][0].saved!==null) {
      assert.match(get('reportLine').textContent,/N999001-001 · 1 项材料 · 跳过 1 个同名附件/);
      assert.doesNotMatch(get('reportLine').textContent,/0 张|0 处|新增 1/);
    }
  }
});

test('manual addresses and model IDs remain editable next to their suggestions across refreshes',async()=>{
  const ids=['deepseek-v4-flash','glm-5.3-flash','fictional-provider'];
  const {get}=workspace(async(url,body)=>{
    assert.equal(url,'/api/models');
    assert.equal(body.ai.apiKey,'fictional-key');
    return Response.json({models:ids});
  });
  assert.equal(get('aiModel').tag,'input');
  assert.equal(get('aiBase').tag,'input');
  assert.equal(get('aiVisionModel').attrs.list,'apiModels');
  assert.deepEqual(get('apiAddresses').children.map(el=>el.value),[
    'https://console.cfff.fudan.edu.cn/token/v1','http://console.cfff.fudan.edu.cn/token/v1']);
  await get('models').onclick();
  assert.equal(get('aiModel').value,'');
  assert.deepEqual(get('apiModels').children.map(el=>el.value),ids);
  get('aiModel').value='glm-5.3-flash';
  await get('models').onclick();
  assert.equal(get('aiModel').value,'glm-5.3-flash');
  assert.deepEqual(get('apiModels').children.map(el=>el.value),ids);
  assert.doesNotMatch(page,/modelList|routingOnly|127\.0\.0\.1|localhost/);
});

test('opening API settings reads only local suggestions and ignores old model replies after switching addresses',async()=>{
  for(const success of [true,false]) {
    const delayed=Promise.withResolvers();
    const source='https://old.invalid/v1';
    const {get,calls}=workspace(async(url,body)=>{
      if(url==='/api/ai-allowlist')return Response.json({allowedBaseUrls:[source]});
      assert.equal(url,'/api/models');
      assert.deepEqual(body,{ai:{provider:'external',enabled:true,baseUrl:source,apiKey:'fictional-old',model:'',visionModel:''}});
      return delayed.promise;
    },{current:false},{enableApi:false});
    get('openSettings').click();
    get('networkSettings').open=true;
    await get('networkSettings').ontoggle();
    assert.equal(get('apiAddresses').children.at(-1).value,source);
    assert.deepEqual(calls.filter(call=>call.url==='/api/ai-allowlist'),
      [{url:'/api/ai-allowlist',method:'GET',body:undefined}]);
    get('aiBase').input(source);
    get('aiKey').input('fictional-old');
    assert.equal(calls.some(call=>call.url==='/api/models'),false);
    const listing=get('models').click();
    await until(()=>calls.some(call=>call.url==='/api/models'));
    get('aiBase').input('https://new.invalid/v1');
    get('aiKey').input('fictional-new');
    get('aiModel').input('new-model');
    delayed.resolve(success?Response.json({models:['stale-model']}):Response.json({error:'stale-error'},{status:400}));
    await listing;
    assert.equal(get('apiModels').children.length,0);
    assert.equal(get('aiModel').value,'new-model');
    assert.equal(get('aiKey').value,'fictional-new');
    assert.doesNotMatch(get('apiNotice').textContent,/stale|已读取/);
    assert.equal(get('useCustomApi').attrs['aria-pressed'],'false');
  }
});

test('opening a paused document and explicitly enabling a stored API never starts processing without a new request',async()=>{
  const baseUrl='https://console.cfff.fudan.edu.cn/token/v1';
  const {get,calls}=workspace(async()=>assert.fail('unexpected service request'),{current:true,
    name:'纸卡.txt',revision:1,bundle:paperBundle,blocks:paperBlocks,keyStatus:{saved:true,baseUrl,model:'glm-5.3-flash'}},
    {enableApi:false});
  await until(()=>get('document').text);
  await get('retryAi').click();
  assert.equal(get('settings').open,true);
  assert.equal(get('networkSettings').open,true);
  assert.match(get('apiNotice').textContent,/启用自选 API/);
  assert.equal(get('aiKey').value,'');
  await get('useCustomApi').click();
  assert.equal(get('settings').open,false);
  assert.equal(get('useCustomApi').attrs['aria-pressed'],'true');
  assert.deepEqual(calls.map(item=>item.url),['/api/credentials/status','/api/ai-key/status','/api/workbench']);
});

test('a remembered key never returns to the field and stays bound to its exact campus address',async()=>{
  const baseUrl='http://console.cfff.fudan.edu.cn/token/v1';
  const {get,calls}=workspace(async(url,body)=>{
    if(url==='/api/ai-key/clear')return Response.json({saved:false,available:true});
    assert.equal(url,'/api/models');
    assert.equal(body.ai.useSavedKey,true);
    assert.ok(!('apiKey' in body.ai));
    return Response.json({models:['glm-5.3-flash']});
  },{current:false,keyStatus:{saved:true,baseUrl,model:'glm-5.3-flash'}},{enableApi:false});
  await until(()=>!get('storedKey').hidden);
  assert.equal(get('useCustomApi').attrs['aria-pressed'],'false');
  assert.equal(calls.some(call=>call.url==='/api/models'),false);
  assert.equal(get('aiKey').value,'');
  assert.equal(get('aiModel').value,'glm-5.3-flash');
  await get('models').onclick();
  get('aiBase').value=baseUrl.replace('http:','https:');
  get('aiBase').onchange();
  assert.equal(get('storedKey').hidden,true);
  await get('models').onclick();
  assert.equal(calls.filter(c=>c.url==='/api/models').length,1);
  get('aiBase').value=baseUrl; get('aiBase').onchange();
  await get('forgetKey').onclick();
  assert.equal(get('storedKey').hidden,true);
  assert.equal(get('aiKey').value,'');
});

test('the effort menu follows model capabilities and restores the selected value on a supported refresh',async()=>{
  const models=['deepseek-v4-flash','glm-5.3-flash','fictional-other'];
  const {get,calls}=workspace(async()=>Response.json({models}));
  const change=model=>{get('aiModel').value=model;get('aiModel').onchange();};
  const options=()=>get('aiEffort').children.map(x=>x.value);
  await until(()=>get('aiEffort').value==='auto');
  assert.deepEqual(options(),['auto','low','high','max']);
  change(models[0]);
  assert.deepEqual(options(),['auto','none','low','high','max']);
  get('aiEffort').value='none';
  change(models[1]);
  assert.equal(get('aiEffort').value,'auto');
  assert.deepEqual(options(),['auto','low','high','max']);
  get('aiEffort').value='high';
  await get('models').onclick();
  assert.equal(calls.find(c=>c.url==='/api/models').body.ai.reasoningEffort,'high');
  assert.equal(get('aiEffort').value,'high');
  change(models[2]);
  assert.deepEqual(options(),['auto']);
  assert.equal(get('aiEffort').value,'auto');
  assert.equal(get('aiEffort').disabled,true);
  change(models[0]);
  assert.equal(get('aiEffort').disabled,false);
});

test('skill, general guidance and bounded tool descriptions are accessible together; unsaved edits survive switching',async()=>{
  const rules={rules:'通用说明',skill:'技能说明',tools:[{function:{name:'place_record',description:'只做预览',parameters:{type:'object'}}}]};
  const {get}=workspace(async(url,body,options)=>{
    assert.equal(url,'/api/agent-rules');
    if(options.method==='GET')return Response.json(rules);
    assert.deepEqual(body,{target:'skill',rules:'当前技能',saveLocal:false});
    return Response.json({...rules,skill:body.rules,customSkill:true});
  });
  const select=view=>{get('ruleView').value=view;get('ruleView').onchange();};
  get('rulesPanel').open=true;await get('rulesPanel').ontoggle();
  get('agentRules').value='暂未应用的通用规则';
  select('skill');
  assert.equal(get('agentRules').hidden,true);
  assert.equal(get('skillRules').value,'技能说明');
  get('skillRules').value='当前技能';
  await get('saveRules').onclick();
  assert.match(get('rulesStatus').textContent,/自定义/);
  select('tools');
  assert.equal(get('ruleOptions').hidden,true);
  assert.match(get('toolList').text,/place_record/);
  assert.match(get('toolList').text,/生成分栏预览/);
  assert.match(get('toolList').text,/只做预览/);
  select('agent');
  assert.equal(get('agentRules').value,'暂未应用的通用规则');
  assert.equal(get('ruleOptions').hidden,false);
});

test('a restored partial record stays flagged on both steps without promising an unavailable batch resume',async()=>{
  const state={current:true,name:'纸卡.txt',revision:2,bundle:paperBundle,blocks:paperBlocks,incomplete:true,resume:null,canUndo:true};
  const {get,document}=workspace(async url=>{
    assert.equal(url,'/api/bundle/undo');
    return Response.json({...state,incomplete:false,revision:3,canUndo:false});
  },state);
  await until(()=>!get('step2').hidden);
  assert.equal(get('partialReview').hidden,false);
  assert.match(get('partialReview').textContent,/待核对/);
  assert.equal(get('resumeRow').hidden,true);
  await document.querySelector('[data-step="3"]').click();
  assert.equal(get('step3').hidden,false);
  assert.equal(get('publishProgressNote').hidden,false);
  assert.match(get('publishProgressNote').textContent,/待核对/);
  await get('backToReview').click();
  assert.equal(get('partialReview').hidden,false);
  await get('undo').click();
  assert.equal(get('partialReview').hidden,true);
  assert.equal(get('publishProgressNote').hidden,true);
});

test('when a browser tab reloads, a paused batch restores its model and instructions without echoing its key',async()=>{
  const preferences={model:'deepseek-v4-flash',reasoningEffort:'high',baseUrl:'https://console.cfff.fudan.edu.cn/token/v1',supplementalNotes:'保留标题'};
  const {get}=workspace(async()=>assert.fail('unexpected call'),{current:true,bundle:paperBundle,blocks:paperBlocks,
    name:'纸卡.pdf',resume:{completedBatches:1,totalBatches:3,preferences},attachments:[],history:[]});
  await until(()=>!get('step2').hidden);
  assert.equal(get('aiModel').value,preferences.model);
  assert.equal(get('aiEffort').value,preferences.reasoningEffort);
  assert.equal(get('aiBase').value,preferences.baseUrl);
  assert.equal(get('supplementalNotes').value,preferences.supplementalNotes);
  assert.equal(get('continueAi').textContent,'继续第 2 批');
});
