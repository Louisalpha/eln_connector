// Only pixels from the visible, oriented canvas leave the browser. Do not
// send the original file, path, thumbnail, GPS/EXIF or clipboard HTML.
const pictureTypes=/\.(?:png|jpe?g|webp)$/i;
export const isPicture=file=>pictureTypes.test(file.name) || /^image\/(?:png|jpeg|webp)$/i.test(file.type);
export async function pixels(file,turns=0) {
  if (!isPicture(file) || file.size>20*1024*1024) throw new Error('请使用不超过 20 MB 的 PNG、JPG 或 WebP 图片。');
  let bitmap;
  try {
    bitmap=await createImageBitmap(file,{imageOrientation:'from-image'});
    if (!bitmap.width || !bitmap.height || bitmap.width*bitmap.height>64000000) throw Error();
    const ratio=Math.min(1,2560/Math.max(bitmap.width,bitmap.height));
    const w=Math.max(1,Math.round(bitmap.width*ratio)),h=Math.max(1,Math.round(bitmap.height*ratio));
    const canvas=document.createElement('canvas');
    canvas.width=turns%2?h:w;
    canvas.height=turns%2?w:h;
    const ctx=canvas.getContext('2d',{alpha:false});
    ctx.fillStyle='#fff';
    ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.translate(canvas.width/2,canvas.height/2);
    ctx.rotate(turns*Math.PI/2);
    ctx.drawImage(bitmap,-w/2,-h/2,w,h);
    if (file.type==='image/png' || /\.png$/i.test(file.name)) {
      const png=canvas.toDataURL('image/png');
      if (png.length<=3*1024*1024) return png;
    }
    const jpg=canvas.toDataURL('image/jpeg',0.95);
    if (jpg.length<=6*1024*1024) return jpg;
    return canvas.toDataURL('image/jpeg',0.86);
  } catch {throw new Error('图片无法解码或像素过大。请换用 PNG、JPG、WebP 或截图。');}
  finally {bitmap?.close();}
}

export function createPicturePanel({$,request,run,message,requireKey,sourceMode,acceptSource,step,canSelect,restorePreview,
  online,service,libraryEnabled,onChange,embedded=false,standalone=false,inspect,ask=text=>confirm(text)}) {
  let entries=[],index=0,review,active=false,loading=false,answers=[],cachedId,ticket;
  const ref=()=>({id:review.id,version:review.version});
  const notes=()=>$('supplementalNotes').value.trim();
  const pages=()=>entries.map(e=>e.url);
  const unanswered=item=>item.kind==='answer'&&!item.input.value.trim();
  function questionStatus() {
    const pending=answers.filter(unanswered).length;
    const jump=$('photoJump');
    jump.hidden=!embedded||!pending;
    if (!jump.hidden) jump.textContent=pending+' 处待确认';
    if (!answers.length) return;
    const title=pending?'还有 '+pending+' 处需要确认':'已处理 '+answers.length+' 处，尚未应用';
    if ($('photoCount').textContent!==title) $('photoCount').textContent=title;
    if (embedded) {
      // A single question already has one jump target. For long lists, the
      // footer also lets readers find an earlier item they missed.
      const needsAnswer=pending>0 && answers.length===1;
      $('photoApply').disabled=$('photoAi').disabled=needsAnswer;
      $('photoApply').textContent=pending && !needsAnswer?'继续核对':'应用回答并预览';
    }
  }
  function showPage(page) {
    if (entries[page-1] && index!==page-1) {
      index=page-1;
      drawImages();
    }
  }
  function jumpToQuestion(after) {
    const current=answers.indexOf(after);
    const next=answers.find((item,i)=>i>current && unanswered(item)) || answers.find(unanswered);
    if (!next) return false;
    if (next.page) showPage(next.page);
    next.input.focus({preventScroll:true});
    next.input.scrollIntoView({block:'center',inline:'nearest'});
    return true;
  }
  $('photoJump').onclick=()=>jumpToQuestion();
  if (embedded) $('photoCount').className='sr';
  function updateActions() {
    const currentService=service?.()||'WorkBuddy';
    const custom=currentService!=='WorkBuddy'&&currentService!=='未设置 AI';
    const questions=review?.questions.length;
    const needsCheck=review && !questions && ((!embedded&&!$('photoVerified').checked) || !$('photoText').value.trim());
    $('photoApply').disabled=$('photoAi').disabled=Boolean(needsCheck);
    $('photoApply').hidden=!review;
    $('photoApply').textContent=standalone?'仅本机预览':embedded?'确认并预览':questions?'仅应用回答':'直接预览';
    questionStatus();
    $('photoAi').textContent=!review?(custom?'用自选 API 识图':'设置自选 API'):questions?'用自选 API 复核':'用自选 API 整理';
    if(standalone)$('photoAi').textContent=!review?'用 AI 识图':questions?'用 AI 复核回答':'用 AI 整理并预览';
    const persistent=Boolean(libraryEnabled?.());
    $('photoManual').hidden=$('photoOffline').hidden=Boolean(review)||!persistent||!$('photoProgress').hidden;
    $('photoRetry').hidden=!review||!persistent||!$('photoProgress').hidden;
    $('photoDiscard').textContent=review?(persistent?'退出核对稿':'放弃核对稿'):'清空图片';
    $('modelLabel').textContent='文字模型';
    $('imagePrivacy').textContent=!review
      ?(custom?'图片和说明将发给 '+currentService+'。图片副本会移除文件名和元数据，保留水印。'+(persistent?'识别失败时可使用本机 OCR。':''):'投递由 WorkBuddy 识图。也可以在“更多”里启用自选 API。')
      :!custom?'请对照原图核对文字和单位。应用回答和预览都在本机完成。'
      :questions?'复核只向 '+currentService+' 发送文字、说明和最近的问答。应用回答在本机完成。'
      :'追问和整理只向 '+currentService+' 发送文字。预览在本机完成，保存前仍可修改。';
    if(standalone&&!review)$('imagePrivacy').textContent=custom
      ?'识图时会把图片和说明发给所选服务。图片副本去除文件名和元数据，保留可见水印。'
      :'点“用 AI 识图”可设置服务，也可直接用本机识图或手动录入。';
    $('photoRotate').hidden=$('photoRemove').hidden=Boolean(review);
    $('photoOrder').hidden=Boolean(review) || entries.length<2;
    $('photoAddLabel').hidden=Boolean(review) || entries.length>=6;
    $('fileTab').disabled=$('textTab').disabled=Boolean(review);
    $('photoDone').hidden=!review || Boolean(questions);
    $('photoQueries').hidden=!questions;
    if(embedded)$('photoVerified').closest('label').hidden=true;
    $('photoReady').hidden=Boolean(review);
    $('photoReview').hidden=!review;
    $('step1').dataset.photos=String(active && entries.length>0);
    $('importHeading').textContent=active?(review?'核对图片记录':'从图片导入'):'整理实验记录';
    $('importIntro').textContent=active?(review?'对照原图直接修正文字。没有记录的内容可以保留原样。':'AI 直接读手写记录。看不清或有歧义的地方，先问清楚再整理。'):'导入原稿，AI 整理后先预览，再保存到鹰谷草稿。';
    $('photoIndex').textContent=(embedded?'照片 ':'原图 ')+(index+1)+' / '+entries.length;
    $('photoEarlier').disabled=index===0;
    $('photoLater').disabled=index===entries.length-1;
    $('normalActions').hidden=active;
    $('sampleArea').hidden=!active || entries.length>0;
    $('imagePane').hidden=$('imageActions').hidden=!active || !entries.length;
    if (active) $('filePane').hidden=entries.length>0;
  }
  function zoom(value) {
    $('photoView').dataset.zoom=String(value);
    $('photoZoom').setAttribute('aria-pressed',String(value));
    $('photoZoom').textContent=value?'适应窗口':'放大';
    $('photoView').scrollTop=$('photoView').scrollLeft=0;
  }
  function drawImages() {
    $('photoThumbs').replaceChildren();
    zoom(false);
    if (!entries.length) $('photoImg').removeAttribute('src');
    else {
      $('photoImg').src=entries[index].url;
      for (const [i,item] of entries.entries()) {
        const button=document.createElement('button'),image=document.createElement('img');
        image.src=item.url;image.alt='第 '+(i+1)+' 张';
        button.setAttribute('aria-pressed',String(index===i));
        button.append(image);
        button.onclick=()=>{index=i;drawImages();};
        $('photoThumbs').append(button);
      }
    }
    updateActions();
  }
  async function select(files,append=false,queueTicket,stillWanted) {
    if (!files.length || review || loading || (!queueTicket && !canSelect())) return;
    if ((append?entries.length:0)+files.length>6) return message('每份记录最多选择 6 张图片。',true);
    loading=true;
    message('正在准备图片预览，尚未发送…');
    try {
      const next=append?[...entries]:[];
      for (const file of files) next.push({file,turns:0,url:await pixels(file)});
      if(stillWanted&&!stillWanted()){message('');return;}
      if (next.reduce((sum,item)=>sum+item.url.length,0)>23*1024*1024) throw new Error('图片总量偏大，请分批选择。');
      index=append?entries.length:0;
      if(!append) ticket=queueTicket;
      entries=next;
      sourceMode('image');
      drawImages();
      message('');
      return true;
    } catch (error) {if(queueTicket) throw error; message(error.message,true);}
    finally {loading=false;$('photoAdd').value='';$('docx').value='';}
  }
  $('photoAdd').onchange=()=>select([...$('photoAdd').files],true);
  const canUseExample=()=>canSelect()&&!review&&!entries.length&&
    (standalone?!$('filePane').hidden&&$('dropArea').dataset.picked!=='true':active);
  $('usePhotoExample').onclick=async()=>{
    if (loading || !canUseExample()) return;
    try {
      const result=await request('images/example',null,null,'GET');
      if (!loading && canUseExample()) {
        const bytes=Uint8Array.from(atob(result.page.split(',')[1]),c=>c.charCodeAt(0));
        await select([new File([bytes],'synthetic-handwriting.png',{type:'image/png'})],false,undefined,canUseExample);
      }
    } catch {message('未能打开虚构样图，请重新选择图片。',true);}
  };
  $('photoZoom').onclick=event=>{
    if(embedded&&review&&inspect?.(index+1,$('photoImg'),event))return;
    zoom($('photoView').dataset.zoom!=='true');
  };
  $('photoImg').onclick=$('photoZoom').onclick;
  $('photoRotate').onclick=run(async()=>{
    if (review || loading) return;
    const item=entries[index],turns=(item.turns+1)%4;
    item.url=await pixels(item.file,turns);item.turns=turns;
    drawImages();
  });
  $('photoRemove').onclick=()=>{
    if (review || !canSelect() || loading) return;
    entries.splice(index,1);
    index=Math.max(0,Math.min(index,entries.length-1));
    if(standalone&&!entries.length)sourceMode(false);
    drawImages();
  };
  function reorder(delta) {
    if (review || !canSelect() || loading) return;
    const to=index+delta;
    if (to<0 || to>=entries.length) return;
    [entries[to],entries[index]]=[entries[index],entries[to]];
    index=to;drawImages();
  }
  $('photoEarlier').onclick=()=>reorder(-1);
  $('photoLater').onclick=()=>reorder(1);
  document.addEventListener('paste',e=>{
    if (review || !canSelect() || document.querySelector('dialog[open]')) return;
    const files=Array.from(e.clipboardData?.files||[]).filter(isPicture);
    if (!files.length) return;
    e.preventDefault();
    select(files,active);
  });
  for (const type of ['dragover','drop']) $('imagePane').addEventListener(type,e=>{
    e.preventDefault();
    if (type==='drop' && !review) select([...e.dataTransfer.files],true);
  });
  function timeline(target,record) {
    target.replaceChildren();
    for (const q of record.history) {
      const p=document.createElement('p'),strong=document.createElement('strong');
      strong.textContent='「'+(q.row||q.quote)+'」 '+q.question;
      const detail=document.createElement('span');
      detail.textContent=q.kind==='answer'?'回答：'+q.answer:q.kind==='corrected'?'已在核对稿中修改':'保留原文，不再问';
      p.append(strong,detail);
      target.append(p);
    }
  }
  function showReadings() {
    const area=$('photoNumbers'),field=$('photoText');
    area.replaceChildren();
    const tokens=field.value.matchAll(/[+±−-]?(?:\d+(?:[.．]\d+)?|\.\d+)(?:[eE][+-]?\d+)?(?:[ \t]*(?:[μµa-zA-Z°℃%‰]+(?:\/[a-zA-Zμµ]+)?|毫米|厘米|毫克|毫升|分钟|小时|秒|克|米))?/g);
    const chips=[];
    for (const match of tokens) {
      if (chips.length===18) break;
      const button=document.createElement('button');
      button.textContent=match[0];
      button.title='在核对稿中定位';
      button.onclick=()=>{field.focus();field.setSelectionRange(match.index,match.index+match[0].length);};
      chips.push(button);
    }
    area.hidden=!chips.length;
    if (chips.length) {
      const hint=document.createElement('small');hint.textContent='定位数字';
      area.append(hint,...chips);
    }
  }
  function addQuestion(q) {
    const box=document.createElement('div'),origin=document.createElement('button'),label=document.createElement('label');
    const response=document.createElement('input'),controls=document.createElement('div');
    box.className='photo-question';
    origin.className='photo-quote';
    const askedBy=review.reviewMethod||review.method;
    const source=q.check?'文字检查':askedBy==='workbuddy'?'WorkBuddy':standalone?'AI':'自选 API';
    origin.textContent=(embedded?'':source+' · ')+'「'+(q.row||q.quote)+'」';
    origin.title=source+' · 定位核对稿中的原句';
    const focus=embedded&&q.focus;
    if(focus){
      origin.textContent+=' · 查看第 '+focus.page+' 页疑点';
      origin.title=source+' · 跳到标记附近并定位转录原句';
    } else if (embedded) origin.textContent+=' · 定位原句';
    origin.onclick=()=>{
      const text=$('photoText');
      const start=q.row?('\n'+text.value+'\n').indexOf('\n'+q.row+'\n'):text.value.indexOf(q.quote);
      const pos=start<0?-1:start+(q.row?(q.offset??q.row.indexOf(q.quote)):0);
      if (pos>=0) text.setSelectionRange(pos,pos+q.quote.length);
      if(focus&&entries[focus.page-1]){
        showPage(focus.page);
        // A modal restores the previously focused element when it closes.
        // Keep that return point beside the answer, even in a narrow pane.
        if (!response.disabled) response.focus({preventScroll:true});
        if (inspect?.(focus.page,$('photoImg'),null,focus)) return;
      }
      text.focus();
    };
    label.textContent=q.question;
    response.placeholder='填入答案，或选下方处理方式';
    response.maxLength=500;response.autocomplete='off';
    response.setAttribute('aria-label',q.question);
    response.oninput=questionStatus;
    if (embedded) response.onkeydown=event=>{
      if (event.key==='Enter' && !event.isComposing && response.value.trim()) {
        event.preventDefault();
        jumpToQuestion(item);
      }
    };
    label.append(response);
    controls.className='inline';
    const item={id:q.id,kind:'answer',input:response,page:focus?.page};
    answers.push(item);
    const choices=[];
    function choose(kind) {
      item.kind=kind;
      response.disabled=kind!=='answer';
      for (const [name,button] of choices) button.setAttribute('aria-pressed',String(name===kind));
      if (kind==='answer') response.focus();
    }
    for (const [id,name] of [['unknown','保留原文，不再问'],['corrected','已在原文修正']]) {
      const button=document.createElement('button');
      button.textContent=name;
      button.className='quiet';
      button.setAttribute('aria-pressed','false');
      button.onclick=()=>{choose(item.kind===id?'answer':id);questionStatus();onChange?.();};
      choices.push([id,button]);
      controls.append(button);
    }
    const previous=review.draft?.answers?.find(a=>a.id===q.id);
    if(previous) {
      response.value=previous.answer??'';
      if(previous.kind!=='answer') choose(previous.kind);
    }
    box.append(origin,label,controls);
    $('photoQuestions').append(box);
  }
  function drawReview(record) {
    review=record;
    entries=entries.map(({url})=>({url}));
    $('photoText').value=record.draft?.text??record.text;
    showReadings();
    $('photoVerified').checked=false;
    if(standalone)$('photoReview').querySelector('label[for="photoText"]').textContent=
      entries.length>1?'核对稿 · 共 '+entries.length+' 张':'核对稿';
    const method=({workbuddy:'WorkBuddy',windows:'本机 OCR',manual:'手动录入'})[record.method]||(standalone?'AI 识图':'自选 API');
    const scope=method+(record.resultsOnly?' · 只读结果':'');
    $('photoBadge').title=scope+' · 第 '+record.version+' 轮';
    $('photoBadge').textContent=embedded&&record.version===1?scope:$('photoBadge').title;
    $('photoBadge').hidden=Boolean(embedded && record.version===1 && !record.resultsOnly && record.notice?.startsWith(method));
    $('photoSummary').textContent=record.understanding;
    $('photoUnderstanding').hidden=!record.understanding;
    $('photoWarning').textContent=record.notice||(!record.text?'没有读出文字。请对照图片补录，或换用更清楚的照片。':'');
    $('photoWarning').hidden=!$('photoWarning').textContent;
    $('photoPast').hidden=!record.history.length;
    timeline($('photoTimeline'),record);
    $('photoQuestions').replaceChildren();
    answers=[];
    for (const q of record.questions) addQuestion(q);
    sourceMode('image');
    drawImages();
    step(1);
  }
  $('photoText').oninput=()=>{
    $('photoVerified').checked=false;$('photoUnderstanding').hidden=true;
    showReadings();updateActions();
  };
  $('photoVerified').onchange=updateActions;
  function reset() {
    review=undefined;entries=[];index=0;answers=[];ticket=undefined;
    $('photoResultsOnly').checked=false;
    $('photoQuestions').replaceChildren();
    $('photoTimeline').replaceChildren();
    $('photoNumbers').replaceChildren();
    $('photoText').value=$('photoSummary').textContent=$('photoWarning').textContent='';
    $('photoVerified').checked=false;
    $('photoPast').open=false;
    drawImages();
  }
  $('photoDiscard').onclick=run(async()=>{
    if (review) {
      if (!await ask(libraryEnabled?.()?'退出这份核对稿？已存版本仍可从记录库打开。':'放弃本次核对稿及问答？已保存的鹰谷草稿不受影响。')) return;
      const state=await request('images/discard',ref());
      reset();restorePreview(state);
    } else reset();
    $('supplementalNotes').value='';
    sourceMode(standalone?false:'image');
  });
  $('photoStop').onclick=async()=>{
    $('photoStop').disabled=true;
    try {await request('organize/cancel');}
    catch {message('未能停止，请稍后重试。',true);}
    finally {$('photoStop').disabled=false;}
  };
  async function perform(useAi,again=false,mode='vision',reread=false) {
    if (!entries.length || loading) throw new Error('请先选好图片。');
    if (!review && !useAi && mode==='vision') return;
    const recognition=!review || reread;
    if (embedded && !recognition && jumpToQuestion()) return;
    const config=recognition && useAi?online():{};
    const ai=useAi?(recognition?config.ai:requireKey()):undefined;
    if (review && !review.questions.length && !again) {
      if (!embedded && !$('photoVerified').checked) throw new Error('请先核对原图和文字。');
      const result=await request('images/confirm',{...ref(),text:$('photoText').value,confirmed:true,
        ...(libraryEnabled?.()?{notes:notes()}:{})});
      reset();sourceMode(false);
      await acceptSource(result,!useAi);
      return;
    }
    const waiting=recognition?(useAi?'AI 正在辨认手写记录…':mode==='offline'?'本机正在识图…':'正在准备核对稿…'):(useAi?'正在复核文字…':'正在应用回答…');
    const started=Date.now();
    const tick=()=>{
      const seconds=Math.floor((Date.now()-started)/1000);
      $('photoProgress').textContent=waiting+' '+seconds+' 秒'+(!review && seconds>=30?'，整页手写可能需要几分钟':'');
    };
    tick();
    const timer=setInterval(tick,1000);
    $('photoProgress').hidden=$('photoStop').hidden=false;
    $('photoAi').hidden=$('photoApply').hidden=$('photoDiscard').hidden=true;
    $('photoRetry').hidden=$('photoOffline').hidden=$('photoManual').hidden=true;
    $('imagePane').inert=true;
    try {
      const input={notes:notes(),ai};
      let result;
      if (recognition) result=await request(reread?'images/reread':'images/read',{...input,...config,
        ...(reread?ref():{pages:pages(),ticket}),mode,shareImages:useAi,
        resultsOnly:reread?(review.requestedResultsOnly??review.resultsOnly):$('photoResultsOnly').checked});
      else {
        const responses=answers.map(({id,kind,input})=>({id,kind,...(kind==='answer'?{answer:input.value.trim()}:{})}));
        if (responses.some(r=>r.kind==='answer' && !r.answer)) throw new Error('请逐项回答、直接修正，或选“保留原文，不再问”。');
        result=await request('images/check',{...input,...ref(),text:$('photoText').value,responses,shareText:useAi});
      }
      drawReview(result.imageReview);
      if(embedded&&!useAi&&!recognition&&!again&&!review.questions.length&&review.text.trim())await perform(false);
    } finally {
      clearInterval(timer);
      $('photoProgress').hidden=$('photoStop').hidden=true;
      $('photoAi').hidden=$('photoDiscard').hidden=false;
      $('photoApply').hidden=!review;
      $('imagePane').inert=false;
      updateActions();
    }
  }
  $('photoAi').onclick=run(()=>perform(true));
  $('photoManual').onclick=run(()=>perform(false,false,'manual'));
  $('photoOffline').onclick=run(()=>perform(false,false,'offline'));
  $('photoRetry').onclick=run(async()=>{
    if(await ask('重新发送当前图片和说明给 AI？将保留之前的核对版本。')) return perform(true,true,'vision',true);
  });
  $('photoApply').onclick=run(()=>perform(false));
  $('askAgain').onclick=run(()=>perform(true,true));
  async function fetchPages(record) {
    return (await request('images/pages',null,null,'GET',{'X-Picture-Id':record.id})).pages;
  }
  async function resume(record) {
    entries=(await fetchPages(record)).map(url=>({url}));
    index=0;
    $('supplementalNotes').value=record.draft?.notes??record.notes??'';
    drawReview(record);
  }
  function evidence(record) {
    const details=$('pictureEvidence');
    details.hidden=!record;
    $('attachLabel').textContent=record?'附上识别用图片（'+record.count+' 张，已去除元数据）':'附上原文件';
    if (record?.id===cachedId) return;
    cachedId=record?.id;
    details.open=false;
    $('pictureCopies').replaceChildren();
    $('pictureCopyText').textContent=record?.text??'';
    $('pictureOriginal').textContent=record?.original??'';
    $('pictureOriginalPanel').open=false;
    $('pictureOriginalPanel').hidden=!record?.original || record.original===record.text;
    $('pictureHistory').replaceChildren();
    details.ontoggle=null;
    if (!record) return;
    $('pictureEvidenceTitle').textContent='查看图片与核对稿 · '+record.count+' 张';
    timeline($('pictureHistory'),record);
    details.ontoggle=async()=>{
      if (!details.open || $('pictureCopies').children.length) return;
      try {
        const urls=await fetchPages(record);
        if (cachedId!==record.id) return;
        $('pictureCopies').replaceChildren();
        for (const [i,url] of urls.entries()) {
          const img=document.createElement('img');
          img.src=url;img.alt='第 '+(i+1)+' 张';
          if(embedded){
            img.tabIndex=0;img.setAttribute('role','button');img.title='查看照片细节';
            img.onclick=event=>{if(!inspect?.(i+1,img,event))img.classList.toggle('magnified');};
            img.onkeydown=event=>{if(['Enter',' '].includes(event.key)){event.preventDefault();img.click();}};
          }
          $('pictureCopies').append(img);
        }
      } catch (error) {message(error.message,true);}
    };
  }
  function snapshot() {
    if(!review) return;
    return {...ref(),text:$('photoText').value,notes:notes(),
      answers:answers.map(({id,kind,input})=>({id,kind,answer:input.value}))};
  }
  return {select,resume,evidence,reset,snapshot,updateActions,get pending(){return Boolean(review);},
    get unfiled(){return !review && !ticket && entries.length>0;},
    activate(value){active=value;updateActions();}};
}

// Resolve exactly one page from the immutable local version. Render on a
// private canvas. This view is never used as the model input or attachment.
export function createPictureInspector({$,request,active}) {
  const dialog=$('pixelDialog'),scroller=$('pixelScroll'),canvas=$('pixelCanvas');
  const mark=$('pixelMark'),notice=$('pixelNotice');
  let pointer,serial=0;
  $('closePixels').onclick=()=>dialog.close();
  dialog.addEventListener('close',()=>{
    ++serial;pointer=undefined;canvas.width=canvas.height=0;mark.hidden=true;
  });
  canvas.onpointerdown=event=>{
    if(event.pointerType!=='mouse'||event.button!==0)return;
    pointer={x:event.clientX+scroller.scrollLeft,y:event.clientY+scroller.scrollTop,id:event.pointerId};
    canvas.setPointerCapture(event.pointerId);
  };
  canvas.onpointermove=event=>{
    if(pointer?.id!==event.pointerId)return;
    scroller.scrollTo(pointer.x-event.clientX,pointer.y-event.clientY);
  };
  canvas.onpointercancel=canvas.onlostpointercapture=canvas.onpointerup=()=>{pointer=undefined;};
  function point(img,event){
    if(!img||event?.target!==img||!event.detail||!img.naturalWidth)return {x:500,y:500};
    const r=img.getBoundingClientRect();
    const ratio=Math.min(r.width/img.naturalWidth,r.height/img.naturalHeight);
    const fraction=(at,start,box,raw)=>Math.max(0,Math.min(1000,500+(at-start-box/2)*1000/(raw*ratio)));
    return {x:fraction(event.clientX,r.x,r.width,img.naturalWidth),y:fraction(event.clientY,r.y,r.height,img.naturalHeight)};
  }
  async function show(item,page,center,highlight) {
    const requestId=++serial;
    let bitmap;
    const current=()=>requestId===serial&&dialog.open&&item.id===active()?.id&&item.v===active()?.v;
    try {
      $('pixelTitle').textContent='第 '+page+' 页 · 原尺寸';
      notice.textContent='正在从本机读取照片…';
      canvas.width=canvas.height=0;
      mark.hidden=true;
      dialog.showModal();
      const {pages:[file]}=await request('library/photos',{id:item.id,v:item.v,page});
      if(!current())return;
      const bytes=typeof Uint8Array.fromBase64==='function'?Uint8Array.fromBase64(file.base64):
        Uint8Array.from(atob(file.base64),ch=>ch.charCodeAt(0));
      bitmap=await createImageBitmap(new Blob([bytes],{type:file.mime}),{imageOrientation:'from-image'});
      if(!current())return;
      const {width,height}=bitmap;
      if(width*height>64000000||!width||!height)throw Error();
      canvas.width=width;canvas.height=height;
      canvas.getContext('2d').drawImage(bitmap,0,0);
      const x=center.x*width/1000,y=center.y*height/1000;
      mark.hidden=!highlight;
      mark.style.left=x+'px';mark.style.top=y+'px';
      scroller.scrollTo(Math.max(0,x-scroller.clientWidth/2),Math.max(0,y-scroller.clientHeight/2));
      notice.textContent=width+' × '+height+' 像素 · '+(highlight?'虚线标出疑点附近。':'')+'可拖动或滚动查看。';
    } catch {
      if(current())notice.textContent='未能读取原尺寸照片。请返回查看本机保存的预览。';
    } finally {bitmap?.close();}
  }
  return (page,img,event,focus)=>{
    const item=active();
    if(!item||!Number.isInteger(page)||page<1||!(page<=item.photoCount)||dialog.open)return false;
    void show({id:item.id,v:item.v},page,focus||point(img,event),Boolean(focus));
    return true;
  };
}
