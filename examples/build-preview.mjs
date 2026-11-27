// Run with Node to regenerate the adjacent, standalone example from the compiler.
import { writeFile } from 'node:fs/promises';
import { renderTable } from '../src/table-renderer.mjs';

const samples = {
  preset: 'nucleic-acid',
  intro: 'Absorbance readings for the two synthetic samples are listed below:',
  rows: [
    ['Synthetic-RNA-Ctrl-01', '24.0', '2.00', '2.12', '0.600', '0.300', '—', '0.024'],
    ['Synthetic-RNA-20X-02', '36.0', '1.96', '2.05', '0.900', '0.459', '—', '0.036'],
  ],
};
const mixture = {
  preset: 'reaction',
  intro: 'The components in the reaction system are listed below:',
  rows: [
    ['Buffer 10×', '5.0', '1×'], ['Primer-F', '1.5', '0.3 μM'],
    ['Primer-R', '1.5', '0.3 μM'], ['Template-Mock', '2.0', '—'],
    ['Enzyme-Mix', '1.0', '—'], ['ddH2O', '39.0', '—'],
  ],
  total: '50.0',
};

function copyTable(button) {
  const fragment = document.getElementById(button.dataset.copy);
  const feedback = document.getElementById('feedback');
  const done = () => { feedback.textContent = '已复制' + button.dataset.title + '，可以粘贴到编辑器。'; };
  function copySelection() {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(fragment);
    selection.removeAllRanges();
    selection.addRange(range);
    try {
      if (document.execCommand('copy')) {
        selection.removeAllRanges();
        done();
        return;
      }
    } catch { /* Keep the selection available for the browser's native copy command. */ }
    feedback.textContent = '已选中' + button.dataset.title + '，请按 Ctrl+C（Mac 用 ⌘C）复制。';
  }
  if (navigator.clipboard?.write && typeof ClipboardItem === 'function') {
    try {
      const item = new ClipboardItem({
        'text/html': new Blob([fragment.innerHTML], { type: 'text/html' }),
        'text/plain': new Blob([fragment.innerText], { type: 'text/plain' }),
      });
      return navigator.clipboard.write([item]).then(done, copySelection);
    } catch { /* The browser can still copy a selected HTML range. */ }
  }
  copySelection();
}

function section(id, title, input) {
  const { html, warnings } = renderTable(input);
  if (warnings.length) throw new Error('Synthetic example failed volume validation.');
  return `<section class="specimen" aria-labelledby="${id}-title">
    <div class="section-head"><h3 id="${id}-title">${title}</h3>
      <button type="button" data-copy="${id}" data-title="${title}" aria-label="复制${title}富文本表格">复制富文本表格</button>
    </div>
    <div class="viewport" tabindex="0" aria-label="${title}"><div class="fragment" id="${id}">${html}</div></div>
  </section>`;
}

const legacy = samples.rows.map(([name, conc, ratio, secondRatio]) =>
  `${name} | ng/μl = ${conc} | A260/A280 = ${ratio} | A260/A230 = ${secondRatio}`
).join('\n').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const page = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>实验记录排版对照 · 三线表</title>
<style>
*{box-sizing:border-box} html{color-scheme:light}
body{margin:0;background:#f4f3ed;color:#252d2a;font:15px/1.5 "Source Sans 3","Microsoft YaHei",sans-serif}
main{max-width:1090px;margin:auto;padding:32px clamp(14px,4vw,54px) 44px}
header{border-top:4px solid #174e43;padding-top:12px}
h1,h2,h3,p{margin:0} h1{font:600 clamp(29px,4vw,45px)/1.35 "STIX Two Text",SimSun,serif;letter-spacing:.03em}
header p{margin:5px 0 18px;color:#505c56} h2{font-size:16px} h3{font-size:15px;letter-spacing:.04em}
.old{background:#e7e7df;border-left:3px solid #888c80;padding:10px 15px}
pre{margin:4px 0 0;overflow-x:auto;color:#444943;font:13px/1.6 "Courier Prime",monospace}
.paper{background:#fff;margin-top:14px;padding:16px clamp(13px,2.5vw,32px) 20px;border:1px solid #d5d8cd}
.paper>h2{color:#174e43;padding-bottom:8px;border-bottom:1px solid #d5d8cd}
.specimen{margin-top:12px}.section-head{display:flex;align-items:center;justify-content:space-between;gap:12px}
button{font:inherit;font-size:13px;background:#fff;color:#174e43;border:1px solid #7e9c91;border-radius:4px;padding:5px 11px;cursor:pointer}
button:hover{background:#e9f2eb} :focus-visible{outline:2px solid #126659;outline-offset:2px}
.viewport{overflow-x:auto;padding:5px 1px}.fragment p{margin:2px 0 6px}.fragment table{width:100%;font-size:14px;line-height:1.3}
.fragment td:first-child{white-space:nowrap}.specimen+.specimen{margin-top:16px}
#feedback{font-size:14px;color:#21554b;min-height:1.5em;margin-top:7px}
@media print{body{background:#fff}main{padding:0}.old,button,#feedback{display:none}.paper{border:0}.specimen{break-inside:avoid}}
</style></head><body><main>
<header><h1>实验记录排版对照</h1><p>虚构样例 · 核酸浓度测定与反应体系配制</p></header>
<section class="old"><h2>Computer Use 竖线纯文本</h2><pre>${legacy}</pre></section>
<article class="paper"><h2>学术三线表</h2>
${section('measurements', '核酸浓度测定', samples)}
${section('mixture', '反应体系配制', mixture)}
</article><p id="feedback" role="status" aria-live="polite">复制后可在富文本编辑器里粘贴，保存草稿并重新打开以核对排版。</p>
</main><script>
${copyTable.toString()}
for (const button of document.querySelectorAll('button[data-copy]')) {
  button.addEventListener('click', () => copyTable(button));
}
</script></body></html>`;

await writeFile(new URL('./synthetic-eln-preview.html', import.meta.url), page, 'utf8');
