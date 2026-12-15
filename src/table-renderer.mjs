const materialFields = [
  /^(?:name|(?:material|reagent|instrument|equipment) name|materials?|reagents?|instruments?|equipment|(?:chromatography )?column|名称|品名|试剂名称|名称及规格|材料名称|仪器名称|材料|试剂|仪器)$/i,
  /^(?:batch(?: no| number)?|lot(?: no| number)?|批号|批次)$/i,
  /^(?:specs?|specifications?|规格|规格参数)$/i,
  /^(?:item(?:\s*\/\s*model| no| number)?|model|cat(?:alog(?:ue)?)?(?: no| number)?|型号|货号|货号\s*[/／]\s*型号)$/i,
  /^(?:manufacturer|supplier|vendor|brand|生产厂家|厂家|制造商|供应商|品牌)$/i,
  /^(?:remarks?|notes?|备注|说明)$/i,
];

export function materialColumnIndices(headers) {
  return headers.map(header => {
    const label = header.trim().replace(/[.。:：\s]+$/g,'').replace(/\s+/g,' ');
    return materialFields.findIndex(pattern => pattern.test(label));
  });
}

// Only omit a source table when every value has an unambiguous destination
// in the native grid. Data tables, recipes, captions and embedded figures stay.
export function isInventoryTable(indices, rows, inMaterials) {
  const name=indices.indexOf(0);
  return name>=0 && (inMaterials || indices.length===6) && rows.length>0 &&
    !indices.includes(-1) && new Set(indices).size===indices.length &&
    rows.every(row=>row.length<=indices.length && row[name]?.trim());
}

// Only consume a literal labelled list or an explicit inventory bullet. A
// sentence containing qualifiers stays in the prose for semantic handling.
export function inventoryNames(line,inMaterials=false) {
  const label=/^(?:(?:实验)?(?:材料(?:与仪器)?|试剂|仪器|耗材)|materials?(?: and instruments?)?|reagents?|instruments?|equipment)\s*[:：]\s*(.+)$/i.exec(line);
  const bullet=inMaterials && /^(?:[-*]\s+|[•·▪]\s*)(.+)$/.exec(line);
  const body=(label || bullet)?.[1]?.trim();
  if (!body || /[。！？!?，\n\r]|[.](?:\s|$)/.test(body)) return null;
  const names=body.split(/[、;；]/).map(value=>value.trim()).filter(Boolean);
  return names.length && names.every(name=>name.length<=80)?names:null;
}

const presets = {
  'nucleic-acid': [
    'Sample', 'Conc. (ng/μL)', 'A260/A280', 'A260/A230',
    'A260', 'A280', 'Final Conc. (pmol/μL)', 'Final Conc. (μg/μL)',
  ],
  reaction: ['Components', 'Volume (μL)', 'Final Conc.'],
};

const font = 'font-family: "Times New Roman", "SimSun", serif;';
const noSideBorders = 'border-left: none; border-right: none;';
const tableStyle = `${font} border-collapse: collapse; border: none; ${noSideBorders} border-top: 1.5pt solid #000000; border-bottom: 1.5pt solid #000000;`;
const cellStyle = `${font} border: none; ${noSideBorders} text-align: left; padding: 0.25em 0.65em;`;
const headingStyle = `${cellStyle} border-top: 1.5pt solid #000000; border-bottom: 0.75pt solid #000000; font-weight: bold; background-color: transparent;`;
const lastCellStyle = `${cellStyle} border-top: none; border-bottom: 1.5pt solid #000000;`;
const avoidPageBreak = 'page-break-inside: avoid; break-inside: avoid;';

function cellText(value, heading = false) {
  const weight = heading ? ' font-weight: bold;' : '';
  return `<span style="font-family: 'Times New Roman', 'SimSun', serif;${weight}">${escapeHtml(value)}</span>`;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function markdownCells(line) {
  const cells = [];
  let cell = '';
  for (let index = Number(line.startsWith('|')); index < line.length; index++) {
    const character = line[index];
    if (character === '\\' && ['|', '\\'].includes(line[index + 1])) {
      cell += line[++index];
    } else if (character === '|') {
      cells.push(cell.trim());
      cell = '';
      if (index === line.length - 1) return cells;
    } else {
      cell += character;
    }
  }
  cells.push(cell.trim());
  return cells;
}

function parseInput(input) {
  if (typeof input !== 'string') return input;
  const trimmed = input.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      throw new TypeError('JSON 格式无效。');
    }
  }
  const lines = trimmed.split(/\r?\n/).map(line => line.trim());
  const columns = markdownCells(lines[0]);
  const separators = lines.length > 1 ? markdownCells(lines[1]) : [];
  if (separators.length !== columns.length || !separators.every(cell => /^:?-{3,}:?$/.test(cell))) {
    throw new TypeError('Markdown 表格需要表头和对应的分隔行。');
  }
  return { columns, rows: lines.slice(2).map(markdownCells) };
}

function asCell(value) {
  if (value === null) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  throw new TypeError('单元格须为文本、数值、布尔值或 null。');
}

function normalize(input, options) {
  const data = parseInput(input);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new TypeError('请输入表格对象或 Markdown 表格。');
  let columns = data.columns;
  const defaultEmptyHeader = options.defaultEmptyHeader ?? data.defaultEmptyHeader;
  const shortRowMode = options.shortRowMode ?? data.shortRowMode ?? 'strict';
  if (!['strict', 'colspan'].includes(shortRowMode)) throw new TypeError('未知短行模式。');
  if (Object.hasOwn(data, 'preset')) {
    if (typeof data.preset !== 'string' || !Object.hasOwn(presets, data.preset)) throw new TypeError('未知表格预设。');
    columns = presets[data.preset];
  }
  if (Array.isArray(columns) && typeof columns[0] === 'string' && !columns[0].trim()
      && typeof defaultEmptyHeader === 'string' && defaultEmptyHeader.trim()) {
    columns = [defaultEmptyHeader, ...columns.slice(1)];
  }
  const allowEmptyHeaders = (options.allowEmptyHeaders ?? data.allowEmptyHeaders) === true;
  if (!Array.isArray(columns) || !columns.length
      || !columns.every(cell => typeof cell === 'string' && (allowEmptyHeaders || cell.trim()))) {
    throw new TypeError('columns 须为非空表头文本数组。');
  }
  if (!Array.isArray(data.rows)) throw new TypeError('rows 须为二维数组。');
  const rows = data.rows.map((row, index) => {
    if (!Array.isArray(row) || row.length === 0 || row.length > columns.length
        || (shortRowMode === 'strict' && row.length !== columns.length)) {
      throw new TypeError(`第 ${index + 1} 个数据行的列数与表头不符。`);
    }
    return row.map(asCell);
  });
  if (data.intro !== undefined && typeof data.intro !== 'string') throw new TypeError('intro 须为文本。');
  return { columns, rows, intro: data.intro || '', total: data.total };
}

// A decimal's integer coefficient and scale preserve exact input precision when adding volumes.
function decimalVolume(text) {
  const cleaned = text.trim();
  if (cleaned.length > 1024) return null;
  const match = /^([+-]?)(\d+(?:\.\d*)?|\.\d+)(?:e([+-]?\d+))?\s*(?:[μµu]l)?$/i.exec(cleaned);
  if (!match) return null;
  const exponent = Number(match[3] || 0);
  if (Math.abs(exponent) > 1024) return null;
  const [integer, fraction = ''] = match[2].split('.');
  const coefficient = BigInt(integer + fraction);
  if (coefficient !== 0n && match[1] === '-') return null;
  return { coefficient, scale: fraction.length - exponent };
}

function formatDecimal(value, scale) {
  if (scale === 0) return value.toString();
  const digits = value.toString().padStart(scale + 1, '0');
  const fraction = digits.slice(-scale).replace(/0+$/, '');
  return digits.slice(0, -scale) + (fraction ? '.' + fraction : '');
}

function checkVolumes(columns, rows, total) {
  const keys = columns.map(column => column.normalize('NFKC').toLowerCase().replace(/\s+/g, ''));
  const volumeIndex = keys.findIndex(key => /^(?:volume|体积)\([μu]l\)$/.test(key));
  if (volumeIndex === -1) {
    if (total !== undefined) throw new TypeError('声明 Total 时需要 Volume (μL) 列。');
    return [];
  }
  const componentIndex = keys.indexOf('components');
  const labelIndex = componentIndex >= 0 ? componentIndex : keys.findIndex((_, index) => index !== volumeIndex);
  const warnings = [];
  const components = [];
  const declarations = [];
  let componentError = false;
  for (const [index, row] of rows.entries()) {
    const isTotal = /^(?:total|合计|总计)\s*[:：]?$/i.test((row[labelIndex] || '').trim());
    const value = decimalVolume(row[volumeIndex] ?? '');
    const label = `第 ${index + 1} 个数据行${isTotal ? ' Total' : '的体积'}`;
    if (!value) {
      warnings.push(`${label}无法作为非负数值（μL）读取。`);
      if (!isTotal) componentError = true;
    }
    if (isTotal) declarations.push({ value, label, raw: row[volumeIndex] });
    else if (value) components.push(value);
  }
  if (total !== undefined) {
    if (typeof total !== 'number' && typeof total !== 'string') throw new TypeError('total 须为数值或文本。');
    const raw = String(total);
    const value = decimalVolume(raw);
    if (!value) warnings.push('声明的 Total 无法作为非负数值（μL）读取。');
    if (!declarations.length) {
      if (labelIndex < 0) throw new TypeError('显示 Total 行需要组分名称列。');
      const row = columns.map(() => '');
      row[labelIndex] = 'Total';
      row[volumeIndex] = raw;
      rows.push(row);
    }
    declarations.push({ value, label: '声明的 Total', raw });
  }
  if (!declarations.length) return warnings;
  if (componentError) {
    warnings.push('组分体积含无效值，无法核验 Total。');
    return warnings;
  }
  const componentScale = components.reduce((max, item) => Math.max(max, item.scale), 0);
  const scale = declarations.reduce((max, item) => Math.max(max, item.value?.scale ?? 0), componentScale);
  const scaled = item => item.coefficient * 10n ** BigInt(scale - item.scale);
  const sum = components.reduce((acc, item) => acc + scaled(item), 0n);
  for (const { value, label, raw } of declarations) {
    if (!value) continue;
    const delta = sum - scaled(value);
    if (delta !== 0n) {
      const direction = delta > 0n ? '高于' : '低于';
      const difference = formatDecimal(delta > 0n ? delta : -delta, scale);
      const declared = /[μµu]l\s*$/i.test(raw) ? raw : `${raw} μL`;
      warnings.push(`组分体积合计 ${formatDecimal(sum, scale)} μL，${direction}${label}（${declared}）${difference} μL。`);
    }
  }
  return warnings;
}

/**
 * Accept a Markdown pipe table, JSON text, or {columns, rows, intro?}.
 * Use preset: 'nucleic-acid' or 'reaction' in place of columns.
 * For reaction tables, total is the declared volume in μL. Check warnings before saving html.
 */
export function renderTable(input, options = {}) {
  const { columns, rows, intro, total } = normalize(input, options);
  const warnings = checkVolumes(columns, rows, total);
  const paragraph = intro ? `<p style='${font} text-indent: 2em;'>${escapeHtml(intro)}</p>\n` : '';
  const header = columns.map(column => `<td style='${headingStyle}'>${cellText(column, true)}</td>`).join('');
  const headerRow = `<tr class="firstRow" style="${avoidPageBreak}">${header}</tr>`;
  const outerStyle = rows.length <= 12 ? `${tableStyle} ${avoidPageBreak}` : tableStyle;
  const body = rows.map((row, index) => {
    const style = index === rows.length - 1 ? lastCellStyle : cellStyle;
    const cells = row.map((cell, columnIndex) => {
      const merged = columnIndex === row.length - 1 && row.length < columns.length;
      const span = merged ? ` colspan="${columns.length - row.length + 1}"` : '';
      return `<td${span} style='${style}'>${cellText(cell)}</td>`;
    });
    return `<tr style="${avoidPageBreak}">${cells.join('')}</tr>`;
  }).join('\n');
  return {
    html: `${paragraph}<table style='${outerStyle}'><tbody>${headerRow}\n${body}</tbody></table>`,
    warnings,
  };
}

export function renderPreviewPage(input, options = {}) {
  const { html, warnings } = renderTable(input, options);
  const notice = warnings.length
    ? `<aside aria-label="核验提示"><ul>${warnings.map(warning => `<li>${escapeHtml(warning)}</li>`).join('')}</ul></aside>\n`
    : '';
  return `<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>表格预览</title></head><body style='${font}'>\n${notice}${html}\n</body></html>`;
}
