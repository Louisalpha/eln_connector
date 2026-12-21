import { createHash } from 'node:crypto';
import { open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { checkWriteResult, createInElnClient, recordId } from './ineln-protocol.mjs';
import { MfaRequiredError } from './ineln-auth.mjs';
import { htmlElements, htmlText, parseHtml } from './ineln-view.mjs';
import { emitLog, logExtension } from './runtime-logger.mjs';

export const chunkSize = 33554432;
const form = fields => new URLSearchParams(fields);
const pageNumber = /^[\p{L}\d][\p{L}\d._-]{0,127}$/u;
const pageInText = /\b[A-Za-z]*\d{2,}(?:-\d+)+\b/;
const validListId = value => typeof value === 'string' && /^[a-z\d][a-z\d._-]{0,127}$/i.test(value);
const plainText = node => htmlText(node).replace(/\s+/g, ' ').trim();

function readRowId(row, nodes) {
  const ids = new Set();
  for (const {attrs} of [row,...nodes]) {
    const explicit = [attrs['data-exp-id'], attrs['data-exp_id'], attrs['data-expid'], attrs['data-experiment-id'], attrs['exp_id'], attrs['exp-id'], attrs.expid,
      /^(?:exp_id|experiment_id|ids?)(?:\[\])?$/.test(attrs.name) && attrs.value];
    for (const id of explicit.filter(validListId)) ids.add(id);
    if (!attrs.href) continue;
    try {
      const url = new URL(attrs.href, 'http://localhost');
      const linked = [url.searchParams.get('exp_id'), url.searchParams.get('expId'),
        url.searchParams.get('r') === 'experiment/view-exp' && url.searchParams.get('id')];
      for (const id of linked.filter(validListId)) ids.add(id);
    } catch { /* Plain-text list rows can still supply their own ID. */ }
  }
  if (ids.size) return ids.size === 1 ? [...ids][0] : undefined;
  return [row.attrs['data-id'], row.attrs['data-key'], ...nodes.filter(n => n.tag === 'input' && n.attrs.type === 'checkbox')
    .map(n => n.attrs['data-id'] ?? n.attrs.value)].find(validListId);
}

export function parseExperimentList(html) {
  if (typeof html !== 'string') throw new Error('未收到实验列表。');
  const root = parseHtml(html);
  const rows = htmlElements(root, n => n.tag === 'tr');
  let headings = [];
  const records = [];
  const seen = new Set();
  for (const row of rows) {
    const children = row.children.filter(n => ['td','th'].includes(n.tag));
    if (children.length && children.every(n => n.tag === 'th')) {
      headings = children.map(plainText);
      continue;
    }
    const nodes = htmlElements(row);
    const expId = readRowId(row, nodes);
    if (!expId || seen.has(expId)) continue;
    const cells = children.map(plainText);
    const field = (attr, pattern) => {
      const marked = [row, ...nodes].find(n => n.attrs[attr]);
      if (marked) return marked.attrs[attr].trim();
      const col = children.findIndex((n, i) => pattern.test([headings[i], n.attrs.class, n.attrs['data-field'], n.attrs['data-label']].filter(Boolean).join(' ')));
      return cells[col] || '';
    };
    const expNum = field('data-exp-num', /页码|编号|exp[_-]?num|exp[_-]?page|page/i) || plainText(row).match(pageInText)?.[0] || cells.map(v => v.match(pageInText)?.[0]).find(Boolean) || '';
    const status = field('data-status', /状态|status/i) || cells.find(v => /草稿|已签|签署|审核|锁定|draft|signed|locked/i.test(v)) || '';
    const title = field('data-title', /标题|名称|title|exp[_-]?name/i) || cells.find(v => v && v !== expNum && v !== status && v !== expId && !/^\d+$/.test(v)) || '';
    records.push({expId, expNum, title, status});
    seen.add(expId);
  }
  return records;
}

function bookList(value) {
  if (!value || typeof value !== 'object') throw new Error('未收到记录本列表。');
  return Object.entries(value).flatMap(([key, book]) => {
    if (!book || typeof book !== 'object' || Number(book.book_coauthor_canceled) === 1) return [];
    const bookId = book.book_id ?? book.bookId ?? book.id ?? (!Array.isArray(value) ? key : undefined);
    if (bookId == null) return [];
    const bookCode = String(book.book_code ?? book.bookCode ?? '').trim();
    const rawName = String(book.book_name ?? book.bookName ?? book.name ?? book.text ?? '').trim();
    let name = rawName || bookCode || String(bookId);
    if (bookCode && rawName && !rawName.includes(bookCode)) name = `${bookCode} (${rawName})`;
    return [{bookId: recordId(bookId), bookCode, name}];
  });
}

export async function listTargets(options = {}) {
  const client = options.client ?? createInElnClient(options);
  const cookieCheck = !options.authSession && !options.credentials && !options.account;
  const started = Date.now();
  try {
    const {data} = await client.requestDraftRoute('selection/get-book-list-template', {body: form({})});
    const page = String(options.page ?? 1), limit = String(options.limit ?? 30);
    if (![page,limit].every(v => /^[1-9]\d*$/.test(v))) throw new Error('无效的分页参数。');
    const filtered = options.bookId != null;
    const reply = await client.requestDraftRoute(filtered ? 'experiment-list/book' : 'experiment-list/my',
      {body: form(filtered ? {book_id: recordId(options.bookId), page, limit} : {page, limit})});
    const result = {books: bookList(data?.bookListData), templates: data?.templateData ?? [],
      drafts: parseExperimentList(reply.data?.tableHtml || reply.data?.contentHtml || (reply.data?.tableHtml === '' ? '' : undefined))};
    const safe = client.assertSafeResult(result);
    if (cookieCheck) emitLog(options.onLog, 'info', 'auth.check', {ok:true,durationMs:Date.now()-started});
    return safe;
  } catch (err) {
    if (err instanceof MfaRequiredError) return err.challenge;
    if (cookieCheck) emitLog(options.onLog, 'warn', 'auth.check', {ok:false,durationMs:Date.now()-started});
    throw err;
  }
}

export async function resolveExperiment(client, options) {
  if ([options.expId != null, options.expNum != null, options.createNewPage === true].filter(Boolean).length !== 1)
    throw new Error('请选择唯一的实验目标。');
  if (options.expId != null) return recordId(options.expId);
  if (options.createNewPage === true) {
    const bookId = recordId(options.bookId);
    const {data} = await client.requestDraftRoute('experiment/new-exp', {body: form({book_id:bookId, module_id:'0', project_id:'0', task_id:'0', chemicals:''})});
    return recordId(data?.id);
  }
  const page = options.expNum;
  if (typeof page !== 'string' || !pageNumber.test(page)) throw new Error('无效的实验页码。');
  let found;
  try {
    const { data } = await client.requestDraftRoute('experiment/get-exp-id-by-exp-num', {method:'GET', query:{exp_num:page}});
    if (typeof data === 'string' || Number.isSafeInteger(data)) found = recordId(data);
  } catch (err) {
    if (err instanceof MfaRequiredError) throw err;
  }
  if (found) return found;
  const reply = await client.requestDraftRoute('experiment/get-exp-id-by-page', {body:form({page})});
  return recordId(reply.data?.expId);
}

const mime = {
  '.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.pdf':'application/pdf',
  '.xlsx':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.png':'image/png',
  '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.txt':'text/plain', '.md':'text/markdown', '.csv':'text/csv', '.zip':'application/zip',
};

export async function prepareAttachments(options) {
  const paths = options.extraAttachmentPaths ?? [];
  if (!Array.isArray(paths)) throw new Error('额外附件必须是文件路径列表。');
  const source = options.originalDocxPath ?? options.docxPath;
  if (options.attachDocx && (typeof source !== 'string' || path.extname(source).toLowerCase() !== '.docx'))
    throw new Error('附带原 Word 时需要提供原始 DOCX 路径。');
  const original = options.originalSourcePath ?? source;
  const formats = ['.docx','.pdf','.txt','.md'];
  if (options.attachSource && (typeof original !== 'string' || !formats.includes(path.extname(original).toLowerCase())))
    throw new Error('附带原件时需要提供 Word、PDF、纯文本或 Markdown 文件。');
  const files = new Map();
  for (const input of [...(options.attachDocx ? [source] : []), ...(options.attachSource ? [original] : []), ...paths]) {
    try {
      if (typeof input !== 'string' || !input.trim()) throw new Error();
      const filePath = await realpath(input);
      const info = await stat(filePath);
      const fileName = path.basename(filePath);
      if (options.attachDocx && input === source && path.extname(fileName).toLowerCase() !== '.docx') throw new Error();
      if (options.attachSource && input === original && !formats.includes(path.extname(fileName).toLowerCase())) throw new Error();
      if (!info.isFile() || !Number.isSafeInteger(info.size) || /[\x00-\x1f\x7f]/.test(fileName)) throw new Error();
      files.set(filePath, {filePath, fileName, fileSize:info.size, lastModified:Math.trunc(info.mtimeMs), mimeType:mime[path.extname(fileName).toLowerCase()] ?? 'application/octet-stream'});
    } catch { throw new Error('无法读取所选本地附件。'); }
  }
  return [...files.values()];
}

export async function uploadAttachment(client, relayId, file, options = {}) {
  const suffix = path.extname(file.fileName).toLowerCase();
  const extension = logExtension(suffix);
  const meta = {extension, bytes:file.fileSize};
  const started = Date.now();
  emitLog(options.onLog, 'info', 'attachment.upload', meta);
  let ok = false;
  try {
    const result = await transferAttachment(client, relayId, file, options);
    ok = true;
    return result;
  } finally {
    emitLog(options.onLog, ok ? 'info' : 'error', 'attachment.upload', {...meta,ok,durationMs:Date.now()-started});
  }
}

// Some responses contain only an acknowledgement. If they do echo a file
// identity, it must belong to this upload, including on merge and poll.
export function checkAppendFile(info,{relayId,fileId,fileName,fileSize,fileFlag}) {
  if (!info || typeof info !== 'object') return;
  for (const [key,expected] of Object.entries({parent_id:relayId,parentId:relayId,file_id:fileId,fileId,file_name:fileName,
    fileName,file_size:fileSize,fileSize,fileFlag})) {
    if (expected==null || info[key]==null) continue;
    if (!(typeof info[key]==='string'||(Number.isSafeInteger(info[key])&&['parent_id','parentId','file_id','fileId','file_size','fileSize'].includes(key))) ||
        String(info[key])!==String(expected))
      throw new Error('附件回执与本次上传不符。');
  }
}

function checkAppendReply(reply,expected,log,polling=false) {
  if ([false,0,'0','false'].includes(reply?.data)) throw new Error('附件上传未成功。');
  for (const part of [reply,reply?.data,log]) {
    if (!part || typeof part!=='object') continue;
    // verify-file uses a separate numeric state for merge-in-progress and done.
    checkWriteResult(part,{mergePoll:polling&&part===reply.data});
    checkAppendFile(part,expected);
    if (part.fileInfo) {
      checkAppendFile(part.fileInfo,expected);
      if (part.fileInfo.id!=null && recordId(part.fileInfo.id)!==expected.fileId)
        throw new Error('附件编号不一致。');
    }
  }
}

async function transferAttachment(client, relayId, file, {pollDelayMs=500, maxPolls=60, boundFileIds, integrity}) {
  const {fileName, fileSize, lastModified, mimeType} = file;
  const chunks = Math.max(1, Math.ceil(fileSize / chunkSize));
  const fileFlag = createHash('md5').update(lastModified + ' ' + fileName + ' ' + fileSize).digest('hex');
  const payload = new FormData();
  payload.set(fileFlag, JSON.stringify({fileFlag, name:fileName, chunks:String(chunks), parent_id:recordId(relayId), saveType:'1', isNew:'1', fileSize:String(fileSize)}));
  const handle = await open(file.filePath, 'r');
  const unchanged = async () => {
    const info = await handle.stat();
    if (info.size !== fileSize || Math.trunc(info.mtimeMs) !== lastModified) throw new Error('本地附件在上传期间发生变化。');
  };
  try {
    await unchanged();
    if (integrity) await integrity.beforeWrite();
    const receipt = await client.requestDraftRoute('upload/create-log', {body:payload});
    const log = receipt.data?.[fileFlag];
    const fileId = recordId(log?.fileInfo?.id);
    const expected = {relayId,fileId,fileName,fileSize,fileFlag};
    if (boundFileIds?.has(fileId)) throw new Error('Upload did not allocate a new attachment ID. Check the draft attachments.');
    const parts = log?.notUploaded;
    if (!Array.isArray(parts) || log?.status == null || Number(log.status) < 0 || (log.fileInfo.file_name && log.fileInfo.file_name !== fileName))
      throw new Error('附件上传记录无效。');
    const indexes = parts.map(n => /^\d+$/.test(String(n)) ? Number(n) : -1);
    if (indexes.some(n => !Number.isSafeInteger(n) || n < 0 || n >= chunks) || new Set(indexes).size !== indexes.length)
      throw new Error('服务端返回了无效的分块索引。');
    if (integrity) {
      await integrity.allocated(fileId);
      checkAppendReply(receipt,expected,log);
      // The upload ticket uses name, size and mtime, not a content hash.
      // An append cannot vouch for a skipped chunk from another request.
      if (indexes.length !== chunks || ![1,'1'].includes(log.status) ||
          parts.some(n => !['number','string'].includes(typeof n))) throw new Error('无法核对已传分块。');
    }
    for (const index of indexes) {
      const length = Math.min(chunkSize, fileSize - index * chunkSize);
      const buffer = Buffer.alloc(length);
      for (let offset = 0; offset < length;) {
        const {bytesRead} = await handle.read(buffer, offset, length-offset, index*chunkSize+offset);
        if (!bytesRead) throw new Error('无法读完整附件分块。');
        offset += bytesRead;
      }
      if (integrity) {
        if (createHash('sha256').update(buffer).digest('hex') !== integrity.hashes[index]) throw new Error('所选文件已变化。');
        await integrity.beforeWrite();
      }
      const part = new FormData();
      const metadata = {id:'WU_FILE_0', name:fileName, fileType:mimeType, lastModifiedDate:new Date(lastModified).toUTCString(),
        lastModified, size:fileSize, type:'2', from:'moduleFile', chunkSize, fileFlag, fileId};
      if (chunks > 1) Object.assign(metadata, {chunks, chunk:index});
      for (const [key, value] of Object.entries(metadata)) part.set(key, String(value));
      part.set('file', new Blob([buffer], {type:mimeType}), fileName);
      const uploaded = await client.requestDraftRoute('upload/upload-file', {body:part});
      if (integrity) checkAppendReply(uploaded,expected);
    }
    await unchanged();
    if (chunks > 1) {
      if (integrity) await integrity.beforeWrite();
      const merged = await client.requestDraftRoute('upload/merge-chunks', {body:form({fileId})});
      if (integrity) checkAppendReply(merged,expected);
      for (let attempt=0; attempt < maxPolls; attempt++) {
        const reply = await client.requestDraftRoute('upload/verify-file', {body:form({fileId})});
        if (integrity) checkAppendReply(reply,expected,undefined,true);
        const status = reply.data?.status;
        if (integrity && ![3,'3',4,'4'].includes(status)) throw new Error('无法核对附件合并状态。');
        if (Number(status) === 4) return {fileId, fileName};
        if (attempt+1 < maxPolls) await pause(pollDelayMs);
      }
      throw new Error('附件分块合并未在时限内完成。');
    }
    return {fileId, fileName};
  } finally { await handle.close(); }
}
