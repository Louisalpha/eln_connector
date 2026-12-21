import {createAttachmentPanel} from './attachment-panel.js';
import {createAppendPanel} from './append-panel.js';
import {createPictureInspector,createPicturePanel,isPicture,pixels} from './image-panel.js';
import {createReviewStream} from './review-stream.js';
import {createLibraryPanel} from './library-panel.js';
import {createNetworkSettings} from './network-ai.js';
const $ = id => document.getElementById(id);
const entryMeta=document.head?.querySelector?.('meta[name="workbuddy-entry"]');
const reviewMode=Boolean(entryMeta);
const standalone=reviewMode&&Boolean(document.head.querySelector('meta[name="ineln-standalone"]'));
let desktop;
const tokenMeta=document.head?.querySelector?.('meta[name="local-token"]');
const token = tokenMeta?.content || new URL(location.href).searchParams.get('token') || '';
let lastBook,accountHint;
if(reviewMode){
  tokenMeta?.remove();
  const proof=document.head.querySelector('meta[name="workbuddy-resume"]');
  if(proof){
    try{
      sessionStorage.setItem('ineln.resume',proof.content);
      addEventListener('pagehide',()=>{try{sessionStorage.setItem('ineln.scroll',String(scrollY));}catch{}});
    }catch{/* Session storage is optional in an embedded browser. */}
    proof.remove();
  }
  try{history.replaceState(null,'','/');}catch{/* Restricted embed. */}
}
function paneReady(){
  if(reviewMode&&!standalone&&parent!==window)parent.postMessage({ineln:'ready'},'*');
}
// An opaque host shell can downgrade the embedded secure context. Chromium
// still supplies getRandomValues, even where randomUUID is unavailable.
const ownerMeta=reviewMode&&document.head.querySelector('meta[name="workbuddy-window"]');
const owner=ownerMeta?.content??globalThis.crypto?.randomUUID?.()??(reviewMode?Array.from(
  globalThis.crypto.getRandomValues(new Uint8Array(18)),b=>b.toString(16).padStart(2,'0')).join(''):undefined);
if(ownerMeta)ownerMeta.remove();
const localHeaders={'X-Local-Token':token,...(owner?{'X-Workbench-Window':owner}:{})};
const names = ['名称', '批号', '规格', '货号 / 型号', '生产厂家', '备注'];
let imported = false;
let working = false;
let aiRunning = false;
let testedConnection = false;
let updateGate,updateTimer,updateExpiry,updateGeneration=0;
let batchAttempt=0;
let canUndo = false;
let serverEdits;
let currentBundle, currentRevision, currentSourceId;
let previewSynchronized = true;
let blocks = {procedureBlocks:[], resultsBlocks:[]};
const editedDuringAi = new Set();
let rendered={},displayFields={},displayLabels={},issues=[];
let resume,editing,textMode=false,selectedFile=null,page=1;
let progressState='',incomplete=false;
let temporaryLogin=false,savedLogin=false;
let library,appendPanel;
const network=createNetworkSettings({$,standalone,onChange(){
  desktop?.refresh();
  pictures.updateActions();
  library?.serviceChanged();
}});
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

// Native confirm is unavailable in cross-origin review panes.
function ask(text,action='确认',trusted=false) {
  if(!reviewMode&&!trusted)return confirm(text);
  const dialog=$('confirmAction');
  if(dialog.open)return false;
  $('actionPrompt').textContent=text;
  const accept=$('acceptAction');
  accept.textContent=action;
  return new Promise(resolve=>{
    let clicked=false;
    // Prevent the second half of a double click on the original list row
    // from going straight through to an overlapping confirmation button.
    accept.disabled=trusted;
    const timer=trusted?setTimeout(()=>{accept.disabled=false;},320):undefined;
    dialog.returnValue='';
    $('cancelAction').onclick=()=>dialog.close('cancel');
    accept.onclick=event=>{
      if(trusted&&(!event?.isTrusted||event.detail>1||accept.disabled||!dialog.open))return;
      clicked=true;
      dialog.close('accept');
    };
    dialog.addEventListener('close',()=>{
      clearTimeout(timer);
      accept.onclick=null;
      accept.disabled=false;
      resolve(dialog.returnValue==='accept'&&(!trusted||clicked));
    },{once:true});
    dialog.showModal();
    if(trusted)$('cancelAction').focus({preventScroll:true});
  });
}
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
  $('partialReview').hidden=!incomplete || Boolean(resume);
  $('partialReview').textContent=incomplete?'这份预览还有内容待核对。请对照原稿检查，或从当前稿重新整理。':'';
  $('publishProgressNote').hidden=!(paused||incomplete);
  $('publishProgressNote').textContent=paused?'AI 整理未完成，将保存当前预览。':
    incomplete?'本版仍有内容待核对。手动保存将使用当前预览。':'';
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
  if(reviewMode){
    const bar=$('libraryCurrent');
    const adjust=()=>document.documentElement.style.setProperty('--review-offset',
      ($('backFromReference').hidden?0:bar.offsetHeight)+'px');
    new ResizeObserver(adjust).observe(bar);
    new MutationObserver(adjust).observe($('backFromReference'),{attributes:true,attributeFilter:['hidden']});
  }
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
function serviceDescription() { return network.description(); }
function showServiceHint() { network.refresh(); }
function keyStatus(result,restore=false) {
  network.keyStatus(result,restore);
  desktop?.refresh(result);
  if(restore)pictures.updateActions();
}
function updateEffort(previous) { network.updateEffort(previous); }
function modelsList(ids,selected) { return network.modelsList(ids,selected); }

let configuringApi=false;
$('settings').addEventListener('close',()=>{configuringApi=false;});
$('networkSettings').ontoggle=async()=>{
  if(standalone||!$('networkSettings').open)return;
  try {
    await ready;
    const {allowedBaseUrls}=await request('ai-allowlist',null,null,'GET');
    network.addresses(allowedBaseUrls);
  } catch {
    network.feedback('未能读取本机的地址建议。可以直接填写 API 基础地址。',true);
  }
};
$('useCustomApi').onclick=()=>{
  try {
    if(network.toggle()) {
      if(configuringApi || !reviewMode)$('settings').close();
      else $('networkSettings').open=false;
      message('本窗口已启用自选 API。');
    }
  } catch(error) {network.feedback(error.message,true);}
};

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
  if(appendPanel&&$('appendDialog').open&&!$('mfa').open){
    $('message').textContent='';
    appendPanel.status(text,error);
    return;
  }
  if(reviewMode&&$('libraryPanel').open&&$('batchPanel').open&&!$('mfa').open){
    $('libraryAlert').textContent=text;
    $('message').textContent='';
    return;
  }
  const status=$('message');
  status.textContent=text;
  status.dataset.error=String(error);
  if ($('mfa').open) $('mfaStatus').textContent=text;
  if(text && !working) notification=setTimeout(()=>{status.textContent='';},error?8500:2800);
}
async function request(route, body, file, method = 'POST', extraHeaders = {}) {
  if(reviewMode&&streamStatus==='expired')throw Object.assign(Error('此页已失效，未发送操作。'),{status:412});
  const headers = { ...localHeaders, ...extraHeaders };
  if (file) {
    headers['X-File-Name'] = encodeURIComponent(file.name);
    headers['X-Last-Modified'] = String(file.lastModified);
  } else if (method === 'POST') headers['Content-Type'] = 'application/json';
  const payload=method==='GET'?undefined:file||JSON.stringify(body||{});
  // Only a small, local checkbox update may finish after the view closes.
  // A publish request must never acquire this behaviour.
  const keepalive=route==='library/attachment-choice'&&Boolean(body?.choice)&&
    typeof payload==='string'&&payload.length<16000;
  const local=reviewMode&&['workbench','library/list','library/open','library/leave','library/save',
    'library/trash-preview','library/trash','library/untrash','blocks/edit','credentials/status','ai-key/status','append/status'].includes(route);
  let response,result;
  try{
    const signal=local?AbortSignal.timeout(['library/open','blocks/edit'].includes(route)?30000:route==='library/save'||route==='workbench'?18000:6500):undefined;
    response=await fetch('/api/' + route, { method, headers,signal,
      body:payload,keepalive,redirect:'error',credentials:'omit' });
    result=await response.json();
  }catch(error){
    if(route.startsWith('append/')){
      const notice=route==='append/confirm'?'未收到发送结果，请先核对附件回执，避免重复添加。':
        '暂时无法连接本机审阅页。恢复连接后请核对暂存列表。';
      throw Object.assign(Error(notice),{unavailable:true});
    }
    if(!local)throw error;
    throw Object.assign(Error('暂时无法连接本机审阅页。'),{unavailable:true});
  }
  const counts = response.headers.get('X-Log-Stats');
  if (counts) {
    try { updateLogStats(JSON.parse(counts)); } catch { /* A malformed diagnostics header cannot block the action. */ }
  } else updateLogStats(result.logSummary);
  if (!response.ok) {
    if(reviewMode&&[403,412].includes(response.status)&&['library/list','workbench'].includes(route)){
      streamStatus='expired';reviewStream.stop();showConnection();
    }
    if (response.status === 409 && result.error === '预览内容已变更，请先核对最新预览后再操作。') {
      previewSynchronized = false;
      $('publish').disabled = true;
      step(2);
      await refreshWorkbench();
      invalidateReport();
    }
    const apiError=route==='models'||route==='library/prepare'||route.startsWith('ai-key/')||route.startsWith('images/');
    const why=apiError?network.errorText(result.error):result.error;
    throw Object.assign(new Error(why || '请求失败。'),{status:response.status,
      ...(route==='library/prepare'&&result.pauseFolder===true?{pauseFolder:true}:{}),
      ...(['library/work-copy','library/copy','library/photo-copy'].includes(route)&&Array.isArray(result.copyIds)?{copyIds:result.copyIds}:{})});
  }
  if((route==='library/save'||route==='library/fork')&&Number.isInteger(result.revision)) {
    if(route==='library/save' && editing && editing.revision===body.revision && currentSourceId===body.sourceId)
      editing.revision=result.revision;
    currentRevision=result.revision;
    if(body.edits)serverEdits=body.edits;
    if(typeof result.canUndo==='boolean')canUndo=result.canUndo;
    if(Object.hasOwn(result,'incomplete'))incomplete=result.incomplete===true;
    if(Object.hasOwn(result,'resume'))updateResume(result.resume);
    syncUndo();
  }
  if(result.library)library?.update(result.library);
  return result;
}
function run(callback, status = '') {
  return async event => {
    event?.preventDefault();
    if(reviewMode&&['quickSave','publish','confirmAppend'].includes(event?.currentTarget?.id)&&
      (!event.isTrusted||event.detail>1||performance.now()<handoffUntil))return;
    if (working) return;
    if (library?.running) {message('记录库正在处理，请稍候。');return;}
    working = true;
    $('targetType').disabled = true;
    const button=event?.currentTarget;
    const appending=reviewMode&&$('appendDialog').open;
    if(appending)$('appendDialog').inert=true;
    const lockAccount=reviewMode&&['testAuth','quickSave','publish','checkTarget','changeDestination','targetList','clearCred','saveCred','mfaForm','resendMfa'].includes(button?.id);
    const lockTarget=lockAccount&&!$('targetLabel').hidden;
    if(lockTarget)$('targetList').disabled=true;
    if(lockAccount)$('accountPanel').inert=true;
    button?.setAttribute('aria-busy','true');
    message(status);
    try { await ready; await files.flush(); await library?.flush(); await callback(event); }
    catch (error) { message(error.message || '操作失败。', true); }
    finally {
      working=false; $('targetType').disabled=false;
      if(appending)$('appendDialog').inert=false;
      if(lockTarget)$('targetList').disabled=false;
      if(lockAccount)$('accountPanel').inert=false;
      library?.resumeSync?.();
      button?.removeAttribute('aria-busy');
      if ($('message').textContent) message($('message').textContent,$('message').dataset.error==='true');
    }
  };
}
function step(n) {
  if ((!imported || pictures.pending) && n!==1) return;
  if(reviewMode&&n!==3&&updateGate)revokeUpdate();
  page=n;
  if(reviewMode){
    document.documentElement.dataset.view=String(n);$('reviewHome').hidden=true;
    desktop?.step(n);
    $('backFromImport').hidden=n!==1||pictures.pending||Boolean(!imported&&library?.active);
    $('backFromImport').textContent=imported?'返回预览':'返回首页';
  }
  for (const button of document.querySelectorAll('[data-step]')) {
    const index=Number(button.dataset.step);
    button.disabled=standalone ? index>=n : (!imported || pictures.pending) && index!==1;
    if(index===n)button.setAttribute('aria-current','step');
    else button.removeAttribute('aria-current');
    button.dataset.done=String(index<n && imported);
    $('step'+index).hidden=index!==n&&!(reviewMode&&!standalone&&n===3&&index===2);
  }
  message('');
  if(n===2 && currentBundle)drawEditors(currentBundle,true);
  if(n===2 && !aiRunning)updateResume(resume);
  if(n===3){updateLayout();updateTargetAction();}
  library?.protectControls();
  refreshQuickAction();
  if(reviewMode&&!standalone&&n===3)$('step3').scrollIntoView({block:'nearest'});
  else scrollTo(0,0);
}
document.querySelectorAll('[data-step],[data-go]').forEach(button => {
  button.onclick = event => {
    if(working || library?.running)return;
    const n=Number(button.dataset.step || button.dataset.go);
    if(standalone && n===1)return library?.returnToImport(event);
    if(!standalone || n<=page)step(n);
  };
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
  // Preserve the text of the imported file, including its empty last label.
  // Imported HTML is always passive. Only the workbench can supply actions.
  if(reviewMode&&id==='resultsDocument'){
    const last=$(id).lastElementChild;
    if(last?.matches('p,h1,h2,h3,h4,h5,h6')&&last.textContent.trim()==='上传文件'&&!last.querySelector('img'))
      last.classList.add('source-upload-label');
  }
}
function displayDocument(result, preserveEdits = false) {
  updateLogStats(result.logSummary);
  if(result.library) library?.update(result.library);
  if (result.current) {
    pictures.evidence(result.pictures);
    if(reviewMode&&result.pictures) {
      const check=result.pictures.reviewed===false&&!result.library?.active?.saved;
      $('pictureEvidence').dataset.check=String(check);
      $('pictureEvidenceTitle').textContent=result.pictures.count+' 张照片'+(check?' · 未人工核对':'')+'　对照原图和转录稿';
      $('backToPaper').hidden=false;
    }
  }
  if (result.reuseMedia && result.bundle) result.bundle.media=currentBundle?.media ?? [];
  if (result.current || Object.hasOwn(result,'incomplete'))incomplete=result.incomplete===true;
  if (Object.hasOwn(result,'resume') || result.current) updateResume(result.resume);
  if (Number.isInteger(result.revision)) {
    currentRevision = result.revision;
    if (result.current && result.bundle) previewSynchronized = true;
  }
  if (result.sourceId !== undefined) currentSourceId = result.sourceId;
  if(result.current)appendPanel?.restore(currentSourceId,result.append);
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
  library?.protectControls();
  refreshQuickAction();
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
        $('chatInput').value += ' @'+block.id+' '; library?.changed();openDialog('chatPanel','chatInput');
      },false);
      const edit=button(['heading','paragraph'].includes(block.kind)?'编辑':'改图表标题',()=>{
        $('blockTitle').textContent='编辑 '+label+' · '+block.id;
        $('blockError').textContent='';
        $('blockText').value=displayLabels[block.id] ?? block.text ?? block.caption ?? '';
        editing={blockId:block.id,revision:currentRevision,initial:$('blockText').value};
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
// A paragraph stays separate from the autosaved form until Apply.
function blockChanged(){
  return editing&&$('blockText').value!==editing.initial;
}
async function cancelBlockEdit(event){
  event.preventDefault();
  const target=editing;
  if(!target||target.applying)return;
  if(blockChanged()&&!await ask('这处修改还没有应用。要放弃并关闭吗？','放弃修改'))return;
  if(editing!==target||target.applying)return;
  editing=null;
  $('blockEditor').close();
}
$('cancelBlock').onclick=cancelBlockEdit;
$('blockEditor').addEventListener('cancel',cancelBlockEdit);
globalThis.addEventListener?.('beforeunload',event=>{
  if(blockChanged()||editing?.applying){event.preventDefault();event.returnValue='';}
});
const applyBlock=run(async()=>{
  try {
    const {blockId,revision}=editing;
    const result=await request('blocks/edit',{blockId,revision,edits:currentEdits(),text:$('blockText').value});
    editing=null;
    $('blockEditor').close();
    displayDocument(result); invalidateReport();
    $('movedCount').textContent='修改已应用，可撤销。';
  } catch (error) { $('blockError').textContent=error.message; }
});
$('blockForm').onsubmit=async event=>{
  event.preventDefault();
  const target=editing;
  if(!target||target.applying)return;
  // Lock the text before run() waits for any pending local saves.
  target.applying=true;
  $('blockError').textContent='';
  $('blockText').readOnly=true;
  const buttons=$('blockForm').querySelectorAll('button:enabled');
  for(const button of buttons)button.disabled=true;
  try{await applyBlock(event);}
  finally{
    target.applying=false;
    $('blockText').readOnly=false;
    for(const button of buttons)button.disabled=false;
    if(editing===target){
      if(!$('blockError').textContent)$('blockError').textContent='暂时无法应用，文字仍在这里。请稍后重试。';
      $('blockText').focus();
    }
  }
};
$('findBlock').oninput = renderBlockList;
function aiConfig() { return network.config(); }
function online() {
  const ai=requireKey();
  return {ai,...(library?.enabled?{localFallback:true}:{})};
}
function requireKey() {
  try { return aiConfig(); }
  catch(error) {
    if(standalone){desktop?.settings();throw error;}
    configuringApi=true;
    $('networkSettings').open=true;
    openDialog('settings',$('aiBase').value?'useCustomApi':'aiBase');
    network.feedback(error.message,true);
    throw error;
  }
}
function apiAction(callback) {
  return run(async()=>{
    const revision=network.revision();
    try { await callback(revision); }
    catch(error) {
      if(revision!==network.revision())return;
      network.feedback(error.message,true);
      throw error;
    }
  });
}
$('rememberKey').onclick=apiAction(async revision=>{
  const ai=network.config('remember');
  if(!ai.campusOnly || ai.useSavedKey)throw new Error('此地址不能保存新 Key。');
  const saved=await request('ai-key/save',{baseUrl:ai.baseUrl,apiKey:ai.apiKey,model:ai.model});
  const current=revision===network.revision();
  keyStatus(saved);
  if(current)network.feedback('已为当前系统账号加密保存。');
});
$('forgetKey').onclick=apiAction(async revision=>{
  const temporary=network.temporary();
  const cleared=await request('ai-key/clear');
  const current=revision===network.revision();
  keyStatus(cleared);
  if(!current)return;
  $('aiKey').focus();
  network.feedback(temporary?'本次已停用文件中的 Key。原文件未变更。':'已清除这台电脑保存的 API Key。');
});
$('models').onclick=apiAction(async revision=>{
  const ai=network.config('models');
  network.feedback('正在读取模型列表…');
  const {models}=await request('models',{ai});
  if(revision!==network.revision())return;
  if(!Array.isArray(models) || !models.length)throw new Error('没有读到可用模型。请检查 Key 和地址，或直接填写模型 ID。');
  const count=modelsList(models,ai.model);
  if(!count)throw new Error('没有读到可用的模型 ID。');
  $('aiModel').focus();
  network.feedback('已读取 '+count+' 个模型，可在文字或图片模型输入框中选择。');
});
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
  if (event.type==='provider_fallback')label=standalone?'正在重新连接 AI 服务':'正在重新连接自选 API';
  else if (event.type==='retry_wait') {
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
    {mode:'structure',supplementalNotes:$(library?.enabled?'reviewNotes':'supplementalNotes').value.trim(),ai};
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
  $('aiActivity').textContent=standalone?'正在连接 AI 服务':'正在连接自选 API';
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
      headers:{'Content-Type':'application/json',...localHeaders},body:JSON.stringify(body)});
    if (!response.ok) {
      const problem=await response.json();
      terminal=response.status!==409;
      throw new Error(network.errorText(problem.error) || '无法开始 AI 整理。');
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
        if(event.type==='error') throw new Error(network.errorText(event.message));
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
    library?.resumeSync?.();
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

const pictures=createPicturePanel({$,request,run,message,ask,requireKey,sourceMode,acceptSource,step,online,embedded:reviewMode,standalone,
  inspect:reviewMode?createPictureInspector({$,request,active:()=>library?.active}):null,
  service:serviceDescription,libraryEnabled:()=>library?.enabled,onChange:()=>library?.changed(),
  canSelect:()=>page===1 && !working,
  restorePreview(state) {
    if (state.current && state.sourceId!==currentSourceId) {
      imported=true;
      $('filename').textContent=state.name;
      displayDocument(state);
      files.reset();
      (state.attachments??[]).forEach(files.add);
      document.querySelector('[data-go="2"]').disabled=$('publish').disabled=false;
      resetTargets();
    }
    step(1);
  },
});
let imageMode=false;
function sourceMode(mode) {
  if(standalone&&mode===false&&pictures.unfiled)mode='image';
  textMode=mode===true;
  imageMode=mode==='image';
  $('fileTab').setAttribute('aria-pressed',String(!mode));
  $('textTab').setAttribute('aria-pressed',String(textMode));
  $('imageTab').setAttribute('aria-pressed',String(imageMode));
  $('filePane').hidden=textMode;
  $('textPane').hidden=!textMode;
  $('docx').accept=imageMode?'.jpg,.jpeg,.png,.webp':'.docx,.pdf,.txt,.md,.jpg,.jpeg,.png,.webp';
  if (imageMode) {
    $('dropArea').dataset.picked='false';
    $('dropText').textContent='选择图片、拖入照片或粘贴截图';
    $('dropHint').textContent='PNG、JPG、WebP · 每张最多 20 MB · 最多 6 张';
  } else if (!textMode) {
    if (selectedFile) chooseFile(selectedFile);
    else clearFile();
  }
  pictures.activate(imageMode);
  desktop?.source(mode);
  if (textMode) $('rawNotes').focus();
}
$('fileTab').onclick=()=>{if(!working && !pictures.pending)sourceMode(false);};
$('textTab').onclick=()=>{if(!working && !pictures.pending)sourceMode(true);};
$('imageTab').onclick=()=>{if(!working)sourceMode('image');};
function clearFile() {
  selectedFile=null;
  $('docx').value='';
  $('dropArea').dataset.picked='false';
  $('dropText').textContent='把记录拖到这里，或选择文件';
  $('dropHint').textContent='Word、PDF、TXT、Markdown 或图片 · 支持粘贴截图';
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
function chooseFiles(files) {
  const list=Array.from(files??[]);
  if (!list.length || working || pictures.pending) return;
  if (list.every(isPicture)) return pictures.select(list);
  if (imageMode || list.length!==1) {
    message(imageMode?'请选择 PNG、JPG 或 WebP 图片。':'可一次导入一份文档或同一记录的多张图片。',true);
    return;
  }
  chooseFile(list[0]);
}
$('docx').onchange=()=>chooseFiles($('docx').files);
for (const type of ['dragenter','dragover','dragleave','drop']) $('dropArea').addEventListener(type,e=>{
  e.preventDefault();
  $('dropArea').dataset.dragging=String(type==='dragenter'||type==='dragover');
  if(type==='drop'){
    chooseFiles(e.dataTransfer.files);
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
  if(library?.enabled && !file && $('rawNotes').value===text)$('rawNotes').value='';
  pictures.reset();
  if(library?.enabled)result.notes=$('supplementalNotes').value.trim();
  await acceptSource(result,local,{saveNotes:Boolean(library?.enabled && result.notes)});
}
async function acceptSource(result,local,{saveNotes=false}={}) {
  if(library?.enabled) {
    $('reviewNotes').value=result.notes??'';
    $('reviewNotesPanel').open=false;
    if(reviewMode)library?.displayNotes();
    $('supplementalNotes').value='';
    $('chatScope').value='all';
  }
  $('sectionFilter').value=$('findBlock').value=$('chatInput').value=$('chatStatus').textContent='';
  $('audit').open=false;
  progressState='';
  incomplete=false;
  updateResume(null);
  canUndo=false;
  blocks={procedureBlocks:[],resultsBlocks:[]};
  currentBundle=currentRevision=currentSourceId=undefined;
  previewSynchronized=true;imported=true;
  document.querySelector('[data-go="2"]').disabled=false;
  files.reset();
  invalidateReport();
  $('publish').disabled=false;
  $('filename').textContent=result.name || selectedFile?.name || '实验记录.txt';
  $('expNum').value='';
  resetTargets();
  step(2);
  displayDocument({history:[],...result});
  library?.evidence(result);
  if(reviewMode)await files.restore(result.attachments);
  if(saveNotes)await library.flush(true);
  if(!local)await organizePreview();
}
$('preview').onclick=run(()=>importSource(false),'正在导入记录…');
$('localPreview').onclick=run(()=>importSource(true),'正在本机解析记录…');
$('backToReview').onclick=()=>step(2);
$('nextRecord').onclick=run(async()=>{
  await request('workbench/reset',{sourceId:currentSourceId,revision:currentRevision});
  if(library?.enabled){resetLogin();library.resetWindow();}
  imported=canUndo=false;
  pictures.reset();pictures.evidence();
  clearFile();
  for(const id of ['rawNotes','supplementalNotes','templateFile','expNum','extras','title','keywords','chatInput','findBlock','blockText'])$(id).value='';
  for(const id of ['document','abstractDocument','resultsDocument','rows','files','conversation','blockList','sectionNavigation'])$(id).replaceChildren();
  for(const id of ['filename','saveTitle','reportLine','chatStatus'])$(id).textContent='';
  $('report').querySelector('dl').replaceChildren();
  $('targetPreview').querySelector('dl').replaceChildren();
  $('attachWord').checked=false;
  $('targetType').value=reviewMode?'new':'number';
  $('extrasPanel').open=false;
  $('chatScope').value='all';
  document.querySelector('[data-go="2"]').disabled=true;
  files.reset();issues=[];blocks={};rendered={};displayFields={};displayLabels={};progressState='';
  currentBundle=currentRevision=currentSourceId=serverEdits=editing=undefined;
  incomplete=false;
  updateResume(null);renderIssues();displayTemplate(null);invalidateReport();
  resetTargets();sourceMode(false);step(1);
});
$('undo').onclick = run(async () => {
  const result = await request('bundle/undo', {revision:currentRevision, edits:currentEdits()});
  progressState='';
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
function attachmentTarget(){
  const type=$('targetType').value;
  if(type==='bound')return {type,id:originalPage()};
  if(type==='number')return {type,id:$('expNum').value.trim()};
  if($('targetLabel').hidden)return;
  const picked=$('targetList').selectedOptions[0];
  if(picked?.value)return {type,id:picked.value,name:picked.dataset.bookName};
}
const files=createAttachmentPanel({$,request,run,embedded:reviewMode,update:invalidateReport,message,idle:()=>library?.resumeSync?.(),
  settle:()=>library?.running?library.flush():undefined,
  context:()=>({sourceId:currentSourceId,revision:currentRevision,target:reviewMode?attachmentTarget():undefined,
    lastBook:canReuseBook()?lastBook:undefined})});
const firstAttachmentLogin=()=>!savedLogin&&!testedConnection&&!lastBook&&!files.hasTarget;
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
  savedLogin=Boolean(saved);
  $('credState').textContent=saved?(temporaryLogin?'本次从文件载入':'已记住'):'';
  $('clearCred').textContent=temporaryLogin?'本次不用':'忘记账号';
  $('saveCred').hidden=temporaryLogin;
  $('clearCred').hidden=!saved;
  $('accountPanel').open=!saved;
}
function resetLogin() {
  if(reviewMode&&testedConnection)lastBook=accountHint=undefined;
  testedConnection=false;
  $('account').value=$('password').value=$('cookieHeader').value='';
  credentialStatus(savedLogin);
}
function expireLogin(){
  testedConnection=false;
  lastBook=accountHint=undefined;
  $('expNum').value='';
  files.discard(true);
  resetTargets();
  $('accountPanel').open=true;
  $('credState').textContent='请重新登录';
}
$('saveCred').onclick = run(async () => {
  if ($('cookieHeader').value.trim()) throw new Error('保存账号密码前，请先清空备用 Cookie 输入框。');
  const firstLogin=firstAttachmentLogin();
  credentialStatus((await request('credentials/save', entered())).saved);
  if(reviewMode&&!firstLogin)$('expNum').value='';
  testedConnection=false;
  library?.resetWindow();
  lastBook=accountHint=undefined;
  if(!firstLogin)files.discard(true);
  $('account').value = $('password').value = '';
  resetTargets();
  message('凭据已由当前系统用户加密保存。');
});
$('clearCred').onclick = run(async () => {
  credentialStatus((await request('credentials/clear')).saved);
  if(reviewMode)$('expNum').value='';
  testedConnection=false;
  library?.resetWindow();
  lastBook=accountHint=undefined;
  files.discard(true);
  $('cookieHeader').value = $('account').value = $('password').value = '';
  resetTargets();
  message(temporaryLogin?'本次已停用文件中的账号。原文件未变更。':'已清除本机凭据。');
});
let handoffUntil=0,handoffTimer;
const roundReceipts=new Map();
function canBindBook(){
  const active=library?.active;
  return Boolean(active&&!active.delivery&&
    !active.protected&&!active.shelved&&active.v===active.head&&active.actionable&&
    $('targetType').value==='new'&&!$('account').value&&!$('password').value&&!$('cookieHeader').value);
}
function canReuseBook(){
  return Boolean(canBindBook()&&lastBook&&!library.active.replaced&&!library.active.previous&&$('targetLabel').hidden);
}
function originalPage(){
  const item=library?.active;
  if(reviewMode&&testedConnection&&item?.canCompareOriginal&&item.v===item.head&&
     !item.uncertain&&!item.protected&&!item.shelved&&!item.saved&&!item.previous&&!item.replaced&&
     !$('account').value&&!$('password').value&&!$('cookieHeader').value)return item.expId;
}
function compareOnOpen(){
  const type=$('targetType').value;
  return originalPage()&&!files.blocked&&(type==='bound'||type==='number'&&!$('expNum').value&&!files.hasTarget);
}
function refreshQuickAction() {
  if(!reviewMode)return;
  const active=library?.active;
  const canReuse=canReuseBook(),quick=$('quickSave');
  const enabled=active&&!active.protected&&!active.saved&&!active.shelved&&page===2&&!library.needsRefresh&&streamStatus!=='expired';
  const canAttach=active&&!active.uncertain&&!active.shelved&&page===2&&!library.needsRefresh&&streamStatus!=='expired';
  const reference=canAttach&&active.protected;
  $('saveRecord').hidden=!reference;
  if(standalone)$('appendFiles').title='只给鹰谷已有的草稿添加文件，不改正文。';
  $('appendFiles').hidden=!canAttach;
  $('appendFiles').classList.toggle('primary',Boolean(reference||active?.saved));
  $('saveRecord').disabled=$('appendFiles').disabled=!imported||!previewSynchronized||aiRunning;
  $('recordHint').hidden=!reference;
  $('recordHint').textContent=reference?'补附件不改正文。保存整份会使用本机副本。':'';
  quick.hidden=!enabled;
  quick.disabled=!imported||!previewSynchronized||aiRunning||performance.now()<handoffUntil;
  if(canReuse) {
    quick.textContent='确认并保存到「'+lastBook.name+'」';
    quick.title='在「'+lastBook.name+'」新建鹰谷草稿并核对回执';
  } else {
    quick.textContent=active?.uncertain?'核对回执':active?.delivery?'更新整份草稿…':$('targetLabel').hidden?'保存整份记录…':'核对保存位置';
    quick.title='';
    if(compareOnOpen()){
      quick.textContent='查看原页改动';
      quick.title='只读核对鹰谷 ID '+active.expId+'，确认后才会更新';
    }
  }
  if(standalone&&!canReuse&&enabled&&!active.uncertain&&!active.delivery){
    quick.textContent='保存整份到鹰谷 →';
    quick.title='下一步选择保存位置，也可随稿添加附件';
  }
  if(files.blocked&&enabled)quick.textContent='核对附件';
  $('changeDestination').hidden=!enabled||!canReuse||files.blocked;
  const total=$('files').children.length;
  const source=active?.hasPictures?'识别用图片':'原稿';
  const info=[canReuse&&accountHint,canReuse&&'记录本 '+lastBook.id,
    total&&'附件 '+files.count+'/'+total,(total||canReuse||$('attachWord').checked)&&($('attachWord').checked?'附'+source:source+'未附')].filter(Boolean);
  $('saveContext').hidden=!enabled||!info.length||active?.uncertain;
  $('saveContext').textContent=info.join(' · ');
  $('addReviewNotes').disabled=$('apiChat').disabled=$('apiReorganize').disabled=!imported||active?.protected||pictures.pending;
}
function guardHandoff() {
  handoffUntil=performance.now()+450;
  clearTimeout(handoffTimer);
  $('quickSave').blur();
  refreshQuickAction();
  handoffTimer=setTimeout(refreshQuickAction,470);
}
async function afterSave(result) {
  if(!reviewMode||!(result.published||result.unchanged)||result.uncertain||!result.library?.active?.saved)return;
  lastBook=result.reviewBook||lastBook;
  const title=$('title').value.trim()||$('filename').textContent;
  const status=result.unchanged?'原页已一致':'已保存并回读';
  $('receiptText').textContent='上一份「'+title+'」'+(result.unchanged?'与鹰谷原页一致':'已在鹰谷回读核对');
  $('receiptStrip').hidden=false;
  $('viewReceipt').hidden=false;
  const panel=$('lastReportBody');
  for(const detail of panel.children)detail.open=false;
  const detail=document.createElement('details');
  const label=document.createElement('summary');
  label.textContent=title+' · '+status;
  detail.open=true;detail.append(label);
  for(const field of [$('reportLine'),$('report').querySelector('dl')]) {
    const item=field.cloneNode(true);
    item.removeAttribute('id');detail.append(item);
  }
  panel.prepend(detail);
  roundReceipts.set(result.library.active.id,result.unchanged?'unchanged':'saved');
  try{if(await library.advance())guardHandoff();}
  catch{step(2);message('上一份已保存，请从记录库打开下一份。',true);}
}
function finishReview({later,remaining,added}) {
  if(!reviewMode)return;
  const unchanged=[...roundReceipts.values()].filter(v=>v==='unchanged').length;
  const saved=roundReceipts.size-unchanged;
  const lines=[saved&&'鹰谷已保存并回读 '+saved+' 份',unchanged&&'原页一致 '+unchanged+' 份',
    remaining>added&&'留待审阅 '+(remaining-added)+' 份',added&&'另有 '+added+' 份新到'].filter(Boolean);
  roundReceipts.clear();
  $('receiptText').textContent=lines.join(' · ')||(later?'已留待下次审阅':'本轮完成');
  $('receiptStrip').hidden=false;
  $('viewReceipt').hidden=!$('lastReportBody').children.length;
  showReviewHome();
  $('queueHeadline').textContent=remaining?remaining+' 份记录待审':'本轮审阅完成';
  $('queueLead').textContent=remaining?'进度已保留，可以随时继续。':'下次有新材料时，放入投递文件夹即可。';
}
function showReviewHome(){
  if(imported||currentSourceId||pictures.pending){
    files.reset();
    appendPanel?.restore(undefined,{files:[]});
    $('attachWord').checked=false;
    $('extras').value=$('expNum').value='';
    $('targetType').value='new';
    $('copyNotice').hidden=true;
    $('reviewNotes').value=$('chatInput').value='';
    $('sourceEvidenceImages').replaceChildren();
    $('sourceEvidence').open=false;
    resetTargets();invalidateReport();
  }
  if(standalone){
    $('rawNotes').value=$('supplementalNotes').value='';
    $('templateFile').value='';
    $('extrasPanel').open=false;
    clearFile();
    displayTemplate(null);
  }
  page=0;imported=false;currentSourceId=currentRevision=currentBundle=serverEdits=undefined;
  pictures.reset();pictures.evidence();
  $('step1').hidden=$('step2').hidden=$('step3').hidden=true;
  if(standalone){
    sourceMode(false);
    step(1);
    library?.displayResume();
    return;
  }
  $('reviewHome').hidden=false;
  document.documentElement.dataset.view='home';
  refreshQuickAction();
  scrollTo(0,0);
}
// A local transport warning has a single place to live. A real newer
// edition or a failed history render retains its own review action.
let streamStatus='online',readFailed=false,recoveryTimer,recoveryDelay=1500;
function showConnection(){
  const status=streamStatus==='online'&&readFailed?'retrying':streamStatus;
  const text={
    online:'',
    retrying:'正在恢复本机同步…',
    offline:standalone?'正在尝试恢复本机连接。请保留未保存的文字。':'正在重试。若长期未恢复，请先保留未保存的文字，再告诉 WorkBuddy「打开鹰谷待审」。',
    expired:standalone?'连接已结束。请保留未保存的文字，重新打开鹰谷记录。':'这个页面的连接已结束。请保留未保存的文字，告诉 WorkBuddy「打开鹰谷待审」。',
  }[status];
  $('syncStatus').textContent=text;
  $('syncWarning').hidden=!text;
  $('retrySync').hidden=(status!=='offline'&&!readFailed)||status==='expired';
  refreshQuickAction();
}
function syncFailed(failed){
  clearTimeout(recoveryTimer);
  readFailed=failed;
  if(!failed)recoveryDelay=1500;
  else if(streamStatus!=='expired'){
    recoveryTimer=setTimeout(()=>{
      if(streamStatus==='online')void reconcilePage();
    },recoveryDelay);
    recoveryDelay=Math.min(recoveryDelay*2,15000);
  }
  showConnection();
}
async function reconcilePage(){
  if(initializing||!library?.enabled)return;
  await library.retryLeave();
  await library.retrySave();
  await library.synchronize();
}
const reviewStream=reviewMode&&createReviewStream({
  headers:localHeaders,onReady:paneReady,onChange:reconcilePage,hidden:Boolean(document.hidden),
  onStatus(code){
    streamStatus=code;
    if(code==='expired')clearTimeout(recoveryTimer);
    if(code==='online'&&readFailed)return syncFailed(true);
    showConnection();
  },
});
function stopChanges(){
  clearTimeout(recoveryTimer);
  clearTimeout(bootTimer);
  reviewStream.stop();
}
function listenForChanges(recover=false){
  reviewStream.start(recover);
}
function bindHostControls() {
  const setup=$('copyPhrase'),phrase=$('schedulePhrase'),setupHint=$('setupHint');
  let setupState='copy',setupTimer;
  const showCopy=reason=>{
    setupState='copy';setup.disabled=false;setup.textContent='复制设置指令';
    phrase.hidden=false;setupHint.textContent=reason;
  };
  if(window.parent!==window){
    let requested=false,timer;
    const button=$('checkNow'),hint=$('checkHint');
    const retry=()=>{
      // Only a fresh human click can request another check. Acknowledging
      // the host message is not evidence that collection has finished.
      requested=false;button.hidden=false;
    };
    const fallback=()=>{
      hint.hidden=false;hint.textContent='请先查看对话。如未开始，可再次点击或说“整理鹰谷记录并打开待审”。';
      timer=setTimeout(retry,650);
    };
    addEventListener('message',event=>{
      if(event.source!==parent)return;
      if(event.data?.ineln==='available'){
        if(!requested){button.hidden=false;hint.hidden=true;}
        if(setupState==='copy'&&!setupTimer){
          setupState='request';phrase.hidden=true;setup.textContent='发送设置请求';
        }
      }
      if(setupState==='pending'&&['setupSent','setupUnavailable'].includes(event.data?.ineln)){
        clearTimeout(setupTimer);
        if(event.data.ineln==='setupUnavailable')showCopy('请复制下方指令，在 WorkBuddy 中发送。已有任务可跳过。');
        else {
          setupState='done';setup.hidden=true;
          setupHint.textContent='请在 WorkBuddy 查看并确认。文字如留在输入框，请按发送。启用状态以「定时任务」为准。';
        }
      }
      if(requested&&['sent','unavailable'].includes(event.data?.ineln)){
        clearTimeout(timer);
        if(event.data.ineln==='unavailable')fallback();
        else {
          hint.hidden=false;hint.textContent='请在对话中查看收件结果。如文字留在输入框，请按发送。';
          timer=setTimeout(retry,3000);
        }
      }
    });
    button.onclick=event=>{
      if(!event.isTrusted||event.detail>1||requested||button.hidden||button.disabled||!button.getClientRects().length)return;
      requested=true;button.hidden=true;hint.hidden=false;
      hint.textContent='正在请求 WorkBuddy 收件。';timer=setTimeout(fallback,5000);
      parent.postMessage({ineln:'collect'},'*');
    };
  }
  $('setupGuide').onclick=()=>{
    const details=$('firstUse');
    $('reviewExtras').after(details);details.hidden=false;details.open=true;
    details.scrollIntoView({block:'nearest'});
  };
  $('settings').addEventListener('close',()=>{
    if($('firstUse').parentElement===$('settings')){
      $('firstUse').open=false;$('reviewHome').append($('firstUse'));
    }
  });
  setup.onclick=async event=>{
    if(!event.isTrusted||setup.hidden||setup.disabled)return;
    if(setupState==='request'){
      setupState='pending';setup.disabled=true;setup.textContent='等待 WorkBuddy 响应…';
      setupTimer=setTimeout(()=>showCopy('未收到回复。请先查看 WorkBuddy 对话和「定时任务」，如未收到请求，再复制下方指令发送。'),5000);
      parent.postMessage({ineln:'setup'},'*');
      return;
    }
    if(setupState!=='copy')return;
    try{await navigator.clipboard.writeText(phrase.textContent);$('copyPhrase').textContent='已复制，在 WorkBuddy 中发送即可';}
    catch{
      const text=document.createRange();text.selectNodeContents(phrase);
      const selected=getSelection();selected.removeAllRanges();selected.addRange(text);
      $('copyPhrase').textContent='已选中，按 Ctrl+C 复制';
    }
  };
}
function bindReview() {
  appendPanel=createAppendPanel({$,request,run,ask,connectionInput,handle,
    context:()=>({sourceId:currentSourceId,revision:currentRevision,name:$('filename').textContent,expId:library?.active?.expId}),
    blocked:()=>working||library?.running||aiRunning,
    loginExpired:expireLogin,
  });
  globalThis.addEventListener('pagehide',stopChanges);
  $('retrySync').textContent='立即重试';
  $('retrySync').onclick=()=>bootPending?void bootPanel():reviewStream.retry();
  document.documentElement.classList.add('workbuddy');
  document.querySelector('.brand strong').textContent='鹰谷记录';
  $('targetType').value='new';
  $('targetControls').querySelector('h2').textContent='保存到鹰谷';
  $('publish').parentElement.before($('targetPreview'));
  $('reviewExtras').hidden=false;
  $('openSettings').lastChild.textContent='更多';
  $('openSettings').setAttribute('aria-label','更多');
  $('step2').querySelector('h1').classList.add('sr');
  // Move the existing DOM. Single and batch review must never keep two
  // distinct sets of identity fields or copy a password between controls.
  const accountPanel=$('accountPanel');
  const placeLogin=()=>{
    if($('appendDialog').open)return;
    const batch=$('libraryPanel').open&&$('batchPanel').open;
    if(batch&&accountPanel.parentElement!==$('batchLogin')){
      $('batchLogin').append(accountPanel);
      const pendingInput=Boolean($('account').value||$('password').value||$('cookieHeader').value);
      accountPanel.open=pendingInput||!savedLogin&&!testedConnection;
      if(pendingInput)$('credState').textContent='本次输入';
    }else if(!batch&&accountPanel.parentElement===$('batchLogin')){
      $('saveSheet').prepend(accountPanel);
      if(!testedConnection)resetLogin();
    }
  };
  $('batchPanel').addEventListener('toggle',placeLogin);
  $('libraryPanel').addEventListener('toggle',placeLogin);
  $('libraryPanel').addEventListener('close',placeLogin);
  $('saveRecord').onclick=run(async()=>{
    if(page!==2||library.needsRefresh||!library.active?.protected)return;
    const staged=appendPanel.staged();
    if(!await library.prepareWorkCopy())return;
    const version=library.active.v;
    $('copyNotice').textContent=(version>1?
      '已打开修改过的工作副本 v'+version+'「'+$('title').value+'」。请向上核对副本正文。':
      '已打开本机工作副本 v1，原件不变。确认后才会写入鹰谷。')+
      (staged?'参照页暂存的 '+staged+' 个补充附件不会随整稿发送。':'');
    $('copyNotice').hidden=false;
    step(3);
    $('step3').scrollIntoView({block:'start'});
  },'正在打开工作副本…');
  $('changeDestination').onclick=run(async()=>{
    const list=canReuseBook();
    step(3);
    if(list)await sendToTarget(false,null,true);
  });
  $('step3').querySelector('[data-go="2"]').textContent='收起';
  document.addEventListener('keydown',e=>{
    if(e.repeat&&['Enter',' '].includes(e.key)&&e.target.closest?.('#quickSave,#publish,#confirmBatch,#confirmReadback,#confirmAppend'))e.preventDefault();
    if(e.key==='Escape'&&!e.repeat&&!e.isComposing&&!e.defaultPrevented&&library?.active?.protected&&
       !document.querySelector('dialog[open]')&&!$('backFromReference').hidden){
      e.preventDefault();$('backFromReference').click();
    }
  },true);
  $('quickSave').onclick=run(async()=>{
    const active=library.active;
    if(!active||active.protected||active.saved||active.shelved||page!==2)return;
    if(library.needsRefresh||performance.now()<handoffUntil)return;
    const reuse=canReuseBook();
    if(files.blocked&&reuse){step(3);await sendToTarget(false,null,true);return;}
    if(reuse) {
      await sendToTarget(false,lastBook);
      return;
    }
    if(active.delivery&&$('targetType').value==='new'){$('targetType').value='number';resetTargets();}
    if(compareOnOpen()){
      $('targetType').value='bound';
      resetTargets();files.changeTarget();
      step(3);
      message('正在只读核对上次保存的原页…');
      await sendToTarget(true);
      return;
    }
    step(3);
    if($('targetType').value==='new'&&$('targetLabel').hidden&&(savedLogin||testedConnection))await sendToTarget(false);
  });
  $('backToPaper').onclick=()=>{
    $('pictureEvidence').open=false;
    $('pictureEvidenceTitle').focus({preventScroll:true});
    $('pictureEvidence').scrollIntoView({block:'start'});
  };
  $('homeImport').onclick=()=>{
    if(!working&&!library.running&&page===0)$('homeDocument').click();
  };
  $('homeDocument').onchange=event=>{
    const [file]=$('homeDocument').files;
    $('homeDocument').value='';
    if(!file||page!==0)return;
    return run(async()=>{
      if(page!==0||library.active)throw Error('已打开其他记录，请先返回首页。');
      if(!/\.(?:docx|pdf|txt|md)$/i.test(file.name))throw Error('请选择 Word、PDF、TXT 或 Markdown 文档。');
      const state=await request('import',null,file);
      $('copyNotice').hidden=true;
      $('targetType').value='new';
      await acceptSource(state,true);
      message('文档已导入本机。核对后可保存整份记录。');
    },'正在本机预览文档…')(event);
  };
  $('startImport').onclick=()=>{$('settings').close();step(1);};
  $('backFromImport').onclick=()=>{
    if(working||library.running||pictures.pending)return;
    if(imported)step(2);
    else showReviewHome();
  };
  $('addReviewNotes').onclick=()=>{
    $('settings').close();step(2);$('reviewNotesPanel').hidden=false;
    $('reviewNotesPanel').open=true;$('reviewNotes').focus();
  };
  if(!standalone)bindHostControls();
  $('apiChat').onclick=()=>{$('settings').close();openDialog('chatPanel','chatInput');};
  $('apiReorganize').onclick=()=>{$('settings').close();$('retryAi').click();};
  $('viewReceipt').onclick=()=>$('lastReport').showModal();
  $('closeLastReport').onclick=()=>$('lastReport').close();
  $('nextRecord').onclick=()=>$('openLibrary').click();
  const wake=()=>{if(!document.hidden){if(bootPending)void bootPanel();else reviewStream.wake();}};
  globalThis.addEventListener('focus',wake);
  globalThis.addEventListener('online',wake);
  document.addEventListener('visibilitychange',()=>{reviewStream.visibility(document.hidden);wake();});
}

function hasReceipt() {
  const item=library?.active;
  return Boolean(reviewMode&&item?.uncertain&&item.expId&&item.sentVersion);
}
function revokeUpdate(){
  ++updateGeneration;
  clearTimeout(updateTimer);
  clearTimeout(updateExpiry);
  updateGate=undefined;
  $('targetPreview').hidden=true;
}
function grantUpdate(review,report){
  if(!testedConnection||review.expId!==report.expId||!review.token)throw Error('目标已变化，请重新查看改动。');
  const gate=updateGate={...review,armed:false,revision:currentRevision,sourceId:currentSourceId,
    changed:Boolean(report.imagesToUpload||report.attachmentsToUpload||
      [report.add,report.changed,report.clear,report.metadata,report.renamed].some(items=>items?.length))};
  // The new button can appear under a pointer held down on the old one.
  updateTimer=setTimeout(()=>{
    if(updateGate===gate){gate.armed=true;updateTargetAction();}
  },450);
  updateExpiry=setTimeout(()=>{
    if(updateGate!==gate)return;
    revokeUpdate();updateTargetAction();
    message('核对结果已过期，请重新查看改动。');
  },10*60*1000);
}
function updateTargetAction() {
  const receipt=hasReceipt(),item=library?.active;
  if(reviewMode){
    $('receiptTarget').hidden=!receipt;
    $('step3').querySelector('h1').textContent=receipt?'核对上次保存':'保存到鹰谷';
    $('targetControls').hidden=receipt;
    if(receipt)$('receiptHint').textContent='鹰谷 ID '+item.expId+' · 写入版本 v'+item.sentVersion;
    $('targetType').querySelector('option[value="new"]').disabled=Boolean(item?.delivery);
    const original=originalPage();
    $('originalOption').disabled=$('originalOption').hidden=!original;
    if(!original&&$('targetType').value==='bound'){
      revokeUpdate();$('targetType').value='number';
      $('targetLabel').hidden=true;$('numberLabel').hidden=false;$('targetHint').hidden=true;
    }
    $('targetHint').textContent=$('targetType').value==='bound'?'鹰谷 ID '+original:'先读取列表，再选位置。';
    if(item?.delivery&&$('targetType').value==='new'){
      $('targetType').value='number';$('targetLabel').hidden=true;$('numberLabel').hidden=false;$('targetHint').hidden=true;
    }
    $('saveSheet').querySelector('.attachments').hidden=Boolean(item?.uncertain);
    $('publish').hidden=receipt;
    $('checkTarget').textContent=receipt?'只读核对原页':'查看改动';
    $('checkTarget').classList.toggle('primary',receipt);
    $('checkTarget').classList.toggle('quiet',!receipt);
    $('targetPreview').querySelector('h2').textContent=receipt?'与写入时正文的差异':'预计改动';
  }
  const type=$('targetType').value || 'number';
  const selecting=type!=='number' && type!=='bound' && $('targetLabel').hidden;
  $('publish').textContent=selecting ? (type==='draft'?'读取草稿':'读取记录本') : type==='new'?'新建并保存':'保存草稿';
  if(standalone&&selecting&&!testedConnection)$('publish').textContent='登录并'+$('publish').textContent;
  $('checkTarget').hidden=!receipt&&(type==='new' || selecting || !imported);
  $('checkTarget').disabled=!imported || !previewSynchronized || aiRunning;
  $('overwriteNote').hidden=type==='new';
  $('publish').disabled=receipt||reviewMode&&!selecting&&(files.blocked||!$('targetLabel').hidden&&!$('targetList').value)||!imported || !previewSynchronized || aiRunning || !$('report').hidden || Boolean(library?.blocked && !selecting);
  if(reviewMode&&!receipt&&!selecting){
    if(type==='new')$('publish').textContent='确认并保存草稿';
    else {
      const compared=updateGate&&testedConnection&&!$('targetPreview').hidden&&
        currentRevision===updateGate.revision&&currentSourceId===updateGate.sourceId;
      $('checkTarget').hidden=Boolean(compared);
      $('checkTarget').classList.add('primary');$('checkTarget').classList.remove('quiet');
      $('checkTarget').disabled||=files.blocked||type==='draft'&&!$('targetList').value;
      $('publish').hidden=!compared||!updateGate.changed;
      $('publish').disabled||=$('publish').hidden||!updateGate.armed;
      if(compared)$('publish').textContent='确认更新鹰谷 ID '+updateGate.expId;
    }
  }
  refreshQuickAction();
}
function resetTargets() {
  if(reviewMode)revokeUpdate();
  $('targetList').replaceChildren();
  $('targetPreview').hidden=true;
  $('targetLabel').hidden=true;
  $('numberLabel').hidden=($('targetType').value || 'number')!=='number';
  $('targetHint').hidden=!$('numberLabel').hidden;
  updateTargetAction();
}
$('targetType').onchange=()=>{
  if(reviewMode&&files.hasTarget)files.discard();
  invalidateReport();resetTargets();files.changeTarget();
};
$('expNum').oninput=()=>{files.changeTarget(true);if(reviewMode)invalidateReport();};
$('expNum').onchange=()=>files.changeTarget();
$('expNum').onkeydown=event=>{
  if(reviewMode&&event.key==='Enter'&&!event.isComposing&&!event.repeat){
    event.preventDefault();
    if(!working&&!$('checkTarget').hidden){
      files.changeTarget();$('checkTarget').click();
    }
  }
};
const bindPickedBook=run(async()=>{
  if(reviewMode){
    const picked=$('targetList').selectedOptions[0];
    if(canBindBook()&&picked?.value&&picked.dataset.bookName)
      await files.bindBook({id:picked.value,name:picked.dataset.bookName});
  }
  invalidateReport();
  if(reviewMode&&$('targetType').value==='draft'&&$('targetList').value&&!files.blocked)
    await sendToTarget(true);
});
$('targetList').onchange=async event=>{
  // The select already changed even if run() is blocked by a pending save.
  if(reviewMode){files.changeTarget();invalidateReport();}
  if(reviewMode&&library?.running&&!working){
    const picked=$('targetList').selectedOptions[0],source=currentSourceId;
    try{await library.flush();}
    catch(error){message(error.message,true);return;}
    if(source!==currentSourceId||picked!==$('targetList').selectedOptions[0])return;
  }
  return bindPickedBook(event);
};
$('cookieHeader').oninput=$('account').oninput=$('password').oninput=()=>{
  batchAttempt++;
  if(!firstAttachmentLogin())files.discard();
  lastBook=accountHint=undefined;
  if(testedConnection){
    if(reviewMode)$('expNum').value='';
    testedConnection=false;
    library?.accountChanged();
    credentialStatus(savedLogin);
    $('accountPanel').open=true;
  }
  if(reviewMode&&!testedConnection){
    const pendingInput=$('account').value||$('password').value||$('cookieHeader').value;
    $('credState').textContent=pendingInput?'本次输入':savedLogin?(temporaryLogin?'本次从文件载入':'已记住'):'';
  }
  resetTargets();
};
$('testAuth').onclick=run(async()=>{
  resetTargets();
  await handle(await request('auth/test',connectionInput()));
},'正在测试登录…');
function showTargetPreview(report,submission,review) {
  const labels={...sectionLabels,purpose:'旧版目的',design:'旧版设计',conclusion:'旧版结论',references:'旧版文献',
    materials:'材料与仪器',attachments:'上传文件',title:'标题',keywords:'关键词'};
  const data=[['目标页',[report.tabName,report.expId&&'ID '+report.expId].filter(Boolean).join(' · ')]];
  for(const [label,keys] of [['新增',report.add],['更新',[...(report.changed||[]).filter(k=>!report.clear?.includes(k)),...(report.metadata||[])]],
    ['清空',report.clear],['统一栏名',report.renamed]])if(keys?.length)data.push([label,keys.map(k=>labels[k]||k).join('、')]);
  if(report.imagesToUpload || report.attachmentsToUpload)data.push(['上传',report.imagesToUpload+' 张图片，'+report.attachmentsToUpload+' 个附件']);
  if(report.attachmentsSkipped)data.push(['同名附件','已跳过 '+report.attachmentsSkipped+' 个']);
  if(data.length===1)data.push(['内容',submission?'正文一致，请核对原页附件':'一致，无需再次保存']);
  if(review){
    data.splice(1,0,['登录身份',review.account],['原页标题',review.title||'未命名草稿']);
    if(!updateGate.changed&&report.attachmentsSkipped)data.push(['内容','无其他改动，未写入']);
  }
  if(submission)data.push(['核对版本','v'+submission+' · 仅查看，未写入']);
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
    ['保存回执',report.unchanged?'内容未变，未发送保存请求。':report.readbackRecovered?'原回执中断，已核对新页写入前后内容':report.receiptRecovered?'会话重连后已通过完整回读确认':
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
  if(!reviewMode)scrollTo(0,0);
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
  if(!reviewMode||id!=='report')$(id).focus();
}
async function handle(result) {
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
  if(appendPanel&&(result.appendDrafts||result.append)){
    testedConnection=true;
    $('account').value=$('password').value=$('cookieHeader').value='';
    $('credState').textContent='已连接';$('accountPanel').open=false;
    appendPanel.preview(result);
    return;
  }
  if (result.connected) {
    testedConnection = true;
    $('account').value = $('password').value = $('cookieHeader').value = '';
    $('credState').textContent='已连接'; $('accountPanel').open=false;
    if(reviewMode&&await library?.resumeBatch?.(result.batchList))return;
    if(reviewMode&&$('libraryPanel').open)return;
    message('鹰谷连接成功。可访问 ' + result.bookCount + ' 个记录本，本页草稿 ' + result.draftCount + ' 项。');
    return;
  }
  $('account').value = $('password').value = $('cookieHeader').value = '';
  testedConnection = Boolean(result.selectTarget || result.published || result.unchanged || result.previewOnly || result.uncertain);
  if (testedConnection) { $('credState').textContent='已连接'; $('accountPanel').open=false; }
  if (result.selectTarget) {
    if(result.reselect){lastBook=undefined;files.discard();}
    if(reviewMode)step(3);
    const draft = $('targetType').value === 'draft';
    $('targetCaption').textContent = draft ? '我的草稿' : '新页所属记录本';
    const list = draft ? result.drafts.map(e => [e.expId, [e.expNum, e.title, e.status].filter(Boolean).join(' · ')]) : result.books.map(e => [e.bookId, reviewMode?e.name+' · '+e.bookId:e.name]);
    $('targetList').replaceChildren(option('',draft?'请选择草稿':'请选择记录本'),...list.map(([id,label],index)=>{
      const entry=option(id,label||id);
      if(reviewMode&&!draft&&result.books[index].name)entry.dataset.bookName=result.books[index].name;
      return entry;
    }));
    const previous=reviewMode&&!draft&&canReuseBook()&&result.books.filter(e=>String(e.bookId)===lastBook.id);
    $('targetList').value=previous?.length===1&&previous[0].name===lastBook.name?lastBook.id:'';
    if(previous&&!$('targetList').value){lastBook=undefined;files.discard();}
    if(previous&&$('targetList').value)await files.bindBook(lastBook);
    $('targetLabel').hidden=false;
    $('targetHint').hidden=true;
    updateTargetAction();
    $('targetList').focus();
    message(result.reselect?'上次选择的位置已变化，请重新选择。':list.length?'':'当前账号没有可选目标。',!list.length||result.reselect);
  } else if (result.previewOnly) {
    if(reviewMode&&result.updateReview)grantUpdate(result.updateReview,result.report);
    showTargetPreview(result.report,result.submission,result.updateReview);
    updateTargetAction();
    if(result.pageMismatch)message('对照页与上次写入的页面不同，请重新核对原页。',true);
    $('confirmReadback').hidden=!result.ack;
    if(result.ack)$('confirmReadback').onclick=run(async()=>{
      if((result.manualTarget||!result.submission)&&!await ask('确认鹰谷 ID '+result.report.expId+' 是上次写入的同一页？确认后仅允许手动更新此页，本次不会写入。','确认是同一页'))return;
      await request('library/acknowledge',{token:result.ack,revision:currentRevision,confirmed:true,
        ...(result.manualTarget?{confirmedTarget:result.report.expId}:{})});
      $('confirmReadback').hidden=true;
      updateTargetAction();message('已记为人工核对，仅允许手动更新同页。');
    });
  } else if (result.uncertain) {
    if(reviewMode)step(3);
    resetTargets();
    if(!hasReceipt())message('回执未确认，请先到鹰谷核对，再用“查看改动”对照同一页。',true);
  } else if (result.published || result.unchanged) {
    resetTargets();
    showReport(result.report);
  }
}
async function sendToTarget(previewOnly,reuse,listing=false) {
  if (!imported || aiRunning || !previewSynchronized) throw new Error('请先导入记录并核对最新预览。');
  const type = $('targetType').value;
  if (!$('targetLabel').hidden && !$('targetList').value) throw new Error('请先选择目标。');
  const value = type==='bound'?originalPage():type === 'number' ? $('expNum').value : $('targetList').value;
  if(type==='bound'&&!value)throw Error('原页或登录已变化，请重新核对保存位置。');
  const update=reviewMode&&!previewOnly&&type!=='new'&&(type==='number'||value);
  if(update&&(!updateGate?.armed||!updateGate.changed||!testedConnection||$('targetPreview').hidden||
    updateGate.sourceId!==currentSourceId||updateGate.revision!==currentRevision||!connectionInput().useTestedSession))
    throw Error('请先查看当前目标的改动。');
  const updateToken=update&&updateGate.token;
  revokeUpdate();
  const generation=updateGeneration;
  if(reviewMode)updateTargetAction();
  if(listing&&(type!=='new'||value||reuse||!$('targetLabel').hidden))throw Error('请重新选择保存位置。');
  try {
    const result=await request(previewOnly?'preview-target':'publish', { ...currentEdits(), revision:currentRevision,
    reuseExistingImages:true,
    ...(updateToken?{updateToken}:{}),
    ...files.submission(previewOnly||listing||type!=='number'&&!value&&!reuse),target: previewOnly&&hasReceipt()?{type:'receipt'}:{ type, value,...(reuse?{lastBook:reuse}:{}) },
    ...connectionInput() });
    if(reviewMode&&result.updateReview&&generation!==updateGeneration)
      throw Error('核对期间内容已变化，请重新查看改动。');
    await handle(result);
    await afterSave(result);
  }
  catch (error) {
    resetTargets();
    if(reviewMode && error.status===401){expireLogin();step(3);}
    if(library?.enabled && !previewOnly) {
      try {await request('workbench',null,null,'GET');updateTargetAction();} catch { /* original error wins */ }
    }
    throw error;
  }
}
$('checkTarget').onclick=run(()=>sendToTarget(true),'正在只读核对目标草稿和已有图片…');
$('publish').onclick=run(()=>sendToTarget(false),'正在连接鹰谷，请等待操作完成…');
function invalidateReport() {
  if(reviewMode)revokeUpdate();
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
$('mfaForm').onsubmit = run(async () => { const result=await request('mfa', { code: $('code').value });await handle(result);await afterSave(result); }, '正在验证…');
$('resendMfa').onclick = run(async () => { await handle(await request('mfa/resend')); }, '正在重新发送验证码…');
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
  displayTemplate(state.template);
  rendered={};
  displayDocument(state, preserveEdits && sameSource);
  await files.restore(state.attachments);
  previewSynchronized = true;
}
async function initialize() {
  if(reviewMode)bindReview();
  if(standalone){
    document.documentElement.classList.add('standalone');
    const {bindDesktop}=await import('./desktop.js');
    desktop=bindDesktop({$,network,request,run,message,ask,keyStatus,library,openDialog,
      pictures,sourceMode,
      scene:()=>[page,currentSourceId,currentRevision,library.active?.id].join('/'),
      available:()=>page===1&&!working&&!library.running&&!library.active&&!pictures.pending});
  }
  resetTargets();
  try {
    const status=await request('credentials/status');
    temporaryLogin=status.temporary===true;
    if(reviewMode){lastBook=status.lastBook;accountHint=status.accountHint;}
    credentialStatus(status.saved);
  } catch {credentialStatus(false);}
  try {keyStatus(await request('ai-key/status'),true);}
  catch (error){desktop?.unreadable();message(error.message,true);}
  await bootPanel();
}
let initializing=false,bootPending=false,bootTimer,bootAttempts=0,claimedWindow=false;
async function bootPanel(){
  if(initializing)return;
  initializing=true;
  clearTimeout(bootTimer);
  try {
    const state=await request('workbench',null,null,'GET',{'X-Wait-For-AI':'1',...(owner&&!claimedWindow?{'X-Open-Window':'1'}:{})});
    claimedWindow=Boolean(owner);
    displayTemplate(state.template);
    if(state.library) {
      library.update(state.library);
      if(reviewMode){
        const restoring=entryMeta.dataset.restore!==undefined;
        await library.begin(entryMeta.content,restoring?Number(entryMeta.dataset.restore):undefined,entryMeta.dataset?.life,
          standalone&&restoring?state:undefined);
        if(!$('reviewHome').hidden)showReviewHome();
        if(restoring&&entryMeta.dataset.scroll)requestAnimationFrame(()=>scrollTo(0,Number(entryMeta.dataset.scroll)));
        bootPending=false;
        streamStatus='online';syncFailed(false);
        listenForChanges();
        return;
      }
      if(state.current)restoreFields(state);
    }
    if (state.imageReview) await pictures.resume(state.imageReview);
    else if (state.current) {
      const preferences=state.resume?.preferences;
      if(preferences) {
        $('aiBase').value=preferences.baseUrl;
        showServiceHint();
        modelsList(['deepseek-v4-flash','glm-5.3-flash',preferences.model],preferences.model);
        updateEffort(preferences.reasoningEffort);
        $('supplementalNotes').value=preferences.supplementalNotes || '';
      }
      imported = true;
      $('filename').textContent = state.name;
      step(2);
      displayDocument(state);
      library.evidence(state);
      await files.restore(state.attachments);
      document.querySelector('[data-go="2"]').disabled = $('publish').disabled = false;
    }
  } catch (error) {
    if(reviewMode){
      paneReady();
      if(error.unavailable||error.status===409&&error.message.includes('上一')){
        bootPending=true;
        streamStatus=bootAttempts>=3?'offline':'retrying';
        showConnection();
        bootTimer=setTimeout(bootPanel,Math.min(15000,750*2**Math.min(bootAttempts++,5)));
        return;
      }
      bootPending=false;
      if(library.enabled){showReviewHome();listenForChanges();}
      else {streamStatus='expired';showConnection();}
    }
    message(error.message,true);
  }finally{initializing=false;}
}
function photoFiles(pages) {
  return pages.map(({mime,base64},index)=>{
    const suffix=({'image/png':'.png','image/jpeg':'.jpg','image/webp':'.webp'})[mime];
    if(!suffix)throw new Error('记录库图片格式无效。');
    const bytes=Uint8Array.from(atob(base64),c=>c.charCodeAt(0));
    return new File([bytes],'page-'+(index+1)+suffix,{type:mime});
  });
}
function restoreFields(state) {
  $('chatInput').value=state.chatDraft??'';
  $('chatScope').value=state.scope??'all';
  $('reviewNotes').value=state.notes??'';
}
async function restoreLibraryState(state) {
  $('copyNotice').hidden=true;
  if(reviewMode&&state.sessionActive){
    $('account').value=$('password').value=$('cookieHeader').value='';
    testedConnection=true;lastBook=state.reviewBook;
    $('credState').textContent='已连接';$('accountPanel').open=false;
  }else resetLogin();
  $('expNum').value=$('extras').value=$('templateFile').value='';
  $('targetType').value=reviewMode&&!state.library?.active?.delivery?'new':'number';
  $('attachWord').checked=false;
  files.reset();
  $('rawNotes').value=$('supplementalNotes').value=$('chatInput').value='';
  $('conversation').replaceChildren();
  if($('chatPanel').open)$('chatPanel').close();
  $('chatStatus').textContent='';
  pictures.reset();pictures.evidence();clearFile();sourceMode(false);
  imported=false;currentSourceId=currentRevision=currentBundle=serverEdits=undefined;
  previewSynchronized=true;canUndo=false;
  resetTargets();invalidateReport();displayTemplate(state.template);
  if(state.current) {
    await acceptSource(state,true);
    if(!reviewMode)await files.restore(state.attachments);
    restoreFields(state);
    updateTargetAction();
    if(!reviewMode&&(state.chatDraft||state.history?.length))openDialog('chatPanel','chatInput');
  } else {
    step(1);
    if(state.imageReview)await pictures.resume(state.imageReview);
    if(state.queued)await pictures.select(photoFiles(state.queued.pages),false,state.queued.ticket);
  }
}
library=createLibraryPanel({$,request,message,ask,restore:restoreLibraryState,busy:()=>working||aiRunning||files.saving,refreshTarget:updateTargetAction,
  unfiled:()=>Boolean($('rawNotes').value.trim() || pictures.unfiled || (!pictures.pending && $('supplementalNotes').value.trim())),
  snapshot:()=>pictures.pending?pictures.snapshot():imported?{sourceId:currentSourceId,revision:currentRevision,
    edits:currentEdits(),notes:$('reviewNotes').value,chatDraft:$('chatInput').value,scope:$('chatScope').value}:null,
  beforeHome:async()=>{await files.flush();},
  hasSelection:()=>Boolean(selectedFile),
  online,pixels,photoFiles,embedded:reviewMode,standalone,home:showReviewHome,finished:finishReview,onSyncFailure:reviewMode?syncFailed:undefined,
  viewBusy:()=>Boolean(page===3||editing||$('pixelDialog').open||$('editor').open||$('chatPanel').open||$('mfa').open||$('settings').open||$('appendDialog').open||$('chooseCopy').open||
    $('attachWord').checked||files.count||files.edited||$('targetList').value||$('expNum').value),
  connected:()=>testedConnection,
  rememberedBook:()=>lastBook,
  disconnected(){
    testedConnection=false;
    lastBook=accountHint=undefined;
    files.discard(true);
    credentialStatus(savedLogin);
    resetTargets();
  },
  async connect(stillWanted=()=>true){
    if(testedConnection)return true;
    const input=connectionInput();
    if(reviewMode&&input.cookieHeader)throw Error('批量新建需要账号登录。请先清空临时 Cookie，或逐份保存。');
    if(reviewMode&&!savedLogin&&!Object.keys(input).length){
      $('accountPanel').open=true;
      $('account').focus();
      return false;
    }
    const stamp=++batchAttempt;
    if(reviewMode)$('accountPanel').inert=true;
    try{
      const result=await request('auth/test',{...input,...(reviewMode?{forBatch:true,batchAttempt:stamp}:{})});
      if(reviewMode&&(stamp!==batchAttempt||!stillWanted())){
        // Closing or deselecting while sign-in runs must not reopen the
        // challenge, replace input, or keep this abandoned session alive.
        await request('library/disarm',{dismissBatch:stamp});
        return false;
      }
      await handle(result);
      if(reviewMode&&result.mfaRequired)return 'mfa';
      if(reviewMode&&result.batchList)return {batchList:result.batchList};
      return result.connected===true;
    }finally{if(reviewMode)$('accountPanel').inert=false;}
  }});
function startWindow(boot=initialize) {
  const locks=globalThis.navigator?.locks;
  if(!locks)return boot();
  // A loopback port corresponds to one launcher. Another launcher can edit
  // independently, but a duplicate tab must not share this mutable form.
  return new Promise(resolve=>{
    locks.request('ineln-workbench',{ifAvailable:true},async lock=>{
      if(!lock) {
        const other=$('otherWindow');
        other.oncancel=e=>e.preventDefault();
        if(!other.open)other.showModal();
        paneReady();
        $('retryWindow').onclick=()=>{
          other.close();
          if(reviewMode)resolve(startWindow(boot));
          else location.reload();
        };
        return;
      }
      const closed=new Promise(done=>globalThis.addEventListener('pagehide',done,{once:true}));
      await boot();resolve();
      await closed;
    }).catch(()=>message('无法获取编辑窗口，请关闭重复页面后刷新。',true));
  });
}
globalThis.addEventListener?.('pageshow',e=>{
  if(!e.persisted)return;
  if(reviewMode)void startWindow(()=>bootPending?bootPanel():listenForChanges(true));
  else location.reload();
});
const ready = startWindow();
