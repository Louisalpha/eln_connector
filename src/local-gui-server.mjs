import http from 'node:http';
import path from 'node:path';
import { userInfo, tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm, rmdir, unlink, utimes, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { once } from 'node:events';
import { compileDocxBuffer } from './docx-record-compiler.mjs';
import { compilePdfBuffer, compileTextBuffer } from './pdf-record-compiler.mjs';
import { blocksToBundle, bundleToBlocks, extractTemplateSummary } from './record-blocks.mjs';
import { allBlocks, chatScopes, dailyBundle, nativeRole, sections, validBlockId } from './record-sections.mjs';
import { createAiKeyStore, createCredentialStore, loadSessionStores } from './credential-store.mjs';
import { AiError, createLocalAiAssistant, DEFAULT_ALLOWED_AI_BASE_URLS, normalizeAllowedAiBaseUrls } from './local-ai-assistant.mjs';
import { reasoningChoices } from './ai-transport.mjs';
import { imageBodyLimit } from './image-pages.mjs';
import { readPictureDraft, selectedService, textFallback } from './recognition.mjs';
import { destinationMemory,newBook,sameBook } from './review-destination.mjs';
import {readAttachmentChoices,writeAttachmentChoices,verifyAttachmentChoices,verifyAttachmentFiles} from './review-attachments.mjs';
import {createUpdateReview} from './review-update.mjs';
import { deliveryResult } from './draft-delivery.mjs';
import { networkConfig } from './network-ai.mjs';
import { applyResponses, checkNotes, checkText, inspectReview } from './image-review.mjs';
import { recordTools, skillFile } from './record-tools.mjs';
import { AuthError, createAuthSession, DEFAULT_AUTH_BASE, DEFAULT_ELN_BASE } from './ineln-auth.mjs';
import { createInElnClient } from './ineln-protocol.mjs';
import { PublicationError, publishDocxHeadless } from './ineln-headless-publisher.mjs';
import { listTargets } from './ineln-targets-attachments.mjs';
import { createAppendService } from './append-service.mjs';
import { AppendError } from './append-attachments.mjs';
import { appendLimits } from './append-store.mjs';
import { createRuntimeLogger, emitLog, logExtension, logRoute } from './runtime-logger.mjs';

const uiDir = fileURLToPath(new URL('../ui/', import.meta.url));
const defaultRulesFile = new URL('../prompts/agent.md', import.meta.url);
const assets = new Map([['/', ['index.html', 'text/html']], ['/app.js', ['app.js', 'text/javascript']], ['/style.css', ['style.css', 'text/css']]]);
assets.set('/desktop.css',['desktop.css','text/css']);
assets.set('/desktop.js',['desktop.js','text/javascript']);
assets.set('/image-panel.js',['image-panel.js','text/javascript']);
assets.set('/library-panel.js',['library-panel.js','text/javascript']);
assets.set('/review-stream.js',['review-stream.js','text/javascript']);
assets.set('/review-restore.js',['review-restore.js','text/javascript']);
assets.set('/network-ai.js',['network-ai.js','text/javascript']);
assets.set('/attachment-panel.js',['attachment-panel.js','text/javascript']);
assets.set('/append-panel.js',['append-panel.js','text/javascript']);
assets.set('/photo-review.css',['photo-review.css','text/css']);
const csp = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data:; connect-src 'self'; frame-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";
const MiB = 1024 * 1024;
class GuiError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
function deny(message, status) { throw new GuiError(message, status); }
function sameToken(provided, expected) {
  const bytes = Buffer.from(typeof provided === 'string' ? provided : '');
  return bytes.length === expected.length && timingSafeEqual(bytes, expected);
}
async function jsonBody(req,limit=4*MiB) {
  if ((req.headers['content-type'] || '').split(';')[0] !== 'application/json') deny('请使用 JSON 请求。', 415);
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    if ((size += chunk.length) > limit) deny(limit===imageBodyLimit?'图片过大，请分批识别。':'编辑内容过大。', 413);
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch { /* fixed diagnostic */ }
  deny('请求格式无效。');
}
function uploadName(req) {
  let name;
  try { name = decodeURIComponent(req.headers['x-file-name'] || ''); } catch { deny('文件名编码无效。'); }
  return safeFileName(name);
}
function safeFileName(name) {
  if (typeof name !== 'string' || !name || name.length > 200 || /[<>:"/\\|?*\u0000-\u001f]/.test(name) || /[ .]$/.test(name) ||
      /^(?:con|aux|prn|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) deny('请使用有效的本地文件名。');
  return name;
}
function compileRecord(bytes, name) {
  const options = { fileName: name, localMediaReferences: true };
  switch (path.extname(name).toLowerCase()) {
    case '.docx': return compileDocxBuffer(bytes, options);
    case '.pdf': return compilePdfBuffer(bytes, options);
    default: return compileTextBuffer(bytes, options);
  }
}
function edits(body) {
  if (typeof body.title !== 'string' || typeof body.keywords !== 'string' || !Array.isArray(body.rows) ||
      !body.rows.every(row => Array.isArray(row) && row.length === 6 && row.every(value => typeof value === 'string'))) {
    deny('请检查标题、关键词和六列材料表。');
  }
  return { title: body.title, keywords: body.keywords, rows: body.rows };
}
function credentials(value) {
  if (!value || typeof value.account !== 'string' || !value.account.trim() ||
      typeof value.password !== 'string' || !value.password) deny('请输入账号与密码，或使用已保存的凭据。');
  return { account: value.account.trim(), password: value.password };
}
function publicChallenge(value) {
  return { mfaRequired: true, email: value.email || '', isVerifyCodeSend: Boolean(value.isVerifyCodeSend) };
}
function publishFailure(error) {
  const descriptions = [
    [/editable draft/i, '目标页未通过实验 ID 或可编辑性校验。'],
    [/new page and its book/i, '无法核对新建页的页码与记录本，请先查看所选记录本。'],
    [/readback title or keywords/i, '回读标题或关键词与预览不一致。'],
    [/readback materials/i, '材料表回读不一致，请核对列标题和单元格。'],
    [/readback editor/i, '正文回读不一致，请核对步骤、结果、表格边线、字体、链接和图片。'],
    [/readback attachments/i, '附件回读不完整，请核对原附件和本次上传的文件。'],
    [/Unrecognized table module/i, '目标页有参考文献表或自定义表格，不能当作材料表覆盖。请使用兼容模板或空白草稿。'],
    [/Compact layout conflicts/i, '目标页已有扩展栏目。请取消“合并到步骤和结果”，以免留下重复内容。'],
    [/Extra editor|Conflicting editor|Ambiguous target|Unrecognized module/i, '目标页有未识别、冲突或重复的栏目。已停止整页保存，请核对鹰谷中的栏目名称和类型。'],
    [/readback module|target modules|existing module|mount/i, '模块标识或顺序未通过核验，请在鹰谷查看实际草稿。'],
    [/partial|incomplete|changed|reconcil|unconfirmed|before retry/i, '保存状态不确定，请先核对鹰谷草稿，避免重复写入。'],
  ];
  const match = error instanceof PublicationError && descriptions.find(([pattern]) => pattern.test(error.message));
  return match ? match[1] : '上传或回读核验失败。请在鹰谷核对目标页和附件后再操作。';
}
async function login(session, answer, resend = false) {
  try {
    const result = resend ? await session.resendMfa() : await session.login(answer);
    return result?.mfaRequired ? result : null;
  } catch (error) {
    if (error.challenge?.mfaRequired) return error.challenge;
    if (error instanceof AuthError) throw error;
    deny('登录未完成。请检查账号、密码、验证码和站点连接。', 401);
  }
}
function targetOptions(target) {
  if (target?.type === 'number' && typeof target.value === 'string' && target.value.trim()) return { expNum: target.value.trim() };
  if (['draft', 'new'].includes(target?.type)) {
    if (!target.value) return null;
    return target.type === 'draft' ? { expId: target.value } : { createNewPage: true, bookId: target.value };
  }
  deny('请选择目标并填写实验页码。');
}

function uniqueBook(books,id) {
  const matches=books?.filter(book=>String(book.bookId)===String(id));
  return matches?.length===1?matches[0]:undefined;
}

// Keep diagnostics out of the record itself and out of the chat. Only issues
// that can change what the user thinks was copied need a place in the review.
export function reviewIssues(bundle) {
  const groups=new Map();
  function add(title,detail) {
    if (!groups.has(title)) groups.set(title,new Set());
    groups.get(title).add(detail);
  }
  for (const raw of bundle.auditNotes ?? []) {
    const note=String(raw).trim().replace(/\s+/g,' ');
    if (!note || /已忽略|仅采用第一次|已保留原(?:段|稿|字段)|已自动保留原文/.test(note)) continue;
    if (/^原记录数值减少或遗漏|^出现原记录未记载或重复的数值/.test(note)) {
      add('数字与原稿有差异',note.replace(/^原记录数值减少或遗漏/,'减少').replace(/^出现原记录未记载或重复的数值/,'新增').replace(/，(?:请核对|原稿未找到这些数值)。$/,''));
    } else if (/^(Image relationship .*could not be included|Referenced image .* is missing)|图像使用不支持|含内联图像|(?:图片|配图).*(?:无法读取|缺失|未能导入)/i.test(note)) {
      add('有图片未能导入',/^(Image relationship|Referenced image)/.test(note)?'请对照原文检查配图。':note);
    } else if (/字形缺少|缺少 ToUnicode|替代字符|文字无法识别/.test(note)) {
      add('部分文字可能未识别', '请对照原 PDF 核对文字。');
    } else if (/^Metadata .*different source entries|^请核对.*(?:的原文记录|本阶段的柱型)|^(?:原文)?(?:事实|数据|数值|单位|记录)?冲突[：:]|^矛盾[：:]/i.test(note)) {
      add('原稿中有不一致的记录',note.replace(/^Metadata (\S+) has different source entries: /,'同一字段有两个值，'));
    }
  }
  return [...groups].map(([title,details])=>({title,details:[...details]}));
}

function presentation(bundle,blocks) {
  const displayLabels={};
  const native=dailyBundle(bundle,(section,index,label)=>{
    const block=blocks[section+'Blocks']?.[index];
    if (block?.id && ['heading','paragraph'].includes(block.kind)) displayLabels[block.id]=label;
  });
  const displayFields=Object.fromEntries(['abstractHtml','procedureHtml','resultsHtml']
    .filter(key=>native[key]!==bundle[key]).map(key=>[key,native[key]]));
  return {displayFields,displayLabels};
}

export async function startGuiServer({
  workRoot = process.platform === 'darwin' ? tmpdir() : fileURLToPath(new URL('..', import.meta.url)), store, aiFactory = createLocalAiAssistant,
  localAppData = process.platform === 'darwin' ? path.join(userInfo().homedir, 'Library', 'Application Support') : process.env.LOCALAPPDATA,
  sessionFactory = createAuthSession, publish = publishDocxHeadless, targets = listTargets, connection = {}, aiKeyStore,
  libraryRoot, localReader, scanOptions, launchFolder=spawn, workbuddy=false, standalone=false, onPresence,
} = {}) {
  if (workbuddy && standalone || standalone && !libraryRoot) throw Error('独立版需要单独的记录库入口。');
  const reviewMode=workbuddy||standalone;
  const reopen=standalone?'请重新打开鹰谷记录。':'请回到 WorkBuddy 重新打开待审。';
  let secret = randomBytes(32).toString('hex');
  let expected = Buffer.from(secret),recovery;
  const entryLinks=new Map(),viewers=new Set(),openingContexts=new Map();
  let reviewContext,turn=0,borrowed,background=false,visibilityEpoch=-1;
  // The conversation handle identifies a single pane, never an HTTP
  // credential. Resolving it is meaningful only for the live window.
  function resolveContext(context) {
    const owner=imageDraft??current,local=owner?.local;
    if(!context||context!==reviewContext||background||busy||!viewers.size||!local||local.v!==local.head)return null;
    try { pointers.assertLife(local.id,local.life); } catch { return null; }
    return {id:local.id,v:local.v,turn,...(local.life?{life:local.life}:{})};
  }
  function liveScope(){
    if(!reviewContext||!viewers.size)return null;
    return {context:reviewContext,turn,...resolveContext(reviewContext)};
  }
  function notifyEdition(id,v) {
    for (const res of viewers) if(!res.destroyed&&!res.writableNeedDrain)res.write(JSON.stringify({id,v})+'\n');
  }
  // The connector can verify the displayed record, never borrow browser
  // credentials. Serialize a conversation edit with switching the form.
  function inspectPanel(edit) {
    if(busy||borrowed)throw Error();
    const scope={live:liveScope(),turn};
    if(!edit)return {scope};
    const lock=borrowed=Promise.withResolvers();
    return {scope,release(changed){
      if(borrowed!==lock)return;
      borrowed=undefined;
      lock.resolve();
      if(changed)notifyEdition();
    }};
  }
  // A WorkBuddy link opens just one navigation. It is not the credential
  // used for API requests. Only the navigated HTML receives that value.
  function issueEntry({id='',life,embedded=false,context}={}) {
    if (!reviewMode || !book) throw Error('未启用 WorkBuddy 审阅页。');
    if(id) pointers.assertLife(id,life);
    const key=randomBytes(32).toString('hex');
    for(const [k,item] of entryLinks) if(item.until<=Date.now())entryLinks.delete(k);
    if(entryLinks.size>=16)entryLinks.delete(entryLinks.keys().next().value);
    entryLinks.set(key,{id,life,embedded,context,until:Date.now()+120000});
    return origin+'/?open='+key;
  }
  const logger = createRuntimeLogger();
  const hooks = {onLog:logger.onLog, rememberSecret:logger.rememberSecret};
  logger.rememberSecret(secret);
  store ??= createCredentialStore(hooks);
  // The desktop profile and a host-supplied window key have different lifetimes.
  const desktop=standalone && (await import('./desktop-provider.mjs')).createDesktopProvider({
    store:aiKeyStore===undefined&&!localAppData?null:aiKeyStore,rememberSecret:logger.rememberSecret,
  });
  if (!desktop && !aiKeyStore && localAppData && ['win32','darwin'].includes(process.platform)) {
    aiKeyStore=createAiKeyStore({...hooks,filePath:process.platform==='win32' ?
      path.join(localAppData,'InELNAssistant','campus-ai.dpapi.json') : undefined});
  }
  connection = {...connection, ...hooks};
  let origin, directory, current, selection, appendSelection, pending, testedConnection, aiController, busy = false;
  let aiFinished, imageDraft, lastRevision=0;
  let template = null, rulesLoaded, customAllowlist = null, allowlistLoaded;
  const overrides = {agent:null,skill:null};
  const overridePaths = {agent:localAppData && path.join(localAppData,'InELNAssistant','agent-override.md'),
    skill:localAppData && path.join(localAppData,'InELNAssistant','eln-organize-override.md')};
  const allowlistPath = localAppData && path.join(localAppData, 'InELNAssistant', 'ai-allowlist.json');
  const defaultRules = await readFile(defaultRulesFile, 'utf8');
  const defaultSkill = await readFile(skillFile, 'utf8');
  const libraryModule=libraryRoot && await import('./library-session.mjs');
  const book=libraryRoot && libraryModule.createLibrarySession(libraryRoot);
  const pointers=book?.library;
  const destination=reviewMode && pointers?destinationMemory(pointers.paths.data,
    connection.elnBase??DEFAULT_ELN_BASE,()=>pointers.invalidateAttachmentChoices()):null;
  let photoTicket,reconciliation,windowId,lastLocalSave,trashGrant;
  const batchAttempts=new WeakMap();
  const libraryActions=book && (await import('./library-actions.mjs')).createLibraryActions(book,{
    assistantFor,localReader,targets,publish,scanOptions,rulesState,session:()=>testedConnection?.authSession,
    checkSession:()=>checkStoredAccount(testedConnection)});
  function localInfo(){
    if(!book)return {};
    const library=book.info(imageDraft??current),item=library.active;
    if(item&&item.v===item.head&&updates?.original(testedConnection,item))item.canCompareOriginal=true;
    return {library,...(reviewMode?{reviewBook:destination?.forSession(testedConnection),sessionActive:Boolean(testedConnection)}:{})};
  }
  async function saveLocal(reason,options={}) {
    if (!book) return;
    return book.save(imageDraft??current,{reason,template,isReview:Boolean(imageDraft),
      attachments:attachments.values(),...options});
  }
  const savePoint=()=>book&&current?{...current,undo:[...current.undo]}:null;
  async function persistEdit(reason,change) {
    const previous=savePoint();
    try {
      const update=change();
      await saveLocal(reason);
      return {...update,...localInfo()};
    } catch(error) {
      if(previous)current=previous;
      throw error;
    }
  }
  const attachments = new Map();
  const append=reviewMode&&book&&createAppendService({library:pointers,current:()=>!imageDraft&&current,
    stage,release:releaseStaged,safeName:safeFileName,checkStoredAccount});
  const updates=append?createUpdateReview({deny,account:append.hint}):null;
  async function checkStoredAccount(shared) {
    if(destination?.hasAccount(shared)&&!destination.matchesAccount(shared,(await store.load())?.account))
      deny('保存账号已变化，请重新选择记录本和附件。',409);
  }
  const fileContext=scope=>({
    id:current.local.id,head:current.local.head,life:current.local.life,scope,source:current.local.source,
    filename:current.filename,pages:current.pictures?.pages,refs:current.local.attachments,attachments
  });
  async function attachmentChoice(body) {
    if(!destination||imageDraft||!current?.local||body.sourceId!==current.sourceId||
       body.revision!==current.revision||!sameBook(body.lastBook,body.lastBook))
      deny('当前稿件或保存位置已变化，请重新打开后核对。',409);
    const {id,v,head}=current.local,entry=pointers.assertLife(id,current.local.life);
    if(entry.head!==head||v!==head||entry.protected||entry.held||entry.delivery)
      deny('附件选择仅适用于当前待审版本。',409);
    // A namesake never preselects a notebook. Once the user selects the
    // exact book from this session's list, recover only this record's picks.
    if(entry.previous||entry.replaced) {
      const chosen=selection?.type==='new' && selection.shared===testedConnection &&
        uniqueBook(selection.books,body.lastBook.id);
      if(!chosen||!sameBook(newBook(chosen),body.lastBook))
        deny('有同名记录，请先选择并核对保存位置。',409);
    }
    await checkStoredAccount(testedConnection);
    const subject=testedConnection?{shared:testedConnection}:{account:(await store.load())?.account};
    const scope=await destination.attachmentScope(body.lastBook,subject);
    if(!scope) {
      if(body.choice!==undefined)deny('保存位置已变化，请重新核对附件。',409);
      return {available:false};
    }
    const ctx=fileContext(scope);
    pointers.assertLife(ctx.id,ctx.life);
    if(body.choice===undefined)return {available:true,...readAttachmentChoices(pointers,ctx)};
    return {available:true,...writeAttachmentChoices(pointers,ctx,body.choice)};
  }
  async function checkFiles(job) {
    const {body,chosen,shared}=job;
    const pick={rev:body.attachmentRev,attachSource:body.attachSource===true||body.attachDocx===true,attachmentIds:body.attachmentIds};
    const stored=pointers.attachmentChoices(current.local.id);
    if(pick.rev===undefined&&stored&&(job.reuse||chosen&&stored.scope===await destination.attachmentScope(newBook(chosen),{shared})))
      deny('附件选择已更新，请重新打开这份记录核对。',409);
    if(pick.rev!==undefined) {
      const scope=chosen&&await destination.attachmentScope(newBook(chosen),{shared});
      if(!scope)deny('保存位置已变化，请先核对附件。',409);
      await verifyAttachmentChoices(pointers,fileContext(scope),pick);
    } else if(pick.attachSource||pick.attachmentIds.length) {
      await verifyAttachmentFiles(fileContext(),pick);
    }
  }
  const staged = new Set();
  function allowlistError() {
    return new GuiError('本机 AI 白名单配置文件（ai-allowlist.json）格式无效，请修正后重试或点击“恢复默认白名单”。');
  }
  async function allowlistState() {
    if (!allowlistLoaded) allowlistLoaded = (async () => {
      if (!allowlistPath) return;
      let raw;
      try { raw = await readFile(allowlistPath, 'utf8'); }
      catch (error) { if (error.code === 'ENOENT') return; throw error; }
      if (Buffer.byteLength(raw, 'utf8') > 65536) throw allowlistError();
      let parsed;
      try { parsed = JSON.parse(raw); } catch { throw allowlistError(); }
      const entries = Array.isArray(parsed)
        ? parsed
        : parsed?.version === 1 && Array.isArray(parsed.allowedBaseUrls) ? parsed.allowedBaseUrls : null;
      if (!entries) throw allowlistError();
      try { customAllowlist = normalizeAllowedAiBaseUrls(entries); }
      catch (error) { throw new GuiError(error instanceof AiError ? error.message : allowlistError().message); }
    })().catch(error => { allowlistLoaded = undefined; throw error; });
    await allowlistLoaded;
    return {
      allowedBaseUrls: customAllowlist ?? DEFAULT_ALLOWED_AI_BASE_URLS,
      custom: customAllowlist != null,
      defaultAllowedBaseUrls: DEFAULT_ALLOWED_AI_BASE_URLS,
    };
  }
  async function changeAllowlist(body) {
    if (body.reset === true) {
      if (body.saveLocal === true) {
        if (!allowlistPath) deny('未找到本机用户配置目录，无法保存本机白名单。');
        await rm(allowlistPath, {force:true});
      }
      customAllowlist = null;
      allowlistLoaded = Promise.resolve();
      return allowlistState();
    }
    let entries;
    if (Array.isArray(body.allowedBaseUrls)) entries = body.allowedBaseUrls;
    else if (typeof body.text === 'string') {
      if (Buffer.byteLength(body.text, 'utf8') > 65536) deny('白名单文本不能超过 64 KiB。');
      entries = body.text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
    } else {
      deny('请提供有效的白名单地址列表。');
    }
    let normalized;
    try { normalized = normalizeAllowedAiBaseUrls(entries); }
    catch (error) { deny(error instanceof AiError ? error.message : '白名单地址格式无效。'); }
    if (body.saveLocal === true) {
      if (!allowlistPath) deny('未找到本机用户配置目录，无法保存本机白名单。');
      await mkdir(path.dirname(allowlistPath), {recursive:true});
      const tmp = allowlistPath + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(tmp, JSON.stringify({version:1, allowedBaseUrls:normalized}, null, 2) + '\n', {flag:'wx', mode:0o600});
        await rename(tmp, allowlistPath);
      } finally { await rm(tmp, {force:true}); }
    }
    customAllowlist = normalized;
    allowlistLoaded = Promise.resolve();
    return allowlistState();
  }
  function campusEndpoint(value) {
    const base=typeof value==='string' ? value.trim().replace(/\/+$/,'') : '';
    if (!DEFAULT_ALLOWED_AI_BASE_URLS.includes(base)) deny('已保存的 Key 仅限原校内地址。请切回保存时的地址。');
    return base;
  }
  function safeModel(model,key) {
    return typeof model==='string' && /^[a-zA-Z0-9_.:/+-]{1,200}$/.test(model) && (!key || !model.includes(key)) ? model : '';
  }
  async function storedKey() {
    if (!aiKeyStore) return null;
    let saved;
    try { saved=await aiKeyStore.load(); }
    catch { deny('无法解密校内 Key。请重新填写，或清除后再保存。'); }
    if (saved) logger.rememberSecret(saved.apiKey);
    return saved;
  }
  async function keyAction(route,body) {
    if (desktop) {
      if (route==='/api/ai-key/save') return desktop.save(body);
      return route==='/api/ai-key/clear' ? desktop.clear() : desktop.status();
    }
    const source=aiKeyStore?.temporary?{temporary:true,available:false}:{available:true};
    if (!aiKeyStore) {
      if (route==='/api/ai-key/status') return {saved:false,available:false};
      deny('当前系统无法加密保存 Key，可在本次使用时填写。');
    }
    if (route==='/api/ai-key/clear') {
      await aiKeyStore.clear();
      return {saved:false,...source};
    }
    let value;
    if (route==='/api/ai-key/save') {
      if (aiKeyStore.temporary) deny('当前使用本机文件，只在本次窗口载入。');
      const baseUrl=campusEndpoint(body.baseUrl);
      const apiKey=typeof body.apiKey==='string' ? body.apiKey.trim() : '';
      if (!/^[\x21-\x7e]{1,8192}$/.test(apiKey)) deny('请输入有效的校内 API Key。');
      logger.rememberSecret(apiKey);
      value={baseUrl,apiKey,model:safeModel(body.model,apiKey)};
      await aiKeyStore.save(value);
    } else if (await aiKeyStore.has()) value=await storedKey();
    if (!value) return {saved:false,...source};
    // Do not send the key or even a prefix or suffix back to the browser.
    return {saved:true,...source,baseUrl:campusEndpoint(value.baseUrl),model:safeModel(value.model,value.apiKey)};
  }
  async function assistantFor(config) {
    if (desktop) config=await desktop.resolve(config);
    if(config?.provider==='external') {
      const params=networkConfig(config);
      if (!desktop && aiKeyStore && (await storedKey())?.apiKey===params.apiKey) deny('此地址需要独立的 Key，不能使用其他地址保存的 Key。');
      logger.rememberSecret(params.apiKey);
      return aiFactory({...params,...hooks});
    }
    const {enabled,model,campusOnly,reasoningEffort='auto'}=config ?? {};
    if (!reasoningChoices.includes(reasoningEffort)) deny('请选择可用的思考强度。');
    if (reasoningEffort==='none' && model!=='deepseek-v4-flash') deny('此模型不能关闭思考，请选择自动。');
    const baseUrl=campusOnly===true ? campusEndpoint(config.baseUrl) : config?.baseUrl;
    const allowedBaseUrls=campusOnly===true ? DEFAULT_ALLOWED_AI_BASE_URLS : (await allowlistState()).allowedBaseUrls;
    let apiKey=config?.apiKey;
    if (config?.useSavedKey===true) {
      const base=campusEndpoint(config.baseUrl);
      if (apiKey || !allowedBaseUrls.includes(base)) deny('请选择已保存 Key 对应的地址。');
      const saved=await storedKey();
      if (!saved || saved.baseUrl!==base) deny('此地址未保存 Key，请重新填写或切回原地址。');
      apiKey=saved.apiKey;
    }
    logger.rememberSecret(apiKey);
    const pictureModel=campusOnly===true ? config.visionModel : undefined;
    if(pictureModel!==undefined && (typeof pictureModel!=='string' || !/^[a-zA-Z0-9_.:/@+-]{1,200}$/.test(pictureModel) ||
        (apiKey && pictureModel.includes(apiKey))))deny('请填写有效的图片模型 ID。');
    const assistant=aiFactory({enabled,model,baseUrl,apiKey,allowedBaseUrls,reasoningEffort,
      ...(pictureModel?{explicitVisionModel:pictureModel}:{}),
      workflow:campusOnly===true?'adaptive':'classic',...hooks});
    if(campusOnly===true && config.backup) {
      if(config.backup.provider!=='external'||String(config.backup.apiKey).trim()===String(apiKey).trim())
        deny('备用服务需使用独立的外部 Key。');
      return textFallback(assistant,()=>assistantFor(config.backup));
    }
    return assistant;
  }
  async function rulesState() {
    if (!rulesLoaded) rulesLoaded = (async () => {
      for (const [key,filename] of Object.entries(overridePaths)) {
        if (!filename) continue;
        try { overrides[key] = await readFile(filename, 'utf8'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    })().catch(error => { rulesLoaded = undefined; throw error; });
    await rulesLoaded;
    return { rules: overrides.agent ?? defaultRules, custom: overrides.agent != null, defaultRules,
      skill:overrides.skill ?? defaultSkill,customSkill:overrides.skill!=null,tools:recordTools };
  }
  async function changeRules(body) {
    await rulesState();
    const target=body.target ?? 'agent';
    if (!['agent','skill'].includes(target)) deny('只能调整通用规则或整理技能。');
    const overridePath=overridePaths[target];
    const value = body.reset === true ? null : body.rules;
    if (body.reset !== true && (typeof value !== 'string' || !value.trim() || value.length > 65536)) deny('规范必须为 1 至 65536 字的文本。');
    if (body.saveLocal === true) {
      if (!overridePath) deny('未找到本机用户配置目录，无法保存本机规范。');
      if (value === null) await rm(overridePath, {force:true});
      else {
        await mkdir(path.dirname(overridePath), {recursive:true});
        const tmp = overridePath + '.' + randomUUID() + '.tmp';
        try {
          await writeFile(tmp, value, {flag:'wx', mode:0o600});
          await rename(tmp, overridePath);
        } finally { await rm(tmp, {force:true}); }
      }
    }
    overrides[target] = value;
    return rulesState();
  }
  function previewBlocks(bundle) {
    const blocks = bundleToBlocks(bundle);
    // The bundle already carries the image bytes once.
    blocks.media = blocks.media.map(({base64, ...descriptor}) => descriptor);
    return blocks;
  }
  function state(blocks) {
    const logSummary = logger.summary();
    if (imageDraft) return {current:false,imageReview:publicReview(imageDraft),template,logSummary,...localInfo()};
    if (!current) return {current:false, template, logSummary,...localInfo()};
    blocks ??= previewBlocks(current.bundle);
    return {current:true, name:current.name, revision:current.revision, sourceId:current.sourceId, logSummary,
      ...(append&&current.local?{append:append.status(current.local.id)}:{}),
      bundle:current.bundle, blocks, ...presentation(current.bundle,blocks), issues:reviewIssues(current.bundle),
      canUndo:current.undo.length > 0, ...(current.pictures?{pictures:publicReview(current.pictures)}:{}),
      resume:current.checkpoint?.progress ?? null,
      ...localInfo(),...(book?{notes:current.notes??'',chatDraft:current.chatDraft??'',scope:current.scope??'all',incomplete:needsReview()}:{}),
      history:current.history, template, attachments:[...attachments].map(([id, file]) => ({id,name:path.basename(file),
        ...(book || current.restoredAttachments?.has(id)?{restored:true}:{})}))};
  }
  // Checkpoints are single-session capabilities. The review flag belongs to
  // the document and must survive edits, restarting, and undoing a full pass.
  const needsReview=()=>Boolean(current.incomplete || current.checkpoint);
  function remember() {
    current.undo.push({bundle:current.bundle,incomplete:needsReview()});
    if (current.undo.length > 30) current.undo.shift();
    selection = pending = null;
  }
  function checkRevision(revision) {
    if (revision !== undefined && revision !== current.revision) deny('预览内容已变更，请先核对最新预览后再操作。',409);
  }
  function setBundle(bundle,incomplete=needsReview()) {
    reconciliation=null;
    current.incomplete=incomplete;
    current.checkpoint = null;
    current.bundle = bundle;
    current.revision++;
  }
  function editedBundle(input) {
    if (!input) return current.bundle;
    const {title, keywords, rows} = edits(input);
    if (title === current.bundle.metadata.title && keywords === current.bundle.metadata.keywords &&
        isDeepStrictEqual(rows,current.bundle.materialsRows)) return current.bundle;
    return {...current.bundle, metadata:{...current.bundle.metadata,title,keywords}, materialsRows:rows};
  }
  function applyForm(input) {
    const bundle = editedBundle(input);
    if (bundle === current.bundle) return;
    remember();
    setBundle(bundle);
  }
  async function stage(name) {
    if (!directory) directory = await mkdtemp(path.join(workRoot, '.ineln-work-'));
    const id = randomUUID();
    const folder = path.join(directory, id);
    await mkdir(folder);
    const filename = path.join(folder, name);
    let handle;
    try { handle = await open(filename,'wx',0o600); }
    catch (error) {
      await rmdir(folder).catch(cleanup => { if (cleanup.code !== 'ENOTEMPTY') throw cleanup; });
      throw error;
    }
    staged.add(filename);
    return {id, filename, handle};
  }
  async function discardStaged(filename) {
    if (!staged.has(filename)) return;
    await unlink(filename).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(path.dirname(filename)).catch(error => { if (error.code !== 'ENOENT') throw error; });
    staged.delete(filename);
  }
  function importLog(name, bytes, bundle, blockCount) {
    const warningCount = bundle.auditNotes.length;
    emitLog(logger.onLog,warningCount ? 'warn' : 'info','gui.import',{
      extension:path.extname(name).toLowerCase(),bytes,blockCount,attachmentCount:attachments.size,imageCount:bundle.media.length,warningCount,
    });
  }
  function resetSource() {
    turn++;
    trashGrant=undefined;
    if(append)void append.clear();
    updates?.clear();
    const previous = [current?.filename, ...attachments.values()].filter(Boolean);
    lastRevision=current?.revision ?? lastRevision;
    current=null;
    selection = appendSelection = pending = photoTicket = reconciliation = lastLocalSave = null;
    attachments.clear();
    return previous;
  }
  async function releaseStaged(previous) {
    for (const file of previous) {
      try { await discardStaged(file); }
      catch { /* A locked old staging folder will be retried when the session closes. */ }
    }
  }
  // A reloaded document has no unsaved form to protect. If another window
  // moved or restored the row while disconnected, start at home, never on a
  // replacement queue item. A live, dirty editor still gets a 409 on save.
  function resumeSource() {
    const local=(imageDraft??current??photoTicket)?.local;
    if(!local||!pointers)return local;
    const head=pointers.backupHead(local.id);
    if(!head.removed&&head.life===local.life)return local;
    imageDraft=undefined;
    template=null;
    libraryActions.disarm();
    void releaseStaged(resetSource());
  }
  async function replaceSource(bundle, filename, name, bytes, pictures) {
    const blocks = previewBlocks(bundle);
    const next={bundle,filename,name,sourceId:randomUUID(),history:[],undo:[],pictures,local:pictures?.local};
    if(book) await book.save(next,{reason:pictures?'核对完成，进入预览':'导入预览',template});
    const previous=resetSource();
    current = {...next,revision:lastRevision+1};
    imageDraft=undefined;
    await releaseStaged(previous);
    importLog(name,bytes,bundle,allBlocks(blocks).length);
    return state(blocks);
  }
  async function restoreLocal(body) {
    const {entry,stage:kind,state:saved,local}=book.load(body.id,body.v);
    if(entry.life!==body.life)deny('这份记录的状态已变化，请从记录库重新打开。',409);
    if (body.head!==undefined && entry.head!==body.head) deny('该记录已有更新，请重新选择。',409);
    // Stage and validate *before* releasing the current working copy.
    let next,review,ticket;
    const waiting=[],newAttachments=new Map();
    try {
      if(kind==='photos') ticket={ticket:randomUUID(),local,...book.images(entry.id,local.v)};
      else if(kind==='review') {
        review={...saved.pictures,id:randomUUID(),local};
      } else {
        const bundle=saved.bundle;
        previewBlocks(bundle);
        const materialize=async ref=>{
          const file=await book.materialize(ref,name=>stage(safeFileName(name)));
          waiting.push(file.filename);
          return file;
        };
        const source=saved.source?await materialize(saved.source):null;
        for(const ref of saved.attachments??[]) {
          const {id,filename}=await materialize(ref);
          newAttachments.set(id,filename);
        }
        next={bundle,filename:source?.filename,name:saved.name,local,sourceId:randomUUID(),history:saved.history??[],undo:[],
          pictures:saved.pictures&&{...saved.pictures,id:randomUUID()},notes:saved.notes??'',chatDraft:saved.chatDraft??'',scope:saved.scope??'all',
          incomplete:saved.incomplete===true,restoredAttachments:new Set(newAttachments.keys())};
      }
    } catch(error) { await releaseStaged(waiting);throw error; }
    pointers.assertLife(local.id,local.life);
    await releaseStaged(resetSource());
    // Only the same human review window can keep a verified new-book
    // destination. Draft IDs, selected files and update grants never carry.
    if(!reviewMode||body.continueReview!==true||!destination?.forSession(testedConnection))testedConnection=null;
    libraryActions.disarm();
    template=saved.template??null;
    imageDraft=review;
    if (reviewMode && body.userSelection===true && local.v===entry.head) book.library.remember(entry.id,local.v);
    if (next) {
      current={...next,revision:lastRevision+1};
      for (const [id,filename] of newAttachments) attachments.set(id,filename);
    }
    if(ticket) {
      photoTicket={ticket:ticket.ticket,local};
      return {...state(),queued:{ticket:ticket.ticket,pages:ticket.pages,label:entry.label,id:local.id,v:local.v,
        ...(local.life?{life:local.life}:{})}};
    }
    return state();
  }
  async function libraryAction(route,body,res) {
    if(!book) deny('请从实验记录库的启动入口打开助手。',404);
    if(route==='trash-preview'||route==='trash'||route==='untrash'){
      const grant=trashGrant;
      trashGrant=undefined;
      const {id,v}=body;
      const invalid=()=>deny('本次清理确认已失效，请回到记录库重新选择。',409);
      if(!windowId||typeof id!=='string'||!Number.isSafeInteger(v)||v<1)invalid();
      if(route==='trash-preview'){
        const {stamp,summary}=pointers.trashPreview(id,v,body.life);
        const token=randomUUID();
        trashGrant={stamp,token,id,v,windowId,turn,until:Date.now()+5*60000};
        return {token,summary};
      }
      if(body.confirmed!==true)invalid();
      if(route==='untrash'){
        const record=pointers.untrash(id,v,body.life);
        libraryActions.disarm();
        notifyEdition();
        return {record};
      }
      if(!grant||grant.id!==id||grant.v!==v||body.token!==grant.token||
          grant.windowId!==windowId||grant.turn!==turn||grant.until<=Date.now())invalid();
      const local=(imageDraft??current??photoTicket)?.local;
      const record=pointers.trash(id,v,grant.stamp);
      const closed=local?.id===id;
      libraryActions.disarm();
      if(closed){
        imageDraft=undefined;
        template=null;
        await releaseStaged(resetSource());
      }
      notifyEdition();
      return {record,closed};
    }
    if(route==='open') return restoreLocal(body);
    if(['history','photos','compare','reference','namesake'].includes(route))pointers.assertLife(body.id,body.life);
    if(route==='attachment-choice'&&reviewMode)return attachmentChoice(body);
    if(route==='leave' && reviewMode){
      const local=(imageDraft??current??photoTicket)?.local;
      if(!local||local.id!==body.id||local.v!==body.v||local.life!==body.life)deny('当前稿件已变化，请重新核对。',409);
      // Exit the completed round without leaving an invisible conversation
      // target. History and the user's unfinished cursor stay in the library.
      imageDraft=undefined;
      template=null;
      await releaseStaged(resetSource());
      return {closed:true};
    }
    if(route==='copy'||route==='photo-copy'||route==='work-copy') {
      if (!current || imageDraft || current.sourceId!==body.sourceId || current.revision!==body.revision) deny('请重新选择预览。',409);
      const {entry,state:source}=book.load(current.local.id,current.local.v);
      if(current.local.life!==entry.life)deny('这份记录已恢复，请重新打开。',409);
      const reuseReference=route==='work-copy';
      if(reuseReference&&(!current.local.protected||!entry.protected||entry.head!==current.local.head))
        deny('请先打开只读复核参照。',409);
      const photosOnly=route==='photo-copy';
      if(photosOnly && !source.photos?.length) deny('这份记录没有独立投递的照片。',409);
      const label=entry.label+(photosOnly?' · 照片核对稿':' · 工作副本');
      const copy=photosOnly?{name:label,photos:source.photos,source:null,attachments:[],history:[]}:source;
      const reference=entry.protected?{id:entry.id,v:current.local.v}:source.reference;
      if(reference)copy.reference=reference;
      else if(photosOnly)copy.copyOrigin={id:entry.id,v:current.local.v};
      const created=pointers.save({state:copy,label,reuseReference,from:current.local,stage:photosOnly?'photos':'preview',
        guardCopy:reviewMode&&body.guardCopy===true,createAnother:body.createAnother===true,copyIds:body.copyIds,
        reason:photosOnly?'从对照图单独核对':'复制本机版本',origin:'copy'});
      const {id,head,life}=created.entry;
      return restoreLocal(reuseReference?{id,head,life,userSelection:true,continueReview:true}:{id,life});
    }
    if(route==='inbox') {
      if(body.confirmed!==true || !(body.folder===null || typeof body.folder==='string')) deny('请确认投递文件夹。');
      const {setInboxFolder}=await import('./library-store.mjs');
      return {inbox:setInboxFolder(libraryRoot,body.folder)};
    }
    if(route==='backup') return {backup:await book.backup()};
    if(route==='folder') {
      if(!['win32','darwin'].includes(process.platform) || !['inbox','backups'].includes(body.location)) deny('请选择投递或备份目录。');
      const file=body.location==='inbox'?pointers.paths.inbox:book.backupFolder();
      const systemRoot=process.env.SystemRoot||'C:\\Windows';
      const child=process.platform==='darwin' ?
        launchFolder('/usr/bin/open',[file],{detached:true,shell:false,stdio:'ignore',cwd:'/'}) :
        launchFolder(path.join(systemRoot,'explorer.exe'),[file],{detached:true,shell:false,stdio:'ignore',windowsHide:false,cwd:systemRoot});
      await once(child,'spawn');
      child.unref();
      return {opened:true};
    }
    if(route==='acknowledge') {
      if(body.confirmed!==true || !reconciliation || body.token!==reconciliation.token ||
         (reconciliation.manualTarget && body.confirmedTarget!==reconciliation.target) ||
         testedConnection!==reconciliation.shared || current?.local?.id!==reconciliation.id ||
         body.revision!==current.revision || current.revision!==reconciliation.revision ||
         current.local.v!==reconciliation.v || current.local.head!==reconciliation.head ||
         pointers.record(current.local.id).head!==reconciliation.head)
        deny('请用当前账号和版本重新只读核对同一页面。',409);
      const {id,version,target,head}=reconciliation;
      reconciliation=null;
      pointers.acknowledge(id,version,target,head);
      return localInfo();
    }
    if(route==='save'||route==='fork') {
      const local=(imageDraft??current)?.local;
      if(local)pointers.assertLife(local.id,local.life);
      const fork=route==='fork';
      // A lost HTTP acknowledgement must not turn one local edit into two
      // versions. Keep only the last digest and its exact live source.
      const stamp=reviewMode&&!fork?body.saveStamp:undefined;
      const owner=()=>imageDraft??current;
      const receipt=()=>({...localInfo(),...(current&&!imageDraft?{revision:current.revision,canUndo:current.undo.length>0,
        incomplete:needsReview(),resume:current.checkpoint?.progress??null}:{})});
      let hash;
      if(stamp!==undefined){
        if(!Number.isSafeInteger(stamp)||stamp<=0)deny('本机保存标记无效。');
        hash=createHash('sha256').update(JSON.stringify(body)).digest('hex');
        if(lastLocalSave&&stamp<=lastLocalSave.stamp){
          const done=lastLocalSave,item=owner();
          if(stamp===done.stamp&&hash===done.hash&&windowId===done.windowId&&item===done.item&&
             item.local.v===done.v&&item.revision===done.revision){
            // A later edit from another process does not undo the prior
            // acknowledgement. Preserve our base, report the actual head.
            const result=receipt();
            result.library.active.head=pointers.record(item.local.id).head;
            return result;
          }
          deny('当前稿件已变化，请重新核对。',409);
        }
      }
      if (imageDraft) {
        if(body.id!==imageDraft.id || body.version!==imageDraft.version) deny('核对稿已变更，请刷新工作台。',409);
        const next={...imageDraft,draft:libraryModule.pendingAnswers(imageDraft,body)};
        await book.save(next,{reason:'核对中的修改',isReview:true,template,fork});
        imageDraft=next;
      } else {
        if (!current || body.sourceId!==current.sourceId || body.revision!==current.revision) deny('当前预览已变更，请刷新工作台。',409);
        const scope=chatScopes.includes(body.scope)?body.scope:'all';
        const bundle=editedBundle(body.edits);
        await saveLocal('预览中的修改',{bundle,notes:body.notes,chatDraft:body.chatDraft,scope,fork});
        if(bundle!==current.bundle) { remember();setBundle(bundle); }
      }
      // A fork is a different source. Rotate IDs, drop old account/target
      // capabilities and return unchecked copies of any attachments.
      if(fork) return restoreLocal({id:(imageDraft??current).local.id});
      if(stamp!==undefined){
        const item=owner();
        lastLocalSave={stamp,hash,windowId,item,v:item.local.v,revision:item.revision};
      }
      return receipt();
    }
    if (route==='prepare'||route==='deliver') return imageTask(res,signal=>libraryActions.handle(route,body,{signal}));
    return libraryActions.handle(route,body);
  }
  function publicReview({pages,local,...review}) {
    return {...review,count:pages.length};
  }
  async function imageTask(res,work) {
    const controller=new AbortController(), completion=Promise.withResolvers();
    const cancel=()=>controller.abort();
    aiController=controller;
    aiFinished=completion.promise;
    res.once('close',cancel);
    try {
      const result=await work(controller.signal);
      if (controller.signal.aborted) deny('已停止识别，本轮未应用。');
      return result;
    } catch (error) {
      if (controller.signal.aborted) deny('已停止识别，本轮未应用。');
      throw error;
    } finally {
      res.off('close',cancel);
      aiController=aiFinished=undefined;
      completion.resolve();
    }
  }
  async function askAboutPictures(body,input,signal) {
    if (!selectedService(body.ai) ||
        (input.pages?body.shareImages!==true:body.shareText!==true)) deny('请确认发送范围和 AI 服务地址。');
    const assistant=await assistantFor(body.ai);
    let reviewMethod=body.ai.provider==='external'?'external':'campus';
    const answer=await assistant.reviewImage(input,{signal,onProgress:event=>{
      if(event.type==='provider_fallback')reviewMethod='external';
    }});
    return {answer,reviewMethod};
  }
  async function handlePictures(route,body,res) {
    if (route==='/api/images/read') {
      if (imageDraft) deny('已有一份图片正在核对。请刷新后继续或放弃该稿。',409);
      if(body.ticket && body.ticket!==photoTicket?.ticket) deny('图片分组已过期，请重新打开。',409);
      const next=await imageTask(res,signal=>readPictureDraft(body,{assistantFor,signal,localReader,allowLocal:Boolean(book)}));
      if(body.ticket) next.local=photoTicket.local;
      if(book) await book.save(next,{reason:'首次识图',isReview:true,template});
      imageDraft=next;
      photoTicket=null;
      pending=selection=null;
      return {imageReview:publicReview(imageDraft),...localInfo()};
    }
    if (!imageDraft || body.id!==imageDraft.id || body.version!==imageDraft.version) {
      deny('这份图片核对稿已变更。请刷新工作台再继续。',409);
    }
    if (route==='/api/images/reread' && book) {
      if(body.mode!=='vision') deny('请明确选择 AI 重新识图。');
      const next=await imageTask(res,signal=>readPictureDraft({...body,pages:imageDraft.pages},
        {assistantFor,signal,localReader,allowLocal:false}));
      next.local=imageDraft.local;
      await book.save(next,{reason:'重新识图',isReview:true,template,force:true});
      imageDraft=next;
      return {imageReview:publicReview(imageDraft),...localInfo()};
    }
    if (route==='/api/images/discard') {
      imageDraft=undefined;
      return state();
    }
    if (route==='/api/images/check') {
      const applied=applyResponses(imageDraft,body),notes=checkNotes(body.notes??imageDraft.notes);
      const review=await imageTask(res,async signal=>{
        const {answer,reviewMethod}=body.shareText===true ? await askAboutPictures(body,{...applied,notes},signal):{};
        return {...inspectReview({...applied,answer}),reviewMethod};
      });
      const next={...imageDraft,version:imageDraft.version+1,draft:undefined,notes,...applied,...review};
      if(book) await book.save(next,{reason:'应用核对回答',isReview:true,template});
      imageDraft=next;
      return {imageReview:publicReview(imageDraft),...localInfo()};
    }
    if (route==='/api/images/confirm') {
      if (imageDraft.questions.length || body.confirmed!==true) deny('请先逐项处理疑问并确认核对稿。',409);
      const text=checkText(body.text);
      const bundle=compileTextBuffer(text,{fileName:'图片记录.txt',titlePlaceholder:true,fromPicture:true,resultsOnly:imageDraft.resultsOnly});
      const pictures={...imageDraft,text,notes:checkNotes(body.notes??imageDraft.draft?.notes??imageDraft.notes),draft:undefined};
      if(book) await book.save(pictures,{reason:'确认前核对稿',isReview:true,template});
      const bytes=pictures.pages.reduce((n,url)=>n+Buffer.byteLength(url.slice(url.indexOf(',')+1),'base64'),0);
      return replaceSource(bundle,undefined,'图片记录 · '+pictures.pages.length+' 张',bytes,pictures);
    }
    deny('请求路径无效。',404);
  }
  // Only materialize reviewed copies for an explicitly selected attachment.
  // Clean them up after this attempt, including an MFA or failed readback.
  async function withPictureFiles(enabled,send) {
    if (!enabled) return send([]);
    const files=[];
    try {
      for (const [i,page] of current.pictures.pages.entries()) {
        const content=Buffer.from(page.slice(page.indexOf(',')+1),'base64');
        const tag=createHash('sha256').update(content).digest('hex').slice(0,12);
        const {filename,handle}=await stage('记录图-'+(i+1)+'-'+tag+(page.startsWith('data:image/png;')?'.png':'.jpg'));
        files.push(filename);
        await handle.writeFile(content).finally(()=>handle.close());
      }
      return await send(files);
    } finally { await releaseStaged(files); }
  }
  async function importText(body) {
    if (typeof body.text !== 'string' || !body.text.trim()) deny('请先输入实验流水账。');
    const name = safeFileName(body.fileName ?? '实验流水账.txt');
    if (!/\.(?:md|txt)$/i.test(name)) deny('粘贴记录的文件名应为 .txt 或 .md。');
    const bundle = compileTextBuffer(body.text, {fileName:name,titlePlaceholder:!body.fileName});
    const {filename,handle} = await stage(name);
    try { await handle.writeFile(body.text).finally(() => handle.close()); }
    catch (error) { await discardStaged(filename); throw error; }
    return replaceSource(bundle, filename, name, Buffer.byteLength(body.text));
  }
  async function receiveFile(req, kind) {
    const name = uploadName(req);
    if (kind !== 'attachment' && !/\.(?:docx|pdf|txt|md)$/i.test(name)) deny('请选择 Word、PDF、TXT 或 Markdown 文件。');
    const {id, filename, handle} = await stage(name);
    let size = 0;
    const limit = kind === 'attachment' ? 512 * MiB : 256 * MiB;
    try {
      const limiter = new Transform({ transform(chunk, encoding, callback) {
        size += chunk.length;
        callback(size > limit ? new GuiError('文件超过单次导入限制。', 413) : null, chunk);
      } });
      await pipeline(req, limiter, handle.createWriteStream());
      const stamp = Number(req.headers['x-last-modified']);
      if (stamp > 0 && Number.isFinite(stamp)) {
        await utimes(filename, new Date(), new Date(stamp));
      }
      if (kind === 'attachment') {
        attachments.set(id, filename);
        const ext = path.extname(name).toLowerCase();
        emitLog(logger.onLog,'info','gui.attachment',{extension:logExtension(ext),
          bytes:size,attachmentCount:attachments.size});
        return { id, name, size };
      }
      const bundle = compileRecord(await readFile(filename), name);
      if (kind === 'template') {
        const doc = bundleToBlocks(bundle);
        const blocks = allBlocks(doc);
        const summary = extractTemplateSummary(bundle, name);
        template = {name, summary, headingCount:blocks.filter(b => b.kind === 'heading').length,
          tableCount:blocks.filter(b => b.kind === 'table').length};
        await discardStaged(filename);
        importLog(name,size,bundle,blocks.length);
        return template;
      }
      return await replaceSource(bundle, filename, name, size);
    } catch (error) {
      await discardStaged(filename);
      if (error instanceof GuiError) throw error;
      deny(kind === 'attachment' ? '无法读取附件。' : '无法导入文档，请确认格式有效且未加密。');
    }
  }
  // Pin both the attempted write and the local edition that requested the
  // comparison. A same-name draft or a new attempt cannot inherit its ticket.
  function receiptEntry(pin) {
    const entry=pointers.record(pin.id);
    if(current?.local?.id!==pin.id || current.local.v!==pin.v || current.local.head!==pin.head ||
       entry.head!==pin.head || entry.expId!==pin.expId || entry.sentVersion!==pin.sentVersion ||
       !['sending','uncertain'].includes(entry.delivery))
      deny('保存状态已变化，请重新打开待核对的记录。',409);
    return entry;
  }
  async function finish(job) {
    const { shared, body, options } = job;
    if(reviewMode&&book)await checkStoredAccount(shared);
    if (!options || job.recheck) {
      let result;
      try { result = await targets(shared); } catch (error) {
        if (error instanceof AuthError) throw error;
        if (shared.client) deny('Cookie 无法读取鹰谷记录本，请核对站点连接并重新粘贴当前会话的 Cookie。', 401);
        deny('读取记录本或草稿失败，请检查登录状态。', 502);
      }
      if (result.mfaRequired) {
        if (!shared.authSession) deny('会话已过期，请重新登录。', 401);
        pending = {...job, challenge:result};
        return publicChallenge(result);
      }
      const drafts = result.drafts.filter(draft => !/^(已签署?|已锁定|已归档|signed|locked|archived)$/i.test(draft.status?.trim()));
      if (job.testConnection) {
        testedConnection = shared;
        // The authentication request already returned the full book list.
        // Only this trusted response can be used to seed a batch selection.
        const batchList=reviewMode&&book&&body.forBatch===true&&shared.authSession
          ?await libraryActions.handle('books',{}, {verifiedList:{authSession:shared.authSession,books:result.books}})
          :undefined;
        return { connected: true, bookCount: result.books.length, draftCount: drafts.length,
          ...(batchList?{batchList}:{}) };
      }
      if (job.reuse || options?.createNewPage) {
        const expected=job.reuse??newBook(job.chosen);
        const found=expected&&uniqueBook(result.books,expected.id);
        if (found && sameBook(newBook(found),expected) && (!job.reuse || await destination.allowed(shared,expected))) {
          return finish({...job,recheck:false,chosen:{...found},options:{createNewPage:true,bookId:found.bookId}});
        }
        // A missing, renamed or unauthorised book is a new choice, never an
        // implicit switch to another destination.
        destination?.clear();
      } else if(job.recheck && body.target.type==='draft') {
        const matches=drafts.filter(d=>String(d.expId)===String(options.expId));
        if(matches.length===1) return finish({...job,recheck:false});
      }
      testedConnection = shared;
      if(job.append){
        appendSelection={shared,drafts};
        return {appendDrafts:drafts};
      }
      selection = { shared, type: body.target.type, books:result.books.map(b=>({...b})), ids: new Set((body.target.type === 'draft' ? drafts : result.books)
        .map(item => String(body.target.type === 'draft' ? item.expId : item.bookId))) };
      return { selectTarget: true, books: result.books, drafts, ...(job.reuse||job.recheck?{reselect:true}:{}) };
    }
    checkRevision(body.revision);
    if(job.append){
      const response=await append.preview(job);
      if(response.mfaRequired){
        if(!shared.authSession)deny('会话已过期，请重新登录。',401);
        pending={...job,challenge:response};
        return publicChallenge(response);
      }
      testedConnection=shared;
      return response;
    }
    if(body.target?.type==='bound'){
      const local=current.local,entry=pointers.assertLife(local.id,local.life);
      if(shared!==testedConnection||local.v!==local.head||entry.head!==local.head||
         updates.original(shared,entry)!==options.expId||body.target.value!==options.expId)
        deny('原页或登录已变化，请重新核对保存位置。',409);
    }
    // The legacy number and draft pickers can also inspect a missing receipt.
    // Neither current form values nor newly selected attachments belong to it.
    const receipt=job.receipt;
    let sent;
    if(receipt) {
      const entry=receiptEntry(receipt);
      if(options.previewOnly!==true) deny('核对回执不能写入。',409);
      sent=book.load(entry.id,entry.sentVersion);
      if(sent.stage!=='preview'||!sent.state.bundle)deny('找不到写入时的版本，请核对鹰谷页面。',409);
    }
    const bundle = sent?.state.bundle??editedBundle(body);
    const compare=updates&&!receipt&&options.previewOnly?updates.comparison(current,job):null;
    let update,reviewMismatch;
    let attempt,result,noWrite=false,reviewedId,boundId;
    const recoverOnReadback=Boolean(reviewMode&&book&&options.createNewPage&&!options.previewOnly&&shared.authSession&&job.chosen);
    const old=current.local;
    if (book && !options.previewOnly) {
      const entry=pointers.assertLife(old.id,old.life);
      if(entry.protected) deny('这是复核参照，禁止写入。请另存为工作副本后修改。',409);
      if(entry.held) deny('此稿已移出待审。请先从更多恢复到待审。',409);
      if(entry.delivery==='reviewed')reviewedId=entry.expId;
      if(['sending','uncertain'].includes(entry.delivery)) deny('上次写入状态不明，请先核对鹰谷页面，不能重复保存。',409);
      if(options.createNewPage && entry.delivery) deny('此份记录已有保存历史，请核对原页，避免重复新建。',409);
      if(reviewMode) {
        if(old.v!==old.head||old.head!==entry.head)deny('请先打开当前最新版本，再保存到鹰谷。',409);
        if(!options.createNewPage){
          update=updates.consume(current,job,testedConnection);
          job.resolvedId=update.expId;
        }
        if(job.reuse&&(entry.previous||entry.replaced))
          deny('有同名记录，请重新打开并手动选择保存位置。',409);
        await checkFiles(job);
      }
      await saveLocal('保存到鹰谷前',{bundle,force:true});
      attempt=pointers.claim(old.id,current.local.head,options.createNewPage?'create':'update',
        reviewMode?body.attachmentRev:undefined,{life:old.life,reuseBook:Boolean(job.reuse),expId:update?.expId??options.expId});
      if(!attempt) deny('本机版本或保存状态已变更，请先核对记录库。',409);
    }
    try {
      result = await withPictureFiles(!receipt && current.pictures && body.attachSource===true,files=>publish({
      ...shared, ...options, bundle, title: bundle.metadata.title, keywords: bundle.metadata.keywords,
      ...(compare||update?{onReviewTarget:target=>{
        try{(compare??update).inspect(target);}
        catch(error){reviewMismatch=error;throw error;}
      }}:{}),
      ...(recoverOnReadback?{recoverOnReadback:true}:{}),
      ...(attempt?{onNoWrite:()=>{noWrite=true;},onTargetResolved:({expId})=>{
        if(boundId!==undefined||typeof expId!=='string'||!/^[a-zA-Z0-9_-]{1,96}$/.test(expId))deny('保存目标不明确，请核对鹰谷页面。',409);
        if(reviewMode && ((job.resolvedId && job.resolvedId!==expId) || (options.expId && String(options.expId)!==expId)))
          deny('草稿目标已变化，请重新选择。',409);
        if(reviewedId && expId!==reviewedId)deny('本次只能更新已人工核对的同一页。',409);
        pointers.outcome(attempt,'sending',expId);
        boundId=expId;
      }}:{}),
      compactSections:!receipt && body.compactSections===true, reuseExistingImages:body.reuseExistingImages===true,
      keepTargetMetadata:!receipt && body.keepTargetMetadata===true && !options.createNewPage,
      skipUnchanged:!options.createNewPage,
      attachDocx: !receipt && body.attachDocx === true, originalDocxPath: receipt?undefined:current.filename,
      attachSource: !receipt && !current.pictures && body.attachSource === true, originalSourcePath: receipt?undefined:current.filename,
      allowDuplicateAttachmentNames: !receipt && body.allowDuplicateAttachmentNames === true,
      extraAttachmentPaths: receipt?[]:[...files,...body.attachmentIds.map(id => attachments.get(id))], verify: true }));
    } catch (error) {
      if(attempt) {
        pointers.outcome(attempt,noWrite?'login':'uncertain');
      }
      if(reviewMismatch)throw reviewMismatch;
      if(update&&noWrite&&error instanceof PublicationError&&error.message.includes('目标草稿已变化'))
        deny('原页已变化，未写入。请重新查看改动。',409);
      throw error;
    }
    if(attempt) {
      if((boundId!==undefined&&result?.expId!==undefined&&boundId!==result.expId)||
          (result?.mfaRequired && options.createNewPage && boundId)||
          (result?.readbackRecovered===true&&(!recoverOnReadback||!boundId||boundId!==result.expId||deliveryResult(result)!=='verified'))){
        pointers.outcome(attempt,'uncertain');
        deny('保存目标与回读不一致。请先核对鹰谷页面，禁止重复新建。',409);
      }
      pointers.outcome(attempt,result?.mfaRequired?'login':deliveryResult(result),result?.expId);
    }
    // The publisher returns a challenge only before its first write.
    if (result?.mfaRequired && shared.authSession) {
      // Reauthentication may resume a comparison, never a previously
      // confirmed overwrite. The next click must refer to the fresh comparison.
      pending = {...job, challenge:result, resolvedId:boundId??job.resolvedId,
        ...(update?{options:{...options,previewOnly:true}}:{})};
      return publicChallenge(result);
    }
    if (options.previewOnly) {
      if (result?.previewOnly!==true || result.saved!==false) deny('未能确认只读核对结果，请先查看目标草稿。',409);
      if(receipt && (typeof result.expId!=='string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(result.expId) ||
          /^0+$/.test(result.expId) || (options.expId && String(options.expId)!==result.expId)))
        deny('目标页面与本机保存记录不一致。',409);
      const pageMismatch=Boolean(receipt?.expId && receipt.expId!==result.expId);
      const manualTarget=Boolean(receipt && !receipt.expId);
      const entry=receipt?receiptEntry(receipt):!reviewMode && book?pointers.record(current.local.id):null;
      testedConnection=shared;
      if (body.target.type==='draft') selection={shared,type:'draft',ids:new Set([String(body.target.value)])};
      reconciliation=null;
      if(entry && ['uncertain','sending'].includes(entry.delivery) && result.expId && (!entry.expId||entry.expId===result.expId)) {
        if(entry.head!==current.local.head) deny('本机记录已变化，请重新打开后核对。',409);
        reconciliation={id:entry.id,version:entry.sentVersion,target:result.expId,token:randomUUID(),shared,
          revision:current.revision,v:current.local.v,head:entry.head,manualTarget};
      }
      return {previewOnly:true,revision:current.revision,report:result,...(receipt?{submission:sent.v}:{}),
        ...(compare?{updateReview:compare.issue(result)}:{}),
        ...(pageMismatch?{pageMismatch:true}:{}),...(manualTarget?{manualTarget:true}:{}),
        ...(reconciliation?{ack:reconciliation.token}:{})};
    }
    if (!result?.verified) deny('发布未取得完整回读。请在鹰谷核对目标草稿和附件后再操作。', 409);
    if (bundle !== current.bundle) { remember(); setBundle(bundle); }
    testedConnection = shared;
    const uncertain=book && deliveryResult(result)==='uncertain';
    if(attempt&&!uncertain&&boundId===result.expId)
      updates?.rememberOriginal(shared,current.local,boundId,deliveryResult(result));
    if (destination && !uncertain && job.chosen && options.createNewPage && deliveryResult(result)==='verified') {
      // A verified receipt is final even when a different window has since
      // changed the account. Never replace that user's preferred book.
      try{await checkStoredAccount(shared);await destination.save(shared,job.chosen);}
      catch{destination.clear();testedConnection=null;}
    }
    return { published: !result.unchanged && !uncertain,...(uncertain?{uncertain:true}:{}), ...(result.unchanged ? {unchanged:true} : {}),...localInfo(),
      revision:current.revision, report: result };
  }
  function moveBlock(body) {
    if (!sections.includes(body.section) || !validBlockId(body.blockId)) deny('请选择有效的区块和目标章节。');
    const doc = bundleToBlocks(current.bundle);
    const from = sections.map(s=>doc[s+'Blocks']).find(list => list.some(b => b.id === body.blockId));
    if (!from) deny('此区块已变更，请刷新后选择。',409);
    const to = doc[body.section+'Blocks'];
    const index = from.findIndex(b=>b.id===body.blockId);
    const block = from[index];
    if (body.nativeView===true && body.direction!==undefined) {
      if (!['up','down'].includes(body.direction)) deny('段落移动方向无效。');
      const {displayLabels}=presentation(current.bundle,doc);
      // Adjacent paragraphs in the abstract may have different source roles.
      // Swap visible positions without moving structural headings or changing IDs.
      const positions=sections.filter(s=>nativeRole(s)===body.section).flatMap(s=>{
        const list=doc[s+'Blocks'];
        return list.flatMap((b,i)=>displayLabels[b.id]===''?[]:[{list,i}]);
      });
      const at=positions.findIndex(p=>p.list[p.i]===block);
      const other=positions[at+(body.direction==='up'?-1:1)];
      if (at<0 || !other) deny('段落已在栏目边界。');
      [from[index],other.list[other.i]]=[other.list[other.i],block];
      return updateBlocks(doc,body.edits);
    }
    let count=1;
    if (body.withChildren===true && block.kind==='heading') {
      while (index+count<from.length) {
        const next=from[index+count];
        if (next.kind==='heading' && next.level<=block.level) break;
        count++;
      }
    }
    if (from === to && !body.direction) { applyForm(body.edits); return state(); }
    if (body.direction!==undefined && (!['up','down'].includes(body.direction) || from!==to || count!==1)) deny('区块移动方向无效。');
    const at=from!==to ? to.length : index+(body.direction==='up'?-1:1);
    if (at<0 || from===to && at>=from.length) deny('区块已在栏目边界。');
    to.splice(at,0,...from.splice(index,count));
    return updateBlocks(doc,body.edits);
  }
  function editBlock(body) {
    if (!validBlockId(body.blockId) || typeof body.text!=='string' || body.text.length>200000) deny('请选择区块并输入有效文字。');
    const doc=bundleToBlocks(current.bundle);
    const block=allBlocks(doc).find(b=>b.id===body.blockId);
    if (!block) deny('此区块已变更，请刷新后选择。',409);
    const field=['paragraph','heading'].includes(block.kind) ? 'text' : 'caption';
    if (field==='text' && !body.text.trim()) deny('正文不能为空，请保留原文或重新编辑。');
    if (block[field]===body.text) { applyForm(body.edits); return state(); }
    block[field]=body.text;
    return updateBlocks(doc,body.edits);
  }
  function updateBlocks(doc,input) {
    const edited=editedBundle(input);
    doc.metadata=edited.metadata;
    doc.materialsRows=edited.materialsRows;
    const result=blocksToBundle(doc,edited);
    remember();
    setBundle(result.bundle);
    return {...state(),warnings:result.warnings};
  }
  async function streamAi(body, res, chat) {
    const started = performance.now();
    const controller = new AbortController();
    const {signal} = controller;
    const structure = !chat && body.mode === 'structure';
    const message = typeof body.message === 'string' && body.message.trim();
    const scope = body.scope ?? 'all';
    const ids = body.targetBlockIds ?? [];
    if (chat && (!message || !chatScopes.includes(scope) ||
        !Array.isArray(ids) || !ids.every(validBlockId))) deny('请核对对话内容、作用域与目标块编号。');
    if (!chat && body.mode && !['structure','polish'].includes(body.mode)) deny('未知的整理模式。');
    const rules=chat || structure ? await rulesState() : null;
    const context = rules ? {agentRules:rules.rules,...(structure?{skillRules:rules.skill}:{}),referenceTemplate:template?.summary ?? ''} : {};
    const mode=structure?'structure':'polish';
    const settings={mode,baseUrl:body.ai?.baseUrl?.trim(),model:body.ai?.model?.trim() ?? '',
      reasoningEffort:body.ai?.reasoningEffort ?? 'auto',campusOnly:body.ai?.campusOnly===true,
      provider:body.ai?.provider==='external'?'external':'default',
      backup:body.ai?.backup?{baseUrl:body.ai.backup.baseUrl,model:body.ai.backup.model}:null,
      routingOnly:structure && body.routingOnly===true,
      supplementalNotes:structure?body.supplementalNotes ?? '':'',...context};
    // Checkpoints never cross the local server boundary. They contain no
    // access token, only the source, accepted batches and processing settings.
    const prior=!chat && body.retry===true && body.restart!==true && current.checkpoint;
    if (body.resume===true && !prior) deny('续接进度已失效，请核对当前预览再开始整理。',409);
    if (prior && (prior.revision!==current.revision || !isDeepStrictEqual(settings,prior.settings) ||
        editedBundle(body.edits)!==current.bundle || body.ai?.enabled===false)) {
      deny('文稿、模型或整理设置已变化。请恢复原设置后续接，或选择从当前稿重新整理。',409);
    }
    // Bind continuation to the service that actually accepted the batches.
    // The access key is obtained from the current request, never a checkpoint.
    let usedBackup=Boolean(prior?.usedBackup);
    const primary=await assistantFor(body.ai);
    const assistant=usedBackup?await assistantFor(body.ai.backup):primary;
    applyForm(body.edits);
    let durable=savePoint();
    if (!chat && !prior) current.checkpoint=null;
    selection = pending = null;
    aiController = controller;
    const completion = Promise.withResolvers();
    aiFinished = completion.promise;
    let disconnected = false;
    const streamLog = (level,event) => emitLog(logger.onLog, level,event,{
      route:chat ? '/api/ai/chat-stream' : '/api/organize-stream',status:200,
      durationMs:Math.round(performance.now()-started),revision:current.revision,
    });
    const disconnect = () => {
      disconnected = true;
      streamLog('error','gui.stream_error');
      controller.abort();
    };
    res.once('close', disconnect);
    res.writeHead(200, {'Content-Type':'application/x-ndjson; charset=utf-8'});
    res.flushHeaders();
    let recorded = prior?.recorded ?? false, checkpoint;
    function commit(bundle) {
      if (!bundle || isDeepStrictEqual(bundle,current.bundle)) return;
      if (!recorded) { remember(); recorded = true; }
      setBundle(bundle);
    }
    async function send(event) {
      if (res.destroyed || res.writableEnded || signal.aborted) return;
      if(event.type==='provider_fallback')usedBackup=true;
      if (!chat && event.type === 'batch_done') {
        commit(event.bundle);
        const progress = checkpoint ? {mode,completedBatches:checkpoint.next,totalBatches:checkpoint.totalBatches,
          ...(settings.campusOnly?{preferences:{baseUrl:settings.baseUrl,model:safeModel(settings.model,body.ai.apiKey || null),
            reasoningEffort:settings.reasoningEffort,supplementalNotes:settings.supplementalNotes}}:{})} : null;
        if(progress && usedBackup)progress.usedBackup=true;
        current.checkpoint = checkpoint ? {settings,recorded,revision:current.revision,data:checkpoint,progress,usedBackup} : null;
        if(book && checkpoint) {
          await saveLocal('已完成的整理批次',{notes:settings.supplementalNotes});
          durable=savePoint();
        }
        event = {...event, revision:current.revision, resume:progress};
        if (!body.progressOnly && structure && event.bundle) event.blocks=previewBlocks(event.bundle);
        if (!body.progressOnly && event.bundle?.media?.length && event.bundle.media===current.bundle.media) {
          // The browser already has these images. Do not stream the same bytes
          // again for every accepted batch.
          event.bundle={...event.bundle,media:undefined};
          event.reuseMedia=true;
        }
      }
      if (body.progressOnly===true) {
        const {type,phase,batch,totalBatches,completed,total,reason,waitMs}=event;
        event={type,phase,batch,totalBatches,completed,total,reason,waitMs};
      }
      if (!res.write(JSON.stringify({...event,logSummary:logger.summary()}) + '\n')) await once(res, 'drain', {signal});
    }
    let terminal;
    try {
      const options = {...context, signal, onProgress:send, retry:body.retry === true,
        resumeFrom:prior?.data,onCheckpoint:value=>{checkpoint=value;}};
      let result;
      if(usedBackup)await send({type:'provider_fallback'});
      if (chat) result = await assistant.chatRevise(current.bundle, {...options,history:current.history,message,scope,targetBlockIds:ids});
      else if (structure) result = await assistant.structureDetailed(current.bundle, {...options,routingOnly:settings.routingOnly,supplementalNotes:settings.supplementalNotes});
      else result = await assistant.organizeDetailed(current.bundle, options);
      if (signal.aborted) terminal = {type:'cancelled'};
      else {
        commit(result.bundle);
        if (!chat) current.checkpoint=null;
        const {reply, explanation, notes, warnings, appliedCount, summary} = result;
        if (chat) {
          current.history = [...current.history,{role:'user',content:message},{role:'assistant',content:reply || ''}];
          current.chatDraft='';
          current.scope=scope;
        } else {
          current.incomplete=Boolean(warnings?.length);
          current.notes=settings.supplementalNotes;
        }
        if(book) await saveLocal(chat?'对话修改':'整理完成');
        terminal = body.progressOnly===true ? {type:'done',...state(),appliedCount} :
          {type:'done', ...state(), reply, explanation, notes, warnings, appliedCount, summary};
        if(usedBackup)terminal.usedBackup=true;
      }
    } catch (error) {
      const localFailure=book && (error instanceof libraryModule.LibraryError || error.code?.startsWith('ERR_SQLITE'));
      if(localFailure && durable)current=durable;
      terminal = signal.aborted ? {type:'cancelled'} :
        {type:'error', message:localFailure?'本机保存冲突或磁盘不可用。请保留窗口，检查记录库后继续。':error instanceof AiError ?
          error.message :
          chat ? '模型请求失败，预览未更改。' : '模型连接中断，请稍后重试。'};
    } finally {
      aiController = null;
      aiFinished = undefined;
      completion.resolve();
      res.off('close', disconnect);
      if (!disconnected) {
        if (terminal.type === 'error') streamLog('error','gui.stream_error');
        else if (terminal.type === 'cancelled') streamLog('warn','gui.stream_cancel');
        else streamLog('info','gui.request');
      }
      if (!res.destroyed) res.end(JSON.stringify(terminal.type === 'done' ?
        {...terminal,logSummary:logger.summary()} : {...terminal,...state()}) + '\n');
    }
  }
  async function action(route, req, res) {
    const source=(imageDraft??current??photoTicket)?.local;
    if(source&&book&&!route.startsWith('/api/library/')&&
       !['/api/workbench/reset','/api/import','/api/images/discard','/api/credentials/status','/api/ai-key/status'].includes(route))
      pointers.assertLife(source.id,source.life);
    if(route.startsWith('/api/append/')){
      if(!append||imageDraft||!current?.local)deny('请先在 WorkBuddy 中打开一份记录。',409);
      const name=route.slice('/api/append/'.length);
      if(name==='confirm')return append.commit(await jsonBody(req),testedConnection);
      if(name!=='status'){
        updates.clear();
        await append.clear();
        if(pending?.append)pending=null;
      }
      if(name==='add'){
        const info={sourceId:req.headers['x-source-id'],revision:Number(req.headers['x-source-revision']),name:uploadName(req)};
        append.context(info);
        const chunks=[];
        let size=0;
        for await(const chunk of req){
          if((size+=chunk.length)>appendLimits.fileBytes)deny('补充附件单个不能超过 64 MiB。',413);
          chunks.push(chunk);
        }
        return {append:append.local(name,info,Buffer.concat(chunks))};
      }
      if(name!=='preview'){
        if(name==='cancel')appendSelection=null;
        return {append:append.local(name,await jsonBody(req))};
      }
      // Only a read-only target lookup may enter the shared login/MFA flow.
    }
    if (route.startsWith('/api/library/')) {
      return libraryAction(route.slice('/api/library/'.length),await jsonBody(req,route==='/api/library/prepare'?imageBodyLimit:4*MiB),res);
    }
    if(current?.local?.protected && !imageDraft && ['/api/blocks/move','/api/blocks/edit','/api/bundle/undo',
      '/api/ai/chat-stream','/api/organize-stream','/api/organize','/api/attachment','/api/attachment/remove','/api/publish'].includes(route)) {
      deny('复核参照仅供查看，请先另存为工作副本。',409);
    }
    if (route.startsWith('/api/images/')) {
      return handlePictures(route,await jsonBody(req,route==='/api/images/read'?imageBodyLimit:4*MiB),res);
    }
    if (imageDraft && !['/api/models','/api/agent-rules','/api/ai-key/status','/api/ai-key/save',
        '/api/ai-key/clear','/api/credentials/status'].includes(route)) {
      deny('请先完成图片核对或放弃该稿，当前不能保存。',409);
    }
    if (route === '/api/import') return receiveFile(req, 'source');
    if (route === '/api/template') return receiveFile(req, 'template');
    if (route === '/api/attachment') {
      if (!current) deny('请先导入实验记录。');
      const result=await receiveFile(req,'attachment');
      try {if(book) await saveLocal('添加附件');}
      catch(error) {
        const file=attachments.get(result.id);
        attachments.delete(result.id);
        await releaseStaged([file]);
        throw error;
      }
      pending=reconciliation=null;
      if(!reviewMode)selection=null;
      return {...result,...localInfo()};
    }
    // Even a failed comparison invalidates the previous human approval.
    if (route === '/api/preview-target') reconciliation = null;
    if (['/api/auth/test','/api/preview-target','/api/credentials/save','/api/credentials/clear'].includes(route))
      updates?.clear();
    const body = await jsonBody(req);
    if (route === '/api/workbench/reset') {
      if (current && (body.sourceId!==current.sourceId || body.revision!==current.revision))
        deny('预览内容已变更，请先核对最新预览后再操作。',409);
      template=null;
      if(book) { testedConnection=null;libraryActions.disarm(); }
      await releaseStaged(resetSource());
      return state();
    }
    if (route === '/api/import-text') return importText(body);
    if (route === '/api/template/clear') { template = null; return {template}; }
    if (route === '/api/attachment/remove') {
      const filename = attachments.get(body.id);
      if (!filename) deny('本地附件选择已失效。');
      if(book)await saveLocal('移除附件',{attachments:[...attachments.values()].filter(file=>file!==filename)});
      attachments.delete(body.id);
      pending=reconciliation=null;
      if(!reviewMode)selection=null;
      await releaseStaged([filename]);
      return {removed:true,...localInfo()};
    }
    if (route === '/api/agent-rules') return changeRules(body);
    if (route === '/api/ai-allowlist') return changeAllowlist(body);
    if (['/api/ai-key/status','/api/ai-key/save','/api/ai-key/clear'].includes(route)) return keyAction(route,body);
    if (route === '/api/credentials/status') {
      const saved=await store.has();
      const account=destination&&saved&&(await store.load())?.account;
      const lastBook=account&&await destination.recall(account);
      const label=account&&String(account).split('@')[0].trim();
      const accountHint=label&&label.length>=4?'账号 ···'+label.slice(-3):undefined;
      return {saved,...(lastBook?{lastBook}:{}),...(accountHint?{accountHint}:{}),...(store.temporary?{temporary:true}:{})};
    }
    if (route === '/api/credentials/save') {
      if (store.temporary) deny('当前使用本机文件，只在本次窗口载入。');
      const value = credentials(body);
      logger.rememberSecret(value.password);
      const previous = await store.load();
      if (previous?.mfaKey && previous.account === value.account) value.mfaKey = previous.mfaKey;
      if(destination&&previous?.account!==value.account)pointers.invalidateAttachmentChoices();
      await store.save(value);
      selection = appendSelection = pending = testedConnection = reconciliation = null;
      destination?.clear();
      libraryActions?.disarm();
      return { saved: true };
    }
    if (route === '/api/credentials/clear') {
      if(destination)pointers.invalidateAttachmentChoices();
      await store.clear();
      selection = appendSelection = pending = testedConnection = reconciliation = null;
      destination?.clear();
      libraryActions?.disarm();
      return { saved: false };
    }
    if (route === '/api/models') {
      // Listing does not select a model. Only this read-only action can use
      // temporary IDs, so ordinary requests still require a valid model.
      const ai=body.ai;
      const forList=ai?.provider==='external' ? {...ai,
        model:ai.model===undefined || ai.model===''?'list-only':ai.model,
        visionModel:ai.visionModel===undefined || ai.visionModel===''?'list-only':ai.visionModel,
      } : ai;
      return {models:await (await assistantFor(forList)).listModels()};
    }
    if (!current && !['/api/auth/test','/api/mfa','/api/mfa/resend'].includes(route)) deny('请先导入实验记录。');
    if (['/api/publish','/api/preview-target','/api/blocks/move','/api/blocks/edit','/api/bundle/undo','/api/organize-stream','/api/ai/chat-stream'].includes(route)) checkRevision(body.revision);
    if (route === '/api/organize-stream' || route === '/api/ai/chat-stream') return streamAi(body, res, route === '/api/ai/chat-stream');
    if (route === '/api/blocks/move' || route === '/api/blocks/edit') {
      const move=route.endsWith('/move');
      return persistEdit(move?'移动正文':'编辑正文',()=>move?moveBlock(body):editBlock(body));
    }
    if (route === '/api/bundle/undo') {
      return persistEdit('撤销修改',()=>{
        applyForm(body.edits);
        const previous = current.undo.pop();
        if (!previous) deny('当前没有可撤销的修改。',409);
        setBundle(previous.bundle,previous.incomplete);
        pending = selection = null;
        return state();
      });
    }
    if (route === '/api/organize') {
      checkRevision(body.revision);
      const bundle = await (await assistantFor(body.ai)).organize(current.bundle);
      return persistEdit('整理完成',()=>{
        if (!isDeepStrictEqual(current.bundle,bundle)) { remember(); setBundle(bundle); }
        current.checkpoint=null;
        current.incomplete=false;
        selection = pending = null;
        return {bundle:current.bundle};
      });
    }
    if (route === '/api/mfa' || route === '/api/mfa/resend') {
      const resend = route.endsWith('/resend');
      if (!pending || (!resend && !/^\d{4}$/.test(body.code))) deny('请输入本次登录的四位邮箱验证码。');
      const job = pending;
      logger.rememberSecret(body.code);
      if (resend) job.challenge = {};
      const challenge = await login(job.shared.authSession, { mfaCodeInfo: { ...job.challenge.codeInfo, code: body.code } }, resend);
      if (challenge) { job.challenge = challenge; return publicChallenge(challenge); }
      pending = null;
      // Re-list a previously selected book or draft after reauthentication.
      // An explicit page number is resolved by the publisher on every try.
      const recheck=Boolean(reviewMode && job.options && (job.options.createNewPage || job.body.target?.type==='draft'));
      return finish({...job,recheck});
    }
    const testConnection = route === '/api/auth/test';
    const appending=route==='/api/append/preview';
    const preview = route === '/api/preview-target';
    if(updates&&Object.hasOwn(body,'updateToken')&&(route!=='/api/publish'||
      !['draft','number','bound'].includes(body.target?.type)||!String(body.target?.value??'').trim()||
      body.useTestedSession!==true||body.credentials||body.cookieHeader))
      deny('核对结果仅用于原账号的当前草稿，请重新查看改动。',409);
    if (!testConnection && !preview && !appending && route !== '/api/publish') deny('请求路径无效。', 404);
    if (preview && body.target?.type==='new') deny('只读核对仅适用于已经存在的草稿。');
    pending = null;
    if (body.cookieHeader != null && typeof body.cookieHeader !== 'string') deny('Cookie 格式无效。');
    const cookie = body.cookieHeader?.trim();
    logger.rememberSecret(cookie);
    if (cookie && body.credentials) deny('请在浏览器 Cookie 与账号密码中选择一种登录方式。');
    const reuse=body.target?.lastBook;
    if(reuse && (appending||!destination||testConnection||preview||body.target?.type!=='new'||body.target.value||
        !sameBook(reuse,reuse)||body.credentials||cookie)) deny('请重新选择目标记录本。',409);
    // Keep an attachment-only lookup independent from a record save form.
    // Rechecking a file cannot authorize, consume or change a record target.
    const prior = appending?appendSelection:selection;
    if(!appending)selection=null;
    let options,receipt;
    if(appending){
      options=append.target(body);
      if(options&&!body.attempt&&body.target?.type==='draft'){
        if(!prior||body.credentials||cookie||prior.shared!==testedConnection)deny('请重新读取并选择目标草稿。',409);
        const selected=prior.drafts.filter(row=>String(row.expId)===String(options.expId));
        if(selected.length!==1)deny('草稿不唯一，请按页码核对。',409);
        return finish({shared:prior.shared,body,options,append:true});
      }
    }
    const direct=body.target?.type==='receipt';
    if(direct&&(!reviewMode||!preview||!current?.local||!book||Object.keys(body.target).length!==1))
      deny('只能只读核对本机已记录的原页。',409);
    if (!testConnection&&!appending) {
      edits(body);
      if (!Array.isArray(body.attachmentIds) || new Set(body.attachmentIds).size !== body.attachmentIds.length ||
          !body.attachmentIds.every(id => attachments.has(id))) deny('附件选择已失效。');
      if(preview && reviewMode && book && current.local) {
        const entry=pointers.record(current.local.id);
        if(['sending','uncertain'].includes(entry.delivery)) {
          if(entry.head!==current.local.head || !entry.sentVersion)
            deny('保存状态已变化，请重新打开待核对的记录。',409);
          receipt={id:entry.id,v:current.local.v,head:entry.head,sentVersion:entry.sentVersion,expId:entry.expId};
        }
      }
      if(body.target?.type==='bound'){
        const id=body.target.value;
        if(!updates||!current.local||!testedConnection?.authSession||body.useTestedSession!==true||
           body.credentials||body.cookieHeader||!id||typeof id!=='string'||Object.keys(body.target).length!==2||
           receipt||(!preview&&!body.updateToken))
          deny('请在原登录中重新查看原页改动。',409);
        return finish({shared:testedConnection,body,options:{expId:id,previewOnly:preview}});
      }
      if(direct){
        if(!receipt?.expId) deny('无法确定原页，请手动核对鹰谷。',409);
        options={expId:receipt.expId,previewOnly:true};
      } else options = targetOptions(body.target);
      if (options && preview) options.previewOnly=true;
      if (options && !direct && body.target.type !== 'number') {
        if (prior?.type !== body.target.type || !prior.ids.has(String(body.target.value))) deny('请重新读取并选择目标。');
        if (reviewMode && (body.credentials || cookie || prior.shared!==testedConnection))
          deny('登录信息已变化，请重新读取并选择目标。',409);
        const chosen=options.createNewPage && uniqueBook(prior.books,body.target.value);
        if(options.createNewPage&&!chosen)deny('保存位置不唯一，请重新读取并选择目标。',409);
        return finish({ shared: prior.shared, body, options, chosen, receipt });
      }
    }
    const job = { body:{...body, credentials:undefined, cookieHeader:undefined}, options, testConnection, reuse, receipt,append:appending };
    if (body.useTestedSession && !body.credentials && !cookie) {
      if (!testedConnection) deny('上次连接已失效，请重新测试登录连接。', 401);
      return finish({...job, shared:testedConnection});
    }
    testedConnection = reconciliation = null;
    libraryActions?.disarm();
    if (cookie) {
      let client;
      try { client = createInElnClient({...connection,cookieHeader:cookie}); }
      catch { deny('Cookie 格式无效，请粘贴完整的浏览器 Cookie。', 401); }
      const shared={...connection,client};
      if(append)append.account(shared,cookie);
      return finish({...job,shared});
    }
    const useStore = !body.credentials;
    const saved = useStore ? await store.load() : null;
    const value = useStore ? saved : credentials(body.credentials);
    if (!value) deny('请输入账号与密码，或先保存本机凭据。');
    logger.rememberSecret(value.password);
    logger.rememberSecret(value.mfaKey);
    const session = sessionFactory({ ...connection, credentials: value,
      onMfaKey: async mfaKey => {
        logger.rememberSecret(mfaKey);
        if (useStore) {
          const live=await store.load();
          if(live?.account===value.account)await store.save({ ...live, mfaKey });
        }
      } });
    job.shared = {...connection,authSession:session};
    if(append)append.account(job.shared,value.account);
    if(reviewMode&&testConnection&&body.forBatch===true&&Number.isSafeInteger(body.batchAttempt)&&body.batchAttempt>0)
      batchAttempts.set(job.shared,body.batchAttempt);
    if(useStore)destination?.attach(job.shared,value.account);
    const challenge = await login(session);
    if (challenge) { pending = { ...job, challenge }; return publicChallenge(challenge); }
    return finish(job);
  }
  const server = http.createServer(async (req, res) => {
    const started = performance.now();
    let route = 'unknown';
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    function logRequest(level, event, status) {
      emitLog(logger.onLog,level,event,{route,status,durationMs:Math.round(performance.now()-started),revision:current?.revision});
    }
    function json(status, data) {
      if (status < 400 && !(req.method === 'GET' && ['/api/workbench','/api/logs'].includes(route))) {
        logRequest('info','gui.request',status);
      }
      const counts = logger.summary();
      if (data.logSummary) data.logSummary = counts;
      const headers = {'Content-Type':'application/json; charset=utf-8'};
      // Unauthenticated callers must not learn anything about the running session.
      if (sameToken(req.headers['x-local-token'],expected) && req.headers.host === origin.slice(7) &&
          (req.headers.origin === undefined || req.headers.origin === origin)) {
        headers['X-Log-Stats'] = JSON.stringify({total:counts.total,warnCount:counts.warnCount,errorCount:counts.errorCount});
      }
      res.writeHead(status,headers);
      res.end(JSON.stringify(data));
    }
    try {
      if (req.headers.host !== origin.slice(7) || (req.headers.origin !== undefined && req.headers.origin !== origin)) deny('仅接受本机工作台请求。', 403);
      if (!/^\/(?!\/)/.test(req.url)) deny('请求路径无效。', 404);
      const url = new URL(req.url, origin);
      route = logRoute(url.pathname);
      const asset = assets.get(url.pathname);
      if (req.method === 'GET' && asset) {
        let entry,restore=false;
        if (url.pathname === '/') {
          if (reviewMode) {
            // Refreshing a sidebar loads only a public, empty shell. The
            // 120-second entry grant is still non-replayable. No account,
            // document, API token or recovery grant is served on this GET.
            if(onPresence&&url.search===''&&req.headers['sec-fetch-mode']==='navigate'&&
                req.headers['sec-fetch-dest']==='document'){
              restore=true;
            }else{
              const key=url.searchParams.get('open');
              entry=entryLinks.get(key);
              const dest=req.headers['sec-fetch-dest'];
              if (!entry || entry.until<=Date.now() || url.searchParams.size!==1 ||
                  req.headers['sec-fetch-mode']!=='navigate' || dest!==(entry.embedded?'iframe':'document')) {
                deny(reopen,403);
              }
              entryLinks.delete(key);
              if(entry.embedded) {
                // Only this one-time navigation can be framed. The native
                // sidebar URL and every other route retain frame denial.
                res.removeHeader('X-Frame-Options');
                res.setHeader('Content-Security-Policy', csp.replace("; frame-ancestors 'none'",''));
              }
            }
          } else if (!sameToken(url.searchParams.get('token'), expected)) deny('启动令牌无效，请重新打开助手。', 403);
        }
        let source = await readFile(path.join(uiDir, asset[0]));
        if(entry||restore) {
          source=source.toString('utf8');
          if(standalone) {
            source=source.replace('<head>','<head><meta name="ineln-standalone" content="1">')
              .replace('</head>','<link rel="stylesheet" href="/desktop.css"></head>');
          } else {
            const {setupRequest}=await import('./workbuddy-card.mjs');
            source=source.replace('<!-- setupRequest -->',()=>setupRequest.replaceAll('&','&amp;').replaceAll('<','&lt;'));
          }
        }
        if(restore){
          source=source.replace('src="/app.js"','src="/review-restore.js"').replace('<body>','<body class="restoring">');
        }else if(entry){
          if(entry.id)pointers.assertLife(entry.id,entry.life);
          onPresence?.('opened');
          const id=/^[a-f0-9-]{36}$/.test(entry.id)?entry.id:'';
          let ownerMeta='';
          if(entry.context) {
            const owner=randomUUID();
            if(openingContexts.size>=16)openingContexts.delete(openingContexts.keys().next().value);
            openingContexts.set(owner,entry.context);
            ownerMeta='<meta name="workbuddy-window" content="'+owner+'">';
            if(onPresence&&!entry.embedded){
              recovery={owner,key:randomBytes(32).toString('hex')};
              ownerMeta+='<meta name="workbuddy-resume" content="'+recovery.key+'">';
            }
          }
          const life=/^[a-f0-9-]{36}$/.test(entry.life)?' data-life="'+entry.life+'"':'';
          source=source.replace('<head>','<head>'+ownerMeta+'<meta name="workbuddy-entry" content="'+id+'"'+life+'><meta name="local-token" content="'+secret+'">');
        }
        res.writeHead(200, { 'Content-Type': asset[1] + '; charset=utf-8' });
        return res.end(source);
      }
      if (!url.pathname.startsWith('/api/')) deny('请求路径无效。', 404);
      if(reviewMode&&url.pathname==='/api/library/resume'&&req.method==='POST'){
        if(!recovery||!reviewContext||recovery.owner!==windowId||req.headers.origin!==origin||
           req.headers['sec-fetch-site']!=='same-origin'||!sameToken(req.headers['x-resume-proof'],Buffer.from(recovery.key)))
          deny(standalone?reopen:'请在 WorkBuddy 重新打开鹰谷待审。',403);
        if(!recovery.dropped||viewers.size||borrowed||busy)deny('原页仍在使用。',409);
        // Rotate before yielding. Neither a copied tab nor a late request
        // from the previous document can act on the recovered window.
        const local=resumeSource();
        windowId=randomUUID();
        background=false;visibilityEpoch=-1;
        recovery={owner:windowId,key:randomBytes(32).toString('hex')};
        secret=randomBytes(32).toString('hex');
        expected=Buffer.from(secret);
        logger.rememberSecret(secret);
        turn++;
        pending=selection=appendSelection=testedConnection=reconciliation=lastLocalSave=null;
        if(append)await append.clear();
        libraryActions.disarm();
        onPresence?.('opened');
        return json(200,{owner:windowId,token:secret,proof:recovery.key,id:local?.id??'',
          ...(local?.life?{life:local.life}:{}),
          history:local&&local.v!==local.head?local.v:0});
      }
      if(reviewMode && windowId && url.pathname==='/api/library/events' && ['GET','POST'].includes(req.method)) {
        if (!sameToken(req.headers['x-local-token'],expected)||req.headers['x-workbench-window']!==windowId) deny('请重新打开待审。',403);
        // A live stream can belong to a hidden tab. Acknowledge visibility
        // changes in order without tearing down that stream or switching
        // records. An intervening hide invalidates old reads, even if its
        // notification was overtaken by the next visible notification.
        const visibility=req.headers['x-review-visibility'];
        if(req.method==='POST'&&(req.headers.origin!==origin||!visibility))deny('页面状态无效。',403);
        if(visibility!==undefined){
          const match=/^(\d{1,10}):(visible|hidden)$/.exec(visibility);
          if(!match)deny('页面状态无效。',400);
          const epoch=Number(match[1]);
          if(epoch>visibilityEpoch){
            visibilityEpoch=epoch;
            background=match[2]==='hidden';
            turn++;
          }
        }
        if(req.method==='POST'){res.writeHead(204);return res.end();}
        res.writeHead(200,{'Content-Type':'application/x-ndjson; charset=utf-8'});
        res.write('\n');
        viewers.add(res);
        if(recovery)recovery.dropped=false;
        onPresence?.('connected');
        res.once('close',()=>{
          if(viewers.delete(res)&&!viewers.size){
            if(recovery)recovery.dropped=true;
            onPresence?.('disconnected');
          }
        });
        return;
      }
      if (req.method === 'GET' && ['/api/agent-rules','/api/ai-allowlist','/api/workbench','/api/logs','/api/images/pages','/api/images/example'].includes(url.pathname)) {
        if (!sameToken(req.headers['x-local-token'], expected)) deny('本机令牌无效。',403);
        if(reviewMode&&reviewContext&&req.headers['x-workbench-window']!==windowId&&
           !(url.pathname==='/api/workbench'&&req.headers['x-open-window']==='1'&&openingContexts.has(req.headers['x-workbench-window'])))
          deny('该窗口已失效。请保留未保存的文字，回到最新窗口继续。',412);
        if (url.pathname==='/api/images/example') {
          const sample=new URL('../examples/synthetic-handwriting.png',import.meta.url);
          return json(200,{page:'data:image/png;base64,'+await readFile(sample,'base64')});
        }
        if (url.pathname==='/api/images/pages') {
          const local=(imageDraft??current)?.local;
          if(local)pointers.assertLife(local.id,local.life);
          const review=imageDraft??current?.pictures;
          if (!review || req.headers['x-picture-id']!==review.id) deny('图片已过期，请刷新工作台。',409);
          return json(200,{pages:review.pages});
        }
        if (url.pathname === '/api/logs') {
          const scope = url.searchParams.get('scope') ?? 'all';
          if (!['all','warn'].includes(scope) || url.searchParams.size > (url.searchParams.has('scope') ? 1 : 0))
            deny('日志范围仅支持 all 或 warn。',400);
          const timestamp = new Date().toISOString().replace(/[:.]/g,'-');
          const fileName = '鹰谷助手日志-' + (scope === 'all' ? '全部-' : '告警与错误-') + timestamp + '.log';
          return json(200,{ok:true,scope,fileName,summary:logger.summary(),content:logger.exportText(scope)});
        }
        if (url.pathname === '/api/workbench' && req.headers['x-wait-for-ai'] === '1') await aiFinished;
        if (book && url.pathname==='/api/workbench' && req.headers['x-open-window']==='1') {
          const owner=req.headers['x-workbench-window'];
          if (!/^[a-f0-9-]{36}$/i.test(owner??'')) deny('请重新打开工作台。',400);
          if(reviewMode&&onPresence&&owner!==windowId&&!openingContexts.has(owner))deny('请重新打开待审。',403);
          if (windowId && owner!==windowId) {
            if (busy) deny('上一窗口仍在处理。请在它完成后刷新。',409);
            // A different profile or a refresh can share the launcher URL.
            // Do not let it inherit sign-in, plans or attachment selections.
            for (const stream of viewers)stream.end();
            viewers.clear();
            selection=appendSelection=pending=testedConnection=reconciliation=null;
            if(append)await append.clear();
            libraryActions.disarm();
            if(openingContexts.has(owner)) {
              // A newly issued conversation opens its own pinned record.
              // Never expose the preceding pane while resolving that target,
              // including when the next pane opens an empty queue.
              imageDraft=undefined;template=null;
              void releaseStaged(resetSource());
            }
          }
          if(owner!==windowId) {
            reviewContext=openingContexts.get(owner);
            background=false;visibilityEpoch=-1;
            openingContexts.delete(owner);
            turn++;
          }
          windowId=owner;
          if(reviewMode&&!busy)resumeSource();
        }
        return json(200,url.pathname === '/api/agent-rules' ? await rulesState()
          : url.pathname === '/api/ai-allowlist' ? await allowlistState() : state());
      }
      if (req.method !== 'POST') deny('请求方法无效。', 405);
      if (req.headers.origin !== origin || !sameToken(req.headers['x-local-token'], expected)) deny('本机令牌或请求来源无效。', 403);
      if(borrowed)await borrowed.promise;
      if(reviewMode&&recovery&&req.headers['x-workbench-window']!==recovery.owner)deny('请回到当前审阅页。',412);
      if (windowId && req.headers['x-workbench-window']!==windowId &&
          !['/api/credentials/status','/api/ai-key/status'].includes(url.pathname)) {
        deny('该工作台已在新窗口打开。请保留未保存的文字，回到最新窗口继续。',412);
      }
      if (url.pathname==='/api/library/disarm' && libraryActions) {
        const signedIn=testedConnection,challenge=pending;
        const {dismissBatch}=await jsonBody(req);
        if(reviewMode&&Number.isSafeInteger(dismissBatch)){
          // Only dismiss the particular sign-in abandoned by this window.
          // A stale reply must not revoke another login or a newer plan.
          if(busy||signedIn!==testedConnection||challenge!==pending||
            ![signedIn,challenge?.shared].some(s=>batchAttempts.get(s)===dismissBatch))return json(200,{cancelled:false});
          if(challenge?.testConnection&&batchAttempts.get(challenge.shared)===dismissBatch)pending=null;
          if(batchAttempts.get(signedIn)===dismissBatch)selection=testedConnection=reconciliation=null;
        }
        libraryActions.disarm();
        return json(200,{cancelled:true});
      }
      if (url.pathname === '/api/organize/cancel') {
        // Capture the job before reading the request, so a late cancellation cannot abort its successor.
        const active = aiController;
        await jsonBody(req);
        active?.abort();
        return json(200, {cancelled:Boolean(active)});
      }
      if (busy) deny('上一项操作尚未完成。', 409);
      busy = true;
      try {
        const result = await action(url.pathname, req, res);
        if (!res.headersSent && !res.destroyed) json(200, result);
      }
      finally { busy = false; }
    } catch (error) {
      const fallback = route === '/api/preview-target' && !(error instanceof PublicationError)
        ? '只读核对失败。请检查登录、实验页码和目标页是否可以编辑。'
        : route === '/api/publish' || route === '/api/preview-target' || route === '/api/mfa'
        ? publishFailure(error)
        : route.startsWith('/api/ai-key/') ? (standalone?'无法访问系统加密存储，可以仅在本次使用。':'校内 Key 的加密存储不可用。请在本次使用时填写。')
        : route.startsWith('/api/credentials/') ? '无法访问当前用户的系统凭据。'
        : ['/api/models', '/api/organize'].includes(route) ? 'AI 请求失败，请检查允许的服务地址、API Key、模型设置和返回格式。' : '本机操作失败。';
      const libraryError=book && (error instanceof libraryModule.LibraryError||error instanceof AppendError);
      const status = error instanceof AuthError ? 401 : error instanceof GuiError || libraryError ? error.status : 400;
      if(updates&&(status===401||route==='/api/publish'||route==='/api/preview-target'))updates.clear();
      const rejected = status < 500 && (error instanceof GuiError || error instanceof AuthError || libraryError);
      logRequest(rejected ? 'warn' : 'error',rejected ? 'gui.reject' : 'gui.failure',status);
      // A service-wide refusal applies to the rest of the selected folder too.
      // Never pass through provider payloads or arbitrary codes to the page.
      const pauseFolder=standalone && route==='/api/library/prepare' && error instanceof AiError &&
        ['AUTH','QUOTA','RATE_LIMIT','INVALID_MODEL','DESKTOP_CONFIG','DESKTOP_STORAGE'].includes(error.code);
      if (!res.headersSent && !res.destroyed) json(status,
        {error:error instanceof GuiError || error instanceof AuthError || error instanceof AiError || libraryError ? error.message : fallback,
         ...(pauseFolder?{pauseFolder:true}:{}),
         ...(libraryError&&error.copyIds?{copyIds:error.copyIds}:{})});
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  origin = 'http://127.0.0.1:' + port;
  let dataVersion=reviewMode&&pointers?.dataVersion();
  // Blank lines keep a real but quiet panel alive. SQLite's change counter
  // also catches intake or edits performed by a different MCP process.
  const pulse=reviewMode&&setInterval(()=>{
    if(!viewers.size)return;
    try{
      const next=pointers?.dataVersion();
      if(next!==dataVersion){dataVersion=next;notifyEdition();return;}
    }catch{/* A concurrent transaction may briefly hold the database. */}
    for(const res of viewers)if(!res.destroyed&&!res.writableNeedDrain)res.write('\n');
  },15000).unref();
  emitLog(logger.onLog,'info','gui.start');
  return {
    ready: true, port, ...(reviewMode?{origin,issueEntry,notifyEdition,resolveContext,liveScope,inspectPanel,
      inUse:()=>Boolean(busy||borrowed||viewers.size),panelTurn:()=>turn}:{url:origin+'/?token='+secret}),
    async close() {
      clearInterval(pulse);
      entryLinks.clear();
      for(const res of viewers)res.end();
      viewers.clear();
      aiController?.abort();
      libraryActions?.disarm();
      await new Promise(resolve => server.close(resolve));
      await book?.close();
      for (const filename of staged) await discardStaged(filename);
      if (directory) { await rmdir(directory); directory = undefined; }
      current = imageDraft = selection = appendSelection = pending = testedConnection = null;
      attachments.clear();
    },
  };
}

export async function openWorkbench(url, {platform = process.platform, env = process.env, launch = spawn} = {}) {
  const candidates = [];
  if (platform === 'win32') {
    for (const browser of [['Microsoft','Edge','msedge.exe'], ['Google','Chrome','chrome.exe']]) {
      for (const root of new Set([env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean))) {
        candidates.push([path.join(root,browser[0],browser[1],'Application',browser[2]), ['--app=' + url]]);
      }
    }
    candidates.push(['rundll32.exe',['url.dll,FileProtocolHandler',url]]);
  } else candidates.push([platform === 'darwin' ? '/usr/bin/open' : 'xdg-open',[url]]);
  for (const [file, args] of candidates) {
    try {
      const child = launch(file, args, {detached:true, stdio:'ignore',windowsHide:true});
      // LaunchServices can reject an URL after the helper has already started.
      // Unlike a browser, open exits when the request has been handed off.
      if(platform==='darwin'){
        try{
          const [code]=await once(child,'exit',{signal:AbortSignal.timeout(4000)});
          return code===0;
        } finally {child.unref();}
      }
      await once(child,'spawn');
      child.unref();
      return true;
    } catch { /* The next candidate can handle the same loopback URL. */ }
  }
  return false;
}

export async function launchOptions(args,cwd=process.cwd()) {
  const library=args.includes('--library');
  const config=library?path.join(cwd,'本机数据','配置'):cwd;
  const regular=async (name,kind)=>{
    try { const info=await lstat(name);return kind==='dir'?info.isDirectory():info.isFile() && info.nlink===1; }
    catch(e) { if(e.code==='ENOENT') return false;throw e; }
  };
  if(library && (!await regular(path.join(cwd,'本机数据'),'dir') || !await regular(path.join(cwd,'本机数据','工作台'),'dir'))) {
    throw Error('请用已初始化的目录启动记录库。');
  }
  const useFiles=library ? await regular(config,'dir') : args.includes('--session-files');
  const options=useFiles ? {
    ...await loadSessionStores(config,DEFAULT_ALLOWED_AI_BASE_URLS,{independent:library}),
    connection:{authBase:DEFAULT_AUTH_BASE,elnBase:DEFAULT_ELN_BASE},
  } : {};
  if(library) Object.assign(options,{libraryRoot:cwd,workRoot:path.join(cwd,'本机数据')});
  return options;
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const options=await launchOptions(process.argv.slice(2));
  const app = await startGuiServer(options);
  process.stdout.write(JSON.stringify({ ready: true, url: app.url, port: app.port }) + '\n');
  let closing = false;
  const stop = async () => {
    if (closing) return;
    closing = true;
    process.stdin.pause();
    await app.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (process.argv.includes('--launcher')) {
    process.stdin.once('data', stop);
    process.stdin.once('end', stop);
    process.stdin.resume();
  } else if (process.argv.includes('--open') && !await openWorkbench(app.url)) {
    process.stderr.write('无法自动打开浏览器，请在本机浏览器打开上方 url。\n');
  }
}
