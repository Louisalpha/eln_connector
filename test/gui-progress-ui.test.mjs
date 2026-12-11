import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { parseHtml } from '../src/ineln-view.mjs';

const [page, script] = await Promise.all(['index.html', 'app.js'].map(name =>
  readFile(new URL('../ui/' + name, import.meta.url), 'utf8')));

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
    const attr = /^\[([\w-]+)(?:=["']?([\w-]+)["']?)?\](:checked)?$/.exec(selector);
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
  set srcdoc(html) {
    if (this.tag === 'iframe') {
      for (let el = this; el; el = el.parent) assert.equal(el.hidden, false, 'preview rendered inside a hidden section');
    }
    this.frameHtml = html;
  }
  get srcdoc() { return this.frameHtml; }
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
  const element = new Element(node.tag, node.attrs);
  for (const child of node.children) if (typeof child === 'object') element.append(elementTree(child));
  return element;
}
function workspace(mockFetch, state = {current:false}, aiSettings = {baseUrl:'', model:'', hasKey:false}) {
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
  document.createDocumentFragment = () => new Element('#fragment');
  const get = document.getElementById = id => {
    const element = document.querySelector('#' + id);
    assert.ok(element, 'missing page control: ' + id);
    return element;
  };
  const calls = [];
  const fetch = async (url, options) => {
    assert.ok(url.startsWith('/api/'));
    assert.equal(options.headers['X-Local-Token'], 'synthetic-local-token');
    const body = options.headers['Content-Type'] ? JSON.parse(options.body) : undefined;
    calls.push({url, body, method:options.method});
    if (url === '/api/ai-settings' && options.method === 'GET') return Response.json(aiSettings);
    if (url === '/api/credentials/status') return Response.json({saved:false});
    if (url === '/api/workbench') return typeof state === 'function' ? state(options) : Response.json(state);
    return mockFetch(url, body, options);
  };
  runInNewContext(script, {document, fetch, URL:PageURL, Blob, location:{href:'http://127.0.0.1/?token=synthetic-local-token'},
    scrollTo() {}, setInterval, clearInterval, setTimeout, TextDecoderStream, AbortController}, {filename:'ui/app.js'});
  return {get, document, calls, downloads, revoked};
}
async function until(check) {
  for (let n = 0; n < 200; n++) {
    if (check()) return;
    await nextTurn();
  }
  assert.fail('page did not receive the expected event');
}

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
  await until(()=>get('document').srcdoc);
  assert.match(get('logStats').textContent,/已记录 1 条/);
  get('aiBase').value='http://fictional.local/v1';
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
  await until(() => !get('aiBase').disabled);
  for (const mode of document.querySelectorAll('[name=mode]')) mode.checked = mode.value === 'ai';
  get('aiBase').value = 'http://fictional.local/v1';
  get('docx').files = [{name:'fictional.docx', lastModified:1}];
  const processing = get('preview').onclick();
  try {
    await until(() => stream && !get('stopAi').disabled);
    assert.equal(get('step2').hidden, false);
    assert.equal(document.querySelector('.layout').inert, false);
    assert.equal(get('aiPanel').hidden, false);
    assert.match(get('document').srcdoc, /Fold\./);
    assert.ok(document.querySelectorAll('[data-step]').every(button => button.disabled));
    assert.match(get('aiTime').textContent, /已耗时/);
    get('title').input('Manual title');
    get('rows').querySelector('input').input('Edited card');
    assert.equal(get('publish').disabled, true);
    const progress = {batch:1, totalBatches:2, section:'实验步骤', completed:0, total:2};
    event({type:'batch_start', ...progress});
    event({type:'activity',phase:'thinking',chars:15});
    await until(() => /思考.*15/.test(get('aiActivity').textContent));
    event({type:'activity',phase:'writing',chars:40,preview:'Fold carefully.'});
    await until(() => get('aiSnippet').textContent === 'Fold carefully.');
    event({type:'batch_done', ...progress, completed:1, bundle:revision,
      changes:[{section:'实验步骤',before:'Fold.',after:'Fold carefully.',status:'updated'},
        {section:'实验结果',before:'2 cards',after:'2 cards',status:'kept_original',reason:'数值发生变化'}]});
    await until(() => get('document').srcdoc.includes('Fold carefully.'));
    assert.equal(get('title').value, 'Manual title');
    assert.equal(get('keywords').value, 'lantern');
    assert.equal(get('rows').querySelector('input').value, 'Edited card');
    assert.equal(get('aiProgress').value, 1);
    assert.match(get('aiChanges').text, /原稿：Fold\..*AI 润色：Fold carefully\./);
    assert.match(get('aiChanges').text, /自动保护原稿.*数值发生变化/);
    await get('stopAi').onclick();
  } finally {
    try { stream?.close(); } catch (error) { if (error.code !== 'ERR_INVALID_STATE') throw error; }
    await processing;
  }
  assert.match(get('message').textContent, /停止.*保留/);
  assert.equal(get('retryAi').hidden, false);
  assert.equal(get('publish').disabled, false);
  stream = undefined;
  const retry = get('retryAi').onclick();
  await until(() => stream);
  done({type:'done',summary:{updated:0,kept_original:0}});
  await retry;
  assert.equal(calls.filter(call => call.url === '/api/organize/cancel').length, 1);
  const edits = calls.filter(call => call.url === '/api/organize-stream').at(-1).body.edits;
  assert.deepEqual(edits, {title:'Manual title', keywords:'lantern', rows:[['Edited card','','','','','']]});
  assert.match(get('document').srcdoc, /Fold carefully\./);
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
  });
  document.querySelector('[data-step="3"]').onclick();
  assert.equal(get('step3').hidden, false);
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
    ['/api/ai-settings','/api/credentials/status','/api/workbench','/api/auth/test','/api/mfa','/api/mfa/resend','/api/mfa']);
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
  await until(() => !get('aiBase').disabled);
  get('rawNotes').value = '折叠纸卡。末端齐平。';
  get('aiBase').value = 'http://fictional.local/v1';
  get('supplementalNotes').value = '以最后一句观察为准。';
  await get('importText').onclick();
  assert.equal(get('step2').hidden,false);
  assert.equal(get('filename').textContent,'虚构流水账.txt');
  assert.match(get('conversation').text,/确认纸张来源/);
  assert.match(get('document').srcdoc,/折叠纸卡/);
  assert.doesNotMatch(get('document').srcdoc,/末端齐平/);
  assert.match(get('resultsDocument').srcdoc,/末端齐平/);
  assert.match(get('resultsCount').textContent,/1 个/);
  get('findBlock').input('P1'); assert.equal(get('blockList').children.length,1);
  get('blockList').querySelectorAll('button')[1].onclick();
  get('chatScope').value = 'procedure'; get('title').input('纸卡人工标题');
  get('askClassify').onclick(); await get('sendChat').onclick();
  assert.match(get('conversation').text,/已核对/); assert.match(get('chatStatus').textContent,/0 项/);
  assert.equal(get('chatInput').value,'');
  get('findBlock').input(''); await get('blockList').querySelector('button').onclick();
  assert.match(get('resultsCount').textContent,/2 个/); assert.match(get('procedureCount').textContent,/0 个/);
  assert.match(get('document').srcdoc,/（本栏暂无内容）/);
  assert.equal(get('undo').disabled,false);
  await get('undo').onclick();
  assert.match(get('procedureCount').textContent,/1 个/); assert.equal(get('undo').disabled,true);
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

test('re-entering the visible preview repaints both frames and keeps the manual title', async () => {
  const {get,document} = workspace(async () => assert.fail(), {
    current:true,revision:1,name:'纸卡.md',bundle:paperBundle,blocks:paperBlocks
  });
  await until(() => get('document').srcdoc);
  get('title').input('人工标题');
  document.querySelector('[data-step="1"]').onclick();
  // Simulate the lost frame buffers reported in the desktop app.
  get('document').frameHtml = get('resultsDocument').frameHtml = '';
  document.querySelector('[data-step="2"]').onclick();
  assert.match(get('document').srcdoc,/折叠纸卡/);
  assert.match(get('resultsDocument').srcdoc,/末端齐平/);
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
  await until(() => get('document').srcdoc);
  get('aiBase').value = 'http://fictional.local/v1';
  const task = get('retryAi').onclick();
  await until(() => reads === 2);
  assert.equal(get('publish').disabled,true);
  assert.ok(document.querySelectorAll('[data-step]').every(el => el.disabled));
  loading.resolve(Response.json(updated));
  await task;
  assert.equal(get('publish').disabled,false);
  assert.match(get('message').textContent,/连接已中断/);
  assert.match(get('resultsDocument').srcdoc,/已保存的观察/);
});

test('failed stream resync keeps upload disabled even when a form input invalidates the report', async () => {
  let reads = 0;
  const {get} = workspace(async () => new Response(''),() => {
    if (++reads === 1) return Response.json({current:true,name:'纸卡.txt',revision:11,bundle:paperBundle,blocks:paperBlocks});
    throw new Error('fixture connection closed');
  });
  await until(() => get('document').srcdoc);
  get('aiBase').value = 'http://fictional.local/v1';
  await get('retryAi').onclick();
  get('title').input('保留人工标题');
  assert.equal(get('publish').disabled,true);
  assert.match(get('message').textContent,/最新预览同步失败/);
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
  await until(() => get('document').srcdoc);
  get('aiBase').value = 'http://fictional.local/v1';
  const task = get('retryAi').onclick();
  await until(() => stream && !get('stopAi').disabled);
  assert.match(get('stopAi').textContent,/保留整理前原稿/);
  await get('stopAi').onclick();
  await task;
  assert.equal(get('message').textContent,'已停止整理，已保留整理前原稿。');
  assert.match(get('document').srcdoc,/折叠纸卡/);
});

test('publish forwards snapshot revision and duplicate opt-in, and distinguishes three receipt reports', async () => {
  const receipts = [
    [{saved:true,receiptConfirmed:true},'已确认'],
    [{saved:true,receiptConfirmed:false,receiptRecovered:true},'会话重连后已通过完整回读确认'],
    [{saved:null,receiptConfirmed:false},'服务端未返回标准回执，已通过完整回读确认内容一致']
  ];
  let publishes = 0;
  const metrics = {tables:0,images:0,mergedCells:0,thickBorders:0,thinBorders:0,fontSpans:0};
  const {get} = workspace(async (url,body) => {
    assert.equal(url,'/api/publish'); assert.equal(body.revision,14+publishes);
    assert.equal(body.allowDuplicateAttachmentNames,publishes === 1);
    return Response.json({published:true,revision:15+publishes,report:{...receipts[publishes++][0],
      modulesAdded:0,imagesUploaded:0,attachmentsSkipped:body.allowDuplicateAttachmentNames ? [] : ['纸卡.txt'],
      attachmentsUploaded:body.allowDuplicateAttachmentNames ? 1 : 0,
      readback:{materialRows:1,tables:0,images:0,attachments:1,editors:{procedure:metrics,results:metrics}}}});
  },{current:true,name:'纸卡.txt',revision:14,bundle:paperBundle,blocks:paperBlocks});
  await until(() => get('document').srcdoc);
  get('targetLabel').hidden = true;
  get('targetType').value = 'number';
  get('expNum').value = 'N999001-001';
  for (const [i,[,label]] of receipts.entries()) {
    get('allowDuplicateAttachments').checked = i === 1;
    get('expNum').input('N999001-001');
    await get('publish').onclick();
    assert.ok(get('report').text.includes(label),get('message').textContent);
    assert.equal(get('report').text.includes('已跳过同名文件：纸卡.txt'),i !== 1);
  }
});

test('AI allowlist panel lazy-loads on expand, saves updates and refreshes datalist options', async () => {
  const defaults = ['http://console.cfff.fudan.edu.cn/token/v1', 'https://console.cfff.fudan.edu.cn/token/v1'];
  const custom = ['https://school.example.invalid/token/v1'];
  const {get, calls} = workspace(async (url, body, options) => {
    if (url === '/api/ai-allowlist') {
      if (options.method === 'GET' || body.reset) return Response.json({allowedBaseUrls: defaults, custom: false});
      assert.deepEqual(body, {text: custom[0], saveLocal: true});
      return Response.json({allowedBaseUrls: custom, custom: true});
    }
    assert.fail('unexpected API call ' + url);
  });
  await until(() => calls.length >= 3);
  assert.deepEqual(calls.map(c => c.url), ['/api/ai-settings','/api/credentials/status', '/api/workbench']);
  get('allowlistPanel').open = true;
  await get('allowlistPanel').ontoggle();
  assert.match(get('aiAllowlist').value, /console\.cfff\.fudan\.edu\.cn/);
  assert.equal(get('aiAllowlist').disabled, false);
  get('aiAllowlist').value = custom[0];
  get('saveAllowlistLocal').checked = true;
  await get('saveAllowlist').onclick();
  assert.match(get('allowlistStatus').textContent, /自定义/);
  assert.deepEqual(get('aiBaseList').children.map(option => option.value), ['http://127.0.0.1:8000/v1', custom[0]]);
  await get('resetAllowlist').onclick();
  assert.match(get('allowlistStatus').textContent, /默认白名单/);
  assert.deepEqual(get('aiBaseList').children.map(option => option.value), ['http://127.0.0.1:8000/v1', ...defaults]);
});

test('import page restores protected settings, autosaves edits, and forgets the key on address change', async () => {
  const original = {baseUrl:'https://old.example/v1', model:'model-1', hasKey:true};
  const writes = [];
  const {get} = workspace(async (url, body) => {
    assert.equal(url, '/api/ai-settings');
    writes.push(body);
    return Response.json(body.clear ? {baseUrl:'', model:'', hasKey:false} :
      {baseUrl:body.baseUrl, model:body.model, hasKey:body.useSavedKey || !!body.apiKey});
  }, undefined, original);
  await until(() => !get('aiBase').disabled);
  assert.equal(get('aiBase').value, original.baseUrl);
  assert.equal(get('aiKey').value, '');
  assert.match(get('aiKey').placeholder, /已保存/);
  assert.equal(get('aiModel').value, original.model);
  get('aiModel').input('model-2');
  await get('aiModel').onchange();
  assert.equal(writes[0].useSavedKey, true);
  get('aiKey').input('fake-old-secret');
  get('aiBase').input('https://new.example/v1');
  await get('aiBase').onchange();
  assert.equal(writes[1].useSavedKey, false);
  assert.equal(writes[1].apiKey, '');
  get('aiKey').input('fake-new-secret');
  await get('aiKey').onchange();
  assert.equal(writes[2].apiKey, 'fake-new-secret');
  assert.equal(get('aiKey').value, '');
  await get('clearAiSettings').click();
  assert.equal(writes[3].clear, true);
  assert.equal(get('aiBase').value, '');
  assert.equal(get('aiModel').value, '');
  assert.equal(get('aiKey').placeholder, '');
});
