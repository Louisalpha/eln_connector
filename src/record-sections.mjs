// These are semantic roles for the AI and editor. A role is not a request to
// mount an ELN widget. Type 11 is only recognised when reading an old template.
export const sectionSpecs = Object.freeze([
  {role:'abstract',   prefix:'A', label:'摘要',         componentId:12},
  {role:'purpose',    prefix:'O', label:'实验目的',     componentId:11},
  {role:'design',     prefix:'D', label:'实验设计',     componentId:11},
  {role:'procedure',  prefix:'P', label:'实验操作',     componentId:2, required:true},
  {role:'results',    prefix:'R', label:'结果与讨论',   componentId:3, required:true},
  {role:'conclusion', prefix:'C', label:'结论',         componentId:11},
  {role:'references', prefix:'F', label:'参考文献',     componentId:11},
].map(spec=>Object.freeze({...spec,name:spec.label})));
export const materialColumns = Object.freeze(['名称','批号','规格','货号 / 型号','生产厂家','备注']);
export const legacyTextRoles = Object.freeze(sectionSpecs.filter(s=>s.componentId===11).map(s=>s.role));
export const sections = Object.freeze(sectionSpecs.map(s=>s.role));
export const nativeGroups = Object.freeze({
  overview:Object.freeze(['abstract','purpose','design']),
  discussion:Object.freeze(['results','conclusion','references']),
});
export const chatScopes=Object.freeze(['all','materials',...sections,...Object.keys(nativeGroups)]);
export const nativeRole=role=>nativeGroups.overview.includes(role)?'abstract':
  nativeGroups.discussion.includes(role)?'results':role;
export const optionalSections = Object.freeze(sectionSpecs.filter(s=>!s.required).map(s=>s.role));
export const sectionLabels = Object.freeze(Object.fromEntries(sectionSpecs.map(s=>[s.role,s.label])));
export const prefix = Object.freeze(Object.fromEntries(sectionSpecs.map(s=>[s.role,s.prefix])));
export const validBlockId = value => typeof value === 'string' && /^[AODPRCF][1-9]\d{0,8}$/.test(value);
export const allBlocks = doc => sections.flatMap(s=>doc[s+'Blocks'] ?? []);
export const bySection = fn => Object.fromEntries(sections.map(s=>[s,fn(s)]));
// The offline preview may have separated interleaved observations and
// instructions. Keep the reading order for the first semantic pass only.
export function readingOrder(roles) {
  return roles.some((s,i)=>i && sections.indexOf(s)<sections.indexOf(roles[i-1])) ? {recordReadingOrder:roles} : {};
}
export const editorFields = Object.freeze(sections.map(s=>s+'Html'));
export const isEditorType = type => ['editor_data','operation_data','discuss_data','abstract_data','lite_data'].includes(type);

const titles = [
  ['abstract', /^(?:(?:实验|研究)?摘要|abstract|executive summary)$/i],
  ['purpose', /^(?:(?:实验|研究|本次实验)?(?:目的|目标|背景|原理|背景与目的|目的与意义|目的与原理)|(?:experiment(?:al)? |study )?(?:aims?|objectives?|purpose|background|principles?))$/i],
  ['design', /^(?:(?:实验|研究)?(?:设计|设计与分组|目的[与和及]设计|方案|计划|思路|分组|分组与对照|对照设置|设计方案|预期结果|变量与对照)|(?:experiment(?:al)? |study )?(?:design|purpose (?:and|&) design|plan|rationale|hypothesis|groups?(?: and controls?)?|expected results?))$/i],
  ['materials', /^(?:(?:实验)?(?:材料|试剂|仪器|耗材)(?:[与和及、/](?:材料|仪器|试剂|耗材|设备))*|(?:experiment(?:al)? )?(?:materials?|reagents?|instruments?)(?: (?:and|&) (?:instruments?|reagents?|materials?))?)$/i],
  ['procedure', /^(?:(?:实验|实际|操作|实验操作)?(?:过程|操作|流程|方法|步骤|记录过程)|(?:实验)?(?:材料与方法|方法与步骤)|(?:experiment(?:al)? )?(?:procedures?|methods?|protocols?|workflow|steps?|operations?|materials (?:and|&) methods?))$/i],
  ['results', /^(?:(?:实验)?(?:结果(?:分析|与分析|与讨论|及讨论|和讨论|与观察)?|现象|观察结果|实测结果|讨论|结果讨论|偏差与异常|数据分析)|(?:experiment(?:al)? )?(?:results?|observations?|discussion|findings)(?: (?:and|&|\/) (?:discussion|analysis|observations?))?)$/i],
  ['conclusion', /^(?:(?:实验|研究|本次实验)?(?:结论|小结|总结|结论与展望|总结与展望)|(?:experiment(?:al)? )?(?:conclusions?|summary|conclusions? and outlook))$/i],
  ['references', /^(?:参考文献(?:（文本）)?|参考资料|文献引用|references?(?: \(text\))?|bibliography|literature cited)$/i],
];

// Require a whole label, or a label followed by a colon. "Design" inside a
// sample name and "expected result" inside an observation must not switch tabs.
function withoutNumber(value) {
  return value.trim().replace(/^#{1,6}\s+/, '')
    .replace(/^(?:第[一二三四五六七八九十\d]+[章节部分]+|\d+(?:\.\d+)*\s+|[（(]?(?:[一二三四五六七八九十]+|\d+(?:\.\d+)*|[IVX]+)[.、)）．](?!\d))\s*/i,'');
}
export function sectionHeading(value) {
  if (typeof value !== 'string') return;
  const line = withoutNumber(value);
  const m = /^([^:：\n]{1,55})(?:[:：]\s*([\s\S]*))?$/.exec(line);
  if (!m) return;
  const name = m[1].trim().replace(/^\*\*|\*\*$/g,'').replace(/^[【[]|[】\]]$/g,'').trim().replace(/\s+/g,' ');
  const role = titles.find(([,pattern])=>pattern.test(name))?.[0];
  if (role) return {role, inline:Boolean(m[2]?.trim())};
}

export function sectionOfEditor(name) {
  const match = sectionHeading(name);
  return match && !match.inline && match.role !== 'materials' ? match.role : undefined;
}

// Do not infer a conclusion from a number. Only strong, explicit cues can
// route an unheaded sentence without an AI request.
export function lineRole(text) {
  const explicit = sectionHeading(text);
  if (explicit) return explicit.role;
  if (/^(?:本(?:次)?(?:实验|研究)(?:的)?(?:目的[是为]|旨在|拟探究)|旨在|the (?:aim|purpose) of (?:this|the) (?:experiment|study) (?:is|was)\b)/i.test(text)) return 'purpose';
  if (/^(?:拟设(?:置|立)|计划(?:将|设|分|使用|比较)|预计(?:会|出现|得到)|预期(?:会|出现|得到)|设置.{0,28}(?:对照组|实验组)|分为.{0,24}(?:两|三|四|五|\d+)组|we (?:plan|intend) to\b)/i.test(text)) return 'design';
  if (/^(?:综上所述|据此(?:得出|可见)|由此可见|本次实验表明|in conclusion\b|we conclude\b)/i.test(text)) return 'conclusion';
}

// Preserve the legacy two-editor bundle shape for records with no extra sections.
export function renderSections(parts, render = s=>s) {
  return Object.fromEntries(sectionSpecs.flatMap(({role,required})=>{
    const html = (parts[role] ?? []).map(render).join('\n');
    return required || html.trim() ? [[role+'Html',html]] : [];
  }));
}

// Hoist a standalone label supplied by Word or the model into the native heading.
// Do not rewrite the user's body text, links, figure captions or table cells.
function cleanHeading(role,html,onLabel,index=0) {
  const m=/^(\s*<(h[1-6]|p)(?:\s[^>]*)?>\s*(?:<span(?:\s[^>]*)?>\s*)?)([^<>]{1,64})(\s*(?:<\/span>\s*)?<\/\2>)([\s\S]*)$/i.exec(html);
  if (!m) return html;
  const name=withoutNumber(m[3].replaceAll('&amp;','&'));
  const match=sectionHeading(name);
  if (!match || match.inline || nativeRole(match.role)!==nativeRole(role)) return html;
  if (/^(?:摘要|abstract|实验操作|实验步骤|实验过程|实验方法|操作步骤|(?:experiment(?:al)? )?(?:procedures?|steps|operations?)|(?:实验)?结果与讨论|results (?:and|&) discussion|(?:实验)?目的[与和及]设计|实验目的|实验设计|目的|设计|(?:experiment(?:al)? )?(?:purpose|design|purpose (?:and|&) design|objectives?))[:：]?$/i.test(name)) {
    onLabel?.(role,index,'');
    const rest=m[5].trimStart();
    return rest && index<8 ? cleanHeading(role,rest,onLabel,index+1) : rest;
  }
  if (!/^(?:(?:experimental |experiment )?(?:conclusions?|references?)|references? \(text\))$/i.test(name)) return html;
  const text=sectionLabels[match.role];
  onLabel?.(role,index,text);
  return m[1]+text+m[4]+m[5];
}

// The workbench and the publisher use exactly the same native editor bodies.
export function dailyBundle(bundle,onLabel) {
  const copy={...bundle};
  const part=role=>{
    const html=bundle[role+'Html'] ?? '';
    if (legacyTextRoles.includes(role)) delete copy[role+'Html'];
    return html.trim() ? cleanHeading(role,html,onLabel) : '';
  };
  const join=roles=>roles.map(part).filter(Boolean).join('\n');
  copy.abstractHtml=join(nativeGroups.overview);
  copy.procedureHtml=part('procedure');
  copy.resultsHtml=join(nativeGroups.discussion);
  return copy;
}

export function compactBundle(bundle) {
  const copy = {...bundle};
  const parts = role => {
    const html = bundle[role+'Html'] ?? '';
    if (!optionalSections.includes(role)) return html;
    delete copy[role+'Html'];
    return html.trim() ? '<h2>'+sectionLabels[role]+'</h2>\n'+html : '';
  };
  copy.procedureHtml = ['abstract','purpose','design','procedure'].map(parts).filter(Boolean).join('\n');
  copy.resultsHtml = ['results','conclusion','references'].map(parts).filter(Boolean).join('\n');
  return copy;
}
