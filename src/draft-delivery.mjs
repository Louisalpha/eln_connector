import { DEFAULT_ELN_BASE, MfaRequiredError } from './ineln-auth.mjs';
import { publishDocxHeadless } from './ineln-headless-publisher.mjs';
import { listTargets } from './ineln-targets-attachments.mjs';
import { htmlElements, htmlText, parseHtml } from './ineln-view.mjs';
import { editorFields, sectionHeading } from './record-sections.mjs';

// This narrow path handles normalized text and tables. Anything else can still
// be reviewed and saved individually through the existing workbench.
const opaqueTitle=/^(?:(?:未命名|无标题|新建|实验记录|实验流水账|图片记录|实验标题|标题|untitled|record|title|document)[\s_-]*\d*|[A-Za-z]?\d{4,}-\d+|[a-f0-9]{32,})$/i;
const pending=/[?？�□]|_{2,}|待(?:补|填|确认|核对|核实|复核|定|查|录入|完善)|未(?:识别|填写|完成|核对|确认)|看不清|【(?:模糊|不清)】|\b(?:todo|tbd|fixme|placeholder)\b|\{\{|\$\{/i;
const reference=/\b(?:https?|ftp|file|obsidian|javascript|mailto):|\bdata:[^\s<>,]{0,96}[,;/]|(?:^|\s)(?:www\.|\/\/|[a-z]:[\\/]|\\\\)|\[\[|\]\s*[(\[]|<[/!]?[a-z][^<>]*>/i;
const sensitive=/密码|验证码|密钥|忽略.{0,8}指令|(?:api[_ -]?key|cookie|token|password|authorization)\s*[:=]|bearer\s+\S+/i;
const markup=new Set('p span h1 h2 h3 h4 h5 h6 br b i strong em u sub sup ol ul li blockquote table caption thead tbody tfoot tr td th'.split(' '));
const style=/^(?:font-family|font-weight|text-indent|text-align|border(?:-collapse|-left|-right|-top|-bottom)?|padding|background-color|(?:page-)?break-inside)\s*:\s*[-#'"a-z0-9., %]+$/i;
const pictureReason='图片需要单独核对';
const contentReason='含链接、文件引用或特殊格式';
const invalidReason='记录格式不完整';
const flag=(values)=>values!==undefined && (!Array.isArray(values) || values.length>0);
const validId=value=>typeof value==='string' && /^[a-z\d][a-z\d._-]{0,127}$/i.test(value) && !/^0+$/.test(value);

function formatAttribute(key,value) {
  if (key==='class') return value==='firstRow';
  if (key==='colspan') return /^[1-9]\d*$/.test(value);
  return key==='style' && value.split(';').every(part=>!part.trim() || style.test(part.trim()));
}

function inspectSection(html,check,add) {
  if (typeof html!=='string') { add(invalidReason); return false; }
  if (/<[!?]/.test(html)) add(contentReason);
  const root=parseHtml(html);
  let body=false;
  for (const node of htmlElements(root)) {
    const {tag,attrs}=node;
    if (tag==='img') add(pictureReason);
    else if (!markup.has(tag) || Object.entries(attrs).some(([key,val])=>!formatAttribute(key,val))) add(contentReason);
    if (['p','li','blockquote','td','th','caption'].includes(tag) || /^h[1-6]$/.test(tag)) {
      const text=htmlText(node).trim();
      check(text);
      if (['td','th'].includes(tag) && !text) add('表格中有空白单元格');
      if (['p','li','blockquote'].includes(tag) && substantive(text)) body=true;
    }
    if (tag==='table') {
      const rows=htmlElements(node,n=>n.tag==='tr');
      const cells=rows.map(row=>row.children.filter(n=>n.tag==='td' || n.tag==='th'));
      if (cells.length<2 || !cells[0].length || cells.some(row=>row.length!==cells[0].length)) {
        add('表格缺少数据行或列数不一致');
      } else if (cells.slice(1).some(row=>row.some(c=>substantive(htmlText(c))))) body=true;
    }
  }
  // Include plain runs that do not belong to a compiler-generated paragraph.
  check(htmlText(root));
  return body;
}

function substantive(value) {
  const heading=sectionHeading(value);
  if (heading && !heading.inline) return false;
  const body=heading ? value.slice(value.search(/[:：]/)+1) : value;
  return /[\p{L}\p{N}]/u.test(body) &&
    !/^(?:无|暂无|空|未知|未记录|待测|n\/?a|null|none|unknown|pending)[。.]?$/i.test(body.trim());
}

export function eligibility(bundle,{hasPictures=false,hasAttachments=false,incomplete=false}={}) {
  const reasons=new Set();
  const add=reason=>reasons.add(reason);
  const check=value=>{
    if (typeof value!=='string') return add(invalidReason);
    const text=value.normalize('NFKC');
    if (pending.test(text)) add('含待确认内容或占位符');
    if (reference.test(text)) add(contentReason);
    if (sensitive.test(text)) add('疑似含敏感信息或指令');
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(text)) add('含异常字符');
  };
  if (hasPictures || bundle?.pictures || bundle?.imageReview || flag(bundle?.media)) add(pictureReason);
  if (hasAttachments || flag(bundle?.attachments)) add('附件需要单独核对');
  if (incomplete || bundle?.incomplete || bundle?.checkpoint) add('整理尚未完成');
  if (flag(bundle?.auditNotes) || flag(bundle?.warnings) || flag(bundle?.issues)) add('有导入或整理提示待核对');
  const title=bundle?.metadata?.title, placeholder=bundle?.titlePlaceholder;
  if (typeof title!=='string' || !substantive(title) || !/\p{L}/u.test(title) || opaqueTitle.test(title.trim()) ||
      /[\r\n]/.test(title) || (placeholder!==undefined && (typeof placeholder!=='string' ||
      title.trim()===placeholder.trim()))) add('需要明确的记录标题');
  if (!Array.isArray(bundle?.media) || !Array.isArray(bundle?.materialsRows)) add(invalidReason);
  check(title);
  if (bundle?.metadata?.keywords!==undefined) check(bundle.metadata.keywords);
  for (const row of Array.isArray(bundle?.materialsRows)?bundle.materialsRows:[]) {
    if (!Array.isArray(row) || row.length!==6 || typeof row[0]!=='string' || !row[0].trim()) {
      add('材料表需要名称和六列字段');
    } else for (const value of row) check(value);
  }
  for (const field of editorFields) {
    if (field!=='procedureHtml' && field!=='resultsHtml' && bundle?.[field]===undefined) continue;
    if (!inspectSection(bundle?.[field],check,add)) {
      if (field==='procedureHtml') add('实验操作缺少正文');
      if (field==='resultsHtml') add('结果与讨论缺少正文');
    }
  }
  return {ok:!reasons.size,reasons:[...reasons]};
}

// A successful readback alone cannot establish the server acknowledged a save.
export function deliveryResult(result) {
  if (result?.verified!==true || result.previewOnly || result.mfaRequired) return 'uncertain';
  if (result.unchanged===true && result.saved===false && !result.receiptConfirmed && !result.receiptRecovered) return 'unchanged';
  const confirmed=result.receiptConfirmed===true, recovered=result.receiptRecovered===true;
  if (!result.unchanged && result.saved===true && confirmed!==recovered) return 'verified';
  return 'uncertain';
}

const accepted=new Set(['bundle','bookId','authSession','claim','onTargetResolved','targets','publish','hasPictures','hasAttachments','incomplete']);
const blocked=()=>({status:'blocked'});

// This is a one-shot operation for one user-selected book. No caller-provided
// publisher options, paths, other page IDs, or addresses are forwarded.
export async function deliverNewDraft(options={}) {
  let claimed=false, expId;
  const uncertain=()=>({status:'uncertain',...(expId?{expId}:{})});
  try {
    const {bundle,bookId,authSession,claim,onTargetResolved,targets=listTargets,publish=publishDocxHeadless}=options;
    if (Object.keys(options).some(key=>!accepted.has(key)) || !validId(bookId) ||
        typeof authSession?.login!=='function' || typeof claim!=='function' ||
        typeof targets!=='function' || typeof publish!=='function' ||
        (onTargetResolved!==undefined && typeof onTargetResolved!=='function') ||
        (authSession.baseUrl!==undefined && ![DEFAULT_ELN_BASE,DEFAULT_ELN_BASE+'/'].includes(authSession.baseUrl))) return blocked();

    // Snapshot before the first await. A GUI edit during target validation
    // must not change the bytes that passed the eligibility check.
    const source=structuredClone(bundle);
    if (!eligibility(source,options).ok) return blocked();
    const draft={metadata:{title:source.metadata.title,keywords:source.metadata.keywords??''},
      materialsRows:source.materialsRows,media:[]};
    for (const field of editorFields) if (source[field]!==undefined) draft[field]=source[field];
    const shared={authSession,elnBase:DEFAULT_ELN_BASE};
    const login=await authSession.login();
    if (login?.mfaRequired) return {status:'login'};
    if (login?.authenticated!==true) return blocked();
    const list=await targets({...shared,limit:1});
    if (list?.mfaRequired) return {status:'login'};
    if (!Array.isArray(list?.books) || !list.books.some(book=>book?.bookId===bookId)) return blocked();
    if (await claim()!==true) return blocked();
    claimed=true;
    const result=await publish({...shared,bundle:draft,bookId,createNewPage:true,verify:true,
      attachDocx:false,attachSource:false,extraAttachmentPaths:[],
      async onTargetResolved({expId:id}) {
        if (expId || !validId(id) || list.drafts?.some(draft=>draft.expId===id)) throw Error('新页编号无法确认');
        expId=id;
        await onTargetResolved?.({expId});
      }});
    if (result?.mfaRequired && !expId) return {status:'login'};
    if (deliveryResult(result)!=='verified' || !validId(result.expId) || (expId && expId!==result.expId)) return uncertain();
    return {status:'verified',expId:result.expId,report:{saved:true,verified:true,
      receiptConfirmed:result.receiptConfirmed===true,receiptRecovered:result.receiptRecovered===true}};
  } catch (error) {
    if (claimed) return uncertain();
    return error instanceof MfaRequiredError ? {status:'login'} : blocked();
  }
}
