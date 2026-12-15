import http from 'node:http';
import path from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, rename, rm, rmdir, unlink, utimes, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { once } from 'node:events';
import { compileDocxBuffer } from './docx-record-compiler.mjs';
import { compilePdfBuffer, compileTextBuffer } from './pdf-record-compiler.mjs';
import { blocksToBundle, bundleToBlocks, extractTemplateSummary } from './record-blocks.mjs';
import { allBlocks, chatScopes, dailyBundle, nativeRole, sections, validBlockId } from './record-sections.mjs';
import { createAiKeyStore, createCredentialStore } from './credential-store.mjs';
import { AiError, createLocalAiAssistant, DEFAULT_ALLOWED_AI_BASE_URLS, normalizeAllowedAiBaseUrls } from './local-ai-assistant.mjs';
import { reasoningChoices } from './ai-transport.mjs';
import { recordTools, skillFile } from './record-tools.mjs';
import { AuthError, createAuthSession } from './ineln-auth.mjs';
import { createInElnClient } from './ineln-protocol.mjs';
import { PublicationError, publishDocxHeadless } from './ineln-headless-publisher.mjs';
import { listTargets } from './ineln-targets-attachments.mjs';
import { createRuntimeLogger, emitLog, logExtension, logRoute } from './runtime-logger.mjs';

const uiDir = fileURLToPath(new URL('../ui/', import.meta.url));
const defaultRulesFile = new URL('../prompts/agent.md', import.meta.url);
const assets = new Map([['/', ['index.html', 'text/html']], ['/app.js', ['app.js', 'text/javascript']], ['/style.css', ['style.css', 'text/css']]]);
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
async function jsonBody(req) {
  if ((req.headers['content-type'] || '').split(';')[0] !== 'application/json') deny('请使用 JSON 请求。', 415);
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    if ((size += chunk.length) > 4 * MiB) deny('编辑内容过大。', 413);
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
  localAppData = process.platform === 'darwin' ? path.join(homedir(), 'Library', 'Application Support') : process.env.LOCALAPPDATA,
  sessionFactory = createAuthSession, publish = publishDocxHeadless, targets = listTargets, connection = {}, aiKeyStore,
} = {}) {
  const secret = randomBytes(32).toString('hex');
  const expected = Buffer.from(secret);
  const logger = createRuntimeLogger({appVersion:'1.1.0'});
  const hooks = {onLog:logger.onLog, rememberSecret:logger.rememberSecret};
  logger.rememberSecret(secret);
  store ??= createCredentialStore(hooks);
  if (!aiKeyStore && localAppData && ['win32','darwin'].includes(process.platform)) {
    aiKeyStore=createAiKeyStore({...hooks,filePath:process.platform==='win32' ?
      path.join(localAppData,'InELNAssistant','campus-ai.dpapi.json') : undefined});
  }
  connection = {...connection, ...hooks};
  let origin, directory, current, selection, pending, testedConnection, aiController, busy = false;
  let aiFinished, lastRevision=0;
  let template = null, rulesLoaded, customAllowlist = null, allowlistLoaded;
  const overrides = {agent:null,skill:null};
  const overridePaths = {agent:localAppData && path.join(localAppData,'InELNAssistant','agent-override.md'),
    skill:localAppData && path.join(localAppData,'InELNAssistant','eln-organize-override.md')};
  const allowlistPath = localAppData && path.join(localAppData, 'InELNAssistant', 'ai-allowlist.json');
  const defaultRules = await readFile(defaultRulesFile, 'utf8');
  const defaultSkill = await readFile(skillFile, 'utf8');
  const attachments = new Map();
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
    if (!aiKeyStore) {
      if (route==='/api/ai-key/status') return {saved:false,available:false};
      deny('当前系统无法加密保存 Key，可在本次使用时填写。');
    }
    if (route==='/api/ai-key/clear') {
      await aiKeyStore.clear();
      return {saved:false,available:true};
    }
    let value;
    if (route==='/api/ai-key/save') {
      const baseUrl=campusEndpoint(body.baseUrl);
      const apiKey=typeof body.apiKey==='string' ? body.apiKey.trim() : '';
      if (!/^[\x21-\x7e]{1,8192}$/.test(apiKey)) deny('请输入有效的校内 API Key。');
      logger.rememberSecret(apiKey);
      value={baseUrl,apiKey,model:safeModel(body.model,apiKey)};
      await aiKeyStore.save(value);
    } else if (await aiKeyStore.has()) value=await storedKey();
    if (!value) return {saved:false,available:true};
    // Do not send the key or even a prefix or suffix back to the browser.
    return {saved:true,available:true,baseUrl:campusEndpoint(value.baseUrl),model:safeModel(value.model,value.apiKey)};
  }
  async function assistantFor(config) {
    const {enabled,model,campusOnly,reasoningEffort='auto'}=config ?? {};
    if (!reasoningChoices.includes(reasoningEffort)) deny('请选择可用的思考强度。');
    if (reasoningEffort==='none' && model!=='deepseek-v4-flash') deny('此模型不能关闭思考，请选择自动。');
    const baseUrl=campusOnly===true ? campusEndpoint(config.baseUrl) : config?.baseUrl;
    const allowedBaseUrls=campusOnly===true ? DEFAULT_ALLOWED_AI_BASE_URLS : (await allowlistState()).allowedBaseUrls;
    let apiKey=config?.apiKey;
    if (config?.useSavedKey===true) {
      const base=campusEndpoint(config.baseUrl);
      if (apiKey || !allowedBaseUrls.includes(base)) deny('请选择已保存 Key 对应的校内地址。');
      const saved=await storedKey();
      if (!saved || saved.baseUrl!==base) deny('此地址未保存 Key，请重新填写或切回原校内地址。');
      apiKey=saved.apiKey;
    }
    logger.rememberSecret(apiKey);
    return aiFactory({enabled,model,baseUrl,apiKey,allowedBaseUrls,reasoningEffort,
      workflow:campusOnly===true?'adaptive':'classic',...hooks});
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
    if (!current) return {current:false, template, logSummary};
    blocks ??= previewBlocks(current.bundle);
    return {current:true, name:current.name, revision:current.revision, sourceId:current.sourceId, logSummary,
      bundle:current.bundle, blocks, ...presentation(current.bundle,blocks), issues:reviewIssues(current.bundle),
      canUndo:current.undo.length > 0,
      resume:current.checkpoint?.progress ?? null,
      history:current.history, template, attachments:[...attachments].map(([id, file]) => ({id,name:path.basename(file)}))};
  }
  function remember() {
    current.undo.push(current.bundle);
    if (current.undo.length > 30) current.undo.shift();
    selection = pending = null;
  }
  function checkRevision(revision) {
    if (revision !== undefined && revision !== current.revision) deny('预览内容已变更，请先核对最新预览后再操作。',409);
  }
  function setBundle(bundle) {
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
    const previous = [current?.filename, ...attachments.values()].filter(Boolean);
    lastRevision=current?.revision ?? lastRevision;
    current=null;
    selection = pending = null;
    attachments.clear();
    return previous;
  }
  async function releaseStaged(previous) {
    for (const file of previous) {
      try { await discardStaged(file); }
      catch { /* A locked old staging folder will be retried when the session closes. */ }
    }
  }
  async function replaceSource(bundle, filename, name, bytes) {
    const blocks = previewBlocks(bundle);
    const previous=resetSource();
    current = {bundle, filename, name, sourceId:randomUUID(), revision:lastRevision+1, history:[], undo:[]};
    await releaseStaged(previous);
    importLog(name,bytes,bundle,allBlocks(blocks).length);
    return state(blocks);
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
  async function finish(job) {
    const { shared, body, options } = job;
    if (!options) {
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
        return { connected: true, bookCount: result.books.length, draftCount: drafts.length };
      }
      selection = { shared, type: body.target.type, ids: new Set((body.target.type === 'draft' ? drafts : result.books)
        .map(item => String(body.target.type === 'draft' ? item.expId : item.bookId))) };
      testedConnection = shared;
      return { selectTarget: true, books: result.books, drafts };
    }
    checkRevision(body.revision);
    const bundle = editedBundle(body);
    const result = await publish({ ...shared, ...options, bundle, title: bundle.metadata.title, keywords: bundle.metadata.keywords,
      compactSections:body.compactSections===true, reuseExistingImages:body.reuseExistingImages===true,
      keepTargetMetadata:body.keepTargetMetadata===true && !options.createNewPage,
      skipUnchanged:!options.createNewPage,
      attachDocx: body.attachDocx === true, originalDocxPath: current.filename,
      attachSource: body.attachSource === true, originalSourcePath: current.filename,
      allowDuplicateAttachmentNames: body.allowDuplicateAttachmentNames === true,
      extraAttachmentPaths: body.attachmentIds.map(id => attachments.get(id)), verify: true });
    // The publisher returns a challenge only before its first write.
    if (result?.mfaRequired && shared.authSession) {
      pending = {...job, challenge:result};
      return publicChallenge(result);
    }
    if (options.previewOnly) {
      if (result?.previewOnly!==true || result.saved!==false) deny('未能确认只读核对结果，请先查看目标草稿。',409);
      testedConnection=shared;
      if (body.target.type==='draft') selection={shared,type:'draft',ids:new Set([String(body.target.value)])};
      return {previewOnly:true,revision:current.revision,report:result};
    }
    if (!result?.verified) deny('发布未取得完整回读。请在鹰谷核对目标草稿和附件后再操作。', 409);
    if (bundle !== current.bundle) { remember(); setBundle(bundle); }
    testedConnection = shared;
    return { published: !result.unchanged, ...(result.unchanged ? {unchanged:true} : {}),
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
    const assistant = await assistantFor(body.ai);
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
    applyForm(body.edits);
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
      if (!chat && event.type === 'batch_done') {
        commit(event.bundle);
        const progress = checkpoint ? {mode,completedBatches:checkpoint.next,totalBatches:checkpoint.totalBatches,
          ...(settings.campusOnly?{preferences:{baseUrl:settings.baseUrl,model:safeModel(settings.model,body.ai.apiKey || null),
            reasoningEffort:settings.reasoningEffort,supplementalNotes:settings.supplementalNotes}}:{})} : null;
        current.checkpoint = checkpoint ? {settings,recorded,revision:current.revision,data:checkpoint,progress} : null;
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
        }
        terminal = body.progressOnly===true ? {type:'done',...state(),appliedCount} :
          {type:'done', ...state(), reply, explanation, notes, warnings, appliedCount, summary};
      }
    } catch (error) {
      terminal = signal.aborted ? {type:'cancelled'} :
        {type:'error', message:error instanceof AiError ?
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
    if (route === '/api/import') return receiveFile(req, 'source');
    if (route === '/api/template') return receiveFile(req, 'template');
    if (route === '/api/attachment') {
      if (!current) deny('请先导入实验记录。');
      return receiveFile(req, 'attachment');
    }
    const body = await jsonBody(req);
    if (route === '/api/workbench/reset') {
      if (current && (body.sourceId!==current.sourceId || body.revision!==current.revision))
        deny('预览内容已变更，请先核对最新预览后再操作。',409);
      template=null;
      await releaseStaged(resetSource());
      return state();
    }
    if (route === '/api/import-text') return importText(body);
    if (route === '/api/template/clear') { template = null; return {template}; }
    if (route === '/api/attachment/remove') {
      const filename = attachments.get(body.id);
      if (!filename) deny('本地附件选择已失效。');
      await discardStaged(filename);
      attachments.delete(body.id);
      pending = selection = null;
      return {removed:true};
    }
    if (route === '/api/agent-rules') return changeRules(body);
    if (route === '/api/ai-allowlist') return changeAllowlist(body);
    if (['/api/ai-key/status','/api/ai-key/save','/api/ai-key/clear'].includes(route)) return keyAction(route,body);
    if (route === '/api/credentials/status') return { saved: await store.has() };
    if (route === '/api/credentials/save') {
      const value = credentials(body);
      logger.rememberSecret(value.password);
      const previous = await store.load();
      if (previous?.mfaKey && previous.account === value.account) value.mfaKey = previous.mfaKey;
      await store.save(value);
      selection = pending = testedConnection = null;
      return { saved: true };
    }
    if (route === '/api/credentials/clear') {
      await store.clear();
      selection = pending = testedConnection = null;
      return { saved: false };
    }
    if (route === '/api/models') return { models: await (await assistantFor(body.ai)).listModels() };
    if (!current && !['/api/auth/test','/api/mfa','/api/mfa/resend'].includes(route)) deny('请先导入实验记录。');
    if (['/api/publish','/api/preview-target','/api/blocks/move','/api/blocks/edit','/api/bundle/undo','/api/organize-stream','/api/ai/chat-stream'].includes(route)) checkRevision(body.revision);
    if (route === '/api/organize-stream' || route === '/api/ai/chat-stream') return streamAi(body, res, route === '/api/ai/chat-stream');
    if (route === '/api/blocks/move') return moveBlock(body);
    if (route === '/api/blocks/edit') return editBlock(body);
    if (route === '/api/bundle/undo') {
      applyForm(body.edits);
      const previous = current.undo.pop();
      if (!previous) deny('当前没有可撤销的修改。',409);
      setBundle(previous);
      pending = selection = null;
      return state();
    }
    if (route === '/api/organize') {
      const bundle = await (await assistantFor(body.ai)).organize(current.bundle);
      if (!isDeepStrictEqual(current.bundle,bundle)) { remember(); setBundle(bundle); }
      selection = pending = null;
      return { bundle: current.bundle };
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
      return finish(job);
    }
    const testConnection = route === '/api/auth/test';
    const preview = route === '/api/preview-target';
    if (!testConnection && !preview && route !== '/api/publish') deny('请求路径无效。', 404);
    if (preview && body.target?.type==='new') deny('只读核对仅适用于已经存在的草稿。');
    pending = null;
    if (body.cookieHeader != null && typeof body.cookieHeader !== 'string') deny('Cookie 格式无效。');
    const cookie = body.cookieHeader?.trim();
    logger.rememberSecret(cookie);
    if (cookie && body.credentials) deny('请在浏览器 Cookie 与账号密码中选择一种登录方式。');
    const prior = selection;
    selection = null;
    let options;
    if (!testConnection) {
      edits(body);
      if (!Array.isArray(body.attachmentIds) || new Set(body.attachmentIds).size !== body.attachmentIds.length ||
          !body.attachmentIds.every(id => attachments.has(id))) deny('附件选择已失效。');
      options = targetOptions(body.target);
      if (options && preview) options.previewOnly=true;
      if (options && body.target.type !== 'number') {
        if (prior?.type !== body.target.type || !prior.ids.has(String(body.target.value))) deny('请重新读取并选择目标。');
        return finish({ shared: prior.shared, body, options });
      }
    }
    const job = { body:{...body, credentials:undefined, cookieHeader:undefined}, options, testConnection };
    if (body.useTestedSession && !body.credentials && !cookie) {
      if (!testedConnection) deny('上次连接已失效，请重新测试登录连接。', 401);
      return finish({...job, shared:testedConnection});
    }
    testedConnection = null;
    if (cookie) {
      let client;
      try { client = createInElnClient({...connection,cookieHeader:cookie}); }
      catch { deny('Cookie 格式无效，请粘贴完整的浏览器 Cookie。', 401); }
      return finish({...job, shared:{...connection,client}});
    }
    const useStore = !body.credentials;
    const saved = useStore ? await store.load() : null;
    const value = useStore ? saved : credentials(body.credentials);
    if (!value) deny('请输入账号与密码，或先保存本机凭据。');
    logger.rememberSecret(value.password);
    logger.rememberSecret(value.mfaKey);
    const session = sessionFactory({ ...connection, credentials: value,
      onMfaKey: async mfaKey => { logger.rememberSecret(mfaKey); if (useStore) await store.save({ ...value, mfaKey }); } });
    job.shared = {...connection,authSession:session};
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
        if (url.pathname === '/' && !sameToken(url.searchParams.get('token'), expected)) deny('启动令牌无效，请重新打开助手。', 403);
        const source = await readFile(path.join(uiDir, asset[0]));
        res.writeHead(200, { 'Content-Type': asset[1] + '; charset=utf-8' });
        return res.end(source);
      }
      if (!url.pathname.startsWith('/api/')) deny('请求路径无效。', 404);
      if (req.method === 'GET' && ['/api/agent-rules','/api/ai-allowlist','/api/workbench','/api/logs'].includes(url.pathname)) {
        if (!sameToken(req.headers['x-local-token'], expected)) deny('本机令牌无效。',403);
        if (url.pathname === '/api/logs') {
          const scope = url.searchParams.get('scope') ?? 'all';
          if (!['all','warn'].includes(scope) || url.searchParams.size > (url.searchParams.has('scope') ? 1 : 0))
            deny('日志范围仅支持 all 或 warn。',400);
          const timestamp = new Date().toISOString().replace(/[:.]/g,'-');
          const fileName = '鹰谷助手日志-' + (scope === 'all' ? '全部-' : '告警与错误-') + timestamp + '.log';
          return json(200,{ok:true,scope,fileName,summary:logger.summary(),content:logger.exportText(scope)});
        }
        if (url.pathname === '/api/workbench' && req.headers['x-wait-for-ai'] === '1') await aiFinished;
        return json(200,url.pathname === '/api/agent-rules' ? await rulesState()
          : url.pathname === '/api/ai-allowlist' ? await allowlistState() : state());
      }
      if (req.method !== 'POST') deny('请求方法无效。', 405);
      if (req.headers.origin !== origin || !sameToken(req.headers['x-local-token'], expected)) deny('本机令牌或请求来源无效。', 403);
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
        : route.startsWith('/api/ai-key/') ? '校内 Key 的加密存储不可用。请在本次使用时填写。'
        : route.startsWith('/api/credentials/') ? '无法访问当前用户的系统凭据。'
        : ['/api/models', '/api/organize'].includes(route) ? 'AI 请求失败，请检查允许的服务地址、API Key、模型设置和返回格式。' : '本机操作失败。';
      const status = error instanceof AuthError ? 401 : error instanceof GuiError ? error.status : 400;
      const rejected = status < 500 && (error instanceof GuiError || error instanceof AuthError);
      logRequest(rejected ? 'warn' : 'error',rejected ? 'gui.reject' : 'gui.failure',status);
      if (!res.headersSent && !res.destroyed) json(status,
        {error:error instanceof GuiError || error instanceof AuthError || error instanceof AiError ? error.message : fallback});
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  origin = 'http://127.0.0.1:' + port;
  emitLog(logger.onLog,'info','gui.start');
  return {
    ready: true, url: origin + '/?token=' + secret, port,
    async close() {
      aiController?.abort();
      await new Promise(resolve => server.close(resolve));
      for (const filename of staged) await discardStaged(filename);
      if (directory) { await rmdir(directory); directory = undefined; }
      current = selection = pending = testedConnection = null;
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
  } else candidates.push([platform === 'darwin' ? 'open' : 'xdg-open',[url]]);
  for (const [file, args] of candidates) {
    try {
      const child = launch(file, args, {detached:true, stdio:'ignore',windowsHide:true});
      await once(child,'spawn');
      child.unref();
      return true;
    } catch { /* The next candidate can handle the same loopback URL. */ }
  }
  return false;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const app = await startGuiServer();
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
