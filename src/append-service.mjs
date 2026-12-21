// A file-only operation has a different receipt from publishing a record.
// The account, open version, local files and remote page are pinned together.
// Nothing here receives a document body or the whole-record publisher.
import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {AppendError,prepareAppend,commitAppend,verifyAppend} from './append-attachments.mjs';

const changed='稿件或附件已变化，请重新打开并核对。';
function requireMatch(value,message=changed) {
  if(!value)throw new AppendError(message);
}
function unresolved(receipt){
  return receipt?.status==='sending'||receipt?.status==='uncertain'||
    receipt?.status==='partial'&&receipt.progress.attempted>receipt.progress.verified;
}
function show({files,receipt}) {
  if(!receipt)return {files};
  const {attempt,status,progress,target:{plan}}=receipt;
  const {expId,title,tabName,adding}=plan.summary;
  return {files,receipt:{attempt,status,expId,title,tabName,adding,blocked:unresolved(receipt),
    attempted:progress.attempted,verified:progress.verified}};
}
const digest=value=>createHash('sha256').update(value).digest('hex');
export function createAppendService({library,current,stage,release,safeName,checkStoredAccount}) {
  const store=library.append;
  const accounts=new WeakMap();
  let proposal;
  function account(shared,name){
    if(!name)return;
    const cookie=Boolean(shared.client);
    const site=shared.client?.baseUrl??shared.authSession?.baseUrl??shared.elnBase;
    accounts.set(shared,{scope:digest(JSON.stringify([cookie?'session':'account',site,name])),
      hint:cookie?'当前临时会话':name.length>=4?'账号 ···'+name.slice(-3):'本次登录账号'});
  }
  function context(body) {
    const active=current(),local=active?.local;
    requireMatch(local&&body.sourceId===active.sourceId&&body.revision===active.revision);
    const entry=library.assertLife(local.id,local.life);
    requireMatch(local.v===local.head&&local.head===entry.head&&entry.stage==='preview'&&!entry.held);
    requireMatch(!['sending','uncertain'].includes(entry.delivery),'请先核对整份记录的保存回执。');
    return entry;
  }
  function selected({id},body) {
    const queue=store.list(id);
    requireMatch(!unresolved(queue.receipt),'上次附件还没有核对完，请先核对回执。');
    requireMatch(queue.files.length&&isDeepStrictEqual(body.fileIds,queue.files.map(f=>f.id)));
    return queue.files;
  }
  async function clear() {
    const prev=proposal;
    proposal=undefined;
    if(prev)await release(prev.paths);
  }
  function status(id){return show(store.list(id));}
  function local(action,body,bytes) {
    const {id,life}=context(body);
    if(action==='add')return show(store.add(id,safeName(body.name),bytes,life));
    if(action==='remove')return show(store.remove(id,body.fileId,life));
    if(action==='acknowledge'){
      requireMatch(body.confirmed===true);
      return show(store.acknowledge(id,body.attempt,{expId:body.expId,confirmed:true}));
    }
    requireMatch(action==='status'||action==='cancel');
    return status(id);
  }
  function target(body) {
    const entry=context(body);
    if(body.attempt){
      const {receipt}=store.list(entry.id);
      requireMatch(receipt?.attempt===body.attempt&&unresolved(receipt)&&receipt.status!=='sending');
      return {expId:receipt.target.plan.summary.expId};
    }
    selected(entry,body);
    if(entry.expId) {
      requireMatch(body.target?.type==='bound'&&body.target.value===entry.expId,'请使用本稿已核对的原页。');
      return {expId:entry.expId};
    }
    const {type,value}=body.target??{};
    if(type==='draft')return value?{expId:value}:null;
    requireMatch(type==='number'&&typeof value==='string'&&value.trim(),'请填写实验页码或选择一份已有草稿。');
    return {expNum:value.trim()};
  }
  async function preview({shared,body,options}) {
    const entry=context(body);
    const {id}=entry;
    requireMatch(isDeepStrictEqual(options,target(body)));
    const account=accounts.get(shared);
    if(body.attempt){
      const {receipt}=store.list(id);
      const {plan,scope}=receipt.target;
      requireMatch(scope&&scope===account?.scope,'请使用上次添加附件的账号或原临时会话核对。');
      const result=await verifyAppend({...shared,plan,progress:receipt.progress});
      return {append:show(store.result(id,body.attempt,result))};
    }
    const files=selected(entry,body);
    const paths=[];
    try {
      for(const file of files) {
        const {filename,handle}=await stage(safeName(file.name));
        paths.push(filename);
        try{await handle.writeFile(store.bytes(id,file.id));}
        finally{await handle.close();}
      }
      const result=await prepareAppend({...shared,...options,extraAttachmentPaths:paths});
      if(result.mfaRequired)return result;
      const {summary,plan}=result;
      const queue=selected(context(body),body);
      const conflict=summary.skipped.length!==0;
      const token=conflict?undefined:randomUUID();
      const attempt=token&&randomUUID();
      if(token)proposal={body,shared,plan,paths,token,attempt,expires:Date.now()+10*60*1000};
      // Only a number resolved against the target is proof. Draft-list text
      // can mention a different page, so list selection uses the verified ID.
      const page=plan.expNum;
      return {append:{files:queue},appendPreview:{token,attempt,expId:summary.expId,title:summary.title,
        ...(typeof page==='string'&&/^[\p{L}\d][\p{L}\d._-]{0,119}$/u.test(page)?{page}:{}),
        tabName:summary.tabName,account:account?.hint??'当前鹰谷会话',
        existing:summary.existing.map(f=>f.fileName),conflicts:summary.skipped.map(f=>f.fileName)}};
    }finally{if(proposal?.paths!==paths)await release(paths);}
  }
  async function commit(body,shared) {
    const attemptInfo=proposal;
    proposal=undefined; // A lost response must never make this token reusable.
    requireMatch(attemptInfo,'请先重新核对目标页和附件。');
    try{
      const {plan,body:seen,expires,token}=attemptInfo;
      requireMatch(body.confirmed===true&&shared&&shared===attemptInfo.shared&&token===body.token&&Date.now()<=expires&&
        body.expId===plan.summary.expId&&body.sourceId===seen.sourceId&&body.revision===seen.revision&&
        isDeepStrictEqual(seen.fileIds,body.fileIds),'确认已失效，请重新核对目标页和附件。');
      await checkStoredAccount(shared);
      const entry=context(body);
      selected(entry,body);
      const scope=accounts.get(shared)?.scope;
      requireMatch(scope,'请先登录并重新核对目标草稿。');
      const attempt=store.claim(entry.id,body.fileIds,{plan,scope},entry.head,attemptInfo.attempt,entry.life);
      let progress={attempted:0,transferred:0,verified:0,fileIds:[]};
      let result;
      try{
        result=await commitAppend({...shared,plan,onProgress(change){
          store.result(entry.id,attempt,{progress:change,status:'sending'});
          progress=change;
        }});
      }catch(error){
        store.result(entry.id,attempt,{progress,status:progress.attempted?'uncertain':'cancelled'});
        throw error;
      }
      return {append:show(store.result(entry.id,attempt,result))};
    }finally{await release(attemptInfo.paths);}
  }
  return {account,hint:shared=>accounts.get(shared)?.hint??'当前鹰谷会话',context,clear,status,local,target,preview,commit};
}
