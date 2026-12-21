import { appVersion as currentVersion } from './app-version.mjs';
// Log text comes from this catalogue. A regex cannot distinguish ordinary prose
// from an unpublished experiment, a filename, or an identifier used as a key.
const messages = Object.freeze({
  'gui.start':'本机工作台已启动。', 'gui.request':'本机请求已完成。', 'gui.reject':'本机请求被拒绝。',
  'gui.failure':'本机操作失败。', 'gui.import':'已导入文档。', 'gui.attachment':'已接收本地附件。',
  'gui.stream_error':'整理流异常中断。', 'gui.stream_cancel':'整理已取消。',
  'ai.start':'AI 操作已开始。', 'ai.done':'AI 操作已完成。', 'ai.failed':'AI 操作失败。',
  'ai.http':'AI 请求已返回响应。', 'ai.retry':'已重新发起 AI 整理。',
  'ai.inference_error':'AI 服务在响应中报告错误。',
  'ai.fallback':'AI 校验已保留原稿。', 'ai.cancelled':'AI 操作已取消。', 'ai.validation':'AI 返回内容需要核对。',
  'auth.start':'开始验证登录。', 'auth.preflight':'已检查登录预检响应。', 'auth.login':'已检查账号验证响应。',
  'auth.sso':'已检查单点登录响应。', 'auth.check':'已检查会话有效性。', 'auth.mfa':'需要邮箱二次验证。',
  'auth.done':'会话验证完成。', 'auth.failed':'会话验证失败。',
  'credentials.load':'读取加密凭据。', 'credentials.save':'保存加密凭据。', 'credentials.clear':'清除加密凭据。',
  'eln.request':'已发起鹰谷请求。', 'eln.response':'已收到鹰谷响应。', 'eln.failed':'鹰谷请求失败。',
  'eln.renew':'正在重新验证鹰谷会话。', 'eln.reconcile':'已核对重连后的草稿。',
  'publish.start':'开始写入草稿。', 'publish.done':'草稿发布流程完成。', 'publish.failed':'草稿发布流程失败。',
  'preview.start':'开始只读核对草稿。', 'preview.done':'已核对草稿，未写入。', 'preview.failed':'只读核对未通过。',
  'publish.skipped':'已跳过同名附件。', 'publish.receipt':'已检查保存回执。', 'publish.readback':'已回读目标草稿。',
  'publish.retry':'正在重新读取草稿。', 'attachment.upload':'上传草稿附件。',
  'runtime.event':'运行事件。',
});
const redacted = '[REDACTED]';
const homePath = /(?:\b[A-Z]:[\\/]Users[\\/]|\/(?:Users|home)\/)[^\\/\s]+/i;
const levels = new Set(['info','warn','error']);
const routes = new Set([
  ...('workbench workbench/reset logs import import-text template template/clear attachment attachment/remove agent-rules ai-allowlist ' +
      'credentials/status credentials/save credentials/clear ai-key/status ai-key/save ai-key/clear models organize organize-stream organize/cancel ' +
      'ai/chat-stream publish preview-target blocks/move blocks/edit bundle/undo auth/test mfa mfa/resend ' +
      'images/read images/check images/confirm images/discard images/pages images/example images/reread '+
      'library/list library/scan library/open library/save library/photos library/history library/prepare library/export '+
      'library/photo-copy library/compare library/reference library/baseline library/backup library/folder library/fork library/acknowledge '+
      'library/plan library/books library/deliver library/arm library/disarm library/supplement library/copy library/work-copy '+
      'append/status append/add append/remove append/preview append/confirm append/acknowledge append/cancel').split(' ').map(s => '/api/'+s),
  ...('unknown site/is-login experiment/view-exp experiment/reload-module experiment/add-module ' +
      'experiment/save-module experiment/save-experiment upload/ue-editor-img-upload upload/upload-file ' +
      'selection/get-book-list-template experiment/get-exp-id-by-exp-num experiment/get-exp-id-by-page ' +
      'experiment-list/my experiment-list/book experiment/new-exp upload/create-log upload/merge-chunks upload/verify-file').split(' '),
]);
const extensions = new Set('other .docx .doc .pdf .txt .md .png .jpg .jpeg .gif .bmp .tif .tiff .webp .svg .csv .tsv .xlsx .xls .pptx .zip .json'.split(' '));
const operations = new Set(['models','polish','structure','chat','image']);
const aiReasons = new Set(['QUOTA','RATE_LIMIT','CONTEXT_LIMIT','TEMPERATURE','STREAM','EFFORT','TOOLS','FILTERED','BAD_REQUEST',
  'OUTPUT_LIMIT','AUTH','INVALID_MODEL','UPSTREAM','INCOMPLETE_STREAM','NETWORK','TIMEOUT','INFERENCE',
  'INVALID_STRUCTURE','EMPTY_BODY','AI_ERROR']);
export const logResponseFields = Object.freeze('status code success ok error state result message msg data exp_id experiment_id expId exp_version'.split(' '));
const publicResponseKeys = new Set(logResponseFields);
const businessCodes = new Set([-1,0,1,200,302,400,401,403,404,409,422,500,503]);
export function logRoute(value) { return routes.has(value) ? value : 'unknown'; }
export function logExtension(value) { return extensions.has(value) ? value : 'other'; }
export function logBusinessCode(value) {
  if (typeof value === 'string' && /^-?\d{1,3}$/.test(value)) value = Number(value);
  return businessCodes.has(value) ? value : undefined;
}
const metrics = new Set(('durationMs bytes count total batch keptCount appliedCount blockCount imageCount attachmentCount ' +
  'warningCount revision').split(' '));
const flags = new Set(['ok','verified','receiptRecovered','receiptConfirmed','hiddenControlsMatch']);
const groups = new Set(['summary','metrics','details','counts']);
const metaKeys = [...metrics, ...flags, ...groups, 'extension','operation','reason','route','status','httpStatus','responseKeys','businessCode'];

// Iterate trusted keys, never caller-controlled key names. In particular, a
// response may use an upload hash, sample name or account as its property name.
function cleanMeta(input, protect, depth = 0) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || depth > 3) return;
  const output = {};
  for (const key of metaKeys) {
    const field = Object.getOwnPropertyDescriptor(input,key);
    if (!field || !Object.hasOwn(field,'value')) continue;
    const value = field.value;
    let safe;
    if (metrics.has(key)) {
      if (Number.isSafeInteger(value) && value >= 0) safe = value;
    } else if (flags.has(key)) {
      if (typeof value === 'boolean') safe = value;
    } else if (key === 'status' || key === 'httpStatus') {
      if (Number.isInteger(value) && value >= 100 && value <= 599) safe = value;
    } else if (key === 'businessCode') {
      safe = logBusinessCode(value);
    } else if (key === 'route') safe = logRoute(value);
    else if (key === 'operation') safe = operations.has(value) ? value : undefined;
    else if (key === 'reason') safe = aiReasons.has(value) ? value : undefined;
    else if (key === 'extension') safe = logExtension(value);
    else if (key === 'responseKeys' && Array.isArray(value)) {
      // Export a subset in fixed order, with each name at most once.
      const known = new Set();
      for (let i=0; i<Math.min(value.length,64); i++) {
        const name = Object.getOwnPropertyDescriptor(value,i)?.value;
        if (publicResponseKeys.has(name)) known.add(name);
      }
      safe = [...publicResponseKeys].filter(name => known.has(name)).map(protect);
    } else if (groups.has(key)) safe = cleanMeta(value,protect,depth+1);
    if (safe !== undefined) output[key] = typeof safe === 'object' ? safe : protect(safe);
  }
  return Object.keys(output).length ? output : undefined;
}

// Optional instrumentation must never interrupt a login, write, or stream.
export function emitLog(onLog, level, event, meta) {
  if (typeof onLog !== 'function' || !levels.has(level) || typeof event !== 'string' || !Object.hasOwn(messages,event)) return;
  try {
    const pending = onLog(level,event,messages[event],cleanMeta(meta,value => value));
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch { /* The application does not depend on a diagnostic consumer. */ }
}

export function createRuntimeLogger({maxEntries = 2000, appVersion = currentVersion, nodeVersion = process.version,
  platform = process.platform, extraSensitiveValues = []} = {}) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 0 || maxEntries > 0xffffffff) throw new RangeError('日志容量必须是非负整数。');
  const secrets = new Set();
  const buffer = [];
  let first = 0, dropped = 0, warnCount = 0, errorCount = 0;

  function rememberSecret(value) {
    if (Number.isSafeInteger(value)) value = String(value);
    if (typeof value === 'string' && value.length) secrets.add(value);
  }
  for (const value of extraSensitiveValues) rememberSecret(value);
  function protect(value) {
    const text = String(value);
    for (const secret of secrets) if (text.includes(secret)) return redacted;
    return value;
  }
  function onLog(level, event, message, meta) {
    if (!levels.has(level)) return;
    const id = typeof event === 'string' && Object.hasOwn(messages,event) ? event : 'runtime.event';
    let label = messages[id];
    if (message != null && message !== label) {
      // Withhold the entire untrusted message, even if it looks like a benign
      // filename or has no recognizable credential prefix. Keep no path tail.
      label += typeof message === 'string' && homePath.test(message) ? ' <USER_HOME> '+redacted : ' '+redacted;
    }
    const entry = {at:new Date().toISOString(),level,event:protect(id),message:protect(label)};
    const safe = cleanMeta(meta,protect);
    if (safe) entry.meta = safe;
    if (buffer.length === maxEntries) {
      dropped++;
      if (!maxEntries) return;
      const old = buffer[first];
      if (old.level === 'warn') warnCount--;
      if (old.level === 'error') errorCount--;
      buffer[first] = entry;
      first = (first+1) % maxEntries;
    } else buffer.push(entry);
    if (level === 'warn') warnCount++;
    if (level === 'error') errorCount++;
  }
  function summary() {
    return {total:buffer.length,warnCount,errorCount,dropped,oldestAt:buffer[first]?.at ?? null,
      newestAt:buffer.length ? buffer[(first + buffer.length - 1) % buffer.length].at : null};
  }
  function copyMeta(value) {
    if (Array.isArray(value)) return value.map(copyMeta);
    if (typeof value !== 'object') return protect(value);
    return Object.fromEntries(Object.entries(value).map(([k,v]) => [k,copyMeta(v)]));
  }
  function entries(scope = 'all') {
    if (scope !== 'all' && scope !== 'warn') throw new TypeError('日志范围仅支持 all 或 warn。');
    const result = [];
    for (let i=0; i<buffer.length; i++) {
      const entry = buffer[(first+i) % buffer.length];
      if (scope === 'warn' && entry.level === 'info') continue;
      // Apply secrets registered since insertion as well. Construct fresh
      // objects so a consumer cannot mutate the buffered record.
      const copy = {...entry, event:protect(entry.event), message:protect(entry.message)};
      if (entry.meta) copy.meta = copyMeta(entry.meta);
      result.push(copy);
    }
    return result;
  }
  function exportText(scope = 'all') {
    const selected = entries(scope);
    const safeVersion = value => typeof value === 'string' && /^v?\d+\.\d+\.\d+(?:-(?:rc|beta|alpha)\.\d+)?$/.test(value)
      ? protect(value) : redacted;
    const system = ['win32','darwin','linux','freebsd','openbsd','sunos','aix','android','cygwin','netbsd'].includes(platform) ? protect(platform) : redacted;
    const lines = ['# 鹰谷实验记录助手 · 运行日志','# Version: '+safeVersion(appVersion),'# Scope: '+scope,
      '# Exported: '+new Date().toISOString(),'# Platform: '+system,'# Node: '+safeVersion(nodeVersion),
      '# Total: '+buffer.length,'# Warnings: '+warnCount,'# Errors: '+errorCount,
      '# 告警与错误合计: '+(warnCount+errorCount),'# Dropped: '+dropped];
    for (const {at,level,event,message,meta} of selected) {
      lines.push(at+' ['+level.toUpperCase()+'] ['+event+'] '+message+(meta ? ' '+JSON.stringify(meta) : ''));
    }
    if (scope === 'warn' && !selected.length) lines.push('# No warning or error entries recorded.');
    return lines.join('\n')+'\n';
  }
  return {onLog,rememberSecret,summary,entries,exportText,
    info:(event,message,meta) => onLog('info',event,message,meta),
    warn:(event,message,meta) => onLog('warn',event,message,meta),
    error:(event,message,meta) => onLog('error',event,message,meta),
    clear() { buffer.length = 0; first = dropped = warnCount = errorCount = 0; },
  };
}
