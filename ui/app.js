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
let rendered={};
const sectionLabels = {abstract:'摘要',purpose:'实验目的',design:'实验设计',procedure:'实验步骤',
  results:'结果与讨论',conclusion:'结论',references:'参考文献'};
const sections = Object.keys(sectionLabels);
const initialSection={A:'abstract',O:'purpose',D:'design',P:'procedure',R:'results',C:'conclusion',F:'references'};
const sectionOrder = ['abstract','purpose','design','materials','procedure','results','conclusion','references'];
const mandatory = s=>s==='procedure' || s==='results';
const viewId = s=>s==='procedure'?'document':s+'Document';
const option = (value,label) => {
  const el=document.createElement('option'); el.value=value; el.textContent=label; return el;
};
for (const s of sections) {
  $('chatScope').append(option(s,'仅改'+sectionLabels[s]));
  $('sectionFilter').append(option(s,sectionLabels[s]));
}
let resume, editing;
function updateResume(progress) {
  resume=progress;
  const canResume=Boolean(resume);
  $('retryAi').textContent=canResume ? '从第 '+(resume.completedBatches+1)+' 批继续' : '重新执行 AI 整理';
  $('restartAi').hidden=!canResume || aiRunning;
  $('resumeInfo').hidden=$('publishProgressNote').hidden=!canResume;
  $('resumeInfo').textContent=canResume?'已完成 '+resume.completedBatches+' / '+resume.totalBatches+
    ' 批，剩余内容暂用原文。进度保存在当前工作台内存中，退出程序后清除。':'';
}
function drawEditors(bundle,force=false) {
  for (const s of sections) {
    const html=bundle[s+'Html'] || '';
    $(s+'Card').hidden=!mandatory(s) && !html.trim();
    if (force || rendered[s]!==html) renderPreview(viewId(s),html,bundle.media);
    rendered[s]=html;
  }
  updateLayout();
}
function updateLayout() {
  if (!currentBundle) return;
  const optional=sections.filter(s=>!mandatory(s) && currentBundle[s+'Html']?.trim());
  const compact=$('compactSections').checked;
  const names=sectionOrder.filter(s=>s==='materials'||mandatory(s)||!compact&&optional.includes(s))
    .map(s=>s==='materials'?'材料与仪器':sectionLabels[s]);
  $('publishLayout').textContent=names.join(' · ')+' · 附件。'+(optional.length ?
    compact?'摘要、目的和设计放在步骤之前，结论和文献附在结果之后。':
    '摘要使用鹰谷的摘要模块，目的、设计、结论和文献使用独立文本模块。只新增有内容的栏目。':'');
}
$('compactSections').onchange=()=>{updateLayout();invalidateReport();};
function showServiceHint() {
  const address=$('aiBase').value.trim();
  const insecure=/^http:\/\//i.test(address) && !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?=[:/]|$)/i.test(address);
  const campus=/^https?:\/\/console\.cfff\.fudan\.edu\.cn(?:\/|$)/i.test(address);
  $('serviceHint').textContent=(insecure ? '此地址使用 HTTP，原文和 API Key 未经传输加密。' :
    '启用 AI 后，文本将发送到所选服务。')+(campus ?
    '校内接口使用 Chat Completions。请填小写模型 ID，如 deepseek-v4-flash 或 glm-5.3-flash。' : '离线导入不调用模型。');
  $('serviceHint').dataset.error=String(insecure);
}
$('aiBase').addEventListener('input',showServiceHint);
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

function message(text, error = false) {
  $('message').textContent = text;
  $('message').dataset.error = String(error);
  if ($('mfa').open) $('mfaStatus').textContent = text;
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
    message(status);
    try { await ready; await callback(event); }
    catch (error) { message(error.message || '操作失败。', true); }
    finally { working = false; $('targetType').disabled = false; }
  };
}
function step(n) {
  if (!imported && n === 2) return;
  for (const button of document.querySelectorAll('[data-step]')) {
    const index = Number(button.dataset.step);
    button.disabled = !imported && index === 2;
    if (index === n) button.setAttribute('aria-current', 'step');
    else button.removeAttribute('aria-current');
    $('step' + index).hidden = index !== n;
  }
  message('');
  if (n === 2 && currentBundle) drawEditors(currentBundle,true);
  if (n === 2 && !aiRunning) {
    $('aiPanel').hidden = !aiConfig().enabled;
    $('retryAi').hidden = !aiConfig().enabled;
  }
  scrollTo(0, 0);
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
  remove.textContent = '移除';
  remove.onclick = () => { editedDuringAi.add('materialsRows'); tr.remove(); syncUndo(); };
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
  const list = $('audit').querySelector('ul');
  list.replaceChildren();
  const ids=new Set(Object.values(bundle.recordBlockIds || {}).flat());
  for (const note of bundle.auditNotes || []) {
    const li = document.createElement('li');
    li.textContent = note;
    for (const id of new Set(Array.from(String(note).matchAll(/@([AODPRCF][1-9]\d*)\b/g),m=>m[1]))) {
      if (!ids.has(id)) continue;
      const jump=document.createElement('button');
      jump.textContent='定位 '+id;
      jump.onclick=()=>{
        $('blockTools').open=true;
        $('sectionFilter').value='';
        $('findBlock').value='@'+id;
        renderBlockList();
        $('blockTools').scrollIntoView?.({block:'center'});
      };
      li.append(jump);
    }
    list.append(li);
  }
  $('audit').hidden = !list.children.length;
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
    const {metadata, materialsRows} = result.bundle;
    serverEdits = {title:String(metadata.title ?? ''), keywords:String(metadata.keywords ?? ''),
      rows:materialsRows.map(cells => names.map((_, i) => String(cells[i] ?? '')))};
    showBundle(result.bundle, preserveEdits);
  }
  if (result.blocks) {
    blocks = result.blocks;
    renderBlockList();
  }
  if (typeof result.canUndo === 'boolean') canUndo = result.canUndo;
  syncUndo();
  if (Array.isArray(result.history)) {
    const conversation = $('conversation');
    conversation.replaceChildren();
    for (const entry of result.history) {
      const bubble = document.createElement('article'), name = document.createElement('strong'), content = document.createElement('p');
      bubble.className = entry.role === 'user' ? 'bubble user' : 'bubble';
      name.textContent = entry.role === 'user' ? '我' : '本地 AI';
      content.textContent = entry.content;
      bubble.append(name, content);
      conversation.append(bubble);
    }
    conversation.scrollTop = conversation.scrollHeight;
  }
}
function renderBlockList() {
  const list = $('blockList'), filter = $('findBlock').value.trim().toLowerCase().replace(/^@/,'');
  const nav=$('sectionNavigation'), chosen=$('sectionFilter').value;
  list.replaceChildren();
  nav.replaceChildren();
  const moved=sections.reduce((count,s)=>count+(blocks[s+'Blocks']||[]).filter(b=>initialSection[b.id?.[0]] && initialSection[b.id[0]]!==s).length,0);
  $('movedCount').textContent=moved ? '有 '+moved+' 个区块移出了初始栏目，可在筛选中单独核对。' : '没有跨栏移动的区块。';
  for (const section of sectionOrder) {
    const group = blocks[section + 'Blocks'] || [];
    const material=section==='materials';
    const label=material?'材料与仪器':sectionLabels[section];
    const count=material ? currentBundle?.materialsRows?.length || 0 : group.length;
    if (!material) $(section + 'Count').textContent = count+' 个区块';
    if (material || mandatory(section) || count) {
      const jump=document.createElement('button');
      jump.textContent=label+' · '+count;
      jump.onclick=()=>{
        $(section+'Card').scrollIntoView?.({block:'center',behavior:'smooth'});
        if (!material) $(viewId(section)).focus({preventScroll:true});
      };
      nav.append(jump);
    }
    if (material || chosen && chosen!=='moved' && chosen!==section) continue;
    for (const [i,block] of group.entries()) {
      const from=initialSection[block.id?.[0]];
      const relocated=from && from!==section;
      if (chosen==='moved' && !relocated) continue;
      const preview = [block.text, block.caption, block.columns?.join(' · '), block.alt, block.mediaPath].filter(Boolean).join(' ');
      const cells = block.rows?.map(cells => cells.join(' · ')).join('\n') || '';
      if (/^@[AODPRCF]\d+$/i.test($('findBlock').value.trim()) ? block.id.toLowerCase()!==filter :
          !(block.id + ' ' + label+' '+preview + ' ' + cells).toLowerCase().includes(filter)) continue;
      const li = document.createElement('li'), text = document.createElement('span');
      text.textContent = '[' + block.id + '] '+(relocated?sectionLabels[from]+' → ':'')+label+' · ' + preview.slice(0, 120);
      const select=document.createElement('select');
      select.setAttribute('aria-label',block.id+' 目标栏目');
      for (const s of sections) if (s!==section) select.append(option(s,sectionLabels[s]));
      select.value=section==='procedure'?'results':'procedure';
      select.disabled=aiRunning;
      const submit=extra=>run(async()=>{
        editedDuringAi.clear();
        const result=await request('blocks/move',{revision:currentRevision,blockId:block.id,edits:currentEdits(),...extra});
        displayDocument(result,true); invalidateReport();
        message('已移动 '+block.id+' 到'+sectionLabels[extra.section]+'。');
      })();
      const button=(title,action,disabled=aiRunning)=>{
        const b=document.createElement('button');
        b.textContent=title; b.disabled=disabled; b.onclick=action;
        b.setAttribute('aria-label',block.id+' '+title);
        return b;
      };
      const move=button('移至',()=>submit({section:select.value}));
      const cite=button('引用 @'+block.id,()=>{
        $('chatInput').value += ' @'+block.id+' '; $('chatInput').focus();
      },false);
      const edit=button(['heading','paragraph'].includes(block.kind)?'编辑':'改图表标题',()=>{
        editing={blockId:block.id,revision:currentRevision};
        $('blockTitle').textContent='编辑 '+label+' · '+block.id;
        $('blockError').textContent='';
        $('blockText').value=block.text ?? block.caption ?? '';
        $('blockEditor').showModal();
        $('blockText').focus();
      });
      const up=button('上移',()=>submit({section,direction:'up'}),aiRunning||i===0);
      const down=button('下移',()=>submit({section,direction:'down'}),aiRunning||i===group.length-1);
      li.append(text,move,select,cite,edit,up,down);
      if (block.kind==='heading') li.append(button('整节移动',()=>submit({section:select.value,withChildren:true})));
      list.append(li);
    }
  }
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
    message('区块修改已应用，可撤销。');
  } catch (error) { $('blockError').textContent=error.message; }
});
$('findBlock').oninput = renderBlockList;
function mode() { return document.querySelector('[name=mode]:checked').value; }
function aiConfig() {
  return { enabled: mode() !== 'template',
    baseUrl: $('aiBase').value.trim(), apiKey: $('aiKey').value, model: $('aiModel').value.trim() };
}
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
  if (event.type === 'retry_wait') {
    const why = {RATE_LIMIT:'服务限流',UPSTREAM:'服务暂时不可用',INCOMPLETE_STREAM:'回复中断',NETWORK:'连接中断'};
    $('aiActivity').textContent = (why[event.reason] ?? '服务暂时不可用')+'，将在 ' + Math.ceil(event.waitMs / 1000) + ' 秒后重试当前请求。';
    $('aiSnippet').textContent='';
    if (chat) $('chatStatus').textContent = $('aiActivity').textContent;
  }
  if (event.type==='split') $('aiActivity').textContent='本批过长，已拆成更小的批次。已完成部分不重复发送。';
  if (event.type==='compatibility') $('aiActivity').textContent='已按服务要求移除不支持的'+
    (event.reason==='STREAM'?'流式响应':'温度')+'参数，正在重试。';
  if (event.type === 'activity') {
    $('aiActivity').textContent = (event.phase === 'thinking' ? '模型正在思考推理…' : '正在输出修订文本…') +
      (Number.isFinite(event.chars) ? ' 已输出 ' + event.chars + ' 字' : '');
    $('aiSnippet').textContent = event.phase === 'writing' ? event.preview || '' : '';
    if (chat) $('chatStatus').textContent = $('aiActivity').textContent;
  }
  if (event.type === 'batch_start') {
    $('aiActivity').textContent = '等待模型响应…';
    $('aiSnippet').textContent = '';
  }
  if (event.type === 'batch_start' || event.type === 'batch_done') {
    $('aiProgress').max = event.total || 1;
    $('aiProgress').value = event.completed;
    $('aiProgressLabel').textContent = '第 ' + event.batch + ' / ' + event.totalBatches + ' 批 · ' + event.section +
      '（已完成 ' + event.completed + ' / ' + event.total + ' 段）';
  }
  if (event.type === 'batch_done') {
    const list = document.createDocumentFragment();
    for (const change of event.changes || []) {
      const li = document.createElement('li');
      const note = document.createElement('strong');
      note.textContent = change.section + ' · ' + (change.status === 'updated' ? '已润色' :
        change.status === 'kept_original' ? '已自动保护原稿（' + change.reason + '）' : '原文未改动');
      const before = document.createElement('p');
      before.textContent = '原稿：' + change.before;
      li.append(note, before);
      if (change.status === 'updated') {
        const after = document.createElement('p');
        after.textContent = 'AI 润色：' + change.after;
        li.append(after);
      }
      list.append(li);
    }
    $('aiChanges').append(list);
    displayDocument(event, true);
  }
}
async function organizePreview(chat = false, retry = false, restart = false) {
  const ai = aiConfig();
  if (!ai.baseUrl) throw new Error('请先在导入页填写允许的 AI 服务地址。');
  const prompt = $('chatInput').value.trim();
  if (chat && !prompt) throw new Error('请输入问题或修改要求。');
  const targetBlockIds = [...new Set(Array.from(prompt.matchAll(/@([AODPRCF]\d+)\b/gi), match => match[1].toUpperCase()))];
  const body = chat ? {message:prompt, scope:$('chatScope').value, targetBlockIds, ai:{...ai,enabled:true}} :
    {mode:mode() === 'ai' ? 'polish' : 'structure', routingOnly:mode()==='structure' && $('routingOnly').checked,
      supplementalNotes:$('supplementalNotes').value.trim(), ai};
  body.edits = currentEdits();
  if (retry) body.retry = true;
  if (retry && resume && !restart) body.resume=true;
  if (restart) body.restart=true;
  body.revision = currentRevision;
  aiRunning = true;
  invalidateReport();
  const controls = [...document.querySelectorAll('[data-go],[data-step],#extras,#preview,#publish,#retryAi,#sendChat,#undo')];
  const previous = controls.map(control => control.disabled);
  controls.forEach(control => { control.disabled = true; });
  editedDuringAi.clear();
  $('aiPanel').hidden = false;
  $('aiChanges').replaceChildren();
  $('aiSnippet').textContent = '';
  $('aiProgressLabel').textContent = chat ? '正在处理对话…' : '正在准备整理…';
  $('aiProgress').value = 0;
  $('retryAi').hidden = true;
  $('restartAi').hidden = true;
  $('stopAi').hidden = false;
  $('stopAi').textContent = chat ? '停止对话' : body.mode === 'structure' ? '停止整理（保留整理前原稿和已完成批次）' : '停止整理（保留当前已改内容）';
  $('stopAi').disabled = true;
  $('stopChat').hidden = !chat;
  $('stopChat').disabled = true;
  renderBlockList();
  $('chatStatus').textContent = chat ? 'AI 服务正在处理…' : '';
  $('aiActivity').textContent = '连接 AI 服务…';
  message('正在整理，可滚动核对下方预览。');
  const start = Date.now();
  const tick = () => { $('aiTime').textContent = '已耗时 ' + Math.floor((Date.now()-start)/1000) + ' 秒'; };
  tick();
  const timer = setInterval(tick, 1000);
  const stream = new AbortController();
  let terminal = false;
  try {
    const response = await fetch(chat ? '/api/ai/chat-stream' : '/api/organize-stream', {method:'POST',redirect:'error',credentials:'omit',signal:stream.signal,
      headers:{'Content-Type':'application/json','X-Local-Token':token},body:JSON.stringify(body)});
    if (!response.ok) throw new Error((await response.json()).error || '无法启动本地整理。');
    $('stopAi').disabled = false;
    $('stopChat').disabled = false;
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += chunk.value;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const event = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        updateLogStats(event.logSummary);
        if (event.type === 'error') { displayDocument(event, true); terminal = true; throw new Error(event.message); }
        if (event.type === 'cancelled' || event.type === 'done') {
          displayDocument(event, true);
          terminal = true;
          const label = event.type === 'cancelled' ?
            (chat ? '已停止对话，未应用本次修改。' : resume ? '已停止，已完成的批次已保留，可继续整理。' :
              body.mode === 'structure' ? '已停止整理，已保留整理前原稿。' : '已停止，已完成批次的修改已保留。') :
            chat ? '本地 AI 已回复，已应用 ' + (event.appliedCount ?? 0) + ' 项修改。' :
            event.summary ? '整理完成。已修改 ' + event.summary.updated + ' 段，自动保护 ' + event.summary.kept_original + ' 段。' :
            event.warnings?.length ? '整理完成，有 '+event.warnings.length+' 条核对提示。请复核栏目和原文。' :
            '整理完成，请核对栏目、图表和分类说明。';
          if (chat && event.type === 'done' && $('chatInput').value.trim() === prompt) $('chatInput').value = '';
          if (chat) $('chatStatus').textContent = label;
          if (event.type === 'done') {
            $('aiProgress').value = $('aiProgress').max;
            $('aiProgressLabel').textContent = label;
          }
          $('aiActivity').textContent = label;
          $('aiSnippet').textContent = '';
          message(label);
        } else renderAiEvent(event, chat);
      }
    }
    if (!terminal) throw new Error('整理连接已中断，请核对最新预览。');
  } catch (error) {
    if (!terminal) {
      stream.abort();
      previewSynchronized = false;
      try { await refreshWorkbench(true); }
      catch {
        const message = '最新预览同步失败。请刷新工作台或重新导入后再上传。';
        $('aiActivity').textContent = message;
        if (chat) $('chatStatus').textContent = message;
        throw new Error(message);
      }
    }
    if (chat) $('chatStatus').textContent = error.message;
    $('aiActivity').textContent = error.message;
    throw error;
  } finally {
    stream.abort();
    aiRunning = false;
    clearInterval(timer); tick();
    controls.forEach((control,i) => { control.disabled = previous[i]; });
    $('publish').disabled = !imported || !previewSynchronized;
    $('stopAi').hidden = true;
    $('stopChat').hidden = true;
    syncUndo();
    $('retryAi').hidden = !aiConfig().enabled;
    updateResume(resume);
    renderBlockList();
  }
}
$('retryAi').onclick = run(() => organizePreview(false,true));
$('restartAi').onclick = run(() => organizePreview(false,true,true));
$('sendChat').onclick = run(() => organizePreview(true));
$('askClassify').onclick = () => { $('chatInput').value = '请检查各栏归类，特别核对目的、设计、实际步骤、实测结果与结论。说明建议移动的区块编号及理由，不要修改原稿。 ' + $('chatInput').value; $('chatInput').focus(); };
$('askTable').onclick = () => { $('chatInput').value = '请把引用区块中的结构化清单整理为三线表。 ' + $('chatInput').value; $('chatInput').focus(); };
$('stopChat').onclick = $('stopAi').onclick = async () => {
  $('stopAi').disabled = true;
  $('stopChat').disabled = true;
  try { await request('organize/cancel'); }
  catch (error) { message(error.message, true); $('stopAi').disabled = $('stopChat').disabled = false; }
};
document.querySelectorAll('[name=mode]').forEach(input => { input.onchange = () => {
  $('aiOptions').hidden = !aiConfig().enabled;
  $('routingOnlyLabel').hidden=mode()!=='structure';
}; });
$('models').onclick = run(async () => {
  const { models } = await request('models', { ai: aiConfig() });
  $('modelList').replaceChildren(...models.map(id => new Option(id, id)));
  if (!$('aiModel').value && models.length) $('aiModel').value = ['deepseek-v4-flash','glm-5.3-flash'].find(m=>models.includes(m)) || models[0];
  message('可选模型 ' + models.length + ' 个。');
}, '正在读取 AI 模型列表…');
async function importSource(useText) {
  const file = $('docx').files?.[0];
  const text = $('rawNotes').value;
  if (useText && !text.trim()) throw new Error('请先输入实验流水账。');
  if (!useText && !file && !text.trim()) throw new Error('请先选择文件或输入实验流水账。');
  const fromFile = !useText && file;
  const result = fromFile ? await request('import', null, file) : await request('import-text', {text});
  $('sectionFilter').value = $('findBlock').value = $('chatInput').value = $('chatStatus').textContent = '';
  updateResume(null);
  $('compactSections').checked=false;
  canUndo = false;
  blocks = {procedureBlocks:[],resultsBlocks:[]};
  currentBundle = currentRevision = currentSourceId = undefined;
  previewSynchronized = true;
  imported = true;
  document.querySelector('[data-go="2"]').disabled = false;
  fileIds = [];
  $('files').replaceChildren();
  $('attachWord').checked = false;
  $('allowDuplicateAttachments').checked = false;
  $('report').hidden = true;
  $('publish').disabled = false;
  $('filename').textContent = result.name || (fromFile ? file.name : '实验流水账.txt');
  resetTargets();
  step(2);
  displayDocument({history:[],...result});
  const ai = aiConfig();
  $('aiPanel').hidden = !ai.enabled;
  if (ai.enabled && ai.baseUrl) {
    await organizePreview();
    return;
  }
  message(ai.enabled ? '已生成离线预览。填写允许的 AI 地址后可运行智能整理。' : '预览已生成。');
}
$('importText').onclick = run(() => importSource(true), '正在本机导入流水账…');
$('preview').onclick = run(() => importSource(false), '正在本机解析记录…');
$('undo').onclick = run(async () => {
  const result = await request('bundle/undo', {revision:currentRevision, edits:currentEdits()});
  displayDocument(result); invalidateReport(); message('已撤销上一步修改。');
});
$('addRow').onclick = () => { editedDuringAi.add('materialsRows'); row(); syncUndo(); };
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
let allowlistLoaded = false;
function displayAllowlist(result) {
  $('aiAllowlist').value = (result.allowedBaseUrls || []).join('\n');
  $('aiAllowlist').disabled = $('saveAllowlist').disabled = false;
  $('allowlistStatus').textContent = result.custom ? '当前使用自定义白名单。' : '当前使用默认白名单（含复旦 CFFF）。';
  const options = ['http://127.0.0.1:8000/v1', ...(result.allowedBaseUrls || [])];
  $('aiBaseList').replaceChildren(...[...new Set(options)].map(url => {
    const option = document.createElement('option');
    option.value = url;
    return option;
  }));
  allowlistLoaded = true;
}
$('allowlistPanel').ontoggle = async () => {
  if (!$('allowlistPanel').open || allowlistLoaded) return;
  try { await ready; displayAllowlist(await request('ai-allowlist', null, null, 'GET')); }
  catch (error) { $('allowlistStatus').textContent = error.message; }
};
$('saveAllowlist').onclick = run(async () => displayAllowlist(
  await request('ai-allowlist', {text:$('aiAllowlist').value, saveLocal:$('saveAllowlistLocal').checked})));
$('resetAllowlist').onclick = run(async () => displayAllowlist(
  await request('ai-allowlist', {reset:true, saveLocal:$('saveAllowlistLocal').checked})));
let rulesLoaded = false;
function displayRules(result) {
  $('agentRules').value = result.rules;
  $('agentRules').disabled = $('saveRules').disabled = false;
  $('rulesStatus').textContent = result.custom ? '当前使用自定义规则。' : '当前使用内置规则。';
  rulesLoaded = true;
}
$('rulesPanel').ontoggle = async () => {
  if (!$('rulesPanel').open || rulesLoaded) return;
  try { await ready; displayRules(await request('agent-rules', null, null, 'GET')); }
  catch (error) { $('rulesStatus').textContent = error.message; }
};
$('saveRules').onclick = run(async () => displayRules(await request('agent-rules', {rules:$('agentRules').value, saveLocal:$('saveRulesLocal').checked})));
$('resetRules').onclick = run(async () => displayRules(await request('agent-rules', {reset:true, saveLocal:$('saveRulesLocal').checked})));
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
function credentialStatus(saved) { $('credState').textContent = saved ? '已保存本机凭据' : '尚未保存凭据'; }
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
function resetTargets() {
  $('targetList').replaceChildren();
  $('targetPreview').hidden=true;
  $('checkTarget').hidden=$('keepMetadataLabel').hidden=$('targetType').value==='new';
  $('targetLabel').hidden = true;
  $('numberLabel').hidden = $('targetType').value !== 'number';
  $('targetHint').hidden = !$('numberLabel').hidden;
}
$('targetType').onchange = resetTargets;
$('cookieHeader').oninput = $('account').oninput = $('password').oninput = () => { testedConnection = false; resetTargets(); };
$('testAuth').onclick = run(async () => {
  resetTargets();
  handle(await request('auth/test', connectionInput()));
}, '正在测试登录并读取目标数量…');
function showTargetPreview(report) {
  const labels={...sectionLabels,materials:'材料与仪器',attachments:'附件',title:'标题',keywords:'关键词'};
  const list=keys=>keys.map(k=>labels[k]).join('、') || '无';
  const data=[
    ['目标页',report.tabName || 'ID '+report.expId],
    ['将新增',list(report.add)],['正文或材料有变化',list(report.changed)],
    ['将清空',list(report.clear)],['标题与关键词有变化',list(report.metadata)],
    ['保留的原栏目',list(report.preservedSections)],
    ['待上传',report.imagesToUpload+' 张图片，'+report.attachmentsToUpload+' 个附件，跳过同名附件 '+report.attachmentsSkipped+' 个'],
  ];
  renderReport('targetPreview',data);
  message(report.clear.length ? '注意，保存会清空部分栏目。请核对后再操作。' : '只读核对完成，尚未修改草稿。',!!report.clear.length);
}
function showReport(report) {
  const r = report.readback;
  const data = [
    ['目标实验页', [report.tabName, report.expId && 'ID ' + report.expId].filter(Boolean).join(' · ')],
    ['保存回执', report.unchanged ? '原页内容一致，已跳过保存。' :
      report.receiptRecovered ? '会话重连后已通过完整回读确认' :
      report.receiptConfirmed || report.saved === true ? '已确认' :
        (report.receiptHttpStatus?'鹰谷返回 HTTP '+report.receiptHttpStatus+'，':'')+
        '服务端未返回标准回执，已通过完整回读确认内容一致。无法确认本次保存是否生效，请勿重复上传。'],
    ['标题与关键词', '与待存内容一致'], ['材料表', r.materialRows + ' 行，六列逐格核对通过'],
    ['模块', '顺序与标识已核对，本次新增 ' + report.modulesAdded + ' 个'],
    ['三线表与配图', r.tables + ' 张表，' + r.images + ' 处图片引用，本次上传 ' + report.imagesUploaded + ' 张'],
    ['附件', '回读 ' + r.attachments + ' 个，本次上传 ' + report.attachmentsUploaded + ' 个' +
      (report.attachmentsSkipped?.length ? '；已跳过同名文件：' + report.attachmentsSkipped.join('、') : '')],
  ];
  for (const key of sections) {
    const m = r.editors[key];
    if (!m) continue;
    const label = key==='procedure' ? '步骤正文' : key==='results' ? '结果正文' : sectionLabels[key];
    data.push([label, m.tables + ' 张表，' + m.images + ' 处配图，' + m.mergedCells + ' 个合并单元格。已核对 ' +
      m.thickBorders + ' 处粗边线、' + m.thinBorders + ' 处细边线、' + m.fontSpans + ' 处字体标注，以及正文和链接。']);
  }
  if (report.preservedSections?.length) data.push(['保留的原栏目',report.preservedSections.map(s=>sectionLabels[s]).join('、')]);
  if (r.uploadedFiles?.length) data.push(['回读文件清单', r.uploadedFiles.map(f => f.fileName + '（ID ' + f.fileId + '）').join('、')]);
  renderReport('report',data);
  $('publish').disabled = true;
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
    message('鹰谷连接成功。可访问 ' + result.bookCount + ' 个记录本，本页草稿 ' + result.draftCount + ' 项。');
    return;
  }
  $('account').value = $('password').value = $('cookieHeader').value = '';
  testedConnection = result.selectTarget || result.published || result.unchanged || result.previewOnly;
  if (result.selectTarget) {
    const draft = $('targetType').value === 'draft';
    $('targetCaption').textContent = draft ? '我的草稿' : '新页所属记录本';
    const list = draft ? result.drafts.map(e => [e.expId, [e.expNum, e.title, e.status].filter(Boolean).join(' · ')]) : result.books.map(e => [e.bookId, e.name]);
    $('targetList').replaceChildren(new Option('请选择…', ''), ...list.map(([id, label]) => new Option(label || id, id)));
    $('targetLabel').hidden = false;
    message(list.length ? (draft?'选定草稿后，可先只读核对目标，或直接上传。':'选定记录本后，再次点击“立即登录并上传”。') : '当前账号没有可选目标。');
  } else if (result.previewOnly) {
    showTargetPreview(result.report);
  } else if (result.published || result.unchanged) {
    resetTargets();
    showReport(result.report);
    message(result.unchanged?'内容已一致，未发送保存请求。':
      result.report.saved===null?'回读内容一致，保存回执未确认。请勿重复上传。':'回读核验完成。',result.report.saved===null);
  }
}
async function sendToTarget(previewOnly) {
  if (!imported || aiRunning || !previewSynchronized) throw new Error('请先导入记录并核对最新预览。');
  $('targetPreview').hidden=true;
  const type = $('targetType').value;
  if (!$('targetLabel').hidden && !$('targetList').value) throw new Error('请先选择目标。');
  const value = type === 'number' ? $('expNum').value : $('targetList').value;
  try { handle(await request(previewOnly?'preview-target':'publish', { ...currentEdits(), revision:currentRevision,
    allowDuplicateAttachmentNames: $('allowDuplicateAttachments').checked,
    keepTargetMetadata:type!=='new' && $('keepMetadata').checked,
    compactSections:$('compactSections').checked,reuseExistingImages:$('reuseImages').checked,
    attachSource: $('attachWord').checked, attachmentIds: fileIds, target: { type, value },
    ...connectionInput() })); }
  catch (error) { resetTargets(); throw error; }
}
$('checkTarget').onclick=run(()=>sendToTarget(true),'正在只读核对目标草稿和已有图片…');
$('publish').onclick=run(()=>sendToTarget(false),'正在连接鹰谷，请等待操作完成…');
function invalidateReport() {
  $('targetPreview').hidden = true;
  $('report').hidden = true;
  $('publish').disabled = aiRunning || !imported || !previewSynchronized;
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
    $('attachWord').checked = $('allowDuplicateAttachments').checked = false;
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
  try { credentialStatus((await request('credentials/status')).saved); } catch { credentialStatus(false); }
  try {
    const state = await request('workbench', null, null, 'GET');
    displayTemplate(state.template);
    if (state.current) {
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
