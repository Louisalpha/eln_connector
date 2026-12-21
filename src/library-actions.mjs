import { randomUUID } from 'node:crypto';
import { checkPictureChoice, readPictureDraft, selectedService } from './recognition.mjs';
import { LibraryError } from './library-store.mjs';
import { inboxUnchanged } from './inbox.mjs';
import { bundleToBlocks } from './record-blocks.mjs';
import { newBook, sameBook } from './review-destination.mjs';

import { compareNamesake, compareReference, compareVersions } from './version-changes.mjs';

const invalid=(message='请求已过期，请重新选择记录和记录本。')=>{throw new LibraryError(message,409);};
const confirm=body=>{if(body.confirmed!==true) invalid('请明确确认本次操作。');};

// Capabilities live only in this window. Listing or scanning never supplies
// account credentials and never starts a network request.
export function createLibraryActions(book,{assistantFor,localReader,targets,publish,scanOptions,session,checkSession,rulesState}) {
  let books,plan,folderBatch,generation=0;
  const now=()=>Date.now();
  function disarm() { generation++;books=plan=null; }
  function current(started,authSession,signal) {
    return started===generation && !signal?.aborted && authSession===session?.();
  }
  async function checkAccount(started,authSession,signal) {
    let valid=current(started,authSession,signal);
    if(valid && checkSession) {
      try {valid=await checkSession()!==false;} catch {valid=false;}
    }
    if(!valid || !current(started,authSession,signal)) {
      const changed=!valid && current(started,authSession,signal);
      if(started===generation)disarm();
      if(changed)invalid('账号已变化，请重新连接鹰谷并读取记录本。');
      invalid('请重新读取记录本。');
    }
  }
  function preflight(choices) {
    return book.plan(choices).map(item=>{
      if(!item.ok)return item;
      // Selecting an original file does not change the draft's version.
      // A text-only batch must not silently drop that explicit selection.
      const files=book.library.attachmentChoices(item.id);
      return files && (files.source || !Array.isArray(files.selected) || files.selected.length)
        ? {...item,ok:false,reasons:['已选择原件或附件，请逐份核对']}
        : item;
    });
  }
  async function scanFolder(body) {
    // Keep the allow-list in this window. A second scan invalidates it,
    // and the client never supplies filenames or observation stamps.
    folderBatch=undefined;
    if(body?.currentFolder!==true) return {scan:await book.scan(scanOptions),stats:book.library.stats()};
    const batch=folderBatch={observed:new Map(),allowed:new Map()};
    const scan=await book.scan({...scanOptions,onStable:(key,stamp)=>batch.observed.set(key,stamp)});
    if(folderBatch===batch) for(const row of book.library.intakeQueue()) {
      if(!row.previous && !row.replaced && inboxUnchanged(book.library,row.id,batch.observed)) {
        batch.allowed.set(row.id,row.life);
      }
    }
    return {scan,stats:book.library.stats(),currentIds:[...batch.allowed.keys()]};
  }
  async function prepare(body,signal) {
    confirm(body);
    if(body.manual!==true) invalid('定时收件请使用 WorkBuddy。');
    const {entry,state,local}=book.load(body.id);
    if (entry.head!==1 || entry.life!==body.life || entry.protected || entry.origin!=='inbox' ||
        (entry.stage!=='photos' && entry.stage!=='preview')) invalid('这份投递已经处理过。请在记录库中打开查看。');
    if (entry.stage==='photos' && body.pages?.length!==state.photos.length) invalid('所选图片与投递页数不同。');
    if (entry.stage==='photos')checkPictureChoice(body,true);
    if (entry.stage==='preview' && (!selectedService(body.ai) || body.shareText!==true)) invalid('请确认整理服务。');
    const batch=folderBatch;
    function checkFolder() {
      if(body.currentFolder!==true) return;
      const row=book.library.record(entry.id);
      if(!batch || folderBatch!==batch || !batch.allowed.has(entry.id) || batch.allowed.get(entry.id)!==row.life ||
          row.head!==1 || row.previous || row.replaced || row.delivery || row.protected || book.library.duplicateSource(row.id) ||
          !inboxUnchanged(book.library,row.id,batch.observed)) invalid('投递文件或待整理范围已变化，请重新检查文件夹。');
    }
    checkFolder();
    const lease=book.library.claimIntake(entry.id);
    if(!lease) invalid('这份记录正在整理或已经更新。');
    try {
      if(entry.stage==='photos') {
        const pictureService=async config=>{
          const client=await assistantFor(config);
          return {reviewImage(input,options){checkFolder();return client.reviewImage(input,options);}};
        };
        const result=await readPictureDraft(body,{assistantFor:body.currentFolder===true?pictureService:assistantFor,signal,localReader,allowLocal:true});
        checkFolder();
        await book.save({...result,local,name:state.name},{intakeLease:lease,isReview:true,reason:'投递识图，等待核对'});
        return {stage:'review',method:result.method};
      }
      // The model can propose section routing only. Original text and tables
      // come from the deterministic compiler; keep v1 even on a clean result.
      const assistant=await assistantFor(body.ai),rules=await rulesState();
      checkFolder();
      const result=await assistant.structureDetailed(state.bundle,{signal,routingOnly:true,agentRules:rules.rules,skillRules:rules.skill});
      if (signal?.aborted) invalid('已停止整理，请在记录库查看原稿。');
      checkFolder();
      bundleToBlocks(result.bundle);
      const prepared={local,name:state.name,history:[],bundle:result.bundle,incomplete:Boolean(result.warnings?.length)};
      await book.save(prepared,{intakeLease:lease,reason:'按原文分栏',force:true});
      return {stage:'preview'};
    } finally { book.library.releaseIntake(entry.id,lease); }
  }
  async function handle(route,body,{signal,verifiedList}={}) {
    switch(route) {
      case 'list': {
        let inbox;
        try { inbox=book.library.paths.inbox; } catch { inbox=null; }
        return {...book.library.libraryView(),scan:inbox?book.lastCheck():null,inbox};
      }
      case 'scan': return scanFolder(body);
      case 'prepare':return prepare(body,signal);
      case 'history':return {versions:book.library.history(body.id),record:book.library.describe(book.library.record(body.id))};
      case 'compare':return compareVersions(book.library,body);
      case 'namesake':return compareNamesake(book.library,body);
      case 'shelf':{
        confirm(body);
        disarm();
        return {record:book.library.shelf(body.id,body.v,body.hide,body.life)};
      }
      case 'reference':return compareReference(book.library,body);
      case 'photos':return book.images(body.id,body.v,body.page);
      case 'books': {
        disarm();
        const started=generation,authSession=session?.();
        if(!authSession) invalid('请先连接鹰谷账号。');
        // Only the server's just-completed sign-in may supply a list. Never
        // trust a field on the request body or reuse it for a later refresh.
        let list=verifiedList;
        if(list===undefined) {
          await checkAccount(started,authSession,signal);
          if(!current(started,authSession,signal))invalid('请重新读取记录本。');
          list=await targets({authSession,limit:1});
        } else if(list?.authSession!==authSession) invalid('请重新读取记录本。');
        const choices=!list?.mfaRequired && Array.isArray(list?.books) && list.books.map(newBook);
        await checkAccount(started,authSession,signal);
        if(!current(started,authSession,signal))invalid('请重新读取记录本。');
        if(!choices)invalid('登录需要验证，请先测试连接。');
        if(choices.some(item=>!item) || new Set(choices.map(item=>item.id)).size!==choices.length)
          invalid('记录本列表不明确，请重新读取记录本。');
        books={authSession,until:now()+15*60000,list:choices};
        return {books:choices.map(item=>({...item})),expiresAt:books.until};
      }
      case 'plan': {
        plan=null;
        const started=++generation,listing=books;
        const selection=listing?.list.find(b=>b.id===body.bookId);
        if(!selection || listing.until<=now())invalid('请重新读取记录本。');
        await checkAccount(started,listing.authSession,signal);
        const items=preflight(body.choices);
        if(!current(started,listing.authSession,signal) || listing.until<=now())invalid('请重新读取记录本。');
        const picks=items.filter(item=>item.ok).map(({id,v,life})=>({id,v,...(life?{life}:{})}));
        plan={...selection,authSession:listing.authSession,token:randomUUID(),picks,until:Math.min(listing.until,now()+5*60000)};
        return {token:plan.token,items,bookName:plan.name,bookId:selection.id,expiresAt:plan.until};
      }
      case 'deliver': {
        confirm(body);
        if(!plan || !plan.picks.length || plan.token!==body.token) invalid();
        const task=plan,started=generation;plan=null;
        await checkAccount(started,task.authSession,signal);
        if(!books || books.until<=now())invalid('请重新读取记录本。');
        if(task.until<=now())invalid('预检已过期，请重新预检。');
        const canStart=()=>current(started,task.authSession,signal) && task.until>now();
        const stale=preflight(task.picks).find(item=>!item.ok);
        if(stale)return {results:[{id:stale.id,status:'blocked'}]};
        // The publisher calls this for each item, before its atomic claim.
        // A renamed or ambiguous target requires a fresh human choice.
        const recheck=async options=>{
          if(!canStart())return;
          const list=await targets(options);
          await checkAccount(started,task.authSession,signal);
          if(!canStart())return;
          if(list?.mfaRequired)return list;
          const matches=list?.books?.filter(item=>item?.bookId===task.id);
          if(matches?.length===1 && sameBook(task,newBook(matches[0])))return list;
        };
        const results=await book.deliver(task.picks,{bookId:task.id,authSession:task.authSession,targets:recheck,publish,canStart});
        if(started===generation && results.some(item=>item.status==='login'))disarm();
        return {results};
      }
      case 'disarm':disarm();return {cancelled:true};
      default:throw new LibraryError('记录库操作不存在。',404);
    }
  }
  return {handle,disarm};
}
