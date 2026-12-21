import {createHash} from 'node:crypto';
import {open} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {isDeepStrictEqual} from 'node:util';
import {AuthError,MfaRequiredError,validatedOrigin} from './ineln-auth.mjs';
import {comparisonBase,comparisonEvidence,completeBaseControls,createInElnClient,decodeTempData} from './ineln-protocol.mjs';
import {htmlElements,htmlText,parseExperimentViewResponse,parseHtml} from './ineln-view.mjs';
import {checkAppendFile,chunkSize,prepareAttachments,resolveExperiment,uploadAttachment} from './ineln-targets-attachments.mjs';

// A serialized plan is a readback proof, never permission to upload.
const pending=new WeakMap();
const digest=data=>createHash('sha256').update(data).digest('hex');
const validId=value=>typeof value==='string' && /^(?!0+$)[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(value);
const label=value=>typeof value==='string' && value.length<=512 && !/[\x00-\x1f\x7f]/.test(value);
const validName=value=>label(value)&&value.length>0&&value.length<=200&&value.trim()===value&&
  !/[<>:"/\\|?*\u202a-\u202e\u2066-\u2069]|\.$/.test(value)&&
  !/^(?:con|aux|prn|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(value);
const normalized=value=>value.normalize('NFC').toLowerCase();
const conflict='目标草稿或附件已变化，请重新核对。';
const login='请重新登录，再核对目标草稿。';
const local='本机附件已变化或无法读取，请重新选择。';

export class AppendError extends Error {
  constructor(message,status=409){super(message);this.status=status;}
}
function check(ok,message=conflict,status=409){
  if(!ok)throw new AppendError(message,status);
}
function safe(error){
  if(error instanceof AppendError)return error;
  if(error instanceof MfaRequiredError||error instanceof AuthError||
     error?.message==='ELN 登录已失效，请重新登录并核对草稿。')return new AppendError(login,401);
  return new AppendError('无法完整核对鹰谷草稿，请检查连接和登录状态。',502);
}

function connection(options,prepare=false,pin){
  const {client,authSession,baseUrl=options.elnBase,onLog,fetchImpl}=options;
  check(Boolean(client)!==Boolean(authSession),login,401);
  const actor=client||authSession;
  const site=validatedOrigin(actor.baseUrl??baseUrl).origin;
  if(baseUrl)check(site===validatedOrigin(baseUrl).origin);
  if(client)return {client,site,actor};
  // No ambient credentials, login renewal or replay after confirmation.
  const headerFor=url=>{
    const header=authSession.headerFor(url);
    check(typeof header==='string'&&header.trim(),login,401);
    const hash=digest(header);
    pin??=hash;
    check(pin===hash,login,401);
    return header;
  };
  const session={
    baseUrl:site+'/',headerFor,
    ingest(url,response){
      authSession.ingest(url,response);
      check(response?.status!==401,login,401);
      headerFor(url);
    },
    renew(){throw new AppendError(login,401);},
    assertSafeResult:value=>authSession.assertSafeResult(value),
    ...(prepare?{ensureLogin:()=>authSession.ensureLogin?.()}:{}),
  };
  return {site,actor,client:createInElnClient({authSession:session,onLog,fetchImpl}),
    fingerprint(){headerFor(new URL(site));return pin;}};
}

async function hashes(file){
  let handle;
  try{
    handle=await open(file.filePath,'r');
    const unchanged=async()=>{
      const s=await handle.stat();
      check(s.isFile()&&s.nlink===1&&s.size===file.fileSize&&Math.trunc(s.mtimeMs)===file.lastModified,local);
    };
    await unchanged();
    const buffer=Buffer.allocUnsafe(Math.min(chunkSize,file.fileSize)),parts=[];
    for(let offset=0;offset<file.fileSize;offset+=chunkSize){
      const length=Math.min(chunkSize,file.fileSize-offset);
      for(let pos=0;pos<length;){
        const {bytesRead}=await handle.read(buffer,pos,length-pos,offset+pos);
        check(bytesRead>0,local);
        pos+=bytesRead;
      }
      parts.push(digest(buffer.subarray(0,length)));
    }
    await unchanged();
    return parts;
  }catch{throw new AppendError(local);}
  finally{await handle?.close();}
}

// Ignore indentation between attachment controls and rows, never text within
// a file row, another module, or a form field.
function attachmentEvidence(html,line,part,boxes,added){
  const rows=new Set(boxes);
  const skip=boxes.filter((_,i)=>added(i)).map(({start,end})=>[start,end]);
  const parents=htmlElements(line,n=>n!==part&&n.children.some(child=>rows.has(child)));
  for(const parent of [line,part,...parents]){
    let start=parent.openEnd;
    const gap=end=>{
      if(end>start&&/^[ \t\r\n\f]+$/.test(html.slice(start,end)))skip.push([start,end]);
    };
    for(const child of parent.children)if(typeof child!=='string'){
      gap(child.start);
      start=child.end;
    }
    gap(parent.closeStart);
  }
  const fragments=[];
  let cursor=0;
  for(const [start,end] of skip.sort((a,b)=>a[0]-b[0])){
    check(start>=cursor);
    fragments.push(html.slice(cursor,start));
    cursor=end;
  }
  return comparisonEvidence(fragments.join('')+html.slice(cursor));
}

function evidence(reply,view,module,original,uploaded){
  const sources=[reply,reply.data].filter(Boolean);
  const html=sources.find(item=>typeof item.contentHtml==='string')?.contentHtml;
  const index=view.modules.indexOf(module);
  const added=i=>original&&!original.has(module.uploadedFiles[i].fileId);
  if(html!==undefined){
    const nodes=htmlElements(parseHtml(html));
    const named=(node,name)=>(node.attrs.class||'').split(/\s+/).includes(name);
    const lines=nodes.filter(n=>named(n,'modul_line'));
    const line=lines[index];
    check(completeBaseControls(nodes)&&line?.attrs.id==='modul_line_'+module.relayId);
    const titles=nodes.filter(n=>['input','textarea','select'].includes(n.tag)&&
      (n.attrs.id==='title'||n.attrs.name?.toLowerCase()==='title')&&
      !lines.some(l=>n.start>=l.start&&n.end<=l.end));
    check(titles.length===1);
    const title=titles[0].attrs.value??htmlText(titles[0]);
    const children=htmlElements(line);
    const ids=children.filter(n=>named(n,'modul_part_id'));
    check(ids.length===1&&ids[0].attrs['data-id']===module.relayId);
    const parts=children.filter(n=>(named(n,'modul_part')||Object.hasOwn(n.attrs,'modul_part'))&&n.attrs['data-type']);
    check(parts.length===1&&parts[0].attrs['data-type']===module.dataType);
    const part=parts[0];
    for(const node of [line,ids[0],part]){
      if(node.attrs.component_id!=null)check(node.attrs.component_id===module.componentId);
    }
    const boxes=children.filter(n=>named(n,'file_up_box'));
    check(boxes.length===module.uploadedFiles.length);
    // A generic textarea can be a caption. It cannot establish the file
    // name used for duplicate prevention or the final receipt.
    for(const [i,box] of boxes.entries()){
      const {fileId,fileName}=module.uploadedFiles[i];
      const bytes=uploaded?.get(fileId)?.fileSize;
      check(!i||boxes[i-1].end<=box.start);
      const fields=htmlElements(box);
      const names=fields.filter(n=>['input','textarea'].includes(n.tag)&&/^file_name(?:\[\])?$/i.test(n.attrs.name||''));
      check(names.length===1&&(names[0].attrs.value??htmlText(names[0]).trim())===fileName);
      if(box.attrs['data-id']!=null)check(box.attrs['data-id']===fileId);
      // readUpload selects the first supported ID. Reject a second,
      // contradictory ID even when the displayed name matches.
      for(const {attrs:a,tag} of [box,...fields]){
        const ids=[a.fileid,a.file_id,a['file-id'],a['data-file-id'],a['data-fileid'],a['data-file_id'],
          /^file_up_box_(.+)$/.exec(a.id||'')?.[1]];
        const keys=tag==='input'?[a.name,a.id,...(a.class||'').split(/\s+/)]:[];
        if(keys.some(v=>/^file[-_]?id(?:\[\])?$/i.test(v||'')))ids.push(a.value);
        check(ids.every(value=>value==null||value===fileId));
        if(bytes!=null){
          const sizes=[a.filesize,a.file_size,a['file-size'],a['data-file-size'],a['data-filesize'],a['data-file_size']];
          if(keys.some(v=>/^file[-_]?size(?:\[\])?$/i.test(v||'')))sizes.push(a.value);
          check(sizes.every(value=>value==null||value===String(bytes)));
        }
      }
    }
    return {title,proof:attachmentEvidence(html,line,part,boxes,added)};
  }
  const wire=sources.find(item=>item.base_data&&item.module_data)??decodeTempData(sources.find(item=>item.tempData)?.tempData);
  const modules=structuredClone(wire.module_data);
  const row=Object.values(modules).flat(1)[index];
  const data=row.upload_file_data??row.data;
  const lists=[row.uploadedFiles,data?.file_data,data?.files,data].filter(Array.isArray);
  const files=lists[0];
  check(lists.length===1&&files.length===module.uploadedFiles.length);
  for(const id of [row.info?.real_id,row.info?.exp_module_relay_id,row.relayId,row.relay_id])
    if(id!=null)check(String(id)===module.relayId);
  for(const id of [row.info?.component_id,row.componentId,row.component_id])
    if(id!=null)check(String(id)===module.componentId);
  for(let i=files.length-1;i>=0;i--){
    const {fileId,fileName}=module.uploadedFiles[i],item=files[i];
    checkAppendFile(item,{fileId,fileName,relayId:module.relayId,fileSize:uploaded?.get(fileId)?.fileSize});
    check((item.id==null||String(item.id)===fileId)&&(item.name==null||item.name===fileName));
    if(added(i))files.splice(i,1);
  }
  return {title:view.base_data.title,proof:modules};
}

async function inspect(client,expId,original,uploaded){
  const reply=await client.viewExperiment(expId);
  client.assertSafeResult?.(reply);
  const view=parseExperimentViewResponse(reply);
  const {base_data:base,modules,tabName}=view;
  check(view.editable===true&&base.experiment_id===expId,'请先确认目标是可编辑的同一份鹰谷草稿。');
  for(const item of [reply,reply.data].filter(Boolean)){
    for(const key of ['edit','editable'])if(Object.hasOwn(item,key))check([true,1,'1'].includes(item[key]));
    for(const key of ['expId','exp_id','experiment_id'])if(Object.hasOwn(item,key))check(String(item[key])===expId);
  }
  check(label(tabName)&&label(base.title)&&typeof base.keywords==='string'&&validId(String(base.book_id??'')));
  const candidates=modules.filter(m=>m.dataType==='upload_file_data'||m.componentId==='7');
  const module=candidates[0];
  check(candidates.length===1&&module.dataType==='upload_file_data'&&module.componentId==='7',
    '目标草稿缺少可唯一确认的上传文件栏目，无法补充附件。');
  const {relayId,uploadedFiles:existing}=module;
  check(/^[1-9]\d*$/.test(relayId)&&Number.isSafeInteger(Number(relayId))&&
    modules.filter(m=>m.relayId===relayId).length===1);
  check(existing.length<=10000&&existing.every(f=>validId(f.fileId)&&validName(f.fileName))&&
    new Set(existing.map(f=>f.fileId)).size===existing.length);
  const {title,proof}=evidence(reply,view,module,original,uploaded);
  check(label(title));
  const signature=digest(JSON.stringify([tabName,comparisonBase(base),proof]));
  return {signature,summary:{expId,tabName,title,relayId,existing}};
}

export async function prepareAppend(options={}){
  try{
    const {client,site,actor,fingerprint}=connection(options,true);
    const {expId,expNum,extraAttachmentPaths}=options;
    check((expId!=null)!==(expNum!=null)&&!options.createNewPage&&
      (expId!=null?validId(expId):typeof expNum==='string'&&/^[\p{L}\d][\p{L}\d._-]{0,119}$/u.test(expNum)),
      '请选择一份已有草稿或填写有效页码。',400);
    check(Array.isArray(extraAttachmentPaths)&&extraAttachmentPaths.length,'请先选择本机附件。',400);
    const target=await resolveExperiment(client,{expId,expNum});
    check(validId(target));
    const {signature,summary}=await inspect(client,target);
    const names=new Set(summary.existing.map(f=>normalized(f.fileName)));
    const files=[];
    summary.adding=[];summary.skipped=[];
    const selected=await prepareAttachments({extraAttachmentPaths}).catch(()=>{throw new AppendError(local);});
    for(const file of selected){
      const {fileName,fileSize}=file;
      check(validName(fileName)&&fileSize>0&&fileSize<=512*1024*1024,'请核对文件名，附件需非空且不超过 512 MiB。',400);
      const key=normalized(fileName);
      if(names.has(key)){summary.skipped.push({fileName,fileSize});continue;}
      names.add(key);
      summary.adding.push({fileName,fileSize});
      files.push({file,parts:await hashes(file)});
    }
    check(summary.existing.length+files.length<=10000);
    client.assertSafeResult?.(summary);
    const plan={site,signature,summary:structuredClone(summary),...(expNum?{expNum}:{})};
    pending.set(plan,{actor,files,proof:structuredClone(plan),pin:fingerprint?.(),fetchImpl:options.fetchImpl});
    return {plan,summary};
  }catch(error){
    if(error instanceof MfaRequiredError)return error.challenge;
    throw safe(error);
  }
}

async function confirm(client,plan,progress,retries=0){
  const {existing,adding,expId,relayId}=plan.summary;
  const original=new Set(existing.map(f=>f.fileId));
  const latest=await inspect(client,expId,original,new Map(progress.fileIds.map((id,i)=>[id,adding[i]])));
  check(latest.signature===plan.signature&&latest.summary.relayId===relayId);
  const expected=[...existing,...adding.slice(0,progress.transferred).map((f,i)=>({fileName:f.fileName,fileId:progress.fileIds[i]}))];
  const pairs=list=>list.map(f=>JSON.stringify([f.fileId,f.fileName])).sort();
  const actual=pairs(latest.summary.existing);
  if(isDeepStrictEqual(pairs(expected),actual))return;
  // The attachment index can lag a successful transfer. Read again only
  // when the sole difference is the missing ID of that exact transfer.
  check(retries>0&&progress.transferred===progress.verified+1&&
    isDeepStrictEqual(pairs(expected.slice(0,-1)),actual));
  await delay(200);
  return confirm(client,plan,progress,retries-1);
}

const result=(summary,progress,status)=>({summary,progress,status});
const unresolved=(summary,progress)=>result(summary,progress,
  progress.verified>0&&progress.verified<summary.adding.length?'partial':'uncertain');

export async function commitAppend(options={}){
  const saved=pending.get(options?.plan);
  pending.delete(options?.plan);
  const plan=saved?.proof,summary=plan?.summary;
  let progress={attempted:0,transferred:0,verified:0,fileIds:[]};
  async function mark(change){
    const next={...progress,...change};
    await options.onProgress?.(structuredClone(next));
    progress=next;
  }
  try{
    const {client,site,actor}=connection({...options,fetchImpl:saved?.fetchImpl??options.fetchImpl},false,saved?.pin);
    check(saved&&saved.actor===actor&&site===plan.site&&isDeepStrictEqual(plan,options.plan),
      '本次确认已失效，请重新核对附件。');
    if(plan.expNum)check(await resolveExperiment(client,{expNum:plan.expNum})===summary.expId);
    for(const {file,parts} of saved.files)check(isDeepStrictEqual(await hashes(file),parts),local);
    if(!saved.files.length){
      await confirm(client,plan,progress);
      return result(summary,progress,'unchanged');
    }
    const boundFileIds=new Set(summary.existing.map(f=>f.fileId));
    for(const [i,{file,parts}] of saved.files.entries()){
      await uploadAttachment(client,summary.relayId,file,{boundFileIds,onLog:options.onLog,integrity:{
        hashes:parts,
        async beforeWrite(){
          await confirm(client,plan,progress);
          if(progress.attempted===i)await mark({attempted:i+1});
        },
        async allocated(fileId){
          check(validId(fileId)&&!boundFileIds.has(fileId));
          boundFileIds.add(fileId);
          await mark({fileIds:[...progress.fileIds,fileId]});
        },
      }});
      await mark({transferred:i+1});
      await confirm(client,plan,progress,2);
      await mark({verified:i+1});
    }
    return result(summary,progress,'verified');
  }catch(error){
    if(!progress.attempted)throw safe(error);
    return unresolved(summary,progress);
  }
}

export async function verifyAppend(options={}){
  try{
    const {client,site}=connection(options);
    const {plan,progress}=structuredClone({plan:options.plan,progress:options.progress});
    const summary=plan?.summary;
    check(summary&&site===plan.site&&validId(summary.expId)&&/^[a-f0-9]{64}$/.test(plan.signature));
    client.assertSafeResult?.(summary);
    const {attempted,transferred,verified,fileIds}=progress;
    check([attempted,transferred,verified].every(Number.isSafeInteger)&&verified>=0&&verified<=transferred&&
      Array.isArray(fileIds)&&transferred<=fileIds.length&&fileIds.length<=attempted&&attempted<=verified+1&&
      attempted<=summary.adding.length&&fileIds.every(validId)&&
      new Set([...summary.existing.map(f=>f.fileId),...fileIds]).size===summary.existing.length+fileIds.length);
    try{await confirm(client,plan,progress);}
    catch(error){
      const failure=safe(error);
      if(!attempted||failure.status===401)throw failure;
      return unresolved(summary,progress);
    }
    if(!summary.adding.length)return result(summary,progress,'unchanged');
    progress.verified=transferred;
    return transferred===summary.adding.length?result(summary,progress,'verified'):unresolved(summary,progress);
  }catch(error){throw safe(error);}
}
