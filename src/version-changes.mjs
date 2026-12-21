// A bounded, read-only comparison within a record or with the protected
// original pinned by the server when the working copy was made.
// Never return arbitrary state, image bytes, absolute paths or service options.
import {bundleToBlocks} from './record-blocks.mjs';
import {sectionSpecs} from './record-sections.mjs';
import {digest,LibraryError,stages} from './library-store.mjs';

function visibleBlock(block) {
  if(block.kind==='table')return [block.caption,block.columns.join(' ｜ '),
    ...block.rows.map(row=>row.join(' ｜ ')),...(block.cellFigures??[]).map(f=>f.caption)].filter(Boolean).join('\n');
  if(block.kind==='figure')return '配图 '+(block.caption||'');
  return block.text??'';
}

function groups({stage,state}) {
  const result=new Map();
  const field=(label,lines,signature=lines)=>{
    const text=(Array.isArray(lines)?lines:[lines]).filter(value=>value!=null&&value!=='').join('\n');
    if(text || signature)result.set(label,{text,key:digest(JSON.stringify(signature??''))});
  };
  const {bundle,pictures,history,attachments,notes,chatDraft,template}=state;
  field('阶段',stages[stage]);
  if(bundle) {
    field('标题',bundle.metadata.title);
    field('关键词',bundle.metadata.keywords);
    const blocks=bundleToBlocks(bundle);
    field('材料与仪器',blocks.materialsRows.map(r=>r.join(' ｜ ')),blocks.materialsRows);
    for(const {role,label} of sectionSpecs) {
      const entries=blocks[role+'Blocks']??[];
      if(entries.length)field(label,entries.map(visibleBlock),bundle[role+'Html']);
    }
    if(bundle.media?.length)field('正文图片',bundle.media.length+' 张',bundle.media.map(m=>digest(m.base64??'')));
    field('核对提示',bundle.auditNotes);
  }
  if(pictures) {
    field('转录文字',pictures.draft?.text??pictures.text);
    field('待核对问题',pictures.questions.map(q=>q.quote+' · '+q.question));
    field('尚未应用的回答',pictures.draft?.answers?.map(a=>a.answer||(a.kind==='unknown'?'保留原文':a.kind==='corrected'?'已修正':'')));
    field('核对问答',pictures.history?.map(item=>[item.question,item.answer].filter(Boolean).join(' · ')));
    field('核对图片',pictures.pages.length+' 张',pictures.pages.map(p=>digest(p)));
  }
  field('整理说明',notes??pictures?.draft?.notes??pictures?.notes);
  field('参考模板',template?.name,template);
  field('预览对话',history?.map(m=>(m.role==='user'?'我':'AI')+' · '+m.content));
  field('未发送的消息',chatDraft);
  field('附加文件',attachments?.map(f=>f.name),attachments?.map(f=>[f.name,f.hash]));
  return result;
}

// Trim a shared prefix and suffix so late changes are visible even in a
// long table. Character windows are excerpts, never a replacement record.
function excerpts(a,b) {
  let start=0,end=0;
  const length=Math.min(a.length,b.length);
  while(start<length && a[start]===b[start])start++;
  while(end<length-start && a[a.length-end-1]===b[b.length-end-1])end++;
  function side(value) {
    const from=Math.max(0,start-54),to=Math.min(value.length,value.length-end+54,from+520);
    return (from?'…':'')+value.slice(from,to)+(to<value.length?'…':'');
  }
  return {before:side(a),after:side(b)};
}

export function compareVersions(library,{id,from,to}) {
  if(!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||from<1||to<=from)
    throw new LibraryError('请选择同一记录中按时间先后保存的两个版本。');
  return {from,to,changes:compareGroups(groups(library.load(id,from)),groups(library.load(id,to)))};
}

export function compareReference(library,{id,v}) {
  const invalid=()=>{throw new LibraryError('进入工作副本的预览后，可与原始复核参照对比。');};
  if(!Number.isSafeInteger(v) || v<1)invalid();
  const copy=library.load(id,v);
  const ref=copy.state.reference;
  if(copy.entry.origin!=='copy' || !ref || !Number.isSafeInteger(ref.v) || ref.id===id ||
     copy.stage!=='preview' || !copy.state.bundle)invalid();
  const original=library.load(ref.id,ref.v);
  if(!original.entry.protected || original.stage!=='preview' || !original.state.bundle)invalid();
  // Compare only the document, never local drafts, chats or private notes.
  const document=snapshot=>groups({stage:'preview',state:{bundle:snapshot.state.bundle}});
  return {label:original.entry.label,from:ref.v,to:v,changes:compareGroups(document(original),document(copy))};
}

// A name collision is a hint, never an automatic merge. Show only the
// document and image changes, not another record's private conversation.
export function compareNamesake(library,{id,v}) {
  const current=library.load(id,v);
  const earlier=current.entry.previous;
  const other=earlier||library.list().find(r=>r.previous===id)?.id;
  if(!other || !Number.isSafeInteger(v) || v<1)throw new LibraryError('未找到同名原件。');
  const neighbor=library.load(other);
  const content=({stage,state})=>{
    const pictures=state.pictures&&{text:state.pictures.text,questions:[],pages:state.pictures.pages};
    const fields=groups({stage,state:{bundle:state.bundle,pictures}});
    if(state.photos?.length) fields.set('同组原图',{text:state.photos.length+' 张',key:digest(JSON.stringify(state.photos.map(p=>p.hash)))});
    return fields;
  };
  const [first,last]=earlier?[neighbor,current]:[current,neighbor];
  return {other,from:first.v,to:last.v,changes:compareGroups(content(first),content(last))};
}

function compareGroups(a,b) {
  const changes=[];
  for(const label of new Set([...a.keys(),...b.keys()])) {
    const old=a.get(label),next=b.get(label);
    if(old?.key===next?.key)continue;
    const x=old?.text||'',y=next?.text||'';
    if(x===y && !(x||old&&next))continue;
    const info=x===y?{detail:'格式或文件内容已变化，打开原版本查看。'}:excerpts(x,y);
    changes.push({label,...info});
  }
  return changes;
}
