// The host can collect a folder. Desktop users can also request a manual
// scan. Neither case authorizes delivery to the ELN.
export function createLibraryPanel({$,request,message,busy,restore,snapshot,photoFiles,pixels,online,connect,connected=()=>false,disconnected,rememberedBook,refreshTarget,unfiled,embedded=false,standalone=false,viewBusy,beforeHome,hasSelection,home,finished,onSyncFailure,ask=text=>confirm(text)}) {
  let data,active,rows=[],selected=new Map(),plan,planGeneration=0,saving,dirty=0,saveTimer,running=false,stopping=false;
  let planTimer,checking,booksGeneration=0,booksUntil=0,awaitingBatch,sendingBatch=false,disarming=Promise.resolve();
  const bookNames=new Map();
  let processing='',wasProtected=false,serviceGeneration=0;
  const deferred=new Set();
  let round,referenceList,pendingLeave;
  let catalogue,trash=[],undoItem,queuedPhoto,viewTurn=0,awaitingMove,retired;
  const shortIds=new Map();
  let saveStamp=0,unconfirmed,saveRetry,saveDelay=1200;
  function startRound(){
    deferred.clear();
    round=queue().map(r=>r.id);
  }
  let pendingUpdate,historyView,refreshing,reading,switching,syncWanted,retryTimer,retryIndex=0;
  const actionable=r=>Boolean(r.actionable);
  const rank=r=>r.focused?0:r.uncertain?1:r.stage==='review'?2:r.replaced?4:3;
  // Same-name sources may be unrelated experiments. Do not move from
  // one straight into another when advancing after a successful write.
  function namesakes(id) {
    const ids=new Set([id]);
    const links=new Map();
    // A hidden middle edition still connects the two visible neighbours.
    // It is never a review candidate itself.
    for(const row of [...rows,...trash])if(row.previous){
      for(const [a,b] of [[row.id,row.previous],[row.previous,row.id]]){
        if(!links.has(a))links.set(a,[]);
        links.get(a).push(b);
      }
    }
    for(const item of ids)for(const next of links.get(item)??[])ids.add(next);
    return ids;
  }
  function queue() {
    return rows.filter(actionable).sort((a,b)=>rank(a)-rank(b)||a.updated-b.updated);
  }
  const panel=$('libraryPanel'),versions=$('versionsPanel');
  const api=(route,body)=>request('library/'+route,body);
  const format=t=>new Date(t).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
  const precise=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
  const timestamp=t=>Number.isFinite(t)?precise.format(t):'';
  const life=r=>r?.life===undefined?{}:{life:r.life};
  const identity=r=>({id:r.id,v:r.head,...life(r)});
  const sameItem=(a,b)=>a?.id===b.id&&a.head===b.head&&a.life===b.life;
  const currentItem=()=>active??queuedPhoto;
  const pendingRemoval=()=>Boolean(awaitingMove&&awaitingMove.r.id===currentItem()?.id);
  const inTrash=()=>embedded&&$('libraryFilter').value==='trash';
  function el(tag,cls,text) {
    const e=document.createElement(tag);
    if(cls)e.className=cls;
    if(text!=null)e.textContent=text;
    return e;
  }
  function button(text,action,cls='plain') {
    const b=el('button',cls,text);
    // Opening a version has its own save/fork/discard prompt.
    b.onclick=job(action,{flushFirst:false});
    return b;
  }
  function alert(text) {
    if(versions.open) $('historyAlert').textContent=text;
    else if(panel.open) $('libraryAlert').textContent=text;
    else if($('chatPanel').open) $('chatStatus').textContent=text;
    else message(text,true);
  }
  function job(fn,{flushFirst=true}={}) {
    return async event=>{
      event?.preventDefault?.();
      if(running || busy()) return alert('上项操作仍在进行，请稍候。');
      running=true;
      const b=event?.currentTarget;
      b?.setAttribute('aria-busy','true');
      $('libraryAlert').textContent=$('historyAlert').textContent='';
      try {
        // The workbench accepts a single request at a time. A user's
        // navigation must follow any automatic read or reopen in flight.
        if(reading)await reading.catch(()=>{});
        if(switching)await switching.catch(()=>{});
        if(embedded&&saving)await saving.catch(()=>{});
        if(flushFirst) await flush();
        await fn();
      } catch(e) {alert(e.message || '本机操作未完成。');}
      finally { running=false;b?.removeAttribute('aria-busy');void resumeSync(); }
    };
  }
  function localLabel() {
    if (!active) return;
    const title=active.protected?'复核参照':active.uncertain?'请核对回执':active.saved?'鹰谷已核对':active.shelved?'仅留本机':'待审 · 仅存本机';
    $('localSaveState').textContent=title+' · v'+active.v+
      (active.v!==active.head?'（最新 v'+active.head+'）':'')+(active.expId?' · 鹰谷 ID '+active.expId:'');
    $('libraryCurrent').dataset.caution=String(active.uncertain||active.protected);
  }
  function relation() {
    const related=embedded&&active&&!active.protected&&(active.previous||active.replaced);
    const hiddenNeighbour=related&&(active.previous?trash.some(r=>r.id===active.previous):
      trash.some(r=>r.previous===active.id)&&!rows.some(r=>r.previous===active.id));
    $('compareNamesake').hidden=!related||hiddenNeighbour;
    $('shelfDraft').hidden=!related||active.saved||active.uncertain||active.head!==active.v||(!active.actionable&&!active.shelved);
    $('shelfDraft').textContent=active?.shelved?'恢复到待审':'移出待审，保留本机';
    $('reviewLater').hidden=!embedded||!active?.actionable||active.v!==active.head;
    $('backFromReference').hidden=!embedded||!active?.protected;
    $('referenceDestination').textContent=referenceList?'返回记录库':'返回首页';
  }
  function protectControls() {
    if(!data)return;
    relation();
    const locked=Boolean(active?.protected);
    for(const id of ['title','keywords']) $(id).readOnly=locked;
    for(const id of ['addRow','openEditor','openChat','toUpload','retryAi','saveSnapshot']) {
      if(locked||wasProtected) $(id).disabled=locked;
    }
    $('rows').inert=locked;
    $('saveSnapshot').hidden=locked||embedded;
    if(locked)$('undo').disabled=true;
    const step3=document.querySelector('[data-step="3"]');
    if(locked||wasProtected)step3.disabled=locked||!active;
    wasProtected=locked;
  }
  function update(info) {
    if(!info) return;
    // A stale response must not revive a reference or a retired editor.
    if(pendingLeave&&info.active){
      if(info.active.id===pendingLeave.id&&info.active.v===pendingLeave.v&&info.active.life===pendingLeave.life)info={...info,active:null};
      else pendingLeave=undefined;
    }
    const initial=!data;
    data=info;active=info.active;
    if(active)queuedPhoto=undefined;
    if(retired&&retired.id!==currentItem()?.id)retired=undefined;
    if(!active?.protected)referenceList=undefined;
    if(active?.id!==historyView?.id||active?.v!==historyView?.v)historyView=undefined;
    if(pendingUpdate?.id&&(pendingUpdate.copyId??pendingUpdate.id)!==currentItem()?.id)notice();
    $('openLibrary').hidden=false;
    if(!embedded)$('libraryCount').textContent=String(info.stats.total);
    $('libraryVersion').textContent='v'+info.version;
    if(standalone)document.querySelector('.build-tag').textContent='鹰谷记录 · 独立版 v'+info.version;
    $('libraryCurrent').hidden=!active;
    $('saveSnapshot').hidden=embedded||Boolean(active?.protected);
    $('makeCopy').hidden=!active?.protected;
    $('photoCopy').hidden=!active?.photoCount||active?.stage!=='preview'||(embedded&&!standalone&&active.hasPictures&&!active.protected);
    $('libraryQuick').hidden=active?.stage==='review';
    $('reviewNotesPanel').hidden=active?.stage!=='preview'||active.protected;
    if(embedded)displayNotes();
    protectControls();
    if(!active || dirty===0) localLabel();
    if(initial) {
      bind();
      $('continueRecent').onclick=job(openPanel,{flushFirst:false});
    }
  }
  function displayNotes(){
    const notes=$('reviewNotes').value.trim();
    $('noteExcerpt').textContent=notes?' · '+notes.slice(0,45)+(notes.length>45?'…':''):'';
    if(embedded)$('reviewNotesPanel').hidden=!active||active.protected||active.stage!=='preview'||
      (!notes&&!$('reviewNotesPanel').open);
  }
  function changed() {
    if(embedded)displayNotes();
    if (!active||active.protected) return;
    dirty++;
    clearTimeout(saveTimer);
    if(retired)return;
    $('localSaveState').textContent='修改待保存…';
    const later=()=>{
      if(running || reading || switching || busy()) {saveTimer=setTimeout(later,600);return;}
      flush().catch(e=>{if(!e.unavailable)alert(e.message);});
    };
    saveTimer=setTimeout(later,850);
  }
  function resetSaveRetry(){
    clearTimeout(saveRetry);
    unconfirmed=undefined;saveDelay=1200;
  }
  function scheduleSaveRetry(){
    clearTimeout(saveRetry);
    saveRetry=setTimeout(retrySave,saveDelay);
    saveDelay=Math.min(15000,saveDelay*2);
  }
  async function retrySave(){
    if(!unconfirmed)return;
    if(running||saving||reading||switching||busy()){scheduleSaveRetry();return;}
    try{await flush();}catch(error){if(!error.unavailable)alert(error.message);}
  }
  async function flush(explicit=false) {
    if(pendingRemoval())throw Error('本机回执仍待核对，请重新打开记录库。');
    if(retired)throw Object.assign(Error('记录已移入回收站或被恢复。请保留当前文字后重新打开。'),{status:409});
    if (!data || !active || active.protected) return;
    if(saving){
      if(embedded)return saving;
      await saving;
    }
    clearTimeout(saveTimer);
    if(!unconfirmed&&!dirty && (!explicit || active.v!==active.head)) return;
    // An explicit snapshot (e.g. notes supplied during import) may have
    // no input event. Protect it just like any other edit until confirmed.
    if(embedded&&!dirty){
      dirty=1;
      $('localSaveState').textContent='修改待保存…';
    }
    clearTimeout(saveRetry);
    saving=savePending();
    try {await saving;}
    finally {saving=null;void resumeSync();}
  }
  async function savePending(){
    if(reading)await reading.catch(()=>{});
    // Keep the save lock across a replay and the edits made while waiting
    // for its receipt. The next snapshot needs the acknowledged revision.
    do {
      const replay=unconfirmed;
      const payload=replay?.payload??snapshot();
      if(!payload)return;
      if(!replay&&active?.life)payload.life=active.life;
      if(embedded&&!replay)payload.saveStamp=++saveStamp;
      const stamp=replay?.stamp??dirty;
      clearTimeout(saveTimer);
      await saveSnapshot(payload,stamp);
    } while(embedded&&dirty&&active);
  }
  async function saveSnapshot(payload,stamp){
    const observedHead=active.head;
    try {
      await api('save',payload);
      if(unconfirmed&&(observedHead>active.v||active.head>active.v)){
        // This receipt is valid for the saved edition, but a later edit
        // cannot be applied on top of it without reviewing the new head.
        syncWanted=true;
        if(stamp!==dirty)throw Object.assign(Error('该记录已有更新，请重新选择。'),{status:409});
      }
      resetSaveRetry();
      if(stamp===dirty) {dirty=0;localLabel();}
      refreshTarget?.();
    } catch(e) {
      if(embedded)clearTimeout(saveTimer);
      if(embedded&&(e.unavailable||e.status===409&&e.message==='上一项操作尚未完成。')){
        unconfirmed={payload,stamp};
        $('localSaveState').textContent='修改仍在本页，正在重试本机保存…';
        refreshTarget?.();
        scheduleSaveRetry();
        throw Object.assign(e,{unavailable:true});
      }
      resetSaveRetry();
      if(embedded && e.status===409){
        $('localSaveState').textContent='已有新版，手动修改仍在本页';
        syncWanted=true;
        throw e;
      }
      if(e.status===409 && await ask('本机记录已变化。将当前窗口的修改另存为工作副本？取消后可返回记录库重新打开。')) {
        await applyState(await api('fork',payload));
        throw Object.assign(Error('已另存为工作副本，原操作已取消。保存到鹰谷前请重新核对目标。'),{forked:true});
      }
      $('localSaveState').textContent='本机保存未完成，请保持窗口打开';
      throw e;
    }
  }
  function clearPlan() {
    planGeneration++;
    clearTimeout(planTimer);
    plan=null;
    $('confirmBatch').hidden=true;
    $('planItems').replaceChildren();
    $('batchSelection').textContent=selected.size?' · 已选 '+selected.size+' 份':'';
    if(embedded){
      batchStatus();
      $('loadBooks').disabled=!selected.size||sendingBatch;
      $('loadBooks').textContent=connected()?'读取记录本':'连接鹰谷并选本';
    }
  }
  function batchStatus(text='',retry=false) {
    $('batchSummary').textContent=text;
    $('batchSummary').hidden=!text;
    $('batchActions').hidden=$('planBatch').hidden=!retry;
  }
  // Invalidate unfinished sign-ins separately from the verified list.
  // Rechecking a record must not revive an earlier login or MFA request.
  function cancelBatchLogin() {
    booksGeneration++;
    awaitingBatch=undefined;
  }
  function resetBooks() {
    cancelBatchLogin();
    booksUntil=0;
    bookNames.clear();
    const picker=$('bookPicker'),empty=el('option','','选择记录本');
    empty.value='';
    picker.replaceChildren(empty);
    picker.value='';picker.disabled=true;
    if(embedded)picker.hidden=true;
    clearPlan();
  }
  function displayReport(scan) {
    if(!scan){
      $('scanResult').textContent='';
      $('scanIssues').replaceChildren();
      return;
    }
    const text='新增 '+scan.added+' 份，等待复制 '+scan.pending+' 份，异常 '+scan.failed+' 份';
    $('scanResult').textContent=format(scan.at)+' · '+text+(processing?' · '+processing:'');
    $('scanIssues').replaceChildren(...scan.issues.map(i=>el('li','',i.name+' · '+i.detail)));
    if(scan.pending || scan.failed) $('quickStatus').textContent=text+'，打开记录库查看';
  }
  // The short label helps people distinguish namesakes, including two copies
  // made in the same second. Only the server-issued identity goes on the wire.
  function indexIds() {
    shortIds.clear();
    for(const {id} of [...rows,...trash]){
      const suffix=id.slice(-8);
      shortIds.set(suffix,shortIds.has(suffix)?null:id);
    }
  }
  function number(r) {
    const suffix=r.id.slice(-8);
    return '#'+(shortIds.get(suffix)===null?r.id:suffix);
  }
  const clean=text=>String(text??'').replace(/[\s\u202a-\u202e\u2066-\u2069]+/g,' ').trim();
  function concise(text) {
    const chars=Array.from(clean(text));
    return chars.length>40?[...chars.slice(0,24),'…',...chars.slice(-12)].join(''):chars.join('');
  }
  const displayName=r=>clean(r.title)||clean(r.label);
  const recordHint=r=>concise(displayName(r))+' '+number(r);
  function moveNotice(text='',undo,error=false,findRemoved) {
    undoItem=undo;
    $('libraryNotice').hidden=!text;
    $('libraryNotice').dataset.error=String(error);
    $('libraryNoticeText').textContent=text;
    $('undoTrash').hidden=!undo;
    $('locateTrash').hidden=!findRemoved;
    $('locateTrash').onclick=findRemoved?()=>{
      $('libraryFilter').value='trash';
      $('librarySearch').value=number(findRemoved);
      moveNotice();
      filterList(true);
    }:null;
    if(text&&!panel.open)message(text,error);
  }
  function question(r,s) {
    const source=clean(s.sourceName),name=displayName(r),label=clean(r.label);
    const counts=[s.photos&&s.photos+' 张图片',s.attachments&&s.attachments+' 个附件',s.pending&&s.pending+' 项待确认的补传附件'].filter(Boolean);
    const current=currentItem();
    const long=Array.from(name).length>32;
    const effect='整份移入，共 '+r.head+' 个版本，均可恢复。原件、原图和鹰谷记录不变。';
    return [
      long?'将这份记录移入本机回收站？':'将「'+name+'」移入本机回收站？',
      [number(r),'v'+r.head,current?.id===r.id?'正在查看'+(current.v===r.head?'':' v'+current.v):'',clean(s.lastReason)].filter(Boolean).join(' · '),
      long?effect:'',
      long?name:'',
      label&&label!==name?label:'',
      source&&source!==label&&source!==name?'原件 '+source:'',
      '创建 '+timestamp(s.created),s.created!==s.updated?'更新 '+timestamp(s.updated):'',
      counts.join(' · '),
      s.identicalCount?'另有 '+s.identicalCount+' 份当前版本内容相同，仅移动这一份。':'',
      long?'':effect,
    ].filter(Boolean).join('\n');
  }
  function moveButton(r,restore) {
    const b=el('button',restore?'lib-restore':'lib-delete',restore?'恢复':'删除');
    b.type='button';
    const reason=!restore&&(r.trashReason||(r.processing?'正在整理，请稍后再试。':r.uncertain?'请先核对鹰谷回执。':''));
    b.disabled=Boolean(reason);
    b.title=reason||((restore?'恢复 ':'移入本机回收站 ')+recordHint(r));
    b.setAttribute('aria-label',b.textContent+' '+recordHint(r)+(reason?'，'+reason:''));
    b.onclick=event=>startMove(event,r,restore);
    return b;
  }
  function startMove(event,r,restore) {
    const b=event?.currentTarget;
    if(event?.isTrusted!==true||event.detail>1||!r||!panel.open||b?.disabled||b?.isConnected===false||sendingBatch)return;
    const turn=viewTurn;
    const present=()=>turn===viewTurn&&panel.open&&!versions.open&&
      (b===$('undoTrash')?undoItem===r:inTrash()===restore);
    return job(async()=>{
      if(!present())return;
      try{
        await withFrozenForm(()=>moveItem(r,restore,present));
      }catch(error){
        if(error.status===409)syncWanted=true;
        const prefix=error.status===409?(restore?'未恢复。':'未删除。'):'';
        moveNotice(prefix+(error.message||'操作未完成，请重新打开记录库。'),undefined,true);
      }
    },{flushFirst:false})(event);
  }
  async function moveItem(r,restore,present) {
    if(awaitingMove)await refresh();
    const source=restore?trash:rows;
    if(!present())return;
    if(!sameItem(source.find(item=>item.id===r.id),r))throw Error('记录已变化，请重新选择。');
    let body;
    if(restore){
      body={...identity(r),confirmed:true};
    }else{
      if(r.protected||r.origin==='reference'||r.trashReason||r.processing||r.uncertain)return;
      if(currentItem()?.id===r.id){
        if(unfiled?.())throw Error('导入页还有未入库的内容，请先保留这些内容。');
        if(retired||currentItem().life!==r.life)throw Error('已打开的记录状态发生变化，请重新打开后再操作。');
        if(dirty||unconfirmed)await flush();
        if(dirty||unconfirmed)throw Error('本页还有未保存的修改，请先保存。');
        // A just-finished local save may have made our own row stale. Only
        // follow that acknowledged save, never an unseen edit in another pane.
        if(active?.id===r.id&&active.v>r.head){
          const v=active.v;
          await refresh();
          const saved=rows.find(item=>item.id===r.id);
          if(!saved||saved.head!==v||saved.life!==r.life||saved.trashReason||saved.protected)
            throw Error('记录已变化，请重新选择。');
          r=saved;
        }
      }
      if(!present())return;
      const {token,summary}=await api('trash-preview',identity(r));
      if(!present())return;
      if(!token||!summary)throw Error('未能核对这份记录，请重新选择。');
      $('actionPrompt').scrollTop=0;
      if(!await ask(question(r,summary),'移入回收站',true))return;
      if(currentItem()?.id===r.id&&(dirty||unconfirmed||unfiled?.()))throw Error('本页有未保存的内容，操作已取消。');
      body={id:r.id,v:r.head,token,confirmed:true};
    }
    if(!present())return;
    let result;
    try {
      result=await api(restore?'untrash':'trash',body);
      if(result?.record?.id!==r.id||result.record.head!==r.head||!result.record.life||result.record.life===r.life)
        throw Error('未收到有效回执。');
    }catch(error){
      if(error.status&&error.status<500)throw error;
      // The write may already have committed. Resolve it by reading the two
      // lists; no reconnect, notice or retry ever resubmits the gesture.
      awaitingMove={r,restore};
      resetBooks();
      moveNotice('未收到本机回执，重新连接后将核对记录状态。',undefined,true);
      syncWanted=true;
      refreshTarget?.();
      return;
    }
    const {record,closed}=result;
    selected.delete(r.id);
    resetBooks();
    if(closed)closeRemoved();
    const records=restore?[record,...rows].sort((a,b)=>b.updated-a.updated):rows.filter(item=>item.id!==r.id);
    const removed=restore?trash.filter(item=>item.id!==r.id):[record,...trash];
    renderList({...catalogue,records,trash:removed});
    moveNotice(recordHint(record)+(restore?' 已恢复到记录库。':' 已移入本机回收站。'),restore?undefined:record);
    syncWanted=true;
  }
  function filterList(event) {
    if(event)viewTurn++;
    const list=$('libraryList'),offset=event?0:list.scrollTop;
    const text=$('librarySearch').value.trim().toLowerCase(),type=$('libraryFilter').value;
    const removed=inTrash();
    if(embedded){
      if(event&&$('libraryInbox').hidden!==removed)panel.scrollTop=0;
      $('libraryInbox').hidden=removed;
      $('librarySummary').hidden=removed;
      if(removed&&undoItem)moveNotice();
      $('batchPanel').hidden=removed;
      if(removed&&$('batchPanel').open){
        $('batchPanel').open=false;
        resetBooks();
      }
    }
    const shown=(removed?trash:rows).filter(r=>(!text||[r.label,r.title,embedded?number(r):'',embedded?r.id:''].some(s=>s?.toLowerCase().includes(text))) && (
      type==='todo'?actionable(r):type==='images'?r.stage!=='preview':
      type==='uncertain'?r.uncertain:type==='saved'?r.saved:type==='shelved'?r.shelved:true));
    $('libraryEmpty').hidden=Boolean(shown.length);
    if(embedded&&!shown.length)$('libraryEmpty').textContent=removed&&!trash.length?'回收站为空。':text?'没有匹配的记录。':
      type!=='all'?'这个分类下暂无记录。':trash.length?'记录库为空，可在回收站恢复记录。':'还没有记录。请将资料放进投递文件夹。';
    list.replaceChildren(...shown.map(r=>{
      const row=el('div',removed?'lib-row lib-removed':'lib-row');
      row.dataset.recordId=r.id;
      const title=el('div','lib-name');
      const badge=r.protected?'复核参照':r.uncertain?'核对回执':r.saved?'已完成':r.shelved?'仅留本机':r.processing?'整理中':r.awaiting?'待整理':r.stage==='review'?'核对原图':r.actionable?'待审':'原件';
      // The reference label identifies the original download. Editable
      // copies can share that label, so lead with their actual titles.
      const byTitle=embedded&&!r.protected;
      const name=byTitle?displayName(r):r.label;
      const other=byTitle?clean(r.label):r.title;
      const detail=[embedded?number(r):'',removed?'v'+r.head:'',
        embedded&&currentItem()?.id===r.id&&!retired?'正在查看':'',embedded?timestamp(r.updated):format(r.updated),
        other&&other!==name?(embedded?concise(other):other):'',removed?'移入 '+timestamp(r.removed):'',
        r.previous?'有同名旧稿':'',r.replaced?'有同名新稿':'',r.expId?'鹰谷 ID '+r.expId:'',
        embedded&&!removed&&!r.protected&&!r.uncertain&&!r.processing?r.trashReason:''].filter(Boolean).join(' · ');
      title.title=[name,other!==name?other:''].filter(Boolean).join('\n');
      title.append(el('strong','',name),el('small','hint',detail));
      if(removed){
        row.append(title,moveButton(r,true));
        return row;
      }
      if(embedded&&!r.protected&&r.origin!=='reference'){
        title.className+=' has-delete';
        title.append(moveButton(r,false));
      }
      const choice=el('input');
      choice.type='checkbox';choice.checked=selected.has(r.id);
      const allowed=selectable(r);
      choice.disabled=!allowed||sendingBatch;
      choice.hidden=embedded&&(!$('batchPanel').open||!allowed);
      if(embedded)row.classList.toggle('with-choice',!choice.hidden);
      choice.setAttribute('aria-label','选择 '+r.label);
      choice.onchange=()=>{
        if(embedded&&(sendingBatch||!allowed||!batchOpen()))return;
        if(embedded&&choice.checked&&!selected.has(r.id)&&selected.size>=20) {
          choice.checked=false;alert('一次最多选择 20 份记录。');return;
        }
        if(choice.checked)selected.set(r.id,identity(r));else selected.delete(r.id);
        selectionChanged();
        if(selected.size)$('batchPanel').open=true;
      };
      const badgeEl=el('span','lib-tag',badge);
      badgeEl.dataset.tone=r.uncertain?'warn':r.saved?'saved':r.protected?'reference':'open';
      const action=button(r.stage==='photos'?'打开图片':r.stage==='review'?'继续核对':r.protected?'查看参照':r.uncertain?'核对原页':r.saved||r.shelved||r.awaiting?'查看':'继续编辑',()=>openRecord(r),'lib-main');
      row.append(choice,title,badgeEl,button('v'+r.head,()=>history(r),'lib-history'),action);
      return row;
    }));
    list.scrollTop=offset;
  }
  const selectable=r=>(!embedded||r.actionable&&!r.awaiting&&!r.processing&&!r.hasPictures&&!r.hasAttachments)&&!r.protected && r.origin==='inbox' && !r.delivery && r.stage==='preview' && !r.previous && !r.replaced;
  function closeRemoved() {
    clearTimeout(saveTimer);resetSaveRetry();
    pendingLeave=queuedPhoto=retired=historyView=undefined;
    dirty=0;
    notice();
    if(versions.open)versions.close();
    update({...data,active:null});
    home?.();
  }
  function reconcileMoves(latest) {
    const owner=currentItem();
    const removed=owner&&trash.some(row=>row.id===owner.id);
    // A round trip through the bin changes the binding even if it did not
    // create a version. Never attach an old form to a newly restored row.
    if(owner&&(removed||latest&&latest.life!==owner.life)){
      if(dirty||unconfirmed||unfiled?.()||viewBusy?.()){
        clearTimeout(saveTimer);resetSaveRetry();
        retired={id:owner.id,removed};
        notice({retired:true,...retired});
        $('localSaveState').textContent='记录已变化，手改仅在本页';
        refreshTarget?.();
      }else{
        closeRemoved();
        pendingLeave={id:owner.id,v:owner.v,...life(owner)};
        moveNotice(removed?'当前记录已移入回收站。':'记录已恢复，请从记录库重新打开。');
      }
    }
    if(undoItem&&!trash.some(r=>sameItem(r,undoItem)))moveNotice();
    if(awaitingMove){
      const {r}=awaitingMove;
      awaitingMove=undefined;
      const found=trash.find(item=>item.id===r.id);
      const placed=found||rows.find(item=>item.id===r.id);
      if(placed)moveNotice('已重新核对，'+recordHint(placed)+' 目前在'+(found?'回收站':'记录库')+'。',undefined,false,found);
      else moveNotice('无法确认 '+number(r)+' 的位置，请重新打开记录库核对。',undefined,true);
      refreshTarget?.();
    }
  }
  async function refresh(sync=false) {
    const base=currentItem();
    const result=await api('list');
    const now=currentItem();
    if(sync&&(syncWanted||base?.id!==now?.id||base?.v!==now?.v||base?.life!==now?.life||running||busy()||saving)){
      syncWanted=true;
      return false;
    }
    renderList(result,sync);
    if(base&&pendingLeave?.id===base.id&&!currentItem())await finishLeave();
    return true;
  }
  function renderList(result,sync=false) {
    const previousById=new Map(rows.map(r=>[r.id,r]));
    catalogue=result;
    rows=result.records;
    trash=result.trash??[];
    const latestById=new Map(rows.map(r=>[r.id,r]));
    if(embedded){
      indexIds();
      $('trashFilter').textContent='回收站'+(trash.length?' ('+trash.length+')':'');
      if(round)round=round.filter(id=>latestById.has(id)&&latestById.get(id).life===previousById.get(id)?.life);
      reconcileMoves(latestById.get(currentItem()?.id));
    }
    const before=selected.size;
    for(const [id,pick] of selected) {
      const row=latestById.get(id);
      if(row?.head!==pick.v || row.life!==pick.life || !selectable(row)) {
        selected.delete(id);
        $('libraryAlert').textContent='有记录已变更，请重新核对并勾选。';
      }
    }
    if(before!==selected.size)selectionChanged(false,before-selected.size);
    // The open form can be an earlier snapshot. Only synchronize its receipt
    // and latest version indicator. Never move the editable base on refresh.
    const opened=latestById.get(active?.id);
    if(opened&&!retired) {
      const {head,protected:locked,delivery,uncertain,sentVersion,expId}=opened;
      const saved=sentVersion===active.v && ['verified','unchanged'].includes(delivery);
      const {actionable,shelved,previous,replaced}=opened;
      Object.assign(active,{head,protected:locked,delivery,uncertain,sentVersion,expId,saved,actionable,shelved,previous,replaced});
      if(embedded&&!sync&&!historyView&&!unconfirmed&&head>active.v)notice(opened);
      if(!dirty)localLabel();
      protectControls();
      refreshTarget?.();
    }
    const waiting=rows.filter(r=>r.awaiting).length;
    $('prepareWaiting').hidden=!waiting;
    $('prepareWaiting').textContent='用 AI 整理已入库的 '+waiting+' 份新稿';
    if(document.activeElement!==$('inboxPath'))$('inboxPath').value=result.inbox||'';
    $('inboxState').textContent=result.inbox?'同一记录的多页照片请放进同一个子文件夹。':'投递目录不可用，请重新选择。';
    displayReport(result.scan);
    const problem=rows.filter(r=>r.uncertain).length;
    const saved=rows.filter(r=>r.saved).length;
    const count=queue().length;
    $('libraryCount').hidden=embedded&&!count;
    $('libraryCount').textContent=embedded?count+' 待审':String(rows.length);
    $('libraryCount').title=embedded?'待审份数':'全部记录';
    if(embedded){
      $('homePath').textContent=result.inbox?.split(/[\\/]/).filter(Boolean).at(-1)||'投递文件夹不可用，请重新选择';
      $('homePath').title=result.inbox||'';
      $('homeInbox').disabled=!result.inbox;
      $('checkNow').disabled=!result.inbox;
      const scan=result.scan;
      $('homeChecked').textContent=!result.inbox?'请检查投递位置。':!scan?'此位置尚未检查':
        ['上次检查 '+format(scan.at),scan.pending?'复制中 '+scan.pending+' 份':'',scan.failed?'异常 '+scan.failed+' 份':''].filter(Boolean).join(' · ');
      const first=!trash.length&&!rows.some(r=>!r.protected);
      $('queueHeadline').textContent=count?count+' 份记录待审':waiting?waiting+' 份材料待整理':first?'把资料放进投递文件夹':'待审已清空';
      $('queueLead').textContent=count?'可从上次停下的地方继续。':waiting?'可立即整理，或等下一次定时收件。':
        first?'文档可直接放入。同一份记录的多页照片放进同一个子文件夹。':'新材料整理好以后，会出现在这里。';
      $('reviewHome').dataset.ready=String(count>0);
      $('homeInbox').className=count?'':'primary';
      $('homeHistory').className=count?'primary':'';
      $('homeHistory').hidden=!rows.length&&!trash.length;
      $('homeHistory').textContent=count?'继续审阅':rows.length===1&&rows[0].protected?'查看参照或补附件':
        !rows.length&&trash.length?'查看回收站':rows.some(r=>r.stage==='preview'&&!r.uncertain&&!r.shelved)?'查看历史或补附件':'查看历史';
      if(count&&rows.some(r=>r.protected||r.saved))$('queueLead').textContent='可继续上次审阅。给历史稿补附件请打开记录库。';
      $('firstUse').hidden=standalone||!first&&!$('settings').open;
      if(standalone){
        $('homeInbox').className='quiet';
        $('homePath').textContent=result.inbox||'请选择投递文件夹';
        $('checkNow').textContent='检查并整理';
      }
    }
    $('librarySummary').textContent=[count&&count+' 份待审',waiting&&waiting+' 份待整理',saved&&saved+' 份已完成',problem&&problem+' 份回执待核对'].filter(Boolean).join(' · ')||'本机记录';
    const latest=queue()[0]||rows.find(r=>!r.protected&&!r.saved)||rows[0];
    $('quickTitle').textContent=latest?latest.label:'投递文件夹';
    $('continueRecent').textContent=latest?(latest.protected?'查看参照':'继续上次'):'打开记录库';
    $('quickStatus').textContent=latest?[latest.protected?'复核参照':latest.status,'v'+latest.head,format(latest.updated)].join(' · '):
      '每份文档直接放入，多张照片放同一个子文件夹。';
    if(result.scan?.pending||result.scan?.failed)displayReport(result.scan);
    if(problem)$('quickStatus').textContent=problem+' 份写入待核对，已停止重复投递';
    $('continueRecent').onclick=job(()=>latest?openRecord(latest):openPanel(),{flushFirst:false});
    if(standalone)displayResume();
    if(panel.open)filterList();
  }
  function displayResume(){
    if(!standalone)return;
    const list=queue(),next=list[0];
    $('libraryQuick').hidden=!next||Boolean(currentItem());
    if(!next)return;
    $('quickTitle').textContent=next.title||next.label;
    $('quickStatus').textContent=[list.length+' 份待审',next.label!==next.title&&next.title?next.label:'','v'+next.head,format(next.updated)].filter(Boolean).join(' · ');
    $('homeHistory').className='plain';
    $('homeHistory').textContent='继续审阅 →';
  }
  function showPanel() {
    viewTurn++;
    if(!panel.open)panel.showModal();
    if(embedded){
      resetBooks();
      $('batchPanel').open=!inTrash()&&Boolean(selected.size);
    }else{selected.clear();clearPlan();}
  }
  async function openPanel() {
    showPanel();
    await refresh();
  }
  async function finishLeave(){
    const target=pendingLeave;
    if(!target||currentItem())return;
    try{await api('leave',target);}
    catch(error){
      // Busy and no-longer-current both use 409. Only the latter confirms
      // that the previous source is no longer the conversation target.
      if(error.status!==409||error.message!=='当前稿件已变化，请重新核对。')
        throw Error('已返回，重新连接后会同步查看状态。');
    }
    if(target===pendingLeave)pendingLeave=undefined;
  }
  function retryLeave() {
    if(!pendingLeave||currentItem()||running||switching||saving||busy())return;
    return job(async()=>{
      await finishLeave();
      if(panel.open)await refresh();
    },{flushFirst:false})();
  }
  async function returnHome() {
    if(!standalone)return;
    return withFrozenForm(async()=>{
      if(unfiled?.()&&!await ask('导入页有未入库的文字、补充或图片。放弃这些内容并返回首页？','放弃并返回',true))return;
      await beforeHome?.();
      await flush();
      const item=currentItem();
      if(item)await api('leave',{id:item.id,v:item.v,...life(item)});
      queuedPhoto=pendingLeave=round=historyView=undefined;
      deferred.clear();notice();
      update({...data,active:null});
      resetWindow();
      home();
      await refresh();
      $('docx').focus({preventScroll:true});
    });
  }
  function backFromReference() {
    if(!embedded||!active?.protected)return;
    if(dirty||saving)return alert('当前修改尚未保存，请保留本页。');
    if(running||busy()||switching)return alert('上项操作仍在进行，请稍候。');
    // Exit locally before waiting for the server. The sidebar may already
    // be offline, and a reference visit never completes a review round.
    const list=referenceList;
    pendingLeave={id:active.id,v:active.v,...life(active)};
    notice();
    update({...data,active:null});
    home();
    $('homeHistory').focus({preventScroll:true});
    if(list){
      $('librarySearch').value=list.search;
      $('libraryFilter').value=list.filter;
      showPanel();
      filterList();
      panel.scrollTop=list.top;
      $('libraryList').scrollTop=list.offset;
    }
    return retryLeave();
  }
  function resetWindow() {
    if(!data)return;
    // Saving or removing credentials in this panel changes the account,
    // but not the user's local selection. Never carry the target across.
    if(!embedded||!batchOpen())selected.clear();
    resetBooks();
  }
  async function applyState(result,opened) {
    retired=undefined;
    const queued=result.queued;
    queuedPhoto=queued?.id?{id:queued.id,v:queued.v,...life(queued)}:queued?opened:undefined;
    pendingLeave=undefined;
    if (versions.open)versions.close();
    if (panel.open)panel.close();
    dirty=0;clearTimeout(saveTimer);resetSaveRetry();
    notice();
    // Only an explicitly opened historical snapshot is pinned. A normal
    // list refresh can advance head without changing the displayed version.
    const item=result.library?.active;
    historyView=item&&item.v<item.head?{id:item.id,v:item.v}:undefined;
    resetWindow();
    $('reviewHome').hidden=true;
    try{await restore(result);}
    catch(error){
      // The server already switched to this source. A list alone cannot
      // restore its form, even if both version numbers now match.
      if(embedded&&item){
        notice({retry:true,id:item.id,historyV:historyView?.v});
        refreshTarget?.();
      }
      throw error;
    }
    update(result.library);
    if(active?.uncertain) message('请先核对鹰谷上的实际草稿，不要重复新建。',true);
  }
  function openRecord(r,v=r.head,userSelection=true) {
    return withFrozenForm(()=>loadRecord(r,v,userSelection));
  }
  async function chooseCopy(ids,route) {
    const {records}=await api('list');
    const choices=records.filter(r=>ids.includes(r.id)&&r.id!==active?.id&&!r.protected&&!r.delivery&&!r.trashReason&&
      !r.shelved&&!r.uncertain&&!r.processing&&(r.actionable||route==='photo-copy'&&r.stage==='photos'));
    if(!choices.length)throw Error('可用的工作副本已变化，请重新打开记录库。');
    const dialog=$('chooseCopy'),another=$('createAnotherCopy');
    const allowNew=route!=='work-copy';
    if(route==='work-copy')message('');
    $('chooseCopyTitle').textContent=allowNew?'已有副本，继续哪份？':'继续哪份工作副本？';
    another.hidden=!allowNew;
    return new Promise(resolve=>{
      let value;
      const finish=choice=>{value=choice;dialog.close();};
      dialog.onclose=()=>{dialog.onclose=another.onclick=null;resolve(value);};
      $('cancelCopy').onclick=()=>finish();
      another.onclick=allowNew?()=>finish('new'):null;
      $('copyList').replaceChildren(...choices.map(r=>{
        const b=el('button','',concise(r.title||r.label));
        b.title=r.title||r.label;
        const kind=r.stage==='photos'?'原图':r.stage==='review'?'核对稿':'预览';
        b.append(el('small','hint',[kind,'v'+r.head,number(r),timestamp(r.updated)].join(' · ')));
        b.onclick=()=>finish(r);
        return b;
      }));
      dialog.showModal();
    });
  }
  async function copyRecord(route) {
    const state=snapshot();
    const body=route==='work-copy'?{sourceId:state.sourceId,revision:state.revision,...life(active)}:
      embedded?{...state,...life(active),guardCopy:true}:state;
    let result;
    try { result=await api(route,body); }
    catch(error) {
      if(!embedded||!Array.isArray(error.copyIds)||!error.copyIds.length)throw error;
      // Only a second explicit request may create another copy. The server
      // checks the complete original candidate set, including unseen races.
      const ids=[...error.copyIds];
      const picked=await chooseCopy(ids,route);
      if(!picked)return false;
      result=picked==='new'?await api(route,{...body,createAnother:true,copyIds:ids}):
        await api('open',{...identity(picked),head:picked.head,continueReview:true,userSelection:true});
    }
    await applyState(result);
    return true;
  }
  // Opening the save sheet must never run the one-click publish handler.
  async function prepareWorkCopy() {
    if(!embedded||!active?.protected||pendingUpdate||active.head!==active.v)return false;
    if(reading)await reading;
    if(!await copyRecord('work-copy'))return false;
    if(!active?.actionable||active.delivery||active.v!==active.head||active.protected)
      throw Error('副本状态已变化，请在记录库中核对。');
    return true;
  }
  async function loadRecord(r,v,userSelection) {
    if(unfiled?.() && !await ask('导入页有未入库的文字、补充或图片。放弃这些内容，打开所选记录？'))return;
    if(dirty) {
      try {await flush();}
      catch(e) {if(e.forked || !await ask('本窗口仍有未保存的修改。确定放弃并打开所选版本？'))throw e;}
    }
    if(embedded&&!r.protected&&(!round||userSelection&&(!round.includes(r.id)||deferred.has(r.id))))startRound();
    const origin=embedded&&r.protected&&panel.open?{
      search:$('librarySearch').value,filter:$('libraryFilter').value,
      top:panel.scrollTop,offset:$('libraryList').scrollTop,
    }:referenceList;
    const result=await api('open',{id:r.id,v,head:r.head,...life(r),continueReview:embedded,userSelection:embedded&&userSelection});
    if(embedded&&result.library?.active?.protected)referenceList=origin;
    await applyState(result,{id:r.id,v,...life(r)});
  }
  // Prevent input while a request replaces the source behind the form.
  async function withFrozenForm(action) {
    const forms=['step1','step2','step3'].map($).filter(el=>!el.inert);
    for(const el of forms)el.inert=true;
    try{return await action();}
    finally{for(const el of forms)el.inert=false;}
  }
  async function compare(record,from,to) {
    const {changes}=await api('compare',{id:record.id,from,to,...life(record)});
    showChanges(changes,'v'+from,'v'+to);
  }
  function showChanges(changes,from,to,label) {
    if(!versions.open)return;
    const preview=$('changePreview');
    const heading=el('div','between');
    const close=el('button','quiet','收起');
    close.onclick=()=>{preview.hidden=true;};
    heading.append(el('strong','',from+' → '+to+' · '+(changes.length?changes.length+' 项变化':'未发现内容变化')),close);
    preview.replaceChildren(heading);
    if(label)preview.append(el('p','hint','参照为“'+label+'”。仅对比预览内容和核对提示，不比较对话及待发意见。'));
    if(changes.length)preview.append(el('small','hint','下方摘录每项首次变化附近的文字。打开版本可查看全文。'));
    for(const change of changes) {
      const section=el('section','change');
      section.append(el('strong','',change.label));
      if(change.detail)section.append(el('p','hint',change.detail));
      else for(const [version,content] of [[from,change.before],[to,change.after]]) {
        const excerpt=el('p','');
        excerpt.append(el('b','',version),el('span','',content||'（空）'));
        section.append(excerpt);
      }
      preview.append(section);
    }
    preview.hidden=false;
    preview.focus();preview.scrollTop=0;
    versions.scrollTop=0;
  }
  async function history(item) {
    const {versions:items,record}=await api('history',{id:item.id,...life(item)});
    if(record.life!==item.life)throw Error('记录已变化，请从记录库重新打开。');
    $('historyLabel').textContent=record.label;
    const ref=$('compareReference');
    ref.hidden=!(active?.id===record.id && active?.hasReference && active.stage==='preview');
    ref.onclick=job(async()=>{
      if(active?.id!==record.id || !active.hasReference)return;
      const {label,from,to,changes}=await api('reference',{id:active.id,v:active.v,...life(active)});
      showChanges(changes,'参照 v'+from,'当前 v'+to,label);
    });
    $('changePreview').hidden=true;
    $('changePreview').replaceChildren();
    $('versionList').replaceChildren(...items.map(item=>{
      const row=el('div','version-row'),details=el('div');
      const kind=item.stage==='review'?'核对稿':item.stage==='photos'?'原图':'预览';
      const saved=item.v===record.sentVersion?(record.uncertain?'待核对回执':record.delivery==='reviewed'?'已人工核对':'鹰谷保存版'):'';
      const viewing=active?.id===record.id && active.v===item.v;
      const detail=[format(item.saved),kind,saved,viewing?'正在查看':''].filter(Boolean).join(' · ');
      details.append(el('strong','',item.reason),el('small','hint',detail));
      const action=item.v===record.head?el('span','hint','最新'):button('对比最新',()=>compare(record,item.v,record.head),'lib-history');
      row.append(el('span','lib-tag','v'+item.v),details,action,button('打开',()=>openRecord(record,item.v)));
      return row;
    }));
    if(!versions.open)versions.showModal();
  }
  async function scan() {
    displayReport((await api('scan')).scan);
    await refresh();
  }
  function confirmScope(action) {
    const {ai}=online();
    const service=new URL(ai.baseUrl).host+(ai.baseUrl.startsWith('http:')?'（HTTP 未加密）':'');
    return ask(action+'向 '+service+' 发送原文或图片副本？');
  }
  // Freeze the intake list across first-run API setup. New arrivals or
  // files another window has since edited must wait for their own request.
  function collect(event,withProvider) {
    if(!standalone)return;
    return job(async()=>{
      if(currentItem())return;
      message('正在检查投递文件夹…');
      const {scan:report,currentIds}=await api('scan',{currentFolder:true});
      displayReport(report);
      await refresh();
      const selected=new Set(currentIds);
      const waiting=rows.filter(r=>r.awaiting&&!r.processing&&selected.has(r.id));
      if(!waiting.length){
        const scan=catalogue?.scan;
        message(scan?.failed?'部分材料未能入库，请打开记录库查看详情。':
          scan?.pending?'还有文件正在复制，完成后请再次检查。':
          rows.some(r=>r.processing)?'另一窗口正在整理。':'没有新的材料。',Boolean(scan?.failed));
        return;
      }
      message('本机已有 '+waiting.length+' 份材料待整理。');
      const start=async()=>{
        await refresh();
        if(currentItem())return;
        const items=rows.filter(r=>r.awaiting&&!r.processing&&waiting.some(old=>sameItem(old,r)));
        if(!items.length)return message('材料已在其他窗口处理或变更，请重新检查。');
        const completed=await prepare(items,true);
        const next=queue().find(r=>completed.has(r.id));
        if(next&&!unfiled?.()&&!hasSelection?.())await openRecord(next);
        if(completed.size)message('已整理 '+completed.size+' 份，保存在本机。'+
          (completed.size<items.length?'其余材料可在记录库中查看。':''));
      };
      // If first-time setup is required, run under a new guard once this
      // scan releases its own guard. An already configured user needs one click.
      return withProvider((deferred=false)=>deferred?job(start)():start(),
        '即将整理当前投递文件夹的 '+waiting.length+' 份材料。确认服务后继续，整理完留在本机待审。');
    })(event);
  }
  async function prepare(list,currentFolder=false) {
    const completed=new Set();
    if(!list.length)return;
    const consent=serviceGeneration;
    const allowed=()=>!stopping && consent===serviceGeneration;
    let success=0,fail=0;
    stopping=false;
    $('stopPrepare').hidden=false;
    $('backgroundWork').hidden=false;
    try {
      for(const r of list) {
        if(!allowed())break;
        if(dirty)await flush();
        if(!allowed())break;
        processing='正在处理 '+(success+fail+1)+' / '+list.length;
        $('backgroundProgress').textContent=processing;
        $('scanResult').textContent=processing;
        $('quickStatus').textContent=processing;
        try {
          const payload={id:r.id,...life(r),confirmed:true,manual:true,...(currentFolder?{currentFolder}:{}),...online()};
          if (r.stage==='photos') {
            const {pages}=await api('photos',identity(r));
            if(!allowed())break;
            const files=photoFiles(pages);
            payload.pages=[];
            for(const file of files) {
              if(!allowed())break;
              payload.pages.push(await pixels(file));
            }
            Object.assign(payload,{mode:'vision',shareImages:true});
          } else payload.shareText=true;
          // Consent can be withdrawn while a local photo is being decoded.
          if(!allowed()) break;
          await api('prepare',payload);
          completed.add(r.id);
          success++;
        } catch (error) {
          if(stopping)break;
          if(standalone&&error.pauseFolder) {
            stopping=true;
            throw Error(error.message+' 已暂停，'+(success?'完成 '+success+' 份，':'')+
              '其余原稿已保留。恢复后再点「'+(currentFolder?'检查并整理':$('prepareWaiting').textContent)+'」。');
          }
          fail++;
          alert('处理未完成，原稿已入库。'+error.message);
        }
      }
    } finally {
      $('stopPrepare').hidden=true;
      $('backgroundWork').hidden=true;
      processing=(stopping?'已停止 · ':'')+'已处理 '+success+' 份'+(fail?'，需手动打开 '+fail+' 份':'');
      await refresh();
      $('scanResult').textContent=processing;
      processing='';
      if(dirty) await flush();
    }
    return completed;
  }
  async function cancelProcessing() {
    serviceGeneration++;
    if($('backgroundWork').hidden)return;
    stopping=true;
    $('backgroundProgress').textContent='正在停止…';
    try{await request('organize/cancel');}catch{alert('未能停止，请检查处理状态。');}
  }
  const batchOpen=()=>panel.open&&!inTrash()&&$('batchPanel').open;
  const currentBooks=stamp=>stamp===booksGeneration&&batchOpen()&&selected.size>0;
  const sessionLost=error=>error.status===401||error.status===409&&/请先连接鹰谷账号|登录需要验证|账号已变化|会话已过期/.test(error.message);
  function expireLogin() {
    disconnected?.();
    resetBooks();
    batchStatus('请重新连接鹰谷并选择记录本。');
  }
  async function books() {
    if(embedded){
      if(!batchOpen()||!selected.size||sendingBatch)return;
      resetBooks();
    }
    const stamp=booksGeneration;
    // A late disarm from the previous account would revoke this fresh list.
    if(embedded){
      await disarming;
      if(!currentBooks(stamp))return;
    }
    const login=await connect(embedded?()=>currentBooks(stamp):undefined);
    if(!embedded&&login!==true){panel.close();return;}
    if(embedded){
      if(!currentBooks(stamp))return;
      if(login==='mfa'){awaitingBatch=stamp;return;}
      if(login?.batchList!==undefined)return readBooks(stamp,login.batchList);
      if(login!==true){
        batchStatus('请填写鹰谷账号，再点「连接鹰谷并选本」。');
        return;
      }
    }
    await readBooks(stamp);
  }
  // Called only after a successful sign-in. Consume the original request
  // once, and drop changed versions before continuing the user's book read.
  async function resumeBatch(batchList) {
    const stamp=awaitingBatch;
    awaitingBatch=undefined;
    if(!embedded||!currentBooks(stamp))return false;
    try {
      await refresh();
      if(currentBooks(stamp))await readBooks(stamp,batchList);
    }catch(error){if(currentBooks(stamp))alert(error.message);}
    return true;
  }
  async function readBooks(stamp,batchList) {
    let result=batchList;
    // A first login can return the already validated list. Only an existing
    // session or an older MFA response needs a separate book request.
    try{if(result===undefined)result=await api('books');}
    catch(error){
      if(embedded&&currentBooks(stamp)&&sessionLost(error))return expireLogin();
      throw error;
    }
    if(embedded&&!currentBooks(stamp))return;
    const {books,expiresAt}=result??{};
    if(embedded){
      if(!Number.isFinite(expiresAt)||expiresAt<=Date.now()||!Array.isArray(books))return expiredBooks();
      for(const book of books){
        if(typeof book?.id!=='string'||!book.id.trim()||typeof book.name!=='string'||!book.name.trim()||bookNames.has(book.id))
          return expiredBooks();
        bookNames.set(book.id,book.name);
      }
    }
    const picker=$('bookPicker');
    picker.replaceChildren(el('option','','请选择记录本'),...books.map(b=>{
      const item=el('option','',embedded?b.name+' · '+b.id:b.name);item.value=b.id;return item;
    }));
    picker.children[0].value='';
    picker.value='';picker.disabled=false;
    if(embedded){
      booksUntil=expiresAt;
      picker.hidden=picker.disabled=!books.length;
      const previous=rememberedBook?.();
      if(previous&&bookNames.has(previous.id)&&bookNames.get(previous.id)===previous.name)
        picker.value=previous.id;
      selectionChanged();
      if(books.length)picker.focus();
    }
    if(!books.length)alert('没有可用的记录本。');
  }
  function bookId() {
    if($('bookPicker').disabled||!$('bookPicker').value) throw Error('请先读取并选择记录本。');
    return $('bookPicker').value;
  }
  function selectionChanged(immediate=false,removed=0) {
    clearPlan();
    if(embedded&&!selected.size)cancelBatchLogin();
    if(!embedded||!batchOpen()||!selected.size||sendingBatch||$('bookPicker').disabled||!$('bookPicker').value)return;
    const stamp=planGeneration;
    batchStatus('正在本机检查所选记录…');
    if(immediate)return checkSelected(stamp,removed);
    planTimer=setTimeout(()=>void checkSelected(stamp,removed),150);
  }
  function expiredBooks() {
    resetBooks();
    batchStatus('请重新读取记录本。');
  }
  function expiredPlan() {
    if(Date.now()>=booksUntil)return expiredBooks();
    clearPlan();
    batchStatus('预检已过期，请重新检查。',true);
  }
  // The server holds a single plan per window. Coalesce quick edits and
  // finish an older request before asking it to issue a replacement token.
  async function checkSelected(stamp,removed,attempt=0) {
    if(checking)await checking;
    if(stamp!==planGeneration||!batchOpen())return;
    if(running||busy()){
      const delay=[150,400,1000,2000][attempt];
      if(!delay)return batchStatus('本机正在处理其他操作，请稍后重新检查。',true);
      planTimer=setTimeout(()=>void checkSelected(stamp,removed,attempt+1),delay);
      return;
    }
    checking=job(async()=>{
      if(stamp!==planGeneration||!batchOpen())return;
      if(Date.now()>=booksUntil)return expiredBooks();
      const choices=[...selected.values()];
      const target=bookId();
      try {
        const result=await api('plan',{choices,bookId:target});
        if(stamp!==planGeneration||!batchOpen()||target!==$('bookPicker').value)return;
        if(result.bookId!==target||result.bookName!==bookNames.get(target)||!result.token||!Number.isFinite(result.expiresAt)||
          result.items.length!==choices.length||result.items.some((item,i)=>item.id!==choices[i].id||item.v!==choices[i].v||
            item.life!==undefined&&item.life!==choices[i].life))
          throw Error('预检与当前选择不一致。');
        const expiresAt=Math.min(result.expiresAt,booksUntil);
        if(Date.now()>=expiresAt)return expiredPlan();
        plan={...result,expiresAt};
        showPlanItems(plan.items);
        const count=plan.items.filter(x=>x.ok).length;
        batchStatus('可保存 '+count+' 份，'+(plan.items.length-count)+' 份留待核对。'+
          (removed?'另有 '+removed+' 份已变更，已取消勾选。':'')+'目标记录本「'+plan.bookName+' · '+target+'」。');
        $('confirmBatch').textContent='确认新建 '+count+' 份草稿';
        $('confirmBatch').hidden=!count;
        planTimer=setTimeout(()=>{if(stamp===planGeneration)expiredPlan();},plan.expiresAt-Date.now());
      }catch(error){
        if(stamp!==planGeneration||!batchOpen())return;
        if(sessionLost(error))return expireLogin();
        if(error.status===409&&error.message.includes('记录本'))return expiredBooks();
        clearPlan();
        batchStatus(error.message||'本机检查未完成。',true);
      }
    },{flushFirst:false})();
    try{await checking;}finally{checking=undefined;}
  }
  function showPlanItems(items) {
    $('planItems').replaceChildren(...items.map(item=>el('li','',
      [item.label,'v'+item.v,item.title&&item.title!==item.label?item.title:'',item.ok?'可新建':item.reasons.join('，')].filter(Boolean).join(' · '))));
  }
  async function saveSelected(approved) {
    if(!approved||approved!==plan||!batchOpen()||approved.bookId!==bookId()||sendingBatch)return;
    if(Date.now()>=approved.expiresAt)return expiredPlan();
    const approval=new Map(selected);
    sendingBatch=true;
    selected.clear();clearPlan();
    $('bookPicker').disabled=true;
    filterList();
    batchStatus('正在保存并核对回执…');
    try{
      const {results}=await api('deliver',{token:approved.token,confirmed:true});
      if(results.some(r=>r.status==='login'))expireLogin();
      const states=new Map(results.map(r=>[r.id,r.status]));
      const labels={verified:'已保存并回读',login:'需要重新登录',blocked:'已停止，请核对',uncertain:'请核对鹰谷回执'};
      const ok=results.filter(r=>r.status==='verified').length;
      batchStatus('已保存并回读 '+ok+' 份，'+(approved.items.length-ok)+' 份留待核对。');
      $('planItems').replaceChildren(...approved.items.map(item=>el('li','',
        item.label+' · '+(item.ok?labels[states.get(item.id)]||'未执行':item.reasons.join('，')))));
    }catch(error){
      if(error.status===409&&error.message.includes('预检已过期')&&batchOpen()){
        // Only this explicit pre-send refusal guarantees no draft was sent.
        selected=approval;
        expiredPlan();
      }else{
        if(sessionLost(error))expireLogin();
        batchStatus('保存结果未核实，请逐份核对鹰谷回执。');
      }
    }finally{
      sendingBatch=false;
      $('loadBooks').disabled=!selected.size;
      $('bookPicker').disabled=$('bookPicker').hidden;
      filterList();
      await refresh();
    }
  }
  function bind() {
    $('openLibrary').onclick=async event=>{
      if(running) {
        if(!panel.open)panel.showModal();
        if($('backgroundWork').hidden)$('scanResult').textContent='正在检查本地记录…';
        return;
      }
      return job(openPanel,{flushFirst:false})(event);
    };
    $('closeLibrary').onclick=()=>{viewTurn++;panel.close();};
    $('closeVersions').onclick=()=>versions.close();
    $('libraryFilter').onchange=$('librarySearch').oninput=filterList;
    if(embedded){
      $('trashFilter').hidden=false;
      $('undoTrash').onclick=event=>startMove(event,undoItem,true);
      $('batchHint').textContent='在上方勾选最多 20 份文档，选本后自动在本机检查。含图片、附件或同名稿请逐份核对。';
      $('planBatch').textContent='重新检查';
      resetBooks();
      $('batchPanel').ontoggle=()=>{
        if(!panel.open)return;
        if(!$('batchPanel').open){cancelBatchLogin();clearPlan();}
        else if(!plan&&$('bookPicker').value)selectionChanged();
        filterList();
      };
      panel.addEventListener('close',()=>{
        viewTurn++;
        if(!panel.open){resetBooks();moveNotice();}
      });
      $('mfa').addEventListener('cancel',()=>{awaitingBatch=undefined;});
      $('mfa').addEventListener('close',()=>{if(!connected())awaitingBatch=undefined;});
    }
    $('versionHistory').onclick=job(()=>history(active));
    $('compareNamesake').onclick=job(async()=>{
      if(!active?.previous&&!active?.replaced)return;
      await history(active);
      const {changes,from,to}=await api('namesake',{id:active.id,v:active.v,...life(active)});
      showChanges(changes,'较早投递 v'+from,'较晚投递 v'+to);
    });
    $('shelfDraft').onclick=job(async()=>{
      if(!active||active.head!==active.v||active.uncertain||active.saved)return;
      const hide=!active.shelved;
      const {record}=await api('shelf',{id:active.id,v:active.v,...life(active),hide,confirmed:true});
      $('settings').close();
      Object.assign(active,record);
      await refresh();
      message(hide?'已移出待审，原稿和修改都保留在本机。可从更多恢复。':'已恢复到待审。');
    });
    $('makeCopy').onclick=job(()=>withFrozenForm(()=>copyRecord('copy')));
    $('photoCopy').onclick=job(()=>withFrozenForm(()=>copyRecord('photo-copy')));
    $('saveSnapshot').onclick=job(async()=>{
      if(!dirty && active?.v!==active?.head) return message('正在查看历史版本。修改后会另存为新版本。');
      if(!dirty && !saving) return message('已保存到本机记录库，没有新改动。');
      await flush();message('已保存到本机记录库。');
    },{flushFirst:false});
    $('homeInbox').onclick=$('openInbox').onclick=$('folderButton').onclick=job(()=>api('folder',{location:'inbox'}));
    $('homeHistory').onclick=job(async()=>{
      if(queue().length){
        await refresh();
        const next=queue()[0];
        if(next)return openRecord(next);
        return message('待审已清空。');
      }
      if(rows.length===1&&rows[0].protected)return openRecord(rows[0]);
      $('libraryFilter').value=!rows.length&&trash.length?'trash':'all';
      $('librarySearch').value='';
      await openPanel();
    });
    $('changeInbox').onclick=job(async()=>{
      if(inTrash())$('libraryFilter').value='all';
      await openPanel();
      $('inboxSetup').open=true;
      $('inboxPath').focus();$('inboxPath').select();
    });
    $('backupNow').onclick=job(async()=>{
      const status=$('backupState');
      status.textContent='备份和校验中，请保持窗口开启…';
      try {
        const {backup}=await api('backup');
        const size=(backup.bytes/1048576).toLocaleString('zh-CN',{maximumFractionDigits:2});
        status.textContent='已校验 '+backup.records+' 份记录、'+backup.versions+' 个版本，共 '+size+' MB。文件夹 '+backup.name;
      } catch(error) {
        status.textContent='备份未完成。'+error.message;
      }
    });
    $('backupFolder').onclick=job(()=>api('folder',{location:'backups'}));
    $('scanNow').onclick=job(scan);
    const bindInbox=async folder=>{
      const result=await api('inbox',{folder,confirmed:true});
      $('inboxPath').value=result.inbox;
      $('homeInbox').disabled=false;
      await refresh();
      $('inboxState').textContent='投递位置已保存，下次收件使用新目录。';
    };
    $('saveInbox').onclick=job(()=>bindInbox($('inboxPath').value.trim()));
    $('defaultInbox').onclick=job(()=>bindInbox(null));
    $('reviewLater').onclick=job(()=>advance(true),{flushFirst:false});
    if(embedded)$('backFromReference').onclick=backFromReference;

    $('newRevision').onclick=job(async()=>{
      const target=pendingUpdate;
      if(target?.retired){
        $('libraryFilter').value=target.removed?'trash':'all';
        const row=[...rows,...trash].find(item=>item.id===target.id);
        $('librarySearch').value=row?number(row):'';
        return openPanel();
      }
      if(target?.retry&&!target.id){syncWanted=true;return;}
      if(!target||(target.copyId??target.id)!==active?.id)return;
      // Another update may have landed since the notification. Re-read the
      // original even when the server has already saved a working copy.
      await refresh();
      if((target.copyId??target.id)!==active?.id)return;
      const item=rows.find(r=>r.id===target.id);
      if(!item)throw Error('未找到原稿，请从记录库重新选择。');
      await withFrozenForm(async()=>{
        let copy;
        if(dirty&&!target.copyId){
          const state=snapshot();
          if(!state)return;
          copy=await api('fork',{...state,...life(active)});
          dirty=0;clearTimeout(saveTimer);resetSaveRetry();
        }
        try {
          await openRecord(item,target.historyV);
        } finally {
          // A fork rotates the server's source ID. On failure render that
          // copy and retain a one-click route back to the latest original.
          if(copy&&active?.id===copy.library?.active?.id){
            await applyState(copy);
            notice({...item,copyId:active.id});
            refreshTarget?.();
          }
        }
      });
    },{flushFirst:false});
    $('compareRevision').onclick=job(async()=>{
      if(!pendingUpdate||pendingUpdate.retry||pendingUpdate.id!==active?.id)return;
      const old=active.v,next=pendingUpdate;
      await history(next);
      await compare(next,old,next.head);
    },{flushFirst:false});
    $('prepareWaiting').onclick=job(async()=>{
      const waiting=rows.filter(r=>r.awaiting);
      if(waiting.length && await confirmScope('仅整理当前 '+waiting.length+' 份新稿，不上传鹰谷。')) await prepare(waiting);
    });
    $('stopPrepare').onclick=$('stopBackground').onclick=cancelProcessing;
    const read=job(books);
    $('loadBooks').onclick=event=>{
      if(embedded&&(!event?.isTrusted||event.detail>1||$('loadBooks').disabled))return;
      return read(event);
    };
    $('bookPicker').onchange=()=>selectionChanged();
    $('planBatch').onclick=embedded?()=>selectionChanged(true):job(async()=>{
      clearPlan();
      const started=planGeneration;
      const choices=[...selected.values()];
      const result=await api('plan',{choices,bookId:bookId()});
      if(started!==planGeneration)return;
      plan=result;
      showPlanItems(plan.items);
      const count=plan.items.filter(x=>x.ok).length;
      $('confirmBatch').hidden=!count;
      $('confirmBatch').textContent='在“'+plan.bookName+'”新建 '+count+' 份草稿';
    });
    $('confirmBatch').onclick=embedded?event=>{
      if(!event?.isTrusted||event.detail>1||!plan||$('confirmBatch').hidden)return;
      const approved=plan;
      return job(()=>saveSelected(approved))(event);
    }:job(async()=>{
      if(!plan)return;
      const token=plan.token;clearPlan();
      const {results}=await api('deliver',{token,confirmed:true});
      selected.clear();await refresh();
      const ok=results.filter(r=>r.status==='verified').length;
      $('libraryAlert').textContent='保存并回读 '+ok+' 份。'+(ok<results.length?'请核对登录、版本和回执。':'');
    });
    for(const id of ['title','keywords','rows','chatInput','photoText','photoQuestions','reviewNotes']) $(id).addEventListener('input',changed);
    $('supplementalNotes').addEventListener('input',()=>{if(active?.stage==='review')changed();});
    for(const id of ['chatScope'])$(id).addEventListener('change',changed);
    $('step2').addEventListener('click',e=>{if(e.target.closest('#addRow,#rows button'))changed();},true);
    globalThis.addEventListener?.('beforeunload',event=>{
      if(dirty||saving||unconfirmed) { event.preventDefault();event.returnValue=''; }
    });
    document.addEventListener('visibilitychange',()=>{
      if(document.hidden && !running && !busy()) flush().catch(e=>{if(!e.unavailable)alert(e.message);});
    });
  }
  function evidence(state) {
    const item=state.library?.active,view=$('sourceEvidence');
    view.hidden=!item?.photoCount||Boolean(state.pictures);
    view.open=false;
    $('sourceEvidenceImages').replaceChildren();
    if(view.hidden)return;
    $('sourceEvidenceLabel').textContent='对照同组原图 · '+item.photoCount+' 张（不随草稿上传）';
    view.ontoggle=async()=>{
      if(!view.open||$('sourceEvidenceImages').children.length)return;
      try {
        const {pages}=await api('photos',{id:item.id,v:item.v,...life(item)});
        if(active?.id!==item.id)return;
        for(const [i,page] of pages.entries()) {
          const img=el('img');img.src='data:'+page.mime+';base64,'+page.base64;img.alt='对照图 '+(i+1);
          img.onclick=()=>img.classList.toggle('magnified');
          $('sourceEvidenceImages').append(img);
        }
      } catch(e) { message(e.message,true); }
    };
  }
  function serviceChanged(){if(data)void cancelProcessing();}
  function accountChanged(){
    if(!data)return;
    resetBooks();
    disarming=disarming.then(()=>api('disarm')).catch(()=>alert('请重新选择记录本。'));
  }
  async function begin(id,restoredVersion,expectedLife,retained) {
    await refresh();
    const row=id?rows.find(r=>r.id===id):!standalone&&restoredVersion===undefined?queue()[0]:null;
    if(id&&row&&arguments.length>=3&&row.life!==expectedLife)
      throw Error('记录已恢复，原入口已失效。请从记录库重新打开。');
    // After the same tab exchanges its one-use proof the server may still
    // hold an undo stack or a paused batch. Reopening from disk would drop
    // both. Never reuse that state once another window changed the head.
    const previous=retained?.library?.active;
    if(standalone&&retained?.current&&row&&!row.protected&&restoredVersion===0&&
       previous?.id===row.id&&previous.head===row.head&&previous.v===row.head&&
       previous.life===row.life&&(retained.resume||retained.canUndo)){
      startRound();
      await applyState(retained,row);
    }else if(row)await openRecord(row,restoredVersion||row.head,restoredVersion===undefined);
    else if(!id){
      $('step1').hidden=true;
      $('reviewHome').hidden=false;
      document.documentElement.dataset.view='home';
    }
    else throw Error('未找到该记录，请从记录库重新选择。');
  }
  function advance(later=false) {
    return withFrozenForm(()=>nextRecord(later));
  }
  async function nextRecord(later) {
    if(dirty||saving)await flush();
    const previous=active?.id;
    if(!round)startRound();
    await refresh();
    if(retired||previous&&previous!==active?.id)return false;
    if(previous)for(const id of namesakes(previous))deferred.add(id);
    const waiting=new Map(queue().map(r=>[r.id,r]));
    const next=round.map(id=>waiting.get(id)).find(r=>r&&!deferred.has(r.id));
    // The next pane is now the user's work in progress. New arrivals do
    // not insert themselves into an already chosen review session.
    if(next){await openRecord(next,next.head,true);return true;}
    const added=[...waiting.keys()].filter(id=>!round.includes(id)).length;
    if(active)await api('leave',{id:active.id,v:active.v,...life(active)});
    active=undefined;round=undefined;deferred.clear();
    $('libraryCurrent').hidden=true;
    notice();
    finished?.({later,remaining:waiting.size,added});
    return false;
  }
  function notice(item) {
    const transport=Boolean(item?.retry&&!item.id);
    if(onSyncFailure&&(transport||pendingUpdate?.retry&&!pendingUpdate.id))onSyncFailure(transport);
    pendingUpdate=item;
    $('revisionNotice').hidden=!item||Boolean(onSyncFailure&&transport);
    if(!item)return;
    if(item.retired){
      $('compareRevision').hidden=true;
      $('newRevision').textContent='查看记录库';
      $('revisionMessage').textContent=(item.removed?'这份记录已移入回收站。':'这份记录已恢复，原页面已失效。')+'请保留未保存的内容，再从记录库重新打开。';
      return;
    }
    $('compareRevision').hidden=Boolean(item.retry||item.copyId);
    $('newRevision').textContent=item.retry?'重新同步':'打开新版';
    $('revisionMessage').textContent=item.retry?'暂未同步，请稍后重试。':
      item.copyId?'手改已另存副本。可重新打开原稿的最新版本。':
      (standalone?'记录库已有 v':'WorkBuddy 已有 v')+item.head+'。'+(dirty?'当前手改将另存副本。':'');
  }
  // Notifications carry no content. Merge them into one fresh read of the
  // active record, including when another record's change arrived first.
  function synchronize() {
    if(!embedded)return;
    syncWanted=true;
    return resumeSync();
  }
  function syncFailure(){
    // Re-arm the host's backoff even if the previous read also failed.
    // Keep any actual revision, copy or failed render available to review.
    if(pendingUpdate&&(!pendingUpdate.retry||pendingUpdate.id))return;
    notice({retry:true});
    refreshTarget?.();
  }
  async function resumeSync() {
    if(!syncWanted||refreshing||running||saving)return;
    if(busy()) {
      if(retryTimer)return;
      const delay=[120,350,900,2000,4000][retryIndex++];
      if(delay===undefined){syncFailure();return;}
      retryTimer=setTimeout(()=>{retryTimer=undefined;void resumeSync();},delay);
      return;
    }
    clearTimeout(retryTimer);retryTimer=undefined;retryIndex=0;
    const base=active;
    refreshing=true;syncWanted=false;
    try {
      reading=refresh(true);
      if(!await reading)return;
      reading=undefined;
      if(retired||active?.id!==base?.id)return;
      const latest=base&&rows.find(row=>row.id===base.id);
      if(base&&!historyView&&!latest)throw Error('未找到当前稿件。');
      // The apparent new edition may be our own interrupted save. Its
      // replay will confirm the true base or raise a real conflict.
      if(!base||historyView||unconfirmed||latest.head<=base.v){
        if(pendingUpdate?.retry&&!pendingUpdate.id){notice();refreshTarget?.();}
        return;
      }
      if(dirty||viewBusy?.()||panel.open||versions.open||latest.delivery||unfiled?.()) {
        notice(latest);
        return;
      }
      try {
        switching=openRecord(latest,latest.head,false);
        await switching;
      } finally {
        switching=undefined;
      }
      message((standalone?'已同步其他窗口的修改 · v':'已同步 WorkBuddy 修改 · v')+latest.head);
    }catch{
      if(active?.id===base?.id)syncFailure();
    }finally{reading=undefined;refreshing=false;void resumeSync();}
  }
  return {update,changed,flush,evidence,begin,collect,displayResume,returnToImport:job(returnHome,{flushFirst:false}),advance,synchronize,resumeSync,resumeBatch,retryLeave,retrySave,prepareWorkCopy,get active(){return active;},displayNotes,serviceChanged,accountChanged,resetWindow,protectControls,get enabled(){return Boolean(data);},
    get running(){return running||Boolean(saving||switching);},get blocked(){return Boolean(unconfirmed||retired||pendingRemoval()||active?.protected||active?.uncertain||embedded&&(pendingUpdate||active?.shelved||active?.v!==active?.head));},
    get needsRefresh(){return Boolean(unconfirmed||retired||pendingRemoval()||pendingUpdate||active&&active.v!==active.head);}};
}
