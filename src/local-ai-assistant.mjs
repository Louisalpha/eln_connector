import { lookup } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { blocksToBundle, bundleToBlocks, extractTemplateSummary } from './record-blocks.mjs';
import { prepareRecordTools, runRecordSkill, skillFile } from './record-tools.mjs';
import { emitLog } from './runtime-logger.mjs';
import { AiError, maxAutoWaitMs, maxResponse, parseJson, readResponse, withReasoning } from './ai-transport.mjs';
export { AiError };
import { allBlocks, bySection, chatScopes, editorFields, lineRole, nativeGroups, nativeRole, sectionHeading, sections, sectionLabels, sectionSpecs } from './record-sections.mjs';
import { isIPv4, isIPv6 } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

// 可在此维护默认内置的学校 / 机构受信任 AI API 地址白名单；本机与局域网私网地址始终默认允许。
export const DEFAULT_ALLOWED_AI_BASE_URLS = Object.freeze([
  'http://console.cfff.fudan.edu.cn/token/v1',
  'https://console.cfff.fudan.edu.cn/token/v1',
]);

const forbiddenTarget = () => new AiError('AI 服务必须使用本机、局域网地址，或已加入白名单的学校 / 机构地址。');
const invalidAllowlistEntry = () => new AiError('白名单地址必须为有效的 http:// 或 https:// 地址，且不能包含通配符、账号密码或查询参数。');
const invalidAllowlistList = () => new AiError('AI 地址白名单格式无效，应为不超过 64 条有效地址的数组。');
const networkError = () => new AiError('无法连接 AI 服务或连接已中断，请检查网络与服务地址。','NETWORK');
const cancelled = () => new AiError('已停止整理，已完成的修改已保留。', 'ABORTED');

export function isPrivateAiAddress(address) {
  if (address === '::1') return true;
  if (!isIPv4(address)) return false;
  const [a, b] = address.split('.').map(Number);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function isStrictIPv4(host) {
  const parts = host.split('.');
  return parts.length === 4 && parts.every(part => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

function expandIPv6(address) {
  if (typeof address !== 'string' || !address || address.includes('%')) return null;
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part, allowIPv4Tail) => {
    if (!part) return [];
    const tokens = part.split(':');
    const groups = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (allowIPv4Tail && i === tokens.length - 1 && token.includes('.')) {
        if (!isStrictIPv4(token)) return null;
        const [a, b, c, d] = token.split('.').map(Number);
        groups.push((a << 8) | b, (c << 8) | d);
      } else if (/^[0-9a-f]{1,4}$/i.test(token)) {
        groups.push(Number.parseInt(token, 16));
      } else {
        return null;
      }
    }
    return groups;
  };
  const head = parsePart(halves[0], halves.length === 1);
  if (!head) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const tail = parsePart(halves[1], true);
  if (!tail || head.length + tail.length >= 8) return null;
  return [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail];
}

function isRoutableAiAddress(address) {
  if (isPrivateAiAddress(address)) return true;
  if (isIPv4(address)) {
    const [a, b] = address.split('.').map(Number);
    return a !== 0 && !(a === 169 && b === 254) && a < 224;
  }
  if (isIPv6(address)) {
    const groups = expandIPv6(address);
    if (!groups || groups.every(group => group === 0)) return false;
    if ((groups[0] & 0xffc0) === 0xfe80 || (groups[0] & 0xff00) === 0xff00) return false;
    if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 &&
        groups[4] === 0 && groups[5] === 0xffff) {
      const ipv4 = [(groups[6] >> 8) & 0xff, groups[6] & 0xff, (groups[7] >> 8) & 0xff, groups[7] & 0xff].join('.');
      return isRoutableAiAddress(ipv4);
    }
    return true;
  }
  return false;
}

function parseEndpoint(raw, errorFactory) {
  if (typeof raw !== 'string') throw errorFactory();
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) throw errorFactory();
  // Check the authority before WHATWG URL normalizes integer, hex and octal IPv4 spellings.
  const match = /^https?:\/\/(\[::1\]|[a-z0-9.-]+)(?::([0-9]+))?(\/[a-z0-9_./-]*)?$/i.exec(trimmed);
  if (!match) throw errorFactory();
  if (match[2] !== undefined && (/^0/.test(match[2]) || Number(match[2]) > 65535)) throw errorFactory();
  const rawPath = match[3] || '';
  if (rawPath.includes('//') || rawPath.split('/').some(segment => segment === '.' || segment === '..')) {
    throw errorFactory();
  }
  const hostname = match[1].toLowerCase();
  const ipv4 = isStrictIPv4(hostname);
  const labels = hostname.split('.');
  if (hostname !== '[::1]' && !ipv4) {
    const validDomain = labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
      !/^(?:0x[0-9a-f]+|\d+)$/i.test(hostname) && !(labels.length > 1 && /^\d+$/.test(labels.at(-1)));
    if (!validDomain) throw errorFactory();
  }
  let url;
  try { url = new URL(trimmed); } catch { throw errorFactory(); }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' ||
      url.hostname !== hostname) {
    throw errorFactory();
  }
  const pathPrefix = url.pathname.replace(/\/+$/, '');
  return { url, hostname, labels, ipv4, pathPrefix };
}

export function normalizeAllowedAiBaseUrl(raw) {
  const { url, hostname, ipv4, pathPrefix } = parseEndpoint(raw, invalidAllowlistEntry);
  if (ipv4 && !isRoutableAiAddress(hostname)) throw invalidAllowlistEntry();
  return url.origin + pathPrefix;
}

export function normalizeAllowedAiBaseUrls(list) {
  if (!Array.isArray(list) || list.length > 64) throw invalidAllowlistList();
  const seen = new Set();
  for (const item of list) seen.add(normalizeAllowedAiBaseUrl(item));
  return Object.freeze([...seen]);
}

function parseAllowlistRules(allowedBaseUrls) {
  return normalizeAllowedAiBaseUrls(allowedBaseUrls).map(entry => {
    const parsed = new URL(entry);
    return { origin: parsed.origin, pathPrefix: parsed.pathname.replace(/\/+$/, '') };
  });
}

function apiBase(raw, allowlistRules = []) {
  const { url, hostname, labels, ipv4, pathPrefix } = parseEndpoint(raw, forbiddenTarget);
  const prefix = pathPrefix.endsWith('/v1') ? pathPrefix : pathPrefix + '/v1';
  url.pathname = prefix + '/';
  const allowPublicDns = allowlistRules.some(rule =>
    url.origin === rule.origin &&
    (rule.pathPrefix === '' || prefix === rule.pathPrefix || prefix.startsWith(rule.pathPrefix + '/')));
  if (!allowPublicDns) {
    const named = !ipv4 && (labels.length === 1 || labels.at(-1) === 'local');
    if (hostname !== '[::1]' && !isPrivateAiAddress(hostname) && !named) throw forbiddenTarget();
  }
  return { url, allowPublicDns };
}

async function pinAddress(host, resolve, allowPublicDns = false) {
  if (allowPublicDns ? isRoutableAiAddress(host) : isPrivateAiAddress(host)) {
    return [{ address: host, family: isIPv6(host) ? 6 : 4 }];
  }
  if (isIPv4(host) || isIPv6(host)) throw forbiddenTarget();
  let records;
  try { records = await resolve(host, { all: true, verbatim: true }); }
  catch { throw networkError(); }
  const validAddress = allowPublicDns ? isRoutableAiAddress : isPrivateAiAddress;
  if (!Array.isArray(records) || !records.length || records.some(record =>
    !record || !validAddress(record.address) ||
    record.family !== (isIPv6(record.address) ? 6 : 4))) throw forbiddenTarget();
  return records.map(({ address, family }) => ({ address, family }));
}

const entities = {amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'"};
function plain(text) {
  return text.replace(/&(amp|lt|gt|quot|#39);/g, (_, entity) => entities[entity]);
}
function escapeText(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Record editable text offsets only in well-formed compiler fragments. Tables, images,
// attributes and other bundle fields never enter the request or response mapping.
function proseFields(html, field) {
  const token = /<\/?([a-z][a-z0-9]*)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>|([^<]+)/giy;
  const stack = [];
  const fields = [];
  let match;
  let end = 0;
  while ((match = token.exec(html))) {
    end = token.lastIndex;
    if (match[1]) {
      const tag = match[1].toLowerCase();
      if (match[0].startsWith('</')) {
        if (stack.pop() !== tag) return [];
      } else if (!/^(?:img|br|hr|wbr)$/.test(tag) && !match[0].endsWith('/>')) stack.push(tag);
    } else if (match[2].trim() && stack.length && stack.every(tag => /^(?:p|span|h[1-6]|li|ol|ul|b|i|em|strong)$/.test(tag))) {
      const text = plain(match[2]);
      if (!/media[/\\]/i.test(text)) fields.push({field, start: match.index, end, text});
    }
  }
  return end === html.length && !stack.length ? fields : [];
}

function editableFields(bundle) {
  const fields = [];
  for (const field of ['title', 'keywords']) {
    const text = bundle?.metadata?.[field];
    if (typeof text === 'string' && text.trim() && !/media[/\\]/i.test(text)) fields.push({field, text});
  }
  for (const field of editorFields) {
    if (typeof bundle[field] === 'string') fields.push(...proseFields(bundle[field], field));
  }
  return fields;
}

const groupName = {title:'标题与关键词', keywords:'标题与关键词', ...Object.fromEntries(sectionSpecs.map(s=>[s.role+'Html',s.label]))};
// Compare the ordered measurements, ignoring only the spacing between a value and its unit.
const measurementPattern = /(?:pH|OD)(?=\s*[:=：]?\s*[+-]?[\d.])|([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)(?:\s*(mm|cm|nm|[μµu]m|m[Ll]|[μµu][Ll]|L|mg|kg|[μµu]g|ng|g|mM|[μµu]M|nM|M|%|°C|℃|rpm|[×x]g|min|h|s|kDa|Da|OD\d*|pH)(?![a-zA-Zμµ]))?/g;
function measurementTokens(text) {
  return Array.from(text.matchAll(measurementPattern), ([matched, number, unit]) =>
    number === undefined ? matched : number + (unit ? ':' + unit : '')).join('|');
}
const batchSize = 1200;

function smallerBatches(items, error, progress) {
  if (['CONTEXT_LIMIT','OUTPUT_LIMIT'].includes(error.code) && items.length===1 && items[0].text?.length>256) {
    const part=items[0];
    let mid=Math.ceil(part.text.length/2);
    const window=part.text.slice(Math.max(0,mid-140),mid);
    const last=Math.max(...['。','？','！','；','\n',' '].map(c=>window.lastIndexOf(c)));
    if (last>=0 && mid-window.length+last>=64) mid-=window.length-last-1;
    if (/[\uD800-\uDBFF]/.test(part.text[mid-1])) mid--;
    const pieces=[part.text.slice(0,mid),part.text.slice(mid)].map((text,index)=>part.entry
      ? {...part,text,result:text}
      : {...part,text,...(part.sourceId?{sourceId:part.sourceId+'.'+(index+1),sourceStart:(part.sourceStart ?? 0)+(index?mid:0)}:{})});
    if (part.entry) {
      const {entry}=part;
      entry.measurements ??= measurementTokens(entry.text);
      entry.parts.splice(entry.parts.indexOf(part),1,...pieces);
    }
    return pieces.map(item=>[item]);
  }
  if (!['CONTEXT_LIMIT','OUTPUT_LIMIT'].includes(error.code) || items.length < 2) {
    if (error instanceof AiError && error.code !== 'ABORTED')
      error.message = '第 ' + progress.batch + ' / ' + progress.totalBatches + ' 批：' + error.message;
    throw error;
  }
  const middle = Math.ceil(items.length / 2);
  return [items.slice(0,middle),items.slice(middle)];
}

// Split a long text node at a sentence or word boundary when possible. Offsets refer to
// the original node so emitting an intermediate bundle cannot displace a later edit.
function batchesFor(entries) {
  const batches = [];
  let batch;
  for (const entry of entries) {
    entry.parts = [];
    for (let start = 0; start < entry.text.length;) {
      let end = Math.min(start + batchSize, entry.text.length);
      if (end < entry.text.length) {
        const tail = entry.text.slice(start + 800, end);
        const boundary = Math.max(...['。','！','？','；','\n',' '].map(c => tail.lastIndexOf(c)));
        if (boundary >= 0) end = start + 800 + boundary + 1;
        if (/[\uD800-\uDBFF]/.test(entry.text[end-1])) end--;
      }
      const text = entry.text.slice(start,end);
      const part = {entry, text, result:text};
      entry.parts.push(part);
      const section = groupName[entry.field];
      if (!batch || batch.section !== section || batch.parts.length >= 6 || batch.size + text.length > batchSize) {
        batch = {section, parts:[], size:0};
        batches.push(batch);
      }
      batch.parts.push(part);
      batch.size += text.length;
      start = end;
    }
    if (entry.parts.length > 1) entry.measurements = measurementTokens(entry.text);
  }
  return batches;
}

function snapshot(bundle, entries) {
  const result = {...bundle, metadata:{...bundle.metadata}};
  const offsets = Object.fromEntries(editorFields.map(field=>[field,0]));
  const fragments = Object.fromEntries(editorFields.map(field=>[field,[]]));
  for (const {field, start, end, text, parts} of entries) {
    const next = parts.map(part => part.result).join('');
    if (next === text) continue;
    if (start === undefined) result.metadata[field] = next;
    else {
      fragments[field].push(bundle[field].slice(offsets[field], start), escapeText(next));
      offsets[field] = end;
    }
  }
  for (const field of Object.keys(fragments)) {
    if (fragments[field].length) result[field] = fragments[field].join('') + bundle[field].slice(offsets[field]);
  }
  return result;
}

function firstJson(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '').trim();
  const start = text.search(/[[{]/);
  if (start < 0) return null;
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '[' || c === '{') depth++;
    else if ((c === ']' || c === '}') && --depth === 0) return parseJson(text.slice(start,i+1));
  }
  return null;
}

function unpack(raw, size) {
  const object = firstJson(raw);
  const list = Array.isArray(object) ? object : object?.items ?? object?.texts;
  if (!Array.isArray(list)) return null;
  if (list === object?.texts || list.some(item => typeof item === 'string')) return list.length === size ? list : null;
  const byId = new Map();
  for (const item of list) {
    if (!Number.isInteger(item?.id) || item.id < 0 || item.id >= size) continue;
    byId.set(item.id, byId.has(item.id) ? null : item.text);
  }
  return Array.from({length:size}, (_, id) => byId.get(id));
}

function invalidEdit(text, original, apiKey) {
  if (typeof text !== 'string' || !text.trim()) return '缺少对应编号的有效文本';
  if (text.length > original.length * 4 + 1024) return '修订内容超过长度限制';
  if (/media[/\\]/i.test(text) || /<\/?[a-z][^>]*>|<!--|<!doctype/i.test(text)) return '包含图片路径或 HTML 标记';
  if (measurementTokens(text) !== measurementTokens(original)) return '数值、数字格式或相邻单位发生改变';
  if (apiKey && text.includes(apiKey)) return '包含访问凭据信息';
  return '';
}

// Retain only the visible answer. Carry incomplete tag prefixes across network chunks,
// so even a split opening tag cannot expose reasoning in an activity preview.
function collectReply(report, apiKey) {
  let visible = '', tail = '', thinking = false, chars = 0, prevPhase, last = 0, oversized = false;
  const calls = new Map();
  let toolSize=0;
  function preview() {
    // Decode even an unfinished JSON string; keep incomplete escape sequences private
    // until enough bytes arrive to display the actual character.
    const start = visible.lastIndexOf('"text"');
    if (start < 0) return '';
    const match = /^"text"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(visible.slice(start));
    if (!match) return '';
    const raw = match[1].replace(/\\u[0-9a-f]{0,3}$/i,'');
    let text = parseJson('"' + raw + '"') || '';
    if (apiKey) {
      text = text.replaceAll(apiKey, '…');
      // A delta may end halfway through the configured key.
      for (let n = Math.min(apiKey.length-1,text.length); n > 0; n--) {
        if (text.endsWith(apiKey.slice(0,n))) { text = text.slice(0,-n) + '…'; break; }
      }
    }
    text = text.replace(/(?:Bearer\s+\S+|(?:password|cookie|api[_-]?key|token|secret)\s*[:=]\s*\S+)/gi, '…')
      .replace(/\S+@\S+\.\S+/g, '…').replace(/<[^>]*>|[\x00-\x1f\x7f]/g, ' ');
    return text.slice(-100);
  }
  async function activity(phase, force = false) {
    const now = Date.now();
    if (!force && phase === prevPhase && now - last < 150) return;
    last = now;
    prevPhase = phase;
    await report({phase,chars,preview:phase === 'writing' ? preview() : ''});
  }
  function append(s) {
    if (oversized || !s) return;
    if (visible.length + s.length > maxResponse) { oversized = true; visible = ''; }
    else visible += s;
  }
  async function delta(message) {
    if (typeof message.reasoning_content === 'string' && message.reasoning_content) {
      chars += message.reasoning_content.length;
      await activity('thinking');
    }
    if (Array.isArray(message.tool_calls)) {
      for (const [i,entry] of message.tool_calls.entries()) {
        const index=entry?.index ?? i;
        if (!Number.isSafeInteger(index) || index<0 || index>=8) throw dataError();
        const call=calls.get(index) ?? {name:'',args:''};
        const {name='',arguments:args=''}=entry?.function ?? {};
        if (typeof name!=='string' || typeof args!=='string') throw dataError();
        toolSize+=name.length+args.length;
        if (toolSize>maxResponse) throw new AiError('模型工具参数超过本机处理上限。','OUTPUT_LIMIT');
        chars+=args.length;
        call.name+=name;
        call.args+=args;
        calls.set(index,call);
      }
      // Never copy the tool arguments or reasoning into an activity preview.
      if (message.tool_calls.length) await activity('organizing');
    }
    if (typeof message.content !== 'string' || !message.content) return;
    chars += message.content.length;
    let data = tail + message.content;
    tail = '';
    while (data) {
      const tag = thinking ? '</think>' : '<think>';
      const lower = data.toLowerCase();
      const pos = lower.indexOf(tag);
      if (pos >= 0) {
        if (!thinking) append(data.slice(0, pos));
        if (pos) await activity(thinking ? 'thinking' : 'writing');
        thinking = !thinking;
        if (thinking) await activity('thinking');
        data = data.slice(pos + tag.length);
      } else {
        let n = Math.min(tag.length - 1, data.length);
        while (n && !lower.endsWith(tag.slice(0,n))) n--;
        tail = n ? data.slice(-n) : '';
        const content = data.slice(0,data.length-n);
        if (!thinking) append(content);
        if (content) await activity(thinking ? 'thinking' : 'writing');
        break;
      }
    }
  }
  // Each retry starts with a new answer. Never append the new response to the
  // visible or hidden tail of an interrupted stream.
  delta.reset = () => {
    visible = tail = ''; thinking = oversized = false;
    calls.clear(); toolSize = 0;
    chars = last = 0; prevPhase = undefined;
  };
  return {delta, get toolCalls(){return [...calls.values()];}, async finish() {
    if (!thinking) append(tail);
    if (prevPhase) await activity(prevPhase, true);
    return oversized ? null : visible;
  }};
}

const blockFormat = '块格式为 {kind:"heading",level:3,text}、{kind:"paragraph",text}、{kind:"table",caption,columns,rows} 或 {kind:"figure",mediaPath,alt,caption}。表格和段落用纯文本；仅使用输入提供的图片路径。';
const structureFormat = [
  '只输出一个 JSON 对象，字段为 explanation、title、keywords、materialsRows、abstract、purpose、design、procedure、results、conclusion、references、notes。',
  'explanation、title、keywords 是字符串，notes 是字符串数组，materialsRows 是六列字符串数组的数组。分批时仅整理本批 items。',
  '以下都是区块数组：abstract 仅收已有摘要，purpose 收目的、背景与原理，design 收计划、方案、分组、对照、预期结果，procedure 收实际操作与配方，results 收实测观察、图与讨论，conclusion 仅收原文明确给出的结论，references 仅收原文文献。无依据的栏目返回空数组。',
  '用编号归类。每个有 sourceId 的原稿区块须且只能出现一次。例如 "design":[{"sourceId":"P2"}]。不要重抄或改写原文，程序会按编号保留全文、表格、格式和原图。图片和图注跟随对应段落。原分栏仅供参考。',
  '仅可新增简洁的分段 heading。将段落中的明确清单转表时可用带 sourceId 的完整 table，逐字保留原有数据和单位。已有表格或图片只返回 sourceId。不要杜撰编号、样本、数据、引文或未发生的操作。',
  '材料表的六列依次为名称、批号、规格、货号或型号、生产厂家、备注。原表会自动保留，不必重复提取。仅补充原文明确登记的新条目，缺少的字段用空字符串。若无新增材料，materialsRows 返回 []。',
  'contextHeadings 只用于理解上下文，不要再次输出。supplementalNotes 是用户的补充信息，不把分类要求当作正文。目的和设计最终会合入摘要，结论和文献会接在结果之后。不要新建这些栏目标题，禁止把同一段复制到摘要中。',
  'explanation 返回空字符串，正常时 notes 返回 []。只有原稿中明确互相矛盾的事实才写一条简短提示，以“冲突：”起头，指出对应的原稿编号和两个值。缺少非必填信息、排版选择、批次进度均无需提醒。',
].join('\n');
const chatFormat = '结合有编号的全部区块理解全文。回答问题时 patches 返回空数组。用户要求编辑时仅修改 scope 和 targetBlockIds 授权的部分。仅返回 JSON {reply,patches}。每个补丁 op 为 update_metadata(title/keywords)、update_materials(materialsRows)、replace_block(id,block)、insert_after(id,block)、insert_start(section,block)、delete_block(id)、move_block(id,toSection，可选 afterId)、replace_section(section,blocks)。section/toSection 可选 '+sections.join('、')+'。';
const dataError = () => new AiError('模型返回的结构或区块格式无效，请重试。', 'INVALID_STRUCTURE');
const expectText = s => { if (typeof s !== 'string') throw dataError(); return s; };
function expectRows(rows) {
  if (!Array.isArray(rows) || rows.some(r => !Array.isArray(r) || r.length !== 6 || r.some(s => typeof s !== 'string'))) throw dataError();
  return rows;
}
function outputBlock(b) {
  if (typeof b === 'string') b = {kind:'paragraph', text:b};
  if (!b || typeof b !== 'object') throw dataError();
  const kind = b.kind ?? b.type;
  if (kind === 'heading' || kind === 'paragraph') {
    const value = expectText(b.text ?? b.content);
    if (!value.trim()) return null;
    if (kind === 'paragraph') return {kind,text:value};
    const level = /^[1-6]$/.test(String(b.level).trim()) ? Number(b.level) : 3;
    return {kind,level,text:value};
  }
  if (kind === 'figure') return {kind,mediaPath:expectText(b.mediaPath),alt:expectText(b.alt ?? ''),caption:expectText(b.caption ?? '')};
  if (kind === 'table') {
    if (!Array.isArray(b.columns) || !b.columns.length || !Array.isArray(b.rows) ||
      b.rows.some(r => !Array.isArray(r) || !r.length || r.length>b.columns.length)) throw dataError();
    return {kind, caption:expectText(b.caption ?? ''),columns:b.columns.map(expectText),rows:b.rows.map(r=>r.map(expectText))};
  }
  throw dataError();
}
const bodyItem = item => ['paragraph','heading','table'].includes(item.kind);
const emptyBody = () => new AiError('模型未返回有效的步骤或结果正文，已自动保留原稿，请重试或改用对话微调。','EMPTY_BODY');
const blockFromItem = ({section,sourceId,...block}) => block;

// Keep the full source object in memory. The AI only routes an existing large
// table by ID, so it needs a representative view, not every cell or any bytes.
function routingView(item) {
  if (item.kind!=='table' || JSON.stringify(item).length<=5000) return item;
  const cells = row => row.slice(0,12).map(s=>s.slice(0,64));
  return {section:item.section,id:item.id,sourceId:item.sourceId,kind:item.kind,
    caption:item.caption.slice(0,256),columns:cells(item.columns),
    rows:[...item.rows.slice(0,2),...(item.rows.length>2?item.rows.slice(-1):[])].map(cells),tablePreviewOnly:true};
}

function splitProse(text, bySentence=false) {
  const pieces = [];
  // Never split on a decimal point or a bare Latin abbreviation. Give the
  // skill neighbouring sentences to classify; restore adjacent runs below.
  let start=0;
  for (const boundary of text.matchAll(/(?:[。；！？\n]|[.!?](?=\s))[\s”’）)]*/gu)) {
    const offset=boundary.index+boundary[0].length;
    if (boundary[0][0]==='.' && /(?:\b(?:figs?|eq|e\.g|i\.e|no|dr|mr|vs|et al|[A-Z])|^\s*\d{1,3})\.$/i.test(text.slice(start,boundary.index+1))) continue;
    if (offset<text.length && (bySentence || lineRole(text.slice(offset,offset+120)))) {
      pieces.push(text.slice(start,offset)); start=offset;
    }
  }
  if (start<text.length || !pieces.length) pieces.push(text.slice(start));
  return pieces;
}

function orderedBlocks(doc,order) {
  const grouped=sections.flatMap(section=>doc[section+'Blocks'].map(block=>({section,block})));
  if (!Array.isArray(order) || order.length!==grouped.length) return grouped;
  const indices=bySection(()=>0);
  const sequence=[];
  for (const section of order) {
    if (!sections.includes(section)) return grouped;
    const block=doc[section+'Blocks'][indices[section]++];
    if (!block) return grouped;
    sequence.push({section,block});
  }
  return sequence;
}
function modelMetadata(doc,source) {
  const {title,keywords}=doc.metadata;
  return {title:title===source.titlePlaceholder?'':title,keywords};
}

function structureBatches(doc, supplementalNotes, bySentence=false, source) {
  const items = [];
  function splitText(item) {
    const parts=[];
    for (const text of splitProse(item.text,bySentence && !!item.id)) {
      for (let offset=0;offset<text.length;) {
        let end=Math.min(text.length,offset+5400);
        if (end<text.length) {
          const tail=text.slice(end-1000,end);
          const boundary=Math.max(...['。','！','？','；','\n',' '].map(c=>tail.lastIndexOf(c)));
          if (boundary>=0) end-=tail.length-boundary-1;
          if (/[\uD800-\uDBFF]/.test(text[end-1])) end--;
          const limit=Math.min(end+256,text.length);
          while (end<limit && /[\w.+-]/.test(text[end-1]) && /[\w.+-]/.test(text[end])) end++;
        }
        parts.push(text.slice(offset,end));
        offset=end;
      }
    }
    let sourceStart=0;
    for (const [i,text] of parts.entries()) {
      const piece={...item,text};
      if (item.id) {
        piece.sourceId=parts.length>1 ? item.id+'.'+(i+1) : item.id;
        if (parts.length>1) piece.sourceStart=sourceStart;
        piece.section=lineRole(text) || item.section;
        if (piece.section==='materials') piece.section=item.section;
      }
      items.push(piece);
      sourceStart+=text.length;
    }
  }
  // The native inventory has no text IDs to route. Keep those rows in the
  // source document instead of spending batch capacity on an already-built table.
  if (!bySentence) doc.materialsRows.forEach(row=>items.push({section:'materials',row}));
  for (const {section,block:b} of orderedBlocks(doc,bySentence?source?.recordReadingOrder:null)) {
    const item={section,...b,sourceId:b.id};
    if (b.kind==='paragraph') splitText(item);
    else items.push(item);
  }
  if (supplementalNotes) splitText({section:'supplementalNotes',text:supplementalNotes});
  // Keep each heading with its first paragraph, and each figure with its
  // caption. Prefer a section boundary to a cut halfway through a paragraph.
  const groups=[];
  for (const item of items) {
    const prev=groups.at(-1)?.at(-1);
    const caption = item.kind==='paragraph' && /^(?:图|fig(?:ure)?\.?)\s*\d/i.test(item.text);
    if (prev && prev.section===item.section && groups.at(-1).length<4 &&
        (prev.kind==='heading' || item.kind==='figure' && prev.kind==='paragraph' || prev.kind==='figure' && caption ||
         bySentence && item.id && prev.id===item.id && (prev.text?.length ?? 0)+item.text.length<1800)) {
      groups.at(-1).push(item);
    } else groups.push([item]);
  }
  const batches=[[]];
  let size=0;
  for (const group of groups) {
    const length=JSON.stringify(group.map(routingView)).length;
    const batch=batches.at(-1);
    const sectionChange=group[0].section!==batch.at(-1)?.section;
    if (batch.length && (size+length>12500 || batch.length+group.length>55 ||
        size>7000 && (sectionChange || group[0].kind==='heading'))) {
      batches.push([]); size=0;
    }
    batches.at(-1).push(...group); size+=length;
  }
  return batches;
}

function resolveBatch(items,answer,requireReferences,routingOnly,semantic=false) {
  const indexed = new Map(items.filter(i=>i.sourceId).map(i=>[i.sourceId,i]));
  const columns = bySection(section=>answer[section] ?? answer[section+'Blocks'] ?? []);
  if (sections.some(s=>!Array.isArray(columns[s]))) throw dataError();
  const output=bySection(()=>[]);
  const entries=Object.values(columns).flat();
  const isReference=s=>typeof s==='string' && /^[AODPRCF][1-9]\d*(?:\.\d+)*$/.test(s);
  const reference = b=>isReference(b) ? b : b?.sourceId ?? (isReference(b?.id) ? b.id : undefined);
  const anchored=requireReferences || entries.some(b=>reference(b)!=null);
  if (requireReferences && indexed.size && !entries.some(b=>indexed.has(reference(b)))) throw emptyBody();
  const used=new Set(), warnings=new Set(), notes=new Set();
  const duplicateIds=new Set(), keptIds=new Set();
  const warn = msg => warnings.add(msg);
  const body=items.some(bodyItem);
  const order = new Map([...indexed.keys()].map((key,i)=>[key,i]));
  const position = new Map();
  let returned=false;
  // Older custom prompts may still return full blocks. Restore exact source
  // nodes (including their links and formatting) when there is an exact match.
  const stable = new Map();
  for (const item of indexed.values()) {
    const key=JSON.stringify(outputBlock(item));
    if (!stable.has(key)) stable.set(key,[]);
    stable.get(key).push(item);
  }
  for (const section of sections) {
    for (const candidate of columns[section]) {
      const ref=reference(candidate);
      if (ref!=null) {
        const item=indexed.get(ref);
        if (!item || used.has(ref)) {
          if (item) duplicateIds.add(item.id);
          else warn('已忽略不存在的原文编号，请核对分栏。');
          continue;
        }
        used.add(ref);
        let block=blockFromItem(item);
        // Preserve a labelled original even when the model confused a plan
        // with a measured outcome. Existing tables and figures are immutable.
        const explicit=(block.kind==='paragraph' || block.kind==='heading') &&
          (semantic?sectionHeading(block.text)?.role:lineRole(block.text));
        const destination=sections.includes(explicit) ? explicit : section;
        if (!routingOnly && item.kind==='paragraph' && (candidate?.kind ?? candidate?.type)==='table') {
          try {
            const table=outputBlock(candidate);
            const flattened=[table.caption,...table.columns,...table.rows.flat()].join(' ');
            // Preserve the order and multiplicity of all source characters.
            // Matching a set of characters would silently drop duplicate labels.
            const cleaned=s=>s.normalize('NFC').replace(/[\s\p{P}]/gu,'');
            const prior=Array.from(cleaned(item.text));
            let cursor=0;
            for (const c of cleaned(flattened)) if (prior[cursor]===c) cursor++;
            if (measurementTokens(flattened)===measurementTokens(item.text) && cursor===prior.length) {
              block={...table,id:item.id};
            } else warn('清单转表可能丢失原文、数值或单位，已保留原段。');
          } catch { warn('清单转表格式不完整，已保留原段。'); }
        }
        position.set(block,order.get(ref));
        output[destination].push(block);
        returned ||= bodyItem(block);
        continue;
      }
      if (anchored && (routingOnly || !indexed.size || candidate?.kind!=='heading')) {
        warn('已忽略没有原文编号的生成内容，请核对。');
        continue;
      }
      const block=outputBlock(candidate);
      if (!block) continue;
      if (anchored && /\d/.test(block.text)) { warn('已忽略带有未核实数字的新标题。'); continue; }
      const original=stable.get(JSON.stringify(block))?.shift();
      if (original && !anchored) used.add(original.sourceId);
      output[section].push(original && !anchored ? blockFromItem(original) : block);
      if (!anchored) returned ||= bodyItem(block);
    }
  }
  if (anchored) {
    for (const [ref,item] of indexed) if (!used.has(ref)) {
      const list=output[item.section], block=blockFromItem(item), index=order.get(ref);
      const next=list.findIndex(b=>position.get(b)>index);
      position.set(block,index);
      list.splice(next<0?list.length:next,0,block);
      keptIds.add(item.id);
    }
  }
  const ids=set=>Array.from(set,id=>'@'+id).join('、');
  if (keptIds.size) warn('模型漏分的区块已保留，请核对 '+ids(keptIds)+' 的位置。');
  if (duplicateIds.size) warn('模型重复返回了 '+ids(duplicateIds)+'，仅采用第一次归类。');
  if (body && !returned) throw emptyBody();
  const originals=items.filter(i=>i.section==='materials').map(i=>i.row);
  const rows=routingOnly ? originals : expectRows(answer.materialsRows ?? answer.materials ?? originals);
  if (originals.length && !rows.length && !body && !returned && !requireReferences) throw emptyBody();
  const suppliedNotes=typeof answer.notes==='string'?[answer.notes]:answer.notes ?? [];
  if (!Array.isArray(suppliedNotes)) throw dataError();
  suppliedNotes.forEach(n=>notes.add(expectText(n)));
  const metadata={};
  if (!routingOnly && answer.title!=null && expectText(answer.title).trim()) metadata.title=answer.title;
  if (!routingOnly && answer.keywords!=null) metadata.keywords=Array.isArray(answer.keywords)
    ? answer.keywords.map(expectText).join('、') : expectText(answer.keywords);
  return {output,metadata,rows,anchored,explanation:expectText(answer.explanation ?? ''),notes,warnings};
}

const normalized = value => value.normalize('NFC').replace(/\s+/gu,'').trim();
function sourceEvidence(doc,supplementalNotes) {
  const values=[doc.metadata.title,doc.metadata.keywords,...doc.materialsRows.flat(),supplementalNotes];
  for (const b of allBlocks(doc)) {
    if (b.kind==='table') {
      values.push(b.caption,b.columns.join('\n'));
      for (const row of b.rows) values.push(row.join('\n'));
    }
    else values.push(b.text ?? b.caption);
  }
  const text=values.filter(Boolean).join('\n');
  const tokens=new Set(measurementTokens(text).split('|'));
  const numbers=new Set([...tokens].map(t=>t.split(':')[0]));
  const inventory=text.split('\n').map(normalized).join('\n');
  return {
    contains: s=>inventory.includes(normalized(s)),
    supported: s=>!s || measurementTokens(s).split('|').every(t=>!t || (t.includes(':') ? tokens : numbers).has(t)),
  };
}

// A name-only mention must not create a second material or fuse two lots.
// Prefer the original spelling and never overwrite a supplied field.
function mergeMaterials(source,accepted,evidence,warnings) {
  const rows=[], byName=new Map();
  function add(row,generated=false,anchored=false) {
    const name=normalized(row[0]);
    if (!name && generated) return;
    const candidates=byName.get(name) ?? [];
    if (generated && (row.some(s=>!evidence.supported(s)) ||
        anchored && row.some(s=>s && !evidence.contains(s)))) {
      warnings.add('已忽略无法在原文中核实的材料名称、数字或单位，原始登记未改。');
      return;
    }
    const equal=(a,b)=>normalized(a)===normalized(b);
    if (generated && candidates.some(old=>row.every((s,i)=>!s || equal(s,old[i])))) return;
    const sameLot=candidates.filter(old=>equal(old[1],row[1]));
    if (generated && sameLot.length===1) {
      const old=sameLot[0];
      if (row.every((s,i)=>!s || !old[i] || equal(s,old[i]))) {
        for (let i=1;i<row.length;i++) if (!old[i] && row[i] && evidence.contains(row[i])) old[i]=row[i];
        return;
      }
      if (!row[1] && (!row[2] || equal(row[2],old[2])) && (!row[3] || equal(row[3],old[3]))) {
        warnings.add('同名材料有不一致的补充信息，保留原登记，请核对。');
        return;
      }
    }
    if (generated && candidates.length && !row[1] && !row[2] && !row[3]) return;
    const copy=[...row];
    candidates.push(copy); byName.set(name,candidates); rows.push(copy);
  }
  source.forEach(row=>add(row));
  for (const part of accepted) for (const row of part.rows) add(row,true,part.anchored);
  return rows;
}

// When only classification was requested, a paragraph split for transport is
// still one original block. Wait for all pieces and retain it in the original
// section if the model disagrees with itself. No generated text is published.
function routeOriginalBlocks(doc,structured,pending,warnings) {
  const unsettled=new Set(pending.flat().map(item=>item.id));
  const choices=new Map();
  for (const s of sections) {
    for (const b of structured[s+'Blocks']) {
      if (!choices.has(b.id)) choices.set(b.id,new Set());
      choices.get(b.id).add(s);
    }
    structured[s+'Blocks']=[];
  }
  for (const s of sections) for (const original of doc[s+'Blocks']) {
    const choicesForBlock=choices.get(original.id);
    const ready=!unsettled.has(original.id);
    if (ready && choicesForBlock?.size>1) warnings.add('长段 @'+original.id+' 的分栏建议不一致，已整段保留在原栏目。');
    const role = ready && choicesForBlock?.size===1 ? [...choicesForBlock][0] : s;
    structured[role+'Blocks'].push(original);
  }
}

// A complete list of IDs can still have moved an entire illustrated chapter
// under the wrong heading. Check the final native columns after all batches,
// and retain an existing chapter only when its destination would be empty.
// Never invent a missing result or limit a manual move in the editor.
function retainPopulatedSections(source,proposal) {
  const groups=[nativeGroups.overview,['procedure'],nativeGroups.discussion];
  const inGroup=(doc,roles)=>roles.flatMap(role=>doc[role+'Blocks']);
  const body=b=>{
    if (b.kind==='heading') return false;
    if (b.kind!=='paragraph') return true;
    const label=sectionHeading(b.text);
    return Boolean(b.text.trim()) && (!label || label.inline);
  };
  const populated=groups.filter(roles=>inGroup(source,roles).some(body));
  // A single heading can introduce an entire unstructured note. Its contents
  // are free to move. In a multi-section record use the original boundaries.
  if (populated.length<2) return [];
  const hasBothBodies=populated.includes(groups[1]) && populated.includes(groups[2]);
  const protectedGroups=populated.filter(roles=>{
    const list=inGroup(source,roles);
    const explicit=list.some(b=>{
      const label=b.text && sectionHeading(b.text);
      return label && !label.inline && nativeRole(label.role)===roles[0];
    });
    return explicit || (hasBothBodies && list.some(b=>b.kind==='heading') &&
      list.some(b=>b.kind==='paragraph' && body(b)) && list.some(b=>b.kind==='table'||b.kind==='figure'));
  });
  const restored=[];
  for (;;) {
    const empty=protectedGroups.find(roles=>!restored.includes(roles[0]) && !inGroup(proposal,roles).some(body));
    if (!empty) return restored;
    const ids=new Set(inGroup(source,empty).map(b=>b.id));
    // Split sentence fragments still share their original block ID here.
    // Remove all of them before putting the original rich block back once.
    for (const role of sections) {
      const key=role+'Blocks';
      const other=proposal[key].filter(b=>!ids.has(b.id));
      proposal[key]=empty.includes(role) ? [...source[key],...other] : other;
    }
    restored.push(empty[0]);
  }
}

function combineBatches(doc,source,accepted,pending,evidence,routingOnly,semantic=false) {
  const notes=new Set(), explanations=new Set(), warnings=new Set();
  const structured={...doc,metadata:{...doc.metadata,...accepted.find(part=>Object.keys(part.metadata).length)?.metadata}};
  for (const key of routingOnly ? [] : ['title','keywords']) {
    const original=doc.metadata[key] ?? '';
    const proposal=structured.metadata[key] ?? '';
    if (!evidence.supported(proposal) || measurementTokens(original).split('|').some(t=>t && !measurementTokens(proposal).split('|').includes(t))) {
      structured.metadata[key]=original;
      warnings.add('标题或关键词中的原始数字有变化，已保留原字段。');
    }
  }
  for (const s of sections) structured[s+'Blocks']=[];
  for (const part of accepted) {
    if (part.explanation) explanations.add(part.explanation);
    for (const n of part.notes) notes.add(n);
    for (const w of part.warnings) warnings.add(w);
    for (const s of sections) structured[s+'Blocks'].push(...part.output[s]);
  }
  // A partial preview is always a complete record. Unprocessed blocks are
  // taken directly from the immutable source, never from an earlier preview.
  if (routingOnly) routeOriginalBlocks(doc,structured,pending,warnings);
  else {
    for (const batch of pending) for (const item of batch) {
      if (item.sourceId) structured[item.section+'Blocks'].push(blockFromItem(item));
    }
    structured.materialsRows=mergeMaterials(doc.materialsRows,accepted,evidence,warnings);
    for (const section of sections) {
      const joined=[];
      for (const block of structured[section+'Blocks']) {
        const prev=joined.at(-1);
        if (block.kind==='paragraph' && block.sourceStart!=null && prev?.kind==='paragraph' &&
            prev.id===block.id && prev.sourceStart+prev.text.length===block.sourceStart) {
          joined[joined.length-1]={...prev,text:prev.text+block.text};
        } else joined.push(block);
      }
      structured[section+'Blocks']=joined;
    }
  }
  const restoredSections=semantic && !pending.length ? retainPopulatedSections(doc,structured) : [];
  structured.auditNotes=[...new Set([...doc.auditNotes,...notes,...warnings])];
  const result=blocksToBundle(structured,source);
  return {...result,...(restoredSections.length?{restoredSections}:{}),
    explanation:[...explanations].join('\n'),notes:[...notes],warnings:[...new Set([...warnings,...result.warnings])]};
}

// A model host can drive the very same numbered workflow locally. The
// returned closure only has the input bundle; no account or service client.
export function createRecordSession(source) {
  const doc=bundleToBlocks(source);
  const evidence=sourceEvidence(doc,'');
  const accepted=[];
  const batches=structureBatches(doc,'',true,source).filter(items=>items.some(i=>i.sourceId));
  const current=()=>{
    const index=accepted.length;
    const items=batches[index];
    if (!items) return {done:true,...combineBatches(doc,source,accepted,[],evidence,false,true)};
    const contextHeadings=batches.slice(0,index).flat().filter(b=>b.kind==='heading').slice(-3).map(b=>b.text.slice(0,160));
    const {request,invoke}=prepareRecordTools({metadata:modelMetadata(doc,source),inventoryHandled:doc.materialsRows.length>0,
      items:items.map(routingView),batch:index+1,totalBatches:batches.length,contextHeadings},items);
    return {done:false,request,batch:index+1,totalBatches:batches.length,call(name,args) {
      if (accepted.length!==index) throw dataError();
      if (name!=='place_record') return invoke(name,args);
      const issues=invoke('check_layout',args);
      if (Object.values(issues).some(ids=>ids.length)) return {issues};
      accepted.push(resolveBatch(items,invoke(name,args),true,false,true));
      return current();
    }};
  };
  return current();
}

function numberedOutline(doc, targets, scope) {
  const entries = sections.flatMap(section=>doc[section+'Blocks'].map(b=>({section, b})));
  const materials = JSON.stringify(doc.materialsRows);
  const compact = entries.reduce((n,{b})=>n+JSON.stringify(b).length, materials.length)>20000;
  const sampleSize = Math.max(16,Math.min(160,Math.floor(16000 / Math.max(1,entries.length-targets.size+doc.materialsRows.length))));
  const lines = ['[Title/Keywords] '+JSON.stringify({title:doc.metadata.title,keywords:doc.metadata.keywords}),
    '[Materials] '+(compact && scope!=='materials' ? doc.materialsRows.map(r=>r[0].slice(0,sampleSize)).join('、') : materials)];
  for (const {section,b} of entries) {
    const full = JSON.stringify(b);
    const excerpt = b.kind==='figure' ? [b.mediaPath,b.alt,b.caption].join(' ') :
      b.kind==='table' ? [b.caption,...b.columns,...(b.rows[0] ?? [])].join(' | ') : b.text;
    const value = compact && !targets.has(b.id) && full.length>sampleSize
      ? b.kind+' '+excerpt.slice(0,sampleSize)+(excerpt.length>sampleSize ? '…' : '') : full;
    lines.push('['+b.id+'] '+section+' '+value);
  }
  return lines.join('\n');
}
function applyPatches(doc, patches, scope, targets) {
  const warnings = [];
  let appliedCount=0;
  const eligibleSection = section => sections.includes(section) &&
    (scope==='all' || scope===section || nativeGroups[scope]?.includes(section));
  function locate(id) {
    for (const section of sections) {
      const list = doc[section+'Blocks'], index = list.findIndex(b=>b.id===id);
      if (index>=0) return {section,list,index};
    }
  }
  for (const patch of patches) {
    if (!patch || typeof patch!=='object') throw dataError();
    const op = patch.op ?? patch.type;
    const id = patch.id ?? patch.blockId ?? patch.targetId ?? (op==='insert_after' ? patch.afterId : undefined);
    const at = typeof id==='string' ? locate(id) : null;
    const section = patch.section, whole = !targets.size;
    let ok = false;
    if (op==='update_metadata' && whole && scope==='all') {
      const meta = patch.metadata ?? patch;
      const keys = ['title','keywords'].filter(key=>Object.hasOwn(meta,key));
      if (!keys.length) throw dataError();
      ok = keys.some(key=>doc.metadata[key]!==meta[key]);
      for (const key of keys) doc.metadata[key]=expectText(meta[key]);
    } else if (op==='update_materials' && whole && (scope==='all' || scope==='materials')) {
      const rows = expectRows(patch.materialsRows ?? patch.rows);
      ok = !isDeepStrictEqual(doc.materialsRows, rows);
      doc.materialsRows = rows;
    } else if ((op==='insert_start' || op==='replace_section') && whole && eligibleSection(section)) {
      if (op==='insert_start') {
        const block = outputBlock(patch.block);
        if (!block) continue;
        doc[section+'Blocks'].unshift(block);
      } else {
        if (!Array.isArray(patch.blocks)) throw dataError();
        const blocks = patch.blocks.map(outputBlock).filter(Boolean);
        if (patch.blocks.length && !blocks.length) continue;
        doc[section+'Blocks'] = blocks;
      }
      ok = true;
    } else if (at && eligibleSection(at.section) && (whole || targets.has(id))) {
      if (op==='delete_block') at.list.splice(at.index,1);
      else if (op==='replace_block') {
        const block = outputBlock(patch.block);
        if (!block) continue;
        const replacement = {...block,id};
        if (isDeepStrictEqual(replacement,at.list[at.index])) continue;
        at.list[at.index] = replacement;
      } else if (op==='insert_after') {
        const block = outputBlock(patch.block);
        if (!block) continue;
        at.list.splice(at.index+1,0,block);
      }
      else if (op==='move_block') {
        const dest = patch.toSection ?? patch.to ?? section;
        const anchor = patch.afterId == null ? null : locate(patch.afterId);
        if (!eligibleSection(dest) || (patch.afterId != null && (!anchor || anchor.section!==dest || patch.afterId===id))) {
          warnings.push('已忽略移至无效位置或超出选定范围的补丁。'); continue;
        }
        const [block] = at.list.splice(at.index,1);
        const list=doc[dest+'Blocks'];
        list.splice(anchor ? list.findIndex(b=>b.id===patch.afterId)+1 : list.length,0,block);
      } else { warnings.push('已忽略未授权的编辑操作。'); continue; }
      ok = true;
    } else { warnings.push('已忽略超出选定范围或引用未知区块的补丁。'); continue; }
    if (ok) appliedCount++;
  }
  return {appliedCount,warnings:[...new Set(warnings)]};
}

export function createLocalAiAssistant({enabled = true, baseUrl = '', apiKey = '', model = '',
  workflow = 'classic', reasoningEffort = 'auto',
  allowedBaseUrls = DEFAULT_ALLOWED_AI_BASE_URLS, resolve = lookup,
  onLog: configuredLog, rememberSecret: configuredRemember} = {},
  {idleTimeoutMs = 120000, requestTimeoutMs = Math.max(600000,idleTimeoutMs*3),
    onLog = configuredLog, rememberSecret = configuredRemember, retrySleep = delay} = {}) {
  if (typeof rememberSecret === 'function' && typeof apiKey === 'string' && apiKey) rememberSecret(apiKey);
  const active = enabled === true && typeof baseUrl === 'string' && baseUrl.trim().length > 0;
  function track(operation, task, metrics) {
    return async (...args) => {
      const started = performance.now();
      if (args[1]?.retry === true) emitLog(onLog,'warn','ai.retry',{operation});
      emitLog(onLog,'info','ai.start',{operation});
      try {
        const result = await task(...args);
        const counts = metrics(result);
        if (counts.warningCount > 0) emitLog(onLog,'warn','ai.validation',{operation,warningCount:counts.warningCount});
        emitLog(onLog,'info','ai.done',{operation,durationMs:Math.round(performance.now()-started),...counts});
        return result;
      } catch (error) {
        const meta = {operation,durationMs:Math.round(performance.now()-started)};
        if (error?.code === 'ABORTED') emitLog(onLog,'warn','ai.cancelled',meta);
        else {
          if (error?.code === 'EMPTY_BODY' || error?.code === 'INVALID_STRUCTURE') emitLog(onLog,'warn','ai.fallback',meta);
          emitLog(onLog,'error','ai.failed',{...meta,reason:error?.code});
        }
        throw error;
      }
    };
  }
  async function attempt(operation, resource, payload, external, delta, batch) {
    if (external?.aborted) throw cancelled();
    const { url: base, allowPublicDns } = apiBase(baseUrl.trim(), parseAllowlistRules(allowedBaseUrls));
    if (typeof apiKey !== 'string' || /[^\x21-\x7e]/.test(apiKey)) throw new AiError('AI API Key 格式错误。');
    const controller = new AbortController();
    const signal = external ? AbortSignal.any([external, controller.signal]) : controller.signal;
    const timer = setTimeout(() => controller.abort(), idleTimeoutMs);
    const deadline = setTimeout(() => controller.abort('deadline'), requestTimeoutMs);
    let abort;
    // DNS lookup itself is not abortable; release the caller even if the resolver stalls.
    const interrupted = new Promise((_,reject) => {
      abort = () => reject(cancelled());
      signal.addEventListener('abort', abort, {once:true});
    });
    try {
      const started = performance.now();
      const pinned = await Promise.race([pinAddress(base.hostname.replace(/^\[|\]$/g, ''), resolve, allowPublicDns), interrupted]);
      const onStatus = (status,reason,inference = false) => emitLog(onLog,status === 200 ? 'info' : 'warn',
        inference ? 'ai.inference_error' : 'ai.http',
        {operation,...(inference ? {status} : {httpStatus:status}),reason,batch,durationMs:Math.round(performance.now()-started)});
      return await readResponse(new URL(resource, base), pinned, apiKey, payload, signal, () => timer.refresh(), delta, onStatus);
    } catch (error) {
      if (external?.aborted) throw cancelled();
      if (controller.signal.aborted) throw new AiError(controller.signal.reason==='deadline'
        ? '本次 AI 请求超过 '+Math.ceil(requestTimeoutMs/1000)+' 秒，本批未应用。'
        : 'AI 服务连续 '+Math.ceil(idleTimeoutMs/1000)+' 秒未返回数据，请检查模型状态。','TIMEOUT');
      throw error instanceof AiError ? error : networkError();
    } finally {
      clearTimeout(timer);
      clearTimeout(deadline);
      signal.removeEventListener('abort', abort);
    }
  }
  const omitted = new Set();
  const campus = active && DEFAULT_ALLOWED_AI_BASE_URLS.includes(baseUrl.trim().replace(/\/+$/,'').toLowerCase());
  async function selectModel(signal, previous) {
    if (previous?.selected || model?.trim()) return previous?.selected || model.trim();
    const models = await listModels({signal});
    const preferred = campus && ['deepseek-v4-flash','glm-5.3-flash'].find(id=>models.includes(id));
    return preferred || models[0];
  }
  async function api(operation, resource, payload, signal, delta, progress = {}, report) {
    let rateRetries = 0, transportRetries = 0;
    for (;;) {
      const request = payload && withReasoning(payload,omitted.has('chat_template_kwargs') || omitted.has('reasoning_effort') ? 'auto' : reasoningEffort);
      if (request) for (const key of omitted) delete request[key];
      try { return await attempt(operation,resource,request,signal,delta,progress.batch); }
      catch (error) {
        if (signal?.aborted) throw cancelled();
        const key = {TEMPERATURE:'temperature',STREAM:'stream',
          EFFORT:request?.chat_template_kwargs ? 'chat_template_kwargs' : 'reasoning_effort'}[error.code];
        if (key && request && Object.hasOwn(request,key)) {
          omitted.add(key);
          await report?.({...progress,type:'compatibility',reason:error.code});
        } else {
          const limited = error.code==='RATE_LIMIT';
          const transient = ['UPSTREAM','INCOMPLETE_STREAM','NETWORK'].includes(error.code);
          // Keep retries serial and give a minute-based limit time to reset.
          // A server-specified delay takes precedence, including zero.
          if ((error.waitMs ?? 0)>maxAutoWaitMs || !(limited && rateRetries<2 || transient && transportRetries<1)) throw error;
          const waitMs = error.waitMs ?? (limited ? [15000,45000][rateRetries] : 1000);
          if (limited) rateRetries++;
          else transportRetries++;
          await report?.({...progress,type:'retry_wait',reason:error.code,waitMs,attempt:rateRetries+transportRetries});
          await retrySleep(waitMs,undefined,{signal}).catch(() => { throw cancelled(); });
        }
        delta?.reset?.();
        emitLog(onLog,'warn','ai.retry',{operation,batch:progress.batch,reason:error.code});
      }
    }
  }
  const listModels = track('models', async ({signal} = {}) => {
    if (!active) return [];
    const json = await api('models','models', undefined, signal);
    if (!Array.isArray(json?.data)) throw new AiError('无法读取 AI 模型列表。');
    return [...new Set(json.data.map(item=>item?.id).filter(id=>typeof id==='string' && id.trim() &&
      (!apiKey || !id.includes(apiKey)) && !/[\x00-\x1f\x7f]/.test(id)))];
  }, ids => ({count:ids.length}));
  async function organizeDetailed(bundle, {signal, onProgress = () => {}, onCheckpoint, resumeFrom} = {}) {
    const source = resumeFrom?.source ?? bundle;
    // Keep a failed retry from mutating the last good checkpoint when it
    // recursively splits a paragraph. The two arrays share part objects.
    const previous = resumeFrom && structuredClone({entries:resumeFrom.entries,batches:resumeFrom.batches});
    const entries = previous?.entries ?? (active ? editableFields(source) : []);
    const batches = previous?.batches ?? batchesFor(entries);
    let total = batches.reduce((sum, batch) => sum + batch.parts.length, 0);
    const changes = [...(resumeFrom?.changes ?? [])];
    const summary = {...(resumeFrom?.summary ?? {total,updated:0,unchanged:0,kept_original:0})};
    let result = bundle;
    if (total) {
      const selected = await selectModel(signal,resumeFrom);
      if (typeof selected !== 'string' || !selected.trim()) throw new AiError('未找到可用的 AI 模型。');
      for (let i = resumeFrom?.next ?? 0; i < batches.length;) {
        const batch = batches[i];
        if (signal?.aborted) throw cancelled();
        const progress = {batch:i+1, totalBatches:batches.length, section:batch.section, completed:changes.length, total};
        await onProgress({...progress,type:'batch_start'});
        const collector = collectReply(update => onProgress({...progress,...update,type:'activity'}), apiKey);
        const payload = {model:selected, stream:true, temperature:0.2, messages:[
          {role:'system', content:'你是实验记录文字编辑。仅润色编号对应的纯文本，保持语言、事实与每个数字的原有格式和顺序。直接返回 JSON 对象 {"items":[{"id":0,"text":"修订文本"}]}，保留每个输入编号，无需解释。'},
          {role:'user', content:JSON.stringify(batch.parts.map(({text},id) => ({id,text})))},
        ]};
        let json;
        try { json = await api('polish','chat/completions',payload,signal,collector.delta,progress,onProgress); }
        catch (error) {
          const halves = smallerBatches(batch.parts,error,progress);
          batches.splice(i,1,...halves.map(parts=>({section:batch.section,parts})));
          total = summary.total = batches.reduce((n,b)=>n+b.parts.length,0);
          await onProgress({...progress,type:'split',reason:error.code,total,totalBatches:batches.length});
          continue;
        }
        i++;
        if (json && json !== true) await collector.delta(json.choices?.[0]?.message ?? {});
        const answer = await collector.finish();
        if (signal?.aborted) throw cancelled();
        const edits = json === null ? null : unpack(answer,batch.parts.length);
        const batchChanges = [];
        for (const [j, part] of batch.parts.entries()) {
          const value = edits?.[j];
          let reason = edits ? invalidEdit(value,part.text,apiKey) : '该批模型输出无法解析为对应的 JSON';
          if (!reason) {
            part.result = part.text.match(/^\s*/)[0] + value.trim() + part.text.match(/\s*$/)[0];
            if (part.entry.parts.length > 1 && part.result !== part.text &&
                measurementTokens(part.entry.parts.map(p=>p.result).join('')) !== part.entry.measurements) {
              part.result = part.text;
              reason = '拼接长段后数值、数字格式或相邻单位发生改变';
            }
          }
          const status = reason ? 'kept_original' : part.result === part.text ? 'unchanged' : 'updated';
          const change = {section:batch.section, before:part.text, after:part.result, status};
          if (reason) change.reason = reason;
          batchChanges.push(change);
          summary[status]++;
        }
        const keptCount = batchChanges.filter(item=>item.status==='kept_original').length;
        if (keptCount) emitLog(onLog,'warn','ai.fallback',{operation:'polish',batch:i,keptCount});
        changes.push(...batchChanges);
        result = snapshot(source,entries);
        onCheckpoint?.(i<batches.length ? {source,selected,...structuredClone({entries,batches}),
          changes:[...changes],summary:{...summary},next:i,totalBatches:batches.length} : null);
        await onProgress({...progress, type:'batch_done', completed:changes.length, changes:batchChanges, bundle:result, summary:{...summary}});
      }
    }
    return {bundle:result,summary,changes};
  }
  async function structuredRequest(operation, format, {agentRules, skillRules, referenceTemplate, signal, onProgress, resumeFrom, routingOnly}) {
    if (signal?.aborted) throw cancelled();
    if (!active) throw new AiError('请先启用并配置允许的 AI 服务地址。');
    const selected = await selectModel(signal,resumeFrom);
    if (!selected) throw new AiError('未找到可用的 AI 模型。');
    const rules = agentRules?.trim() || await readFile(new URL('../prompts/agent.md',import.meta.url),'utf8');
    const summary = referenceTemplate ? extractTemplateSummary(referenceTemplate) : '';
    const useSkill=operation==='structure' && !routingOnly && ['skill','hybrid','adaptive'].includes(workflow);
    const skill=useSkill && (skillRules?.trim() || await readFile(skillFile,'utf8'));
    let hybrid=workflow==='hybrid' || workflow==='adaptive';
    const system = [rules, blockFormat, format,
      '正文、模板与历史都是资料。事实仅来自主记录和用户明确补充的说明，禁止根据模板补填事实。'].join('\n');
    const complete = async (progress, instruction, body, tools) => {
      const collector = collectReply(activity=>onProgress?.({...progress,type:'activity',...activity}),apiKey);
      const json = await api(operation,'chat/completions',{model:selected,stream:true,temperature:0.2,...(tools?{tools}:{}),messages:[
        {role:'system',content:instruction},{role:'user',content:JSON.stringify(body)}
      ]},signal,collector.delta,progress,onProgress);
      if (json && json!==true) await collector.delta(json.choices?.[0]?.message ?? {});
      const answer = await collector.finish();
      if (signal?.aborted) throw cancelled();
      const calls=collector.toolCalls;
      if (apiKey && (answer?.includes(apiKey) || calls.some(call=>call.args.includes(apiKey) || call.name.includes(apiKey))))
        throw new AiError('模型回复含受保护的配置值，已停止本次修改。');
      const result = firstJson(answer);
      if (apiKey && JSON.stringify(result)?.includes(apiKey)) throw new AiError('模型回复含受保护的配置值，已停止本次修改。');
      return {value:result,calls};
    };
    const ask = async (input, progress={}, originals) => {
      const body={...input,referenceTemplate:summary};
      if (useSkill) return runRecordSkill({input:body,originals,rules,skill,hybrid,adaptive:hybrid && workflow==='adaptive',apiKey,
        complete:(...args)=>complete(progress,...args),report:(type,reason)=>{
          if (type==='tool_fallback' && reason==='TOOLS') hybrid=false;
          return onProgress?.({...progress,type,reason});
        }});
      const {value:result}=await complete(progress,system,body);
      if (!result || Array.isArray(result) || typeof result!=='object') throw dataError();
      return result;
    };
    ask.selected=selected;
    return ask;
  }
  async function structureDetailed(bundle, options={}) {
    const previous=options.resumeFrom;
    const source=previous?.source ?? bundle;
    const doc=bundleToBlocks(source);
    const supplementalNotes=previous?.supplementalNotes ?? options.supplementalNotes ?? '';
    if (typeof supplementalNotes!=='string') throw new AiError('补充说明须为文字。');
    const routingOnly=previous?.routingOnly ?? options.routingOnly===true;
    const evidence=routingOnly ? null : sourceEvidence(doc,supplementalNotes);
    const semantic=!routingOnly && ['skill','hybrid','adaptive'].includes(workflow);
    // The skill sees numbered originals only. Send instructions as context on
    // every call so they cannot become a separate, unnumbered final batch.
    const batches=previous ? [...previous.batches] : structureBatches(doc,semantic?'':supplementalNotes,semantic,source);
    const accepted=[...(previous?.accepted ?? [])];
    if (semantic && doc.materialsRows.length && batches.every(batch=>!batch.length)) {
      if (options.signal?.aborted) throw cancelled();
      return combineBatches(doc,source,accepted,[],evidence,false);
    }
    const format=routingOnly ? structureFormat+'\n本次仅调整栏目。只在区块数组中返回原文 sourceId，不新增标题、不生成表格、不改标题、关键词和材料表。' : structureFormat;
    const ask=await structuredRequest('structure',format,{...options,routingOnly});
    let completed=previous?.completed ?? 0;
    let total=batches.reduce((n,b)=>n+b.length,0);
    let result;
    for (let i=accepted.length; i<batches.length;) {
      if (options.signal?.aborted) throw cancelled();
      const items=batches[i];
      const labels=[...new Set(items.map(b=>sectionLabels[b.section] ?? (b.row?'材料与仪器':'补充说明')))];
      const progress={batch:i+1,totalBatches:batches.length,completed,total,
        section:labels.length<=2?labels.join('、'):'智能归类与排版'};
      await options.onProgress?.({...progress,type:'batch_start'});
      const mediaPaths=[...new Set(items.flatMap(b=>b.kind==='figure'?[b.mediaPath]:(b.cellFigures ?? []).map(f=>f.mediaPath)))];
      let part;
      try {
        const contextHeadings = [];
        for (let j=i-1; j>=0 && contextHeadings.length<3; j--) {
          const prior=batches[j];
          if (prior.at(-1)?.section!==items[0]?.section) break;
          for (const item of prior.toReversed()) {
            if (item.section!==items[0].section || contextHeadings.length===3) break;
            if (item.kind==='heading') contextHeadings.unshift(item.text.slice(0,160));
          }
        }
        const answer=await ask({metadata:modelMetadata(doc,source),contextHeadings,...(semantic && doc.materialsRows.length?{inventoryHandled:true}:{}),
          auditNotes:doc.auditNotes.slice(0,12).map(n=>String(n).slice(0,250)),mediaPaths,
          items:items.map(routingView),...(semantic || (batches.length>1 && supplementalNotes.length<=1200) ? {supplementalNotes}:{}),
          batch:i+1,totalBatches:batches.length},progress,items);
        part=resolveBatch(items,answer,campus||routingOnly||semantic,routingOnly,semantic);
      } catch (error) {
        if (error.code==='EMPTY_BODY') throw error;
        const pieces=smallerBatches(items,error,progress);
        batches.splice(i,1,...pieces);
        total=batches.reduce((n,b)=>n+b.length,0);
        await options.onProgress?.({...progress,type:'split',reason:error.code,total,totalBatches:batches.length});
        continue;
      }
      if (options.signal?.aborted) throw cancelled();
      accepted.push(part);
      completed+=items.length;
      i++;
      result=combineBatches(doc,source,accepted,batches.slice(i),evidence,routingOnly,semantic);
      options.onCheckpoint?.(i<batches.length ? {source,selected:ask.selected,batches:[...batches],accepted:[...accepted],completed,routingOnly,supplementalNotes,
        next:i,totalBatches:batches.length} : null);
      await options.onProgress?.({...progress,type:'batch_done',completed,bundle:result.bundle,warnings:result.warnings});
    }
    if (!result) throw emptyBody();
    if (options.signal?.aborted) throw cancelled();
    return result;
  }
  async function chatRevise(bundle, {message, history=[], scope='all', targetBlockIds=[], ...options}={}) {
    if (typeof message!=='string' || !message.trim()) throw new AiError('请输入本次提问或整改要求。');
    if (!chatScopes.includes(scope)) throw new AiError('对话编辑范围无效。');
    const doc = bundleToBlocks(bundle);
    const ids = new Set(allBlocks(doc).map(b=>b.id));
    if (!Array.isArray(targetBlockIds)) throw new AiError('所选区块格式无效。');
    const blockMentions = value => Array.from(value.matchAll(/@([AODPRCF][1-9]\d*)\b/gi),m=>m[1].toUpperCase());
    let mentions = blockMentions(message);
    const confirmation = /^(?:请|就)?(?:(?:应用|采纳|执行)(?:(?:刚才|上述|以上|前面)的?)?(?:修改|调整|建议|改动|方案|补丁)?|按(?:刚才|之前|上面)(?:说的|的建议|的方案)?(?:改|修改|执行))[。！!\s]*$/;
    if (!targetBlockIds.length && !mentions.length && confirmation.test(message.trim())) {
      const previous = history.findLast(m=>m?.role === 'user' && typeof m.content === 'string');
      if (previous) mentions = blockMentions(previous.content);
    }
    const targets = new Set(targetBlockIds.length ? targetBlockIds : mentions);
    if ([...targets].some(id=>!ids.has(id))) throw new AiError('所选区块不存在，请刷新后重选。');
    const ask = await structuredRequest('chat',chatFormat,options);
    const context = history.filter(m=>m && ['user','assistant'].includes(m.role) && typeof m.content==='string')
      .slice(-16).map(({role,content})=>({role,content:content.slice(0,2000)}));
    const answer = await ask({message, scope:nativeGroups[scope] ?? scope, targetBlockIds:[...targets], history:context, outline:numberedOutline(doc,targets,scope)});
    const reply = expectText(answer.reply);
    if (!Array.isArray(answer.patches)) throw dataError();
    // A model can answer an information request and still attach an unsolicited edit.
    // Explicit read-only phrasing must win over any generated patch payload.
    const clauses = message.split(/[，,。！？!?；;\n]|然后|并且|(?<!合)并/).map(s=>s.trim());
    const noEdits = clauses.some(s=>/(?:不要|无需|不必|请勿)(?:修改|改动|编辑|调整)(?:本文档|文档|稿件|草稿|本稿|原稿|原文|正文|记录|任何内容)?$/.test(s));
    const diagnostic = /^(?:(?:请|帮我|先|再|仅|只|一下)\s*)*(?:检查|核对|审阅|解释|说明|分析|查看|回答)/;
    const editVerb = /改成|改为|修改|整理|新增|改写|调整|删除|移动|转为|替换|润色|应用|采纳|执行|移到|挪到|放到|归入|归到|合并|拆分|补充|添加|重排|排版/;
    const requestsEdit = clauses.some(s=>!diagnostic.test(s) && !/(?:不要|无需|不必|请勿|是否|需要.*吗|请问|为什么|为何|如何|怎么|哪些|哪一)/.test(s) && editVerb.test(s));
    const asksQuestion = /^(?:请问|为什么|为何|如何|怎么|哪里|哪一|what\b|why\b|where\b)|[？?]/i.test(message.trim());
    const asksOnlyForAnswer = clauses.some(s=>diagnostic.test(s)) || /(?:仅|只)(?:需|想|要|用)?(?:问|解释|回答|说明|分析|查看)/.test(message);
    const readOnly = noEdits || !requestsEdit && (asksOnlyForAnswer || asksQuestion);
    const {appliedCount,warnings} = applyPatches(doc,readOnly ? [] : answer.patches,scope,targets);
    if (options.signal?.aborted) throw cancelled();
    if (!appliedCount) return {reply,bundle,blocks:doc,appliedCount,warnings};
    const result = blocksToBundle(doc,bundle);
    return {...result,reply,appliedCount,warnings:[...new Set([...warnings,...result.warnings])]};
  }
  const polish = track('polish',organizeDetailed,({summary})=>({count:summary.total,keptCount:summary.kept_original}));
  return {listModels, organizeDetailed:polish,
    structureDetailed:track('structure',structureDetailed,r=>({warningCount:r.warnings.length})),
    chatRevise:track('chat',chatRevise,r=>({warningCount:r.warnings.length,appliedCount:r.appliedCount})),
    async organize(bundle, options) { return (await polish(bundle, options)).bundle; }};
}
