import { readFile, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import { LibraryError, openLibrary, childDir } from './library-store.mjs';
import { lastInboxCheck, scanInbox, imageMime } from './inbox.mjs';
import { eligibility, deliverNewDraft } from './draft-delivery.mjs';
import { checkNotes, checkText } from './image-review.mjs';
import { appVersion } from './app-version.mjs';
export { LibraryError };

function allowBatch(entry,state) {
  if(entry.protected || entry.origin!=='inbox') return {ok:false,reasons:['仅限投递文件夹中的新记录']};
  if(entry.delivery) return {ok:false,reasons:['这份记录已有保存记录']};
  if(entry.previous || entry.replaced) return {ok:false,reasons:['有同名记录，请逐份核对']};
  if(entry.stage!=='preview') return {ok:false,reasons:['需先完成图片核对']};
  return eligibility(state.bundle,{hasPictures:Boolean(state.pictures||state.photos?.length),
    hasAttachments:Boolean(state.attachments?.length),incomplete:Boolean(state.incomplete||state.chatDraft)});
}

function localContext({entry,state,v,stage=entry.stage}) {
  return {id:entry.id,head:entry.head,v,stage,...(entry.life?{life:entry.life}:{}),name:state.name,source:state.source??null,photos:state.photos??[],
    reference:state.reference,attachments:state.attachments??[],hasPictures:Boolean(state.pictures),protected:Boolean(entry.protected)};
}
function reviewFields(record) {
  // Never serialise the HTTP request, API config, credentials or session.
  const {version,pages,history,original,resultsOnly,requestedResultsOnly,notes,text,questions,understanding,method,reviewMethod,draft,notice,reviewed,pageQuotes}=record;
  return {version,pages,history,original,resultsOnly,requestedResultsOnly,notes,text,questions,understanding,method,reviewMethod,draft,notice,reviewed,pageQuotes};
}
export function pendingAnswers(review,form) {
  const answers=review.questions.map(q=>{
    const item=Array.isArray(form.answers) && form.answers.find(a=>a?.id===q.id);
    const kind=['answer','unknown','corrected'].includes(item?.kind)?item.kind:'answer';
    const answer=typeof item?.answer==='string'?item.answer:'';
    if(answer.length>500) throw new LibraryError('每个核对问题的回答最多 500 字，请将其余内容补到核对稿。');
    return {id:q.id,kind,answer};
  });
  const text=checkText(form.text,true),notes=checkNotes(form.notes??review.notes);
  return (text===review.text && notes===review.notes && answers.every(a=>a.kind==='answer' && !a.answer)) ?
    undefined : {text,notes,answers};
}

export function createLibrarySession(workspace) {
  const library=openLibrary(workspace);
  const cache=new Map();
  let lastScan,scanning;
  async function pin(filename) {
    if (!filename) return null;
    const info=await stat(filename), prior=cache.get(filename);
    if (prior && info.size===prior.ref.size && info.mtimeMs===prior.mtime) return prior.ref;
    const data=await readFile(filename);
    const ref={name:path.basename(filename),size:data.length,hash:library.putBytes(data),mtime:info.mtimeMs};
    cache.set(filename,{ref,mtime:info.mtimeMs});
    return ref;
  }
  async function save(item,{isReview=false,reason,template,attachments=[],bundle,force=false,notes,chatDraft,scope,fork=false,intakeLease}={}) {
    if(!item) return;
    const previous=item.local;
    const source=previous?.source??await pin(item.filename);
    const pictures=isReview?item:item.pictures;
    const state={name:item.name||previous?.name||'图片记录 · '+pictures.pages.length+' 张',
      source,photos:previous?.photos??[],template:template??null,history:isReview?[]:item.history,
      ...(previous?.reference?{reference:previous.reference}:{}),
      attachments:isReview?[]:await Promise.all(Array.from(attachments,pin)),
      ...(pictures?{pictures:reviewFields(pictures)}:{})};
    if(!isReview) {
      state.bundle=bundle??item.bundle;
      state.incomplete=Boolean(item.incomplete||item.checkpoint);
      state.notes=checkNotes(notes??item.notes??pictures?.notes??'');
      // The request already has a size limit. Never silently truncate an
      // unsent message, including merged notes or pasted corrections.
      state.chatDraft=typeof chatDraft==='string'?chatDraft:item.chatDraft??'';
      state.scope=scope??item.scope??'all';
    }
    const at=previous?.v;
    const {entry}=library.save({id:fork?undefined:previous?.id,base:fork?undefined:previous?.head,
      life:previous?.life,from:fork?previous:undefined,
      stage:isReview?'review':'preview',state,force,intakeLease,focus:!intakeLease,
      origin:fork?'copy':'manual',label:fork?state.name+' · 工作副本':previous?.id?undefined:state.bundle?.metadata?.title?.trim()?.slice(0,180)||state.name,
      reason:at && at!==previous.head?'从 v'+at+' 继续 · '+reason:reason});
    item.local=localContext({entry,state,v:entry.head});
    if(!isReview) Object.assign(item,{notes:state.notes,chatDraft:state.chatDraft,scope:state.scope,incomplete:state.incomplete});
    return info(item);
  }
  function lastCheck(){
    try{return lastInboxCheck(library,lastScan);}catch{return null;}
  }
  function info(item) {
    const loc=item?.local;
    const active=loc ? {...library.describe({...library.assertLife(loc.id,loc.life),stage:loc.stage,head:loc.v}),v:loc.v,head:loc.head,
      photoCount:loc.photos?.length??0,hasPictures:loc.hasPictures,...(loc.reference?{hasReference:true}:{})}:null;
    return {version:appVersion,active,stats:library.stats(),scan:lastCheck()};
  }
  async function scan(options={}) {
    if (scanning) return scanning;
    scanning=(async()=>{
      const imported=[];
      let location,checked;
      const report=await scanInbox(library,{...options,onCheck:(scope,at)=>{location=scope;checked=at;},onImport:(entry,duplicate)=>{
        if(!duplicate) imported.push(entry.id);
      }});
      lastScan={scope:location,report:{...report,at:checked}};
      return {...lastScan.report,imported};
    })().finally(()=>{scanning=undefined;});
    return scanning;
  }
  function load(id,v) {
    const data=library.load(id,v);
    return {...data,local:localContext(data)};
  }
  function images(id,v,page) {
    const {state,local}=load(id,v);
    const all=state.photos??[];
    if(page!==undefined&&(!Number.isSafeInteger(page)||page<1||page>all.length))throw new LibraryError('该版本没有这页照片。');
    const pages=page===undefined?all:[all[page-1]];
    return {id,head:local.head,v:local.v,pages:pages.map(f=>({
      mime:imageMime(f.name),base64:library.bytes(f.hash).toString('base64')
    }))};
  }
  function plan(choices) {
    if (!Array.isArray(choices) || !choices.length || choices.length>20 ||
        choices.some(c=>typeof c?.id!=='string' || !Number.isSafeInteger(c.v) || c.v<1) ||
        new Set(choices.map(c=>c.id)).size!==choices.length) {
      throw new LibraryError('请一次选择 1 至 20 份记录。');
    }
    return choices.map(({id,v,life})=>{
      const {entry,state}=library.load(id);
      const item={id,v,label:entry.label,...(life?{life}:{})};
      if(entry.life!==life)return {...item,ok:false,reasons:['本机稿已恢复，请重新勾选']};
      if(v!==entry.head)return {...item,ok:false,reasons:['已更新至 v'+entry.head+'，请核对后重新勾选']};
      if(library.duplicateSource(id))return {...item,ok:false,reasons:['同一原件已有复核或保存记录']};
      return {...item,title:state.bundle?.metadata?.title?.trim()||'',...allowBatch(entry,state)};
    });
  }
  async function deliver(picks,{bookId,authSession,targets,publish,canStart=()=>true}) {
    const results=[];
    for(const {id,v,life} of picks) {
      if(!canStart()) {results.push({id,status:'blocked'});break;}
      const {entry,state}=library.load(id);
      if(entry.head!==v || entry.life!==life || !allowBatch(entry,state).ok) {
        results.push({id,status:'blocked'});break;
      }
      let attempt;
      const result=await deliverNewDraft({bookId,authSession,targets,publish,bundle:state.bundle,
        claim:()=>{
          if (!canStart() || !(attempt=library.claim(id,v,'batch',undefined,{life}))) return false;
          return true;
        },
        onTargetResolved:({expId})=>library.outcome(attempt,'sending',expId)});
      if(attempt) {
        library.outcome(attempt,result.status==='blocked'?'uncertain':result.status,result.expId);
      }
      results.push({id,status:result.status,expId:result.expId});
      if(result.status!=='verified') break;
    }
    return results;
  }
  return {library,load,images,info,lastCheck,scan,save,plan,deliver,
    backup:async()=>(await import('./library-backup.mjs')).backupLibrary(library),
    backupFolder:()=>childDir(childDir(library.paths.root,'本机数据'),'备份'),
    async close() {try { await scanning; } finally { library.close(); }},
    async materialize(ref,stage) {
      const bytes=library.bytes(ref.hash);
      const file=await stage(ref.name);
      await file.handle.writeFile(bytes).finally(()=>file.handle.close());
      if(Number.isFinite(ref.mtime) && ref.mtime>0) await utimes(file.filename,new Date(),ref.mtime/1000);
      cache.set(file.filename,{ref,mtime:(await stat(file.filename)).mtimeMs});
      return file;
    }};
}
