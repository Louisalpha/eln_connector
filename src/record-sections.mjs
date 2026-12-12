// The two original editors remain mandatory. Optional sections are only mounted
// for supplied content. IDs 11 and 12 are the ELN's text and abstract components.
// In particular, component 1 is a chemistry widget, not a design editor.
export const sectionSpecs = Object.freeze([
  {role:'abstract',   prefix:'A', label:'摘要',         componentId:12, name:'Abstract'},
  {role:'purpose',    prefix:'O', label:'实验目的',     componentId:11, name:'Experimental Purpose'},
  {role:'design',     prefix:'D', label:'实验设计',     componentId:11, name:'Experimental Design'},
  {role:'procedure',  prefix:'P', label:'实验步骤',     componentId:2,  name:'Experimental Procedure', required:true},
  {role:'results',    prefix:'R', label:'结果与讨论',   componentId:3,  name:'Results & Discussion', required:true},
  {role:'conclusion', prefix:'C', label:'结论',         componentId:11, name:'Conclusion'},
  {role:'references', prefix:'F', label:'参考文献',     componentId:11, name:'References (text)'},
].map(Object.freeze));
export const sections = Object.freeze(sectionSpecs.map(s=>s.role));
export const optionalSections = Object.freeze(sectionSpecs.filter(s=>!s.required).map(s=>s.role));
export const sectionLabels = Object.freeze(Object.fromEntries(sectionSpecs.map(s=>[s.role,s.label])));
export const prefix = Object.freeze(Object.fromEntries(sectionSpecs.map(s=>[s.role,s.prefix])));
export const validBlockId = value => typeof value === 'string' && /^[AODPRCF][1-9]\d{0,8}$/.test(value);
export const allBlocks = doc => sections.flatMap(s=>doc[s+'Blocks'] ?? []);
export const bySection = fn => Object.fromEntries(sections.map(s=>[s,fn(s)]));
export const editorFields = Object.freeze(sections.map(s=>s+'Html'));
export const isEditorType = type => ['editor_data','operation_data','discuss_data','abstract_data','lite_data'].includes(type);

const titles = [
  ['abstract', /^(?:(?:实验|研究)?摘要|abstract|executive summary)$/i],
  ['purpose', /^(?:(?:实验|研究|本次实验)?(?:目的|目标|背景|原理|背景与目的|目的与意义|目的与原理)|(?:experiment(?:al)? |study )?(?:aims?|objectives?|purpose|background|principles?))$/i],
  ['design', /^(?:(?:实验|研究)?(?:设计|设计与分组|方案|计划|思路|分组|分组与对照|对照设置|设计方案|预期结果|变量与对照)|(?:experiment(?:al)? |study )?(?:design|plan|rationale|hypothesis|groups?(?: and controls?)?|expected results?))$/i],
  ['materials', /^(?:(?:实验)?(?:材料|试剂|仪器|耗材)(?:[与和及、/](?:材料|仪器|试剂|耗材|设备))*|(?:experiment(?:al)? )?(?:materials?|reagents?|instruments?)(?: (?:and|&) (?:instruments?|reagents?|materials?))?)$/i],
  ['procedure', /^(?:(?:实验|实际|操作|实验操作)?(?:过程|操作|流程|方法|步骤|记录过程)|(?:experiment(?:al)? )?(?:procedures?|methods?|protocols?|workflow|steps?|operations?))$/i],
  ['results', /^(?:(?:实验)?(?:结果(?:分析|与分析|与讨论|及讨论|和讨论|与观察)?|现象|观察结果|实测结果|讨论|结果讨论|偏差与异常|数据分析)|(?:experiment(?:al)? )?(?:results?|observations?|discussion|findings)(?: (?:and|&|\/) (?:discussion|analysis|observations?))?)$/i],
  ['conclusion', /^(?:(?:实验|研究|本次实验)?(?:结论|小结|总结|结论与展望|总结与展望)|(?:experiment(?:al)? )?(?:conclusions?|summary|conclusions? and outlook))$/i],
  ['references', /^(?:参考文献(?:（文本）)?|参考资料|文献引用|references?(?: \(text\))?|bibliography|literature cited)$/i],
];

// Require a whole label, or a label followed by a colon. "Design" inside a
// sample name and "expected result" inside an observation must not switch tabs.
export function sectionHeading(value) {
  if (typeof value !== 'string') return;
  const line = value.trim().replace(/^#{1,6}\s+/, '')
    .replace(/^(?:第[一二三四五六七八九十\d]+[章节部分]+|\d+(?:\.\d+)*\s+|[（(]?(?:[一二三四五六七八九十]+|\d+(?:\.\d+)*|[IVX]+)[.、)）．](?!\d))\s*/i,'');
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
