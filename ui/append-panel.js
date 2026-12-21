// File-only actions never enter the record publisher. Local files survive a
// reload, whereas a target preview and permission to send intentionally do not.
export function createAppendPanel({$,request,run,ask,context,connectionInput,handle,loginExpired,blocked}) {
  const dialog=$('appendDialog'),picker=$('appendPicker');
  const number=$('appendNumber'),drafts=$('appendDrafts');
  let source,queue={files:[]},plan,picking,confirmAfter=0,arm,watchTimer,watchId=0;
  const pin=()=>{
    const {sourceId,revision}=context();
    if(sourceId!==source||!sourceId)throw Error('已切换稿件，请重新选择文件。');
    return {sourceId,revision};
  };
  const ids=()=>queue.files.map(f=>f.id);
  const remote=(name,body={})=>request('append/'+name,{...pin(),...body});
  const summary=()=>queue.receipt;
  const label=r=>(r.tabName?r.tabName+' · ':'')+'鹰谷 ID '+r.expId;
  const text=(tag,value)=>{
    const node=document.createElement(tag);node.textContent=value;return node;
  };
  function size(bytes){
    if(bytes<1024)return bytes+' B';
    return bytes<1048576?(bytes/1024).toFixed(1)+' KiB':(bytes/1048576).toFixed(1)+' MiB';
  }
  function status(message='',error=false){
    $('appendStatus').textContent=message;
    $('appendStatus').dataset.error=String(error);
  }
  function caption(){
    const count=queue.files.length;
    $('appendCaption').textContent=summary()?.blocked?'核对附件回执':
      count?'继续补附件 · '+count:'给已有草稿补附件';
    $('appendReceipt').hidden=!summary()||summary().blocked||summary().status==='cancelled';
  }
  function reset(){
    ++watchId;
    clearTimeout(watchTimer);
    clearTimeout(arm);
    $('confirmAppend').disabled=true;
    plan=undefined;
    $('appendPreview').hidden=$('confirmAppend').hidden=true;
    $('checkAppend').hidden=!queue.files.length&&!summary()?.blocked||summary()?.status==='sending';
    $('checkAppend').textContent=summary()?.blocked?'只读核对附件':'核对目标草稿';
    $('ackAppend').hidden=!summary()?.blocked||summary()?.status==='sending';
    for(const li of $('appendQueue').children){li.removeAttribute('data-conflict');li.querySelector('b')?.remove();}
    $('appendHint').hidden=!drafts.hidden;
    status();
  }
  // A second view can observe another upload in progress. Re-read only the
  // local receipt while this dialog is open, never the send endpoint.
  function watch(attempt,delay=1300){
    const id=++watchId,owner=source;
    const current=()=>id===watchId&&dialog.open&&owner===source&&owner===context().sourceId;
    watchTimer=setTimeout(async()=>{
      if(!current())return;
      try{
        if(!blocked()){
          const {append}=await remote('status');
          if(!current())return;
          if(append.receipt?.attempt!==attempt){
            render(append);
            status('本机回执有变化，请核对文件和目标页。',true);
            return;
          }
          if(append.receipt.status!=='sending'){
            render(append);dialog.scrollTop=0;return;
          }
        }
      }catch{
        if(current())status('正在等待连接恢复，稍后自动核对本机回执。',true);
      }
      if(current())watch(attempt,Math.min(delay*2,10000));
    },delay);
  }
  function render(value){
    queue=value;
    caption();reset();
    const receipt=summary(),locked=receipt?.blocked;
    const complete=receipt&&receipt.status!=='cancelled';
    $('appendOutcome').hidden=!complete;
    if(complete){
      const {verified,attempted,adding}=receipt;
      const title=receipt.status==='sending'?'正在发送，请稍后核对':
        receipt.status==='verified'?'已添加并核对 '+verified+' 个附件':
        receipt.status==='reviewed'?'已由你核对，未重发':
        [verified&&verified+' 个已核对',attempted>verified&&(attempted-verified)+' 个待核对',
          adding.length>attempted&&(adding.length-attempted)+' 个未发送'].filter(Boolean).join(' · ');
      $('appendResult').textContent=(queue.files.length&&!locked?'上次补附件 · ':'')+title;
      $('appendOutcome').dataset.warning=String(!!locked);
      $('appendResultPage').textContent=[label(receipt),receipt.title].filter(Boolean).join(' · ');
      $('appendResults').replaceChildren(...adding.map(({fileName},index)=>{
        const item=document.createElement('li');
        item.append(text('span',fileName),text('small',index<verified?'已核对':index>=attempted?'未发送':
          receipt.status==='reviewed'?'人工核对':'待核对'));
        return item;
      }));
      if(receipt.status==='sending'){
        status('正在等待本机回执，将自动刷新。');
        watch(receipt.attempt);
      }else if(locked)status('尚未确认全部附件。请先核对原页，系统不会重发。',true);
    }
    const files=queue.files;
    $('appendPending').hidden=!!locked;
    const finished=complete&&!locked&&!files.length;
    $('appendLimits').hidden=$('appendTotal').hidden=Boolean(finished);
    $('closeAppend').textContent=finished?'完成并返回':'返回';
    $('appendMore').textContent=files.length||finished?'继续添加':'选择文件';
    $('appendTotal').textContent=files.length?'本机暂存 · '+files.length+' 个':'本机暂存';
    $('appendQueue').replaceChildren(...files.map(file=>{
      const li=document.createElement('li'),remove=text('button','移除');
      remove.className='plain';remove.setAttribute('aria-label','移除 '+file.name);
      remove.onclick=event=>{
        // Even a dropped remove request revokes confirmation in this view.
        reset();
        return run(async()=>{
          try{render((await remote('remove',{fileId:file.id})).append);}
          catch(error){await reload();throw error;}
        },'正在移除…')(event);
      };
      li.append(text('span',file.name),text('small',size(file.size)),remove);
      return li;
    }));
    $('appendDestination').hidden=!files.length||!!locked;
    $('appendLogin').hidden=!files.length&&!locked||receipt?.status==='sending';
    $('appendBrowse').hidden=number.hidden=Boolean(context().expId);
    $('appendHint').textContent=context().expId?'已锁定原稿 · 鹰谷 ID '+context().expId:
      number.value?'请核对页码，确认前只读取草稿。':'也可从「我的草稿」选择。';
    if(!drafts.hidden)number.hidden=true;
  }
  function choose(){
    if(blocked())return;
    picking=context().sourceId;
    picker.value='';
    // Chromium requires user activation at this exact point.
    picker.click();
  }
  function show(){
    if(dialog.open)return;
    $('appendLogin').append($('accountPanel'));
    const stem=context().name?.replace(/\.[^.]+$/,'')??'';
    number.value=!context().expId&&/^[A-Za-z]\d{4,12}-\d{2,8}$/.test(stem)?stem:'';
    drafts.hidden=true;
    $('appendBrowse').textContent='我的草稿';
    render(queue);
    dialog.showModal();
  }
  const reopen=run(async()=>{
    show();
    render((await remote('status')).append);
  });
  $('appendReceipt').onclick=reopen;
  $('appendFiles').onclick=event=>{
    if(blocked())return;
    if(queue.files.length||summary()?.blocked)return reopen(event);
    choose();
  };
  $('appendMore').onclick=choose;
  picker.onchange=event=>{
    const selected=[...picker.files],owner=picking;
    picker.value='';
    if(!selected.length)return;
    return run(async()=>{
      if(owner!==pin().sourceId)throw Error('已切换稿件，请在当前稿件中重新选择附件。');
      show();reset();
      const skipped=[];
      try{
        for(const [index,file] of selected.entries()){
          status('正在本机暂存 '+(index+1)+' / '+selected.length+' …');
          if(!file.size||file.size>64*1024*1024){
            skipped.push(file.name+'（为空或超过 64 MiB）');continue;
          }
          if(queue.files.some(x=>x.name.normalize('NFC').toLowerCase()===file.name.normalize('NFC').toLowerCase())){
            skipped.push(file.name+'（本机已有同名文件）');continue;
          }
          const {sourceId,revision}=pin();
          const result=await request('append/add',null,file,'POST',{'X-Source-Id':sourceId,'X-Source-Revision':String(revision)});
          render(result.append);
        }
        if(skipped.length)status('未添加 '+skipped.slice(0,3).join('、')+(skipped.length>3?' 等 '+skipped.length+' 项':''),true);
      }catch(error){
        await reload();
        throw error;
      }
    })(event);
  };
  async function reload(){
    try{render((await remote('status')).append);return true;}
    catch{reset();return false;}
  }
  function preview(result){
    if(result.appendDrafts){
      const options=result.appendDrafts.map(item=>new Option([item.expNum,item.title,item.status].filter(Boolean).join(' · '),item.expId));
      if(!options.length){status('没有找到可编辑的草稿，也可以按页码查找。',true);return;}
      drafts.replaceChildren(new Option('请选择草稿',''),...options);
      drafts.hidden=false;number.hidden=true;
      $('appendHint').hidden=false;
      $('appendBrowse').textContent='按页码查找';
      $('appendHint').textContent='列表里没找到时可按页码查找。';
      drafts.focus();return;
    }
    render(result.append);
    const target=result.appendPreview;
    if(!target){
      if(summary()?.status==='verified')dialog.scrollTop=0;
      return;
    }
    $('appendHint').hidden=true;
    $('appendPreview').hidden=false;
    $('appendPage').textContent=label(target);
    $('appendTitle').textContent=[target.title||'未命名草稿',target.account].join(' · ');
    $('appendExisting').open=false;
    $('appendExistingCount').textContent='保留已有附件 · '+target.existing.length+' 个';
    $('appendOldFiles').replaceChildren(...target.existing.map(name=>text('li',name)));
    if(target.conflicts.length){
      for(const [i,file] of queue.files.entries()){
        if(target.conflicts.includes(file.name)){
          const row=$('appendQueue').children[i];row.dataset.conflict='true';
          row.firstElementChild.prepend(text('b','同名 · '));
        }
      }
      $('checkAppend').hidden=true;
      status('鹰谷已有同名附件，请移除或改名后重新选择。未发送任何文件。',true);
      $('appendPending').scrollIntoView({block:'nearest'});
      return;
    }
    if(!target.token)return;
    plan={...pin(),fileIds:ids(),token:target.token,expId:target.expId,attempt:target.attempt};
    $('confirmAppend').textContent='仅向 '+(target.page||'鹰谷 ID '+target.expId)+' 添加 '+queue.files.length+' 个附件';
    $('checkAppend').hidden=true;
    $('confirmAppend').hidden=false;
    confirmAfter=performance.now()+450;
    arm=setTimeout(()=>{$('confirmAppend').disabled=false;},450);
    $('appendPreview').scrollIntoView({block:'nearest'});
  }
  async function check(browse=false) {
    reset();
    const {expId}=context();
    const target=expId?{type:'bound',value:expId}:browse||!drafts.hidden?
      {type:'draft',value:browse?'':drafts.value}:{type:'number',value:number.value.trim()};
    if(!summary()?.blocked&&!target.value&&!browse){
      (drafts.hidden?number:drafts).focus();
      throw Error('请选择草稿或填写实验页码。');
    }
    status('正在只读核对鹰谷草稿…');
    try{
      const data=summary()?.blocked?{attempt:summary().attempt}:{fileIds:ids(),target};
      await handle(await remote('preview',{...data,...connectionInput()}));
    }catch(error){
      if(error.status===401)loginExpired();
      throw error;
    }
  }
  $('checkAppend').onclick=run(()=>check());
  $('appendBrowse').onclick=run(async()=>{
    if(drafts.hidden)return check(true);
    reset();drafts.hidden=true;number.hidden=false;number.focus();
    $('appendHint').hidden=false;
    $('appendBrowse').textContent='我的草稿';
    $('appendHint').textContent='请输入目标草稿页码。';
  });
  drafts.onchange=run(()=>drafts.value?check():reset());
  number.oninput=reset;
  number.onkeydown=event=>{
    if(event.key==='Enter'&&!event.isComposing&&!event.repeat){event.preventDefault();$('checkAppend').click();}
  };
  function accountChanged(){
    if(!dialog.open)return;
    reset();drafts.hidden=true;number.hidden=!!context().expId;
    $('appendBrowse').textContent='我的草稿';
  }
  for(const name of ['account','password','cookieHeader'])$(name).addEventListener('input',accountChanged);
  for(const name of ['clearCred','saveCred','testAuth'])$(name).addEventListener('click',accountChanged,true);
  $('confirmAppend').onclick=run(async event=>{
    if(!dialog.open||!event.isTrusted||event.detail>1||performance.now()<confirmAfter||!plan)return;
    const {attempt,...confirmed}=plan;
    reset();
    if(pin().revision!==confirmed.revision||!isEqualIds(confirmed.fileIds,ids()))throw Error('请重新核对目标页和附件。');
    status('正在添加附件并逐个回读，请保留当前页…');
    try{
      const result=await remote('confirm',{...confirmed,confirmed:true});
      render(result.append);
      dialog.scrollTop=0;
    }catch(error){
      const loaded=await reload();
      if(!loaded&&attempt&&error.unavailable)watch(attempt);
      if(error.status===401)loginExpired();
      if(!error.status&&attempt&&summary()?.attempt===attempt&&(summary()?.blocked||summary()?.status==='verified'))return;
      throw error;
    }
  });
  $('ackAppend').onclick=run(async()=>{
    const receipt=summary();
    if(!await ask('请先在鹰谷核对「'+label(receipt)+'」。结束核对会清除已尝试项的本机暂存，未发送的文件会保留。','完成核对'))return;
    render((await remote('acknowledge',{attempt:receipt.attempt,expId:receipt.expId,confirmed:true})).append);
  });
  function close(){
    if(blocked())return;
    dialog.close();
    $('saveSheet').prepend($('accountPanel'));
    reset();
    // Closing must not carry a preview ticket over to the next visit.
    void run(()=>remote('cancel'))();
  }
  dialog.oncancel=event=>{event.preventDefault();close();};
  $('closeAppend').onclick=close;
  return {status,preview,staged:()=>queue.files.length,restore(nextSource,state){
    if(source!==nextSource||state){
      source=nextSource;queue=state??{files:[]};caption();
    }
  }};
}

function isEqualIds(a,b){return a.length===b.length&&a.every((id,i)=>id===b[i]);}
