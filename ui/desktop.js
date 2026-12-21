// The standalone host uses the same import, review and save handlers as the
// plugin. Only local import / AI actions can be resumed after setup. An ELN
// write always needs a new, trusted click on the review itself.
export function bindDesktop({$,network,request,run,message,ask,keyStatus,library,
  openDialog,sourceMode,pictures,scene,available}) {
  const dialog=$('settings'), form=$('networkSettings'), primary=$('useCustomApi');
  const advanced=document.createElement('details');
  advanced.id='modelOptions';
  const header=document.createElement('summary');
  header.textContent='模型设置';
  advanced.append(header);
  $('modelField').before(advanced);
  advanced.append($('modelField'),document.querySelector('label[for="aiVisionModel"]'),$('aiVisionModel'),$('effortField'));
  form.querySelector('summary').firstChild.textContent='AI 服务 ';
  $('serviceIntro').textContent='已填入学校的服务地址。也可以换用自己的兼容服务。';
  $('rulesPanel').querySelector('summary').textContent='整理规则与工具';
  $('apiChat').textContent='让 AI 改稿';
  // Use the original import sheet as the only landing page. The library
  // keeps ownership of all folder actions and of the resumable review queue.
  $('firstUse').hidden=$('startImport').hidden=$('setupGuide').hidden=true;
  $('openInbox').hidden=$('continueRecent').hidden=true;
  $('continueRecent').before($('homeHistory'));
  $('homeHistory').className='plain';
  $('folderTab').hidden=$('checkNow').hidden=$('serviceButton').hidden=false;
  $('folderPlace').append($('homePath'),$('changeInbox'));
  $('folderActions').append($('homeChecked'),$('homeInbox'),$('checkNow'));
  $('homeInbox').textContent='打开文件夹';
  $('homeInbox').className='quiet';
  $('checkNow').className='primary';
  $('fileTab').lastChild.textContent='文档或照片';
  $('imageTab').hidden=true;
  $('extrasPanel').append($('usePhotoExample'));
  $('askAgain').textContent='再核对文字';
  $('askAgain').previousElementSibling.textContent='只发送核对稿和相关问答。';
  $('photoReady').querySelector('h2').textContent='检查方向和顺序';
  $('photoReady').querySelector('p').textContent='先转正照片。多张照片会按排列顺序合成一份核对稿。';
  $('photoReady').querySelector('.read-options').hidden=true;
  $('photoZoom').after($('photoRetry'));
  $('photoRetry').title='重新向所选服务发送整组图片';
  $('apiReorganize').textContent='AI 整理全文';
  $('openChat').lastChild.textContent=' 对话修改';
  $('chatHeading').textContent='对话修改';
  $('openEditor').before($('apiReorganize'));
  $('addReviewNotes').textContent='整理要求';
  $('apiReorganize').before($('addReviewNotes'));
  $('reviewNotesPanel').querySelector('summary').firstChild.textContent='补充说明和参考模板';
  const template=document.createElement('div');
  template.id='referenceTemplate';
  $('extrasPanel').append(template);
  template.append(document.querySelector('label[for="templateFile"]'),$('templateFile'),$('templateStatus').parentElement);
  // Move the same template control with the user. The file and parsed
  // template stay attached to the original server session.
  function step(n){
    if(n===1)$('extrasPanel').insertBefore(template,$('usePhotoExample'));
    if(n===2)$('reviewNotesPanel').append(template);
  }
  $('openSettings').lastChild.textContent='设置';
  $('openSettings').setAttribute('aria-label','设置');
  $('settingsTitle').textContent='设置';
  $('targetControls').querySelector('h2').textContent='保存位置';
  const loginOptions=$('cookieHeader').closest('details');
  loginOptions.querySelector('summary').textContent='其他登录方式与连接测试';
  loginOptions.append($('testAuth'));
  $('step3').querySelector('[data-go="2"]').textContent='返回预览';
  document.querySelector('.append-tip').textContent='只想加文件时，请返回预览，选择「给已有草稿补附件」。';
  const back=document.querySelector('.sticky-actions [data-go="1"]');
  back.textContent='返回导入';
  let pending,canSave=false;
  const keep=$('keepService');
  function refresh(status) {
    if(status) {
      canSave=Boolean(status.available&&!status.temporary);
      $('deviceChoice').hidden=!canSave;
      $('resetBrokenProfile').hidden=true;
    }
    const active=network.active();
    $('serviceButton').textContent=active?'AI · '+network.description():'设置 AI';
    $('serviceButton').title=active?'整理时向此服务发送正文或照片。点击可更改。':'首次整理时填写 API，预览不需要。';
    primary.textContent=canSave&&keep.checked?(pending?'保存并继续':'保存设置'):(pending?'本次使用并继续':'本次使用');
    $('skipProvider').hidden=!pending?.local;
    $('skipProvider').textContent=pending?.local&&pictures.unfiled?'返回核对原图':'仅本机预览';
    if(!$('aiBase').value.includes('console.cfff.fudan.edu.cn/') && form.open)advanced.open=true;
  }
  function settings(next,localAction,scope) {
    pending=next?{next,local:localAction,scene:scene()}:undefined;
    dialog.toggleAttribute('data-setup',Boolean(next));
    $('settingsTitle').textContent=next?'设置 AI 服务':'设置';
    $('serviceIntro').textContent=scope||($('aiBase').value==='https://console.cfff.fudan.edu.cn/token/v1'
      ?'使用学校服务时只需填写 API Key。也可以更换地址。':'填写所选服务的基础地址和 API Key。');
    form.open=true;
    refresh();
    openDialog('settings',!$('aiBase').value?'aiBase':!$('enterKey').hidden?'aiKey':'useCustomApi');
    dialog.scrollTop=0;
  }
  function withProvider(next,scope) {
    if(network.active())return next();
    settings(()=>next(true),undefined,scope);
  }
  function finish(next) {
    const start=pending?.scene;
    pending=undefined;
    dialog.close();
    // run() releases its single-operation guard before resuming this action.
    if(next)setTimeout(()=>{if(!dialog.open&&start===scene())void next();},0);
  }
  dialog.addEventListener('close',()=>{
    pending=undefined;dialog.removeAttribute('data-setup');$('settingsTitle').textContent='设置';
    $('serviceIntro').textContent='识图、整理和对话修改时使用此服务。也可以更换地址。';
    refresh();
  });
  keep.onchange=()=>refresh();
  $('serviceButton').onclick=()=>settings();
  $('skipProvider').onclick=()=>finish(pending?.local);
  $('resetBrokenProfile').onclick=run(async()=>{
    if(!await ask('清除这台设备上无法读取的 AI 设置？记录库和鹰谷账号不受影响。','清除设置',true))return;
    keyStatus(await request('ai-key/clear'));
    network.feedback('请重新填写 API Key。');
    $('aiKey').focus();
  });
  primary.onclick=run(async()=>{
    const generation=network.revision();
    const intent=pending;
    const current=()=>dialog.open&&pending===intent&&generation===network.revision();
    try {
      const probe=network.config('models');
      if(probe.provider==='external'&&!probe.model) {
        advanced.open=true;
        network.feedback('正在读取可用模型…');
        const {models}=await request('models',{ai:probe});
        if(!current())return;
        const list=Array.isArray(models)?models:[];
        network.modelsList(list);
        const candidates=[...$('apiModels').options].map(o=>o.value)
          .filter(id=>!/(embedding|moderation|rerank|whisper|tts|audio|speech|transcri|image-gen|dall-e|sora)/i.test(id));
        if(!candidates.length)throw Error('没有读到文字模型，请填写模型 ID。');
        $('aiModel').value=candidates.find(m=>/vision|omni|gpt-4o|gpt-4\.1|gemini|(?:^|-)vl(?:-|$)/i.test(m))||candidates[0];
      }
      const config=network.config('enable');
      if(canSave&&keep.checked) {
        const saved=await request('ai-key/save',{...config,visionModel:$('aiVisionModel').value.trim()});
        const resume=current();
        keyStatus(saved);
        if(!resume)return;
      }
      network.activate();
      finish(intent?.next);
      if(!intent)message('已启用 '+network.description()+'。');
    }catch(error){
      if(!dialog.open)return;
      if(/模型/.test(error.message))advanced.open=true;
      network.feedback(error.message,true);
    }
  });
  for(const id of ['aiKey','aiModel','aiVisionModel'])$(id).addEventListener('keydown',event=>{
    if(event.key==='Enter'&&!event.isComposing&&!event.repeat){event.preventDefault();primary.click();}
  });
  // Only retry the exact operation the user requested, in the same form.
  // A cancel closes the setup without running anything, even after reload.
  for(const id of ['preview','photoAi','askAgain','photoRetry','retryAi','restartAi','continueAi','sendChat','prepareWaiting']){
    const button=$(id);
    button.addEventListener('click',event=>{
      if(network.active()||button.disabled)return;
      if(id==='preview' && ($('textPane').hidden ? $('dropArea').dataset.picked!=='true':!$('rawNotes').value.trim()))return;
      if(id==='sendChat'&&!$('chatInput').value.trim())return;
      event.preventDefault();event.stopImmediatePropagation();
      settings(()=>{if(!button.disabled&&!button.hidden)button.click();},
        id==='preview'?()=>$('localPreview').click():id==='photoAi'&&pictures.unfiled?()=>$('photoZoom').focus():undefined);
    },true);
  }
  $('folderTab').onclick=()=>{if(available())sourceMode('folder');};
  $('checkNow').onclick=event=>{
    if(available())void library.collect(event,withProvider);
  };
  // Pasting at page level switches the local input mode. It cannot trigger
  // any network request or replace content already being typed.
  document.addEventListener('paste',event=>{
    if(event.defaultPrevented||!available()||document.querySelector('dialog[open]')||
       event.target.closest?.('textarea,input,[contenteditable]')||$('rawNotes').value||
       event.clipboardData?.files?.length||pictures.unfiled)return;
    const text=event.clipboardData?.getData('text/plain');
    if(!text?.trim())return;
    event.preventDefault();
    sourceMode(true);
    $('rawNotes').value=text;
    $('rawNotes').dispatchEvent(new Event('input',{bubbles:true}));
  });
  function source(mode) {
    const folder=mode==='folder';
    $('folderPane').hidden=!folder;
    $('folderTab').setAttribute('aria-pressed',String(folder));
    $('step1').dataset.inbox=String(folder);
    $('fileTab').setAttribute('aria-pressed',String(!mode||mode==='image'));
    // While choosing photos the right column holds the import controls.
    // Once it holds the transcript, move the same controls below the pair.
    if(mode==='image'&&!pictures.pending){
      $('photoReady').append($('extrasPanel'),$('serviceButton'),$('imageActions'));
      return;
    }
    if($('photoReady').contains($('imageActions'))){
      $('normalActions').before($('extrasPanel'),$('imageActions'));
    }
    if(folder){
      $('filePane').hidden=true;
      $('folderActions').prepend($('serviceButton'));
      $('importIntro').textContent='一次整理多份材料，完成后逐份审阅。';
    }else $('normalActions').prepend($('serviceButton'));
  }
  refresh();
  return {step,source,refresh,settings,unreadable(){
    $('resetBrokenProfile').hidden=false;
    network.feedback('无法读取已保存的 AI 设置。可清除后重新填写。',true);
  }};
}
