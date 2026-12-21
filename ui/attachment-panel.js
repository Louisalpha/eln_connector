// The editor holds only transient handles. A saved choice is not a grant to
// upload, and the server never adds files to the list sent by this panel.
export function createAttachmentPanel({$,request,run,embedded,context,update,message,idle,settle}) {
  const boxes=new Map();
  let ids=[],binding,operation,blocked=false;
  // A first-time or temporary login has no durable binding. Still pin its
  // visible target and remember an explicit empty selection on this form.
  let destination,edited=false,generation=0;
  const key=(sourceId,target)=>target?.id&&JSON.stringify([sourceId,target.type||'new',target.id,target.name||'']);
  function changeTarget(partial=false){
    if(!embedded)return;
    const {sourceId,target,lastBook}=context();
    const next=key(sourceId,target??lastBook);
    if(destination&&destination!==next)discard();
    if(!partial)destination=next;
  }
  function select(next,source){
    ids=[...next];
    for(const [id,box] of boxes)box.checked=ids.includes(id);
    $('attachWord').checked=source;
  }
  function warn(reason=''){
    blocked=Boolean(reason);
    $('attachmentWarning').hidden=!blocked;
    $('attachmentReason').textContent=reason;
  }
  function reset(){
    generation++;destination=undefined;edited=false;
    boxes.clear();binding=undefined;
    $('files').replaceChildren();
    select([],false);warn();
  }
  const current=()=>({attachmentIds:[...ids],attachSource:$('attachWord').checked});
  async function flush(){
    if(operation)await operation;
  }
  function guardClose(event){
    if(operation){event.preventDefault();event.returnValue='';}
  }
  function persist(clear=false){
    const target=binding;
    if(!target){edited=true;warn();update();return;}
    const {sourceId}=context();
    if(sourceId!==target.sourceId)return;
    const choice=current(),previous=operation;
    if(clear)binding=undefined;
    const controls=$('saveSheet').querySelector('.attachments');
    controls.inert=true;
    const task=(async()=>{
        // A switch revokes locally at once, even if an earlier checkbox
        // or body save has yet to acknowledge its revision.
        if(previous)await previous;
        if(clear)await settle?.();
        const ctx=context();
        if(ctx.sourceId!==sourceId)return;
        const saved=await request('library/attachment-choice',{sourceId,revision:ctx.revision,
          lastBook:target.book,choice:{...choice,rev:target.rev}});
        target.rev=saved.rev;
        if(binding===target){edited=false;warn();}
      })().catch(error=>{
        if(context().sourceId!==sourceId)return;
        binding=undefined;
        warn('附件选择有变化，请重新打开记录核对。');
        message(error.message,true);
      }).finally(()=>{
        if(operation===task){
          operation=undefined;
          globalThis.removeEventListener?.('beforeunload',guardClose);
          controls.inert=false;update();idle?.();
        }
      });
    operation=task;
    globalThis.addEventListener?.('beforeunload',guardClose);
    return task;
  }
  function discard(forget=false){
    if(!embedded)return;
    generation++;destination=undefined;edited=false;
    const count=ids.length+Number($('attachWord').checked);
    if(!binding&&!count&&!blocked)return;
    select([],false);
    if(count)warn('保存位置或账号已改变，之前选中的 '+count+' 项已取消。');
    if(binding&&count&&!forget)void persist(true);
    else binding=undefined;
    update();
  }
  function add(entry) {
    if(!entry.restored){
      ids.push(entry.id);
      if(embedded&&!binding)edited=true;
    }
    const li=document.createElement('li'),label=document.createElement('span'),remove=document.createElement('button');
    if(embedded||entry.restored){
      const box=document.createElement('input');
      box.type='checkbox';box.checked=!entry.restored;
      box.setAttribute('aria-label','随草稿上传 '+entry.name);
      box.onchange=()=>{
        ids=ids.filter(id=>id!==entry.id);
        if(box.checked)ids.push(entry.id);
        update();
        if(embedded)void persist();
      };
      boxes.set(entry.id,box);li.append(box);
    }
    label.textContent=entry.name;
    remove.textContent='移除';
    remove.onclick=run(async()=>{
      await request('attachment/remove',{id:entry.id});
      ids=ids.filter(id=>id!==entry.id);
      boxes.delete(entry.id);li.remove();update();
      if(embedded)await persist();
    });
    li.append(label,remove);$('files').append(li);
  }
  async function bindBook(lastBook) {
    if(!embedded||!lastBook)return;
    const next=key(context().sourceId,lastBook);
    if(destination&&destination!==next)discard();
    destination=next;
    if(binding)return;
    const stamp=generation;
    await flush();
    const {sourceId,revision}=context();
    if(!sourceId||stamp!==generation)return;
    const controls=$('saveSheet').querySelector('.attachments');
    controls.inert=true;
    try{
      const state=await request('library/attachment-choice',{sourceId,revision,lastBook});
      if(stamp!==generation||sourceId!==context().sourceId||!state.available)return;
      binding={sourceId,book:lastBook,rev:state.rev};
      // Only a pristine form may inherit a saved choice. Never merge
      // restored files into a selection made before choosing a book.
      if(!edited&&!blocked)select(state.attachmentIds,state.attachSource);
      if(state.invalidated)warn(state.invalidated+' 项选择已失效，请核对本次附件。');
      else if(edited&&!blocked)await persist();
    }catch(error){
      if(stamp!==generation)return;
      warn('未能恢复上次附件选择，请先核对本次附件。');
      message(error.message,true);
    }finally{controls.inert=false;update();}
  }
  async function restore(entries=[]) {
    reset();
    entries.forEach(add);
    if(embedded)await bindBook(context().lastBook);
  }
  if(embedded){
    $('attachWord').onchange=()=>{update();void persist();};
    $('acceptFiles').onclick=run(async()=>{await persist();});
  }
  $('extras').onchange=async event=>{
    // Capture the choice before run() waits for a body or checkbox save.
    const selected=[...$('extras').files];
    const stamp=generation,sourceId=embedded&&context().sourceId;
    $('extras').value='';
    const pending=embedded&&settle?.();
    if(pending){
      try{await pending;}
      catch(error){message(error.message,true);return;}
    }
    return run(async()=>{
      for(const file of selected){
        if(embedded&&sourceId!==context().sourceId)return;
        const entry=await request('attachment',null,file);
        if(embedded&&sourceId!==context().sourceId)return;
        if(embedded&&stamp!==generation){
          add({...entry,restored:true});
          warn('保存位置或账号已改变，新附件仅保留在本机，请核对。');
          update();continue;
        }
        add(entry);update();
        if(embedded)await persist();
      }
      if(!blocked)message('已选择 '+ids.length+' 个额外附件。');
    },'正在准备本地附件…')(event);
  };
  return {reset,restore,add,discard,flush,bindBook,changeTarget,
    get hasTarget(){return Boolean(destination);},get edited(){return edited;},
    get count(){return ids.length;},get saving(){return Boolean(operation);},get blocked(){return blocked;},
    submission(preview){
      if(!preview&&blocked)throw Error('请先核对已变化的附件。');
      if(embedded&&!preview&&(binding||ids.length||$('attachWord').checked)){
        const {sourceId,target,lastBook}=context();
        if(!destination||destination!==key(sourceId,target??lastBook))
          throw Error('保存位置已改变，请重新核对附件。');
      }
      return {...current(),...(!preview&&binding?{attachmentRev:binding.rev}:{})};
    }};
}
