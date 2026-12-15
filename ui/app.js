const $ = id => document.getElementById(id);
const token = new URL(location.href).searchParams.get('token') || '';
const names = ['名称', '批号', '规格', '货号 / 型号', '生产厂家', '备注'];
let imported = false;
let working = false;
let aiRunning = false;
let fileIds = [];
let testedConnection = false;
let canUndo = false;
let serverEdits;
let currentBundle, currentRevision, currentSourceId;
let previewSynchronized = true;
let blocks = {procedureBlocks:[], resultsBlocks:[]};
const editedDuringAi = new Set();
let rendered={},displayFields={},displayLabels={},issues=[];
let resume,editing,textMode=false,selectedFile=null,savedAddress='',page=1;
let progressState='',modelAvailable=true;
const sectionLabels = {abstract:'摘要',purpose:'目的（摘要）',design:'设计（摘要）',procedure:'实验操作',
  results:'结果与讨论',conclusion:'结论（结果）',references:'文献（结果）'};
const sections=Object.keys(sectionLabels);
const native=['abstract','procedure','results'];
const initialSection={A:'abstract',O:'purpose',D:'design',P:'procedure',R:'results',C:'conclusion',F:'references'};
const destinations={abstract:'abstract',purpose:'abstract',design:'abstract',procedure:'procedure',
  results:'results',conclusion:'results',references:'results'};
const viewId=s=>s==='procedure'?'document':s+'Document';
const option=(value,label)=>{
  const el=document.createElement('option'); el.value=value; el.textContent=label; return el;
};
for (const s of native) {
  $('chatScope').append(option(({abstract:'overview',results:'discussion'})[s] || s,sectionLabels[s]));
  $('sectionFilter').append(option(s,sectionLabels[s]));
}
function openDialog(id,focus) {
  if (!$(id).open) $(id).showModal();
  if (focus) $(focus).focus();
}
$('openSettings').onclick=()=>openDialog('settings');
$('closeSettings').onclick=()=>$('settings').close();
$('openEditor').onclick=()=>{renderBlockList();openDialog('editor','findBlock');};
$('closeEditor').onclick=()=>$('editor').close();
$('openChat').onclick=()=>openDialog('chatPanel','chatInput');
$('closeChat').onclick=()=>$('chatPanel').close();
for (const id of ['settings','editor','chatPanel']) $(id).addEventListener('click',e=>{
  if(e.target!==$(id))return;
  const {left,right,top,bottom}=$(id).getBoundingClientRect();
  if(e.clientX<left||e.clientX>right||e.clientY<top||e.clientY>bottom) $(id).close();
});

function updateResume(progress) {
  resume=progress;
  if (aiRunning) return;
  const paused=Boolean(resume || progressState);
  $('aiPanel').hidden=!paused;
  $('resumeRow').hidden=!paused;
  $('restartAi').hidden=!resume;
  $('retryAi').hidden=paused;
  $('aiProgress').hidden=!paused || !resume;
  $('aiTime').textContent='';
  $('publishProgressNote').hidden=!paused;
  $('publishProgressNote').textContent=paused?'AI 整理未完成，将保存当前预览。':'';
  if (!paused) return;
  $('aiProgressLabel').textContent=progressState || '整理已暂停';
  $('aiActivity').textContent='';
  $('resumeInfo').textContent=resume?'已完成 '+resume.completedBatches+' / '+resume.totalBatches+' 批，未处理部分保留原文。':'原稿已保留。';
  $('continueAi').textContent=resume?'继续第 '+(resume.completedBatches+1)+' 批':'重试';
  if(resume) { $('aiProgress').max=resume.totalBatches; $('aiProgress').value=resume.completedBatches; }
}
function bodyHtml(bundle,s) {
  return displayFields[s+'Html'] ?? bundle[s+'Html'] ?? '';
}
// A short record already shows the section titles. A sticky shortcut row is
// useful when the paper grows beyond a screen, including after images load.
if (typeof ResizeObserver==='function') {
  const syncMap=()=>{
    const height=$('recordBody').offsetHeight;
    $('sectionNavigation').hidden=height<=window.innerHeight;
  };
  new ResizeObserver(syncMap).observe($('recordBody'));
  window.addEventListener('resize',syncMap);
  syncMap();
}
function drawEditors(bundle,force=false) {
  for (const s of native) {
    const html=bodyHtml(bundle,s);
    $(s+'Card').hidden=s==='abstract' && !html.trim();
    if (force || rendered[s]!==html) renderPreview(viewId(s),html,bundle.media);
    rendered[s]=html;
  }
  updateLayout();
}
function updateLayout() {
  if (!currentBundle) return;
  const names=[$('abstractCard').hidden?'':'摘要','材料与仪器','实验操作','结果与讨论'].filter(Boolean);
  $('publishLayout').textContent=names.join(' · ');
  $('saveTitle').textContent=$('title').value.trim() || $('filename').textContent;
  const nav=$('sectionNavigation');
  nav.replaceChildren();
  for (const s of ['abstract','materials','procedure','results']) {
    if ($(s+'Card').hidden) continue;
    const jump=document.createElement('button');
    jump.textContent=s==='materials'?'材料与仪器':sectionLabels[s];
    jump.onclick=()=>{
      $(s+'Card').scrollIntoView?.({block:'start'});
      if(s!=='materials') $(viewId(s)).focus({preventScroll:true});
    };
    nav.append(jump);
  }
}
function renderIssues() {
  const panel=$('audit'),list=panel.querySelector('ul');
  list.replaceChildren();
  panel.hidden=aiRunning || !issues.length;
  if (panel.hidden) return;
  $('reviewSummary').textContent=issues.length===1 ? issues[0].title+'，查看详情' : issues.length+' 类内容需要确认';
  const ids=new Set(sections.flatMap(s=>(blocks[s+'Blocks']||[]).map(b=>b.id)));
  for(const issue of issues) for(const detail of issue.details) {
    const li=document.createElement('li');
    li.textContent=detail;
    for(const id of new Set(Array.from(detail.matchAll(/@([AODPRCF][1-9]\d*)\b/g),m=>m[1]))) {
      if(!ids.has(id))continue;
      const jump=document.createElement('button');
      jump.textContent='定位 '+id;
      jump.onclick=()=>{
        $('sectionFilter').value='';
        $('findBlock').value='@'+id;
        renderBlockList();
        openDialog('editor');
      };
      li.append(jump);
    }
    list.append(li);
  }
}
function showServiceHint() {
  const address=$('aiBase').value;
  const insecure=address.startsWith('http:');
  const saved=Boolean(savedAddress && savedAddress===address);
  $('storedKey').hidden=!saved;
  $('enterKey').hidden=saved;
  $('rememberKey').hidden=!modelAvailable;
  $('serviceHint').textContent=insecure?'复旦 CFFF · HTTP 传输未加密，请在获准的校内网络使用。':'复旦 CFFF · 整理时将原文发给校内模型。';
  $('addressHint').textContent=(insecure?'HTTP 不加密正文和 Key。':'HTTPS 需要校内服务提供有效证书。')+
    (savedAddress && !saved?' 此地址不会使用另一个地址保存的 Key。':'');
}
function keyStatus(result,restore=false) {
  savedAddress=result.saved?result.baseUrl:'';
  modelAvailable=result.available!==false;
  if(restore && savedAddress) {
    $('aiBase').value=savedAddress;
    if(result.model) {
      const list=$('aiModel');
      if(![...list.children].some(item=>item.value===result.model)) list.append(option(result.model,result.model));
      list.value=result.model;
    }
  }
  if(!restore || savedAddress)$('aiKey').value='';
  updateEffort();
  showServiceHint();
}
function updateEffort(previous=$('aiEffort').value) {
  const model=$('aiModel').value;
  const choices=[['auto','自动']];
  const selectable=!model || ['deepseek-v4-flash','glm-5.3-flash'].includes(model);
  if(model==='deepseek-v4-flash')choices.push(['none','关闭']);
  if(selectable)choices.push(['low','低'],['high','高'],['max','最高']);
  const effort=$('aiEffort');
  effort.replaceChildren(...choices.map(([id,title])=>option(id,title)));
  effort.value=choices.some(([id])=>id===previous)?previous:'auto';
  effort.disabled=!selectable;
  effort.title=selectable?'自动沿用校内服务设置。强度越高，等待可能越久。':'此模型沿用服务默认设置';
}
$('aiModel').onchange=()=>updateEffort();
function modelsList(ids,selected='') {
  const models=[...new Set(ids.filter(x=>typeof x==='string' && x.trim()))];
  $('aiModel').replaceChildren(option('','自动选择'),...models.map(id=>option(id,id)));
  $('aiModel').value=models.includes(selected)?selected:'';
  updateEffort();
  return models.length;
}
$('aiBase').onchange=()=>{
  $('aiKey').value='';
  modelsList(['deepseek-v4-flash','glm-5.3-flash']);
  showServiceHint();
};
showServiceHint();

function updateLogStats(summary) {
  if (!summary || ![summary.total,summary.warnCount,summary.errorCount].every(Number.isSafeInteger)) return;
  const label = '已记录 ' + summary.total + ' 条 · 告警/错误 ' + (summary.warnCount + summary.errorCount) + ' 条';
  if ($('logStats').textContent !== label) $('logStats').textContent = label;
}
async function exportLogs(scope) {
  const status = $('logExportStatus');
  try {
    const response = await fetch('/api/logs?scope=' + scope,{method:'GET',headers:{'X-Local-Token':token},
      redirect:'error',credentials:'omit'});
    if (!response.ok) throw new Error();
    const result = await response.json();
    if (!result.ok || result.scope !== scope || typeof result.content !== 'string' ||
        !/^鹰谷助手日志-(?:全部|告警与错误)-[\dTZ.-]+\.log$/.test(result.fileName)) throw new Error();
    updateLogStats(result.summary);
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([result.content],{type:'text/plain;charset=utf-8'}));
    try {
      link.download = result.fileName;
      document.body.append(link);
      link.click();
    } finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href),0);
    }
    status.textContent = '已请求下载' + (scope === 'all' ? '全部日志。' : '告警与错误日志。');
  } catch { status.textContent = '日志导出失败，请重试。'; }
}
$('exportAllLogs').onclick = () => exportLogs('all');
$('exportWarnLogs').onclick = () => exportLogs('warn');

let notification;
function message(text,error=false) {
  clearTimeout(notification);
  const status=$('message');
  status.textContent=text;
  status.dataset.error=String(error);
  if ($('mfa').open) $('mfaStatus').textContent=text;
  if(text && !working) notification=setTimeout(()=>{status.textContent='';},error?8500:2800);
}
async function request(route, body, file, method = 'POST', extraHeaders = {}) {
  const headers = { 'X-Local-Token': token, ...extraHeaders };
  if (file) {
    headers['X-File-Name'] = encodeURIComponent(file.name);
    headers['X-Last-Modified'] = String(file.lastModified);
  } else if (method === 'POST') headers['Content-Type'] = 'application/json';
  const response = await fetch('/api/' + route, { method, headers,
    body: method === 'GET' ? undefined : file || JSON.stringify(body || {}), redirect: 'error', credentials: 'omit' });
  const result = await response.json();
  const counts = response.headers.get('X-Log-Stats');
  if (counts) {
    try { updateLogStats(JSON.parse(counts)); } catch { /* A malformed diagnostics header cannot block the action. */ }
  } else updateLogStats(result.logSummary);
  if (!response.ok) {
    if (response.status === 409 && result.error === '预览内容已变更，请先核对最新预览后再操作。') {
      previewSynchronized = false;
      $('publish').disabled = true;
      step(2);
      await refreshWorkbench();
      invalidateReport();
    }
    throw new Error(result.error || '请求失败。');
  }
  return result;
}
function run(callback, status = '') {
  return async event => {
    event?.preventDefault();
    if (working) return;
    working = true;
    $('targetType').disabled = true;
    const button=event?.currentTarget;
    button?.setAttribute('aria-busy','true');
    message(status);
    try { await ready; await callback(event); }
    catch (error) { message(error.message || '操作失败。', true); }
    finally {
      working=false; $('targetType').disabled=false;
      button?.removeAttribute('aria-busy');
      if ($('message').textContent) message($('message').textContent,$('message').dataset.error==='true');
    }
  };
}
function step(n) {
  if (!imported && n!==1) return;
  page=n;
  for (const button of document.querySelectorAll('[data-step]')) {
    const index=Number(button.dataset.step);
    button.disabled=!imported && index!==1;
    if(index===n)button.setAttribute('aria-current','step');
    else button.removeAttribute('aria-current');
    button.dataset.done=String(index<n && imported);
    $('step'+index).hidden=index!==n;
  }
  message('');
  if(n===2 && currentBundle)drawEditors(currentBundle,true);
  if(n===2 && !aiRunning)updateResume(resume);
  if(n===3){updateLayout();updateTargetAction();}
  scrollTo(0,0);
}
document.querySelectorAll('[data-step],[data-go]').forEach(button => {
  button.onclick = () => { if (!working) step(Number(button.dataset.step || button.dataset.go)); };
});
function row(values = []) {
  const tr = $('rows').insertRow();
  for (const [index, name] of names.entries()) {
    const input = document.createElement('input');
    input.setAttribute('aria-label', name);
    input.value = values[index] ?? '';
    tr.insertCell().append(input);
  }
  const remove = document.createElement('button');
  remove.textContent = '×';
  remove.className='quiet'; remove.setAttribute('aria-label','移除材料');
  remove.onclick = () => { editedDuringAi.add('materialsRows'); tr.remove(); syncUndo(); showRows(); invalidateReport(); };
  tr.insertCell().append(remove);
}
function showBundle(bundle, duringAi = false) {
  currentBundle = bundle;
  for (const key of ['title','keywords']) {
    if (!duringAi || !editedDuringAi.has(key)) $(key).value = bundle.metadata[key] ?? '';
  }
  if (!duringAi || !editedDuringAi.has('materialsRows') && JSON.stringify(currentEdits().rows) !== JSON.stringify(bundle.materialsRows)) {
    $('rows').replaceChildren();
    bundle.materialsRows.forEach(row);
  }
  drawEditors(bundle,!duringAi);
  showRows();
}
function showRows() {
  const empty=$('rows').rows.length===0;
  $('emptyRows').hidden=!empty;
  $('materialTable').hidden=empty;
}
const previewTags = new Set('p h1 h2 h3 h4 h5 h6 span b strong i em u s sub sup br ol ul li blockquote figure figcaption table caption thead tbody tfoot tr th td img pre code'.split(' '));
function renderPreview(id, html, media = []) {
  const template = document.createElement('template');
  template.innerHTML = html.trim() || '<p>（本栏暂无内容）</p>';
  const images = new Map(media.map(item => [item.mediaPath, item]));
  const fragment = document.createDocumentFragment();
  // Create passive nodes in the page. Never attach a node or an arbitrary
  // attribute from the imported HTML to the workbench.
  function copyChildren(source, target) {
    for (const node of source.childNodes) {
      if (node.nodeType === 3) { target.append(document.createTextNode(node.data)); continue; }
      if (node.nodeType !== 1) continue;
      const tag = node.localName;
      if (!previewTags.has(tag)) {
        if (['div','section','a','article','main','font','small','mark'].includes(tag)) copyChildren(node,target);
        continue;
      }
      const element = document.createElement(tag);
      if (tag === 'img') {
        const src = node.getAttribute('src');
        const item = images.get(src) || (src?.startsWith('data:image/') &&
          media.find(m => src === 'data:' + m.mimeType + ';base64,' + m.base64));
        if (item && /^image\/[a-z0-9.+-]+$/i.test(item.mimeType)) element.src = 'data:' + item.mimeType + ';base64,' + item.base64;
        element.alt = node.getAttribute('alt') || '文档配图';
      } else if (tag === 'td' || tag === 'th') {
        for (const key of ['rowspan','colspan']) {
          const value = node.getAttribute(key);
          if (/^[1-9]\d{0,3}$/.test(value)) element.setAttribute(key,value);
        }
      }
      copyChildren(node,element);
      target.append(element);
    }
  }
  copyChildren(template.content,fragment);
  $(id).replaceChildren(fragment);
}
function displayDocument(result, preserveEdits = false) {
  updateLogStats(result.logSummary);
  if (result.reuseMedia && result.bundle) result.bundle.media=currentBundle?.media ?? [];
  if (Object.hasOwn(result,'resume') || result.current) updateResume(result.resume);
  if (Number.isInteger(result.revision)) {
    currentRevision = result.revision;
    if (result.current && result.bundle) previewSynchronized = true;
  }
  if (result.sourceId !== undefined) currentSourceId = result.sourceId;
  if (result.bundle) {
    displayFields=result.displayFields || {};
    displayLabels=result.displayLabels || {};
    issues=result.issues || [];
    const {metadata, materialsRows} = result.bundle;
    serverEdits = {title:String(metadata.title ?? ''), keywords:String(metadata.keywords ?? ''),
      rows:materialsRows.map(cells => names.map((_, i) => String(cells[i] ?? '')))};
    showBundle(result.bundle, preserveEdits);
  }
  if (result.blocks) {
    blocks = result.blocks;
    if ($('editor').open) renderBlockList();
  }
  if (result.bundle) renderIssues();
  if (typeof result.canUndo === 'boolean') canUndo = result.canUndo;
  syncUndo();
  if (Array.isArray(result.history)) {
    const conversation = $('conversation');
    conversation.replaceChildren();
    for (const entry of result.history) {
      const bubble = document.createElement('article'), name = document.createElement('strong'), content = document.createElement('p');
      bubble.className = entry.role === 'user' ? 'bubble user' : 'bubble';
      name.textContent = entry.role === 'user' ? '我' : 'AI';
      content.textContent = entry.content;
      bubble.append(name, content);
      conversation.append(bubble);
    }
    conversation.scrollTop = conversation.scrollHeight;
  }
}
function renderBlockList() {
  const list = $('blockList'), filter = $('findBlock').value.trim().toLowerCase().replace(/^@/,'');
  const chosen=$('sectionFilter').value;
  const position=list.scrollTop;
  list.replaceChildren();
  const moved=sections.reduce((count,s)=>count+(blocks[s+'Blocks']||[]).filter(b=>initialSection[b.id?.[0]] && destinations[initialSection[b.id[0]]]!==destinations[s]).length,0);
  $('movedCount').textContent=chosen==='moved' ? '共 '+moved+' 段跨栏移动' : '';
  for(const destination of native) {
    if(chosen && chosen!=='moved' && chosen!==destination)continue;
    const label=sectionLabels[destination];
    const group=sections.filter(s=>destinations[s]===destination).flatMap(s=>blocks[s+'Blocks']||[])
      .filter(b=>displayLabels[b.id]!=='');
    for (const [i,block] of group.entries()) {
      const from=initialSection[block.id?.[0]];
      const relocated=from && destinations[from]!==destination;
      if (chosen==='moved' && !relocated) continue;
      const preview = [displayLabels[block.id]??block.text,block.caption,block.columns?.join(' · '),block.alt].filter(Boolean).join(' ');
      const cells = block.rows?.map(cells => cells.join(' · ')).join('\n') || '';
      if (/^@[AODPRCF]\d+$/i.test($('findBlock').value.trim()) ? block.id.toLowerCase()!==filter :
          !(block.id + ' ' + label+' '+preview + ' ' + cells).toLowerCase().includes(filter)) continue;
      const li=document.createElement('li'),item=document.createElement('details'),summary=document.createElement('summary');
      const meta=document.createElement('small'),text=document.createElement('span'),tools=document.createElement('div');
      item.setAttribute('name','editing-block');
      meta.textContent=(relocated?sectionLabels[destinations[from]]+' → ':'')+label+' · '+block.id;
      text.textContent=preview.slice(0,140)+(preview.length>140?'…':'') || (block.kind==='figure'?'图片':'表格');
      summary.append(meta,text);
      const select=document.createElement('select');
      select.setAttribute('aria-label',block.id+' 目标栏目');
      for (const s of native) if (s!==destination) select.append(option(s,sectionLabels[s]));
      select.value=destination==='procedure'?'results':'procedure';
      select.disabled=aiRunning;
      const submit=extra=>run(async()=>{
        editedDuringAi.clear();
        const result=await request('blocks/move',{revision:currentRevision,blockId:block.id,nativeView:true,edits:currentEdits(),...extra});
        displayDocument(result,true); invalidateReport();
        $('movedCount').textContent='已移动 '+block.id+'，可撤销。';
      })();
      const button=(title,action,disabled=aiRunning)=>{
        const b=document.createElement('button');
        b.textContent=title; b.disabled=disabled; b.onclick=action;
        b.setAttribute('aria-label',block.id+' '+title);
        return b;
      };
      const move=button('移至',()=>submit({section:select.value}));
      const cite=button('引用 @'+block.id,()=>{
        $('editor').close(); $('chatScope').value='all';
        $('chatInput').value += ' @'+block.id+' '; openDialog('chatPanel','chatInput');
      },false);
      const edit=button(['heading','paragraph'].includes(block.kind)?'编辑':'改图表标题',()=>{
        editing={blockId:block.id,revision:currentRevision};
        $('blockTitle').textContent='编辑 '+label+' · '+block.id;
        $('blockError').textContent='';
        $('blockText').value=displayLabels[block.id] ?? block.text ?? block.caption ?? '';
        $('blockEditor').showModal();
        $('blockText').focus();
      });
      const up=button('上移',()=>submit({section:destination,direction:'up'}),aiRunning||i===0);
      const down=button('下移',()=>submit({section:destination,direction:'down'}),aiRunning||i===group.length-1);
      tools.append(edit,cite,up,down,select,move);
      if (block.kind==='heading') tools.append(button('整节移动',()=>submit({section:select.value,withChildren:true})));
      item.append(summary,tools);
      if (filter===block.id.toLowerCase()) item.open=true;
      li.append(item);
      list.append(li);
    }
  }
  if (!list.children.length) $('movedCount').textContent='没有符合条件的段落。';
  list.scrollTop=position;
}
$('sectionFilter').onchange=renderBlockList;
$('cancelBlock').onclick=()=>{editing=null;$('blockEditor').close();};
$('blockForm').onsubmit=run(async()=>{
  if (!editing) return;
  try {
    const result=await request('blocks/edit',{...editing,edits:currentEdits(),text:$('blockText').value});
    editing=null;
    $('blockEditor').close();
    displayDocument(result); invalidateReport();
    $('movedCount').textContent='修改已应用，可撤销。';
  } catch (error) { $('blockError').textContent=error.message; }
});
$('findBlock').oninput = renderBlockList;
function aiConfig() {
  const baseUrl=$('aiBase').value.trim();
  const useSavedKey=Boolean(savedAddress && savedAddress===baseUrl);
  return {enabled:true,campusOnly:true,baseUrl,model:$('aiModel').value.trim(),reasoningEffort:$('aiEffort').value || 'auto',
    ...(useSavedKey?{useSavedKey:true}:{apiKey:$('aiKey').value.trim()})};
}
function requireKey() {
  const ai=aiConfig();
  if(!ai.baseUrl)throw new Error('请先选择校内服务地址。');
  if(!ai.useSavedKey && !ai.apiKey) {
    if ($('chatPanel').open) $('chatPanel').close();
    step(1); $('aiKey').focus();
    throw new Error('请填写校内 API Key，或选择“仅本机预览”。');
  }
  return ai;
}
$('rememberKey').onclick=run(async()=>{
  const ai=requireKey();
  const saved=await request('ai-key/save',{baseUrl:ai.baseUrl,apiKey:ai.apiKey,model:ai.model});
  keyStatus(saved);
  message('已为当前系统账号加密保存。');
});
$('forgetKey').onclick=run(async()=>{
  keyStatus(await request('ai-key/clear'));
  $('aiKey').focus();
  message('已清除这台电脑保存的校内 Key。');
});
$('models').onclick=run(async()=>{
  const ai=requireKey();
  const {models}=await request('models',{ai});
  if(!models?.length)throw new Error('没有读到可用模型。请检查校内 Key 和地址。');
  const count=modelsList(models,ai.model);
  $('aiModel').focus();
  message('已读取 '+count+' 个模型，点击下拉框即可切换。');
},'正在读取校内模型…');
function currentEdits() {
  return {title:$('title').value, keywords:$('keywords').value,
    rows:[...$('rows').rows].map(tr => [...tr.querySelectorAll('input')].map(input => input.value))};
}
function syncUndo() {
  const manuallyEdited = serverEdits && JSON.stringify(serverEdits) !== JSON.stringify(currentEdits());
  $('undo').disabled = aiRunning || !(canUndo || manuallyEdited);
}
for (const [id, field] of [['title','title'], ['keywords','keywords'], ['rows','materialsRows']]) {
  $(id).addEventListener('input', () => { editedDuringAi.add(field); syncUndo(); });
}

function renderAiEvent(event, chat) {
  let label='';
  if (event.type==='retry_wait') {
    const why={RATE_LIMIT:'暂时限流',UPSTREAM:'服务繁忙',INCOMPLETE_STREAM:'回复中断',NETWORK:'连接中断'};
    label=event.waitMs>0 ? (why[event.reason]??'服务繁忙')+'，'+Math.ceil(event.waitMs/1000)+' 秒后重试' : '正在重试';
  } else if (event.type==='split') label='已缩小本批内容，正在继续';
  else if (event.type==='compatibility') label=event.reason==='EFFORT'?'此接口将使用默认思考强度':'正在调整请求参数';
  else if (event.type==='activity') label=event.phase==='thinking'?'正在思考':event.phase==='organizing'?'正在整理':'正在生成';
  else if (event.type==='tool_fallback') label='正在核对分栏';
  else if (event.type==='batch_start') label='正在处理';
  if (label) {
    const el=$(chat?'chatStatus':'aiActivity');
    if (el.textContent!==label) el.textContent=label;
  }
  if (event.type==='batch_start'||event.type==='batch_done') {
    $('aiProgress').max=event.total||1;
    if(event.completed>0) $('aiProgress').value=event.completed;
    else $('aiProgress').removeAttribute('value');
    $('aiProgressLabel').textContent=event.totalBatches>1 ? '正在整理第 '+event.batch+' / '+event.totalBatches+' 批':'正在整理';
    if(event.type==='batch_done')displayDocument(event,true);
  }
}

async function organizePreview(chat=false,retry=false,restart=false) {
  const ai=requireKey();
  const prompt=$('chatInput').value.trim();
  if(chat && !prompt){$('chatStatus').textContent='请输入修改要求。';return;}
  const targetBlockIds=[...new Set(Array.from(prompt.matchAll(/@([AODPRCF]\d+)\b/gi),m=>m[1].toUpperCase()))];
  const body=chat?{message:prompt,scope:$('chatScope').value,targetBlockIds,ai}:
    {mode:'structure',supplementalNotes:$('supplementalNotes').value.trim(),ai};
  Object.assign(body,{edits:currentEdits(),revision:currentRevision,progressOnly:true});
  if (retry) body.retry=true;
  if (retry && resume && !restart) body.resume=true;
  if (restart) body.restart=true;
  aiRunning=true;
  if(!chat) progressState='';
  invalidateReport();
  const controls=[...document.querySelectorAll('[data-go],[data-step],#openEditor,#openChat,#aiBase,#preview,#publish,#retryAi,#sendChat,#undo,#checkTarget,#continueAi,#restartAi')];
  const previous=controls.map(el=>el.disabled);
  controls.forEach(el=>{el.disabled=true;});
  editedDuringAi.clear();
  message('');
  $('audit').hidden=true;
  $('aiPanel').hidden=chat;
  $('resumeRow').hidden=true;
  $('publishProgressNote').hidden=true;
  $('aiProgressLabel').textContent='正在整理';
  $('aiProgress').hidden=false;
  $('aiProgress').removeAttribute('value');
  $('aiProgress').max=1;
  $('retryAi').hidden=true;
  $('stopAi').hidden=chat;
  $('stopChat').hidden=!chat;
  $('stopAi').disabled=$('stopChat').disabled=true;
  $('chatStatus').textContent=chat?'正在处理…':'';
  $('aiActivity').textContent='连接校内模型';
  const start=Date.now();
  let retryClock;
  const tick=()=>{
    const now=Date.now();
    $('aiTime').textContent='已耗时 '+Math.floor((now-start)/1000)+' 秒';
    if (retryClock) {
      const waitMs=retryClock.until-now;
      renderAiEvent({type:'retry_wait',reason:retryClock.reason,waitMs},chat);
      if(waitMs<=0)retryClock=null;
    }
  };
  tick();
  const timer=setInterval(tick,1000),stream=new AbortController();
  let terminal=false;
  try {
    const response=await fetch(chat?'/api/ai/chat-stream':'/api/organize-stream',{method:'POST',redirect:'error',credentials:'omit',signal:stream.signal,
      headers:{'Content-Type':'application/json','X-Local-Token':token},body:JSON.stringify(body)});
    if (!response.ok) {
      const problem=await response.json();
      terminal=response.status!==409;
      throw new Error(problem.error || '无法开始 AI 整理。');
    }
    $('stopAi').disabled=$('stopChat').disabled=false;
    const reader=response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer='';
    for (;;) {
      const chunk=await reader.read();
      if(chunk.done)break;
      buffer+=chunk.value;
      let end;
      while((end=buffer.indexOf('\n'))>=0) {
        const event=JSON.parse(buffer.slice(0,end));
        buffer=buffer.slice(end+1);
        updateLogStats(event.logSummary);
        retryClock=event.type==='retry_wait' && event.waitMs>0 ? {until:Date.now()+event.waitMs,reason:event.reason} : null;
        if(!['error','cancelled','done'].includes(event.type)){renderAiEvent(event,chat);continue;}
        displayDocument(event,true);
        terminal=true;
        if(event.type==='error') throw new Error(event.message);
        if(event.type==='cancelled') {
          if(chat)$('chatStatus').textContent='对话已停止。';
          else progressState=resume?'整理已暂停':'已停止整理';
        } else if(chat) {
          if($('chatInput').value.trim()===prompt)$('chatInput').value='';
          $('chatStatus').textContent=event.appliedCount?'已应用到预览，可撤销。':'';
          if(event.appliedCount)progressState='';
        } else {
          progressState='';
          resume=null;
          if(!issues.length)message('整理完成。');
        }
      }
    }
    if(!terminal)throw new Error('整理连接中断。');
  } catch(error) {
    let why=error.message || '整理失败。';
    if(!terminal) {
      stream.abort();
      previewSynchronized=false;
      try {await refreshWorkbench(true);}
      catch {why='无法同步最新预览。请刷新工作台后再保存。';}
    }
    if(chat)$('chatStatus').textContent=why;
    else progressState=why;
  } finally {
    stream.abort();
    clearInterval(timer);
    aiRunning=false;
    controls.forEach((el,i)=>{el.disabled=previous[i];});
    $('stopAi').hidden=$('stopChat').hidden=true;
    syncUndo();updateResume(resume);renderIssues();invalidateReport();
    if ($('editor').open)renderBlockList();
  }
}
$('retryAi').onclick=run(()=>organizePreview(false,true));
$('continueAi').onclick=run(()=>organizePreview(false,true));
$('restartAi').onclick=run(()=>organizePreview(false,true,true));
$('sendChat').onclick=run(()=>organizePreview(true));
$('stopChat').onclick=$('stopAi').onclick=async()=>{
  $('stopAi').disabled=$('stopChat').disabled=true;
  try {await request('organize/cancel');}
  catch(error){message(error.message,true);$('stopAi').disabled=$('stopChat').disabled=false;}
};

function sourceMode(paste) {
  textMode=paste;
  $('fileTab').setAttribute('aria-pressed',String(!paste));
  $('textTab').setAttribute('aria-pressed',String(paste));
  $('filePane').hidden=paste;
  $('textPane').hidden=!paste;
  if (paste) $('rawNotes').focus();
}
$('fileTab').onclick=()=>sourceMode(false);
$('textTab').onclick=()=>sourceMode(true);
function clearFile() {
  selectedFile=null;
  $('docx').value='';
  $('dropArea').dataset.picked='false';
  $('dropText').textContent='把记录拖到这里，或选择文件';
  $('dropHint').textContent='Word、PDF、TXT 或 Markdown · 最大 256 MB';
}
function chooseFile(file) {
  if(!file)return;
  if (!/\.(?:docx|md|txt|pdf)$/i.test(file.name) || file.size>256*1024*1024) {
    clearFile();
    message('请选择不超过 256 MB 的 Word、PDF、TXT 或 Markdown 文件。',true);
    return;
  }
  selectedFile=file;
  $('dropArea').dataset.picked='true';
  $('dropText').textContent=file.name;
  $('dropHint').textContent=(file.size<1048576?Math.max(1,Math.round(file.size/1024))+' KB':(file.size/1048576).toFixed(1)+' MB')+' · 点击重新选择';
  message('');
}
$('docx').onchange=()=>chooseFile($('docx').files?.[0]);
for (const type of ['dragenter','dragover','dragleave','drop']) $('dropArea').addEventListener(type,e=>{
  e.preventDefault();
  $('dropArea').dataset.dragging=String(type==='dragenter'||type==='dragover');
  if(type==='drop'){
    if(e.dataTransfer.files.length!==1){clearFile();message('一次请选择一份记录。',true);return;}
    chooseFile(e.dataTransfer.files[0]);
  }
});
async function importSource(local=false) {
  const file=textMode?null:selectedFile;
  const text=$('rawNotes').value;
  if (textMode?!text.trim():!file) {
    if(textMode) $('rawNotes').focus();
    else $('docx').focus();
    throw new Error(textMode?'请先粘贴实验记录。':'请先选择实验记录。');
  }
  if(!local)requireKey();
  const result=file?await request('import',null,file):await request('import-text',{text});
  $('sectionFilter').value=$('findBlock').value=$('chatInput').value=$('chatStatus').textContent='';
  $('audit').open=false;
  progressState='';
  updateResume(null);
  canUndo=false;
  blocks={procedureBlocks:[],resultsBlocks:[]};
  currentBundle=currentRevision=currentSourceId=undefined;
  previewSynchronized=true;imported=true;
  document.querySelector('[data-go="2"]').disabled=false;
  fileIds=[];
  $('files').replaceChildren();
  $('attachWord').checked=false;
  invalidateReport();
  $('publish').disabled=false;
  $('filename').textContent=result.name || file?.name || '实验记录.txt';
  $('expNum').value='';
  resetTargets();
  step(2);
  displayDocument({history:[],...result});
  if(!local)await organizePreview();
}
$('preview').onclick=run(()=>importSource(false),'正在导入记录…');
$('localPreview').onclick=run(()=>importSource(true),'正在本机解析记录…');
$('backToReview').onclick=()=>step(2);
$('nextRecord').onclick=run(async()=>{
  await request('workbench/reset',{sourceId:currentSourceId,revision:currentRevision});
  imported=canUndo=false;
  clearFile();
  for(const id of ['rawNotes','supplementalNotes','templateFile','expNum','extras','title','keywords','chatInput','findBlock','blockText'])$(id).value='';
  for(const id of ['document','abstractDocument','resultsDocument','rows','files','conversation','blockList','sectionNavigation'])$(id).replaceChildren();
  for(const id of ['filename','saveTitle','reportLine','chatStatus'])$(id).textContent='';
  $('report').querySelector('dl').replaceChildren();
  $('targetPreview').querySelector('dl').replaceChildren();
  $('attachWord').checked=false;
  $('targetType').value='number';
  $('extrasPanel').open=false;
  $('chatScope').value='all';
  document.querySelector('[data-go="2"]').disabled=true;
  fileIds=[];issues=[];blocks={};rendered={};displayFields={};displayLabels={};progressState='';
  currentBundle=currentRevision=currentSourceId=serverEdits=editing=undefined;
  updateResume(null);renderIssues();displayTemplate(null);invalidateReport();
  resetTargets();sourceMode(false);step(1);
});
$('undo').onclick = run(async () => {
  const result = await request('bundle/undo', {revision:currentRevision, edits:currentEdits()});
  displayDocument(result); invalidateReport(); message('已撤销上一步修改。');
});
$('addRow').onclick=()=>{editedDuringAi.add('materialsRows'); row(); showRows(); syncUndo(); invalidateReport(); $('rows').rows[$('rows').rows.length-1].querySelector('input').focus();};
function displayTemplate(template) {
  $('templateStatus').textContent = template?.name
    ? template.name + ' · 已识别 ' + template.headingCount + ' 个标题，' + template.tableCount + ' 张表格。' : '';
  $('clearTemplate').hidden = !template?.name;
}
$('templateFile').onchange = run(async () => {
  const file = $('templateFile').files?.[0];
  if (!file) return;
  try { displayTemplate(await request('template', null, file)); }
  finally { $('templateFile').value = ''; }
}, '正在提取参考模板骨架…');
$('clearTemplate').onclick = run(async () => { await request('template/clear'); displayTemplate(null); });
let rulesLoaded;
function selectRules() {
  const target=$('ruleView').value || 'agent';
  $('agentRules').hidden=target!=='agent';
  $('skillRules').hidden=target!=='skill';
  $('toolList').hidden=target!=='tools';
  $('ruleOptions').hidden=target==='tools';
  const customized=target==='agent'?rulesLoaded?.custom:rulesLoaded?.customSkill;
  $('rulesStatus').textContent=target==='tools'?'工具只处理本批文稿，无法登录或提交到鹰谷。':
    customized?'当前使用自定义规则。':'当前使用内置规则。';
}
$('ruleView').onchange=selectRules;
function displayRules(result,target) {
  if(!target || target==='agent')$('agentRules').value=result.rules;
  if(!target || target==='skill')$('skillRules').value=result.skill || '';
  $('agentRules').disabled=$('skillRules').disabled=$('saveRules').disabled=false;
  $('toolList').replaceChildren(...(result.tools || []).map(tool=>{
    const details=document.createElement('details'),name=document.createElement('summary'),
      help=document.createElement('p'),schema=document.createElement('pre');
    const labels={place_record:'生成分栏预览',inspect_table:'查阅表格原文',check_layout:'核对段落编号'};
    name.textContent=labels[tool.function.name] || tool.function.name;
    help.textContent=tool.function.description;
    schema.textContent=tool.function.name+'\n'+JSON.stringify(tool.function.parameters,null,2);
    details.append(name,help,schema);
    return details;
  }));
  rulesLoaded=result;
  selectRules();
}
$('rulesPanel').ontoggle = async () => {
  if (!$('rulesPanel').open || rulesLoaded) return;
  try { await ready; displayRules(await request('agent-rules', null, null, 'GET')); }
  catch (error) { $('rulesStatus').textContent = error.message; }
};
async function changeRules(reset) {
  const target=$('ruleView').value || 'agent';
  if(!['agent','skill'].includes(target))return;
  const body={...(target==='skill'?{target}:{}),saveLocal:$('saveRulesLocal').checked};
  if(reset)body.reset=true;
  else body.rules=$(target+'Rules').value;
  displayRules(await request('agent-rules',body),target);
}
$('saveRules').onclick=run(()=>changeRules(false));
$('resetRules').onclick=run(()=>changeRules(true));
function addAttachment(entry) {
  fileIds.push(entry.id);
  const li = document.createElement('li'), label = document.createElement('span'), remove = document.createElement('button');
  label.textContent = entry.name; remove.textContent = '移除';
  remove.onclick = run(async () => {
    await request('attachment/remove', {id:entry.id});
    fileIds = fileIds.filter(id => id !== entry.id);
    li.remove(); invalidateReport();
  });
  li.append(label, remove); $('files').append(li);
}
$('extras').onchange = run(async () => {
  const selected = [...$('extras').files];
  $('extras').value = '';
  for (const file of selected) {
    const entry = await request('attachment', null, file);
    addAttachment(entry);
  }
  message('已选择 ' + fileIds.length + ' 个额外附件。');
}, '正在准备本地附件…');
function entered() {
  return { account: $('account').value, password: $('password').value };
}
function connectionInput() {
  const auth = entered(), cookieHeader = $('cookieHeader').value.trim();
  if (cookieHeader && (auth.account || auth.password)) throw new Error('请在浏览器 Cookie 与账号密码中选择一种登录方式。');
  if (cookieHeader) return {cookieHeader};
  if (auth.account || auth.password) return {credentials:auth};
  return testedConnection ? {useTestedSession:true} : {};
}
function credentialStatus(saved) {
  $('credState').textContent=saved?'已记住':'';
  $('clearCred').hidden=!saved;
  $('accountPanel').open=!saved;
}
$('saveCred').onclick = run(async () => {
  if ($('cookieHeader').value.trim()) throw new Error('保存账号密码前，请先清空备用 Cookie 输入框。');
  credentialStatus((await request('credentials/save', entered())).saved);
  testedConnection = false;
  $('account').value = $('password').value = '';
  resetTargets();
  message('凭据已由当前系统用户加密保存。');
});
$('clearCred').onclick = run(async () => {
  credentialStatus((await request('credentials/clear')).saved);
  testedConnection = false;
  $('cookieHeader').value = $('account').value = $('password').value = '';
  resetTargets();
  message('已清除本机凭据。');
});
function updateTargetAction() {
  const type=$('targetType').value || 'number';
  const selecting=type!=='number' && $('targetLabel').hidden;
  $('publish').textContent=selecting ? (type==='draft'?'读取草稿':'读取记录本') : type==='new'?'新建并保存':'保存草稿';
  $('checkTarget').hidden=type==='new' || selecting || !imported;
  $('checkTarget').disabled=!imported || !previewSynchronized || aiRunning;
  $('overwriteNote').hidden=type==='new';
  $('publish').disabled=!imported || !previewSynchronized || aiRunning || !$('report').hidden;
}
function resetTargets() {
  $('targetList').replaceChildren();
  $('targetPreview').hidden=true;
  $('targetLabel').hidden=true;
  $('numberLabel').hidden=($('targetType').value || 'number')!=='number';
  $('targetHint').hidden=!$('numberLabel').hidden;
  updateTargetAction();
}
$('targetType').onchange=()=>{invalidateReport();resetTargets();};
$('cookieHeader').oninput=$('account').oninput=$('password').oninput=()=>{testedConnection=false;resetTargets();};
$('testAuth').onclick=run(async()=>{
  resetTargets();
  handle(await request('auth/test',connectionInput()));
},'正在测试登录…');
function showTargetPreview(report) {
  const labels={...sectionLabels,purpose:'旧版目的',design:'旧版设计',conclusion:'旧版结论',references:'旧版文献',
    materials:'材料与仪器',attachments:'上传文件',title:'标题',keywords:'关键词'};
  const data=[['目标页',report.tabName || 'ID '+report.expId]];
  for(const [label,keys] of [['新增',report.add],['更新',[...(report.changed||[]).filter(k=>!report.clear?.includes(k)),...(report.metadata||[])]],
    ['清空',report.clear],['统一栏名',report.renamed]])if(keys?.length)data.push([label,keys.map(k=>labels[k]||k).join('、')]);
  if(report.imagesToUpload || report.attachmentsToUpload)data.push(['上传',report.imagesToUpload+' 张图片，'+report.attachmentsToUpload+' 个附件']);
  if(report.attachmentsSkipped)data.push(['同名附件','已跳过 '+report.attachmentsSkipped+' 个']);
  if(data.length===1)data.push(['内容','一致，无需再次保存']);
  renderReport('targetPreview',data);
  message('');
}
function showReport(report) {
  const r=report.readback;
  const target=$('targetType').value==='number' && $('expNum').value.trim() || report.tabName || '';
  $('report').dataset.caution=String(report.saved===null);
  $('reportTitle').textContent=report.unchanged?'原页已一致，未重复保存':report.saved===null?'内容已核对，回执未确认':'已保存到鹰谷草稿';
  $('reportLine').textContent=report.saved===null?
    (report.receiptHttpStatus?'鹰谷返回 HTTP '+report.receiptHttpStatus+'。':'')+'回读与预览一致，请先查看鹰谷页面，避免重复上传。':
    [target,r.materialRows>0 && r.materialRows+' 项材料',r.tables>0 && r.tables+' 张正文表格',
      r.images>0 && r.images+' 处配图',report.attachmentsUploaded>0 && '新增 '+report.attachmentsUploaded+' 个附件',
      report.attachmentsSkipped?.length && '跳过 '+report.attachmentsSkipped.length+' 个同名附件'].filter(Boolean).join(' · ');
  const data=[
    ['目标实验页',[target,report.expId&&'ID '+report.expId].filter(Boolean).join(' · ')],
    ['保存回执',report.unchanged?'内容未变，未发送保存请求。':report.receiptRecovered?'会话重连后已通过完整回读确认':
      report.receiptConfirmed||report.saved===true?'已确认':'服务端未返回标准回执，已通过完整回读确认内容一致。'],
    ['标题与关键词','与预览一致'],['材料与仪器',r.materialRows+' 行，六列已核对'],
    ['模块','核对了顺序与标识，新增 '+report.modulesAdded+' 个'],
    ['图片','上传 '+report.imagesUploaded+' 张'],
    ['附件','共 '+r.attachments+' 个，本次上传 '+report.attachmentsUploaded+' 个'+(report.attachmentsSkipped?.length?'，已跳过同名文件 '+report.attachmentsSkipped.join('、'):'')]
  ];
  for(const key of native) {
    const m=r.editors[key];
    if(m)data.push([sectionLabels[key],m.tables+' 张表，'+m.images+' 处配图，已核对正文和链接。']);
  }
  if (r.uploadedFiles?.length)data.push(['文件列表',r.uploadedFiles.map(f=>f.fileName).join('、')]);
  $('report').querySelector('details').open=false;
  $('saveHeading').textContent='保存结果';
  $('saveSheet').hidden=true;
  renderReport('report',data);
  scrollTo(0,0);
  $('publish').disabled=true;
  message('');
}
function renderReport(id,data) {
  const dl = $(id).querySelector('dl');
  dl.replaceChildren();
  for (const [key, value] of data) {
    const dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = key; dd.textContent = value;
    dl.append(dt, dd);
  }
  $(id).hidden = false;
  $(id).focus();
}
function handle(result) {
  if (Number.isInteger(result.revision)) currentRevision = result.revision;
  if (result.mfaRequired) {
    $('mfaInfo').textContent = (result.isVerifyCodeSend ? '验证码已发送' : '请输入鹰谷邮箱验证码') + (result.email ? '（' + result.email + '）' : '') + '。';
    $('code').value = '';
    $('mfaStatus').textContent = '';
    if (!$('mfa').open) $('mfa').showModal();
    $('code').focus();
    return;
  }
  if ($('mfa').open) $('mfa').close();
  if (result.connected) {
    testedConnection = true;
    $('account').value = $('password').value = $('cookieHeader').value = '';
    $('credState').textContent='已连接'; $('accountPanel').open=false;
    message('鹰谷连接成功。可访问 ' + result.bookCount + ' 个记录本，本页草稿 ' + result.draftCount + ' 项。');
    return;
  }
  $('account').value = $('password').value = $('cookieHeader').value = '';
  testedConnection = result.selectTarget || result.published || result.unchanged || result.previewOnly;
  if (testedConnection) { $('credState').textContent='已连接'; $('accountPanel').open=false; }
  if (result.selectTarget) {
    const draft = $('targetType').value === 'draft';
    $('targetCaption').textContent = draft ? '我的草稿' : '新页所属记录本';
    const list = draft ? result.drafts.map(e => [e.expId, [e.expNum, e.title, e.status].filter(Boolean).join(' · ')]) : result.books.map(e => [e.bookId, e.name]);
    $('targetList').replaceChildren(option('',draft?'请选择草稿':'请选择记录本'),...list.map(([id,label])=>option(id,label||id)));
    $('targetList').value='';
    $('targetLabel').hidden=false;
    $('targetHint').hidden=true;
    updateTargetAction();
    $('targetList').focus();
    message(list.length?'':'当前账号没有可选目标。',!list.length);
  } else if (result.previewOnly) {
    showTargetPreview(result.report);
  } else if (result.published || result.unchanged) {
    resetTargets();
    showReport(result.report);
  }
}
async function sendToTarget(previewOnly) {
  if (!imported || aiRunning || !previewSynchronized) throw new Error('请先导入记录并核对最新预览。');
  $('targetPreview').hidden=true;
  const type = $('targetType').value;
  if (!$('targetLabel').hidden && !$('targetList').value) throw new Error('请先选择目标。');
  const value = type === 'number' ? $('expNum').value : $('targetList').value;
  try { handle(await request(previewOnly?'preview-target':'publish', { ...currentEdits(), revision:currentRevision,
    reuseExistingImages:true,
    attachSource: $('attachWord').checked, attachmentIds: fileIds, target: { type, value },
    ...connectionInput() })); }
  catch (error) { resetTargets(); throw error; }
}
$('checkTarget').onclick=run(()=>sendToTarget(true),'正在只读核对目标草稿和已有图片…');
$('publish').onclick=run(()=>sendToTarget(false),'正在连接鹰谷，请等待操作完成…');
function invalidateReport() {
  $('targetPreview').hidden = true;
  $('report').hidden = true;
  $('saveSheet').hidden=false;
  $('saveHeading').textContent='保存到鹰谷';
  updateTargetAction();
}
for (const id of ['step2', 'step3']) $(id).addEventListener('input', invalidateReport);
$('step2').addEventListener('click', event => {
  if (event.target.closest('#addRow, #rows button, #files button')) invalidateReport();
});
$('mfaForm').onsubmit = run(async () => { handle(await request('mfa', { code: $('code').value })); }, '正在验证…');
$('resendMfa').onclick = run(async () => { handle(await request('mfa/resend')); }, '正在重新发送验证码…');
$('cancelMfa').onclick = () => { if (!working) $('mfa').close(); };
async function refreshWorkbench(preserveEdits = false) {
  const state = await request('workbench', null, null, 'GET', {'X-Wait-For-AI':'1'});
  if (!state.current) throw new Error('无法同步当前文档，请重新导入后核对预览。');
  const sameSource = currentSourceId !== undefined && currentSourceId === state.sourceId;
  if (!sameSource) {
    $('attachWord').checked=false;
    $('chatInput').value = $('findBlock').value = '';
    resetTargets();
  }
  $('filename').textContent = state.name;
  fileIds = [];
  $('files').replaceChildren();
  (state.attachments || []).forEach(addAttachment);
  displayTemplate(state.template);
  rendered={};
  displayDocument(state, preserveEdits && sameSource);
  previewSynchronized = true;
}
async function initialize() {
  resetTargets();
  try {credentialStatus((await request('credentials/status')).saved);} catch {credentialStatus(false);}
  try {keyStatus(await request('ai-key/status'),true);} catch (error){message(error.message,true);}
  try {
    const state=await request('workbench',null,null,'GET',{'X-Wait-For-AI':'1'});
    displayTemplate(state.template);
    if (state.current) {
      const preferences=state.resume?.preferences;
      if(preferences) {
        $('aiBase').value=preferences.baseUrl;
        modelsList(['deepseek-v4-flash','glm-5.3-flash',preferences.model],preferences.model);
        updateEffort(preferences.reasoningEffort);
        $('supplementalNotes').value=preferences.supplementalNotes || '';
        showServiceHint();
      }
      imported = true;
      $('filename').textContent = state.name;
      step(2);
      displayDocument(state);
      (state.attachments || []).forEach(addAttachment);
      document.querySelector('[data-go="2"]').disabled = $('publish').disabled = false;
    }
  } catch (error) { message(error.message, true); }
}
const ready = initialize();
