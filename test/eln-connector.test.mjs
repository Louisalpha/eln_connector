import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { Readable, Writable } from 'node:stream';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { renderTable, renderPreviewPage } from '../src/table-renderer.mjs';
import { sanitizeHarObject } from '../src/har-schema-sanitizer.mjs';
import { colloquialDocx, mixedMetadataDocx, nonstandardDocx, syntheticDocx } from './fixtures/make-docx.mjs';
import { compileDocxBuffer, compileDocxFile } from '../src/docx-record-compiler.mjs';
import { assertDraftOnlyEndpoint, createInElnClient, decodeTempData, encodeTempData, parseExperimentViewResponse } from '../src/ineln-protocol.mjs';
import { runServer } from '../src/ineln-mcp-server.mjs';
import { components, dummyValue, expId, fieldNames, imagePath, startMock } from './fixtures/ineln-mock.mjs';
import { publishDocxHeadless } from '../src/ineln-headless-publisher.mjs';

const blackRule = '1.5pt solid #000000';
const headerRule = '0.75pt solid #000000';

test('DOCX mixed metadata rows keep observation cells and pictures embedded in consumed rows', () => {
  const b = compileDocxBuffer(mixedMetadataDocx(), {localMediaReferences:true});
  assert.equal(b.metadata.title,'Fictional paper folds');
  assert.equal(b.metadata.researcher,'Paper operator');
  assert.equal(b.metadata.keywords,'paper');
  assert.match(b.procedureHtml,/Mark[\s\S]*Observation[\s\S]*Paper strip[\s\S]*37 mm fold/);
  assert.doesNotMatch(b.procedureHtml,/Fictional paper folds|Paper operator/);
  assert.equal(b.procedureHtml.match(/<img /g)?.length,1);
});

test('disk DOCX bundle reuses one media descriptor for identical bytes without losing either placement', async t => {
  const dir = await mkdtemp(fileURLToPath(new URL('.test-duplicate-media-',import.meta.url)));
  const input = path.join(dir,'mock-paper.docx');
  const mediaDir = path.join(dir,'media');
  t.after(async () => {
    for (const file of await readdir(mediaDir).catch(error => { if (error.code !== 'ENOENT') throw error; return []; })) {
      await unlink(path.join(mediaDir,file));
    }
    for (const file of [input,path.join(dir,'bundle.json'),path.join(dir,'preview.html')]) {
      await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    await rmdir(mediaDir).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(dir);
  });
  await writeFile(input,nonstandardDocx());
  const {mediaCount,bundlePath} = await compileDocxFile(input,dir);
  const b = JSON.parse(await readFile(bundlePath,'utf8'));
  assert.equal(mediaCount,1);
  assert.equal(b.media.length,1);
  assert.deepEqual(await readdir(mediaDir),[b.media[0].fileName]);
  const images = [...(b.procedureHtml+b.resultsHtml).matchAll(/<img src="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(images,[b.media[0].mediaPath,b.media[0].mediaPath]);
});

test('Word without stage or Results headings moves observed text and its picture together', () => {
  const doc = compileDocxBuffer(colloquialDocx(),{localMediaReferences:true});
  assert.match(doc.procedureHtml,/下一步测定/);
  assert.match(doc.procedureHtml,/记录操作日志/);
  assert.doesNotMatch(doc.procedureHtml,/8 mm|<img /);
  assert.match(doc.resultsHtml,/8 mm[\s\S]*<img src="media\//);
  assert.ok(doc.auditNotes.includes('已按关键词将疑似实验结果归入结果区，请核对'));
  for (const original of [syntheticDocx(),nonstandardDocx()]) {
    assert.ok(!compileDocxBuffer(original).auditNotes.some(note => note.includes('已按关键词')));
  }
});

// Text assertions ignore presentation. Other checks inspect the spans' own styles.
function withoutCellSpans(html) {
  return html.replace(/<span\b[^>]*>([^<]*)<\/span>/g, '$1');
}

// Read each tag's own inline declarations, including the explicitly disabled edges.
function styles(html, tag) {
  return Array.from(html.matchAll(new RegExp('<' + tag + '\\b[^>]* style=(["\'])(.*?)\\1', 'g')), match =>
    Object.fromEntries(match[2].split(';').filter(value => value.trim()).map(value =>
      value.split(':').map(part => part.trim())
    ))
  );
}

// Read the literal output independently of the parser used by the publisher's readback.
function editorRows(tableHtml) {
  assert.doesNotMatch(tableHtml, /<(?:thead|th)\b/i);
  const body = tableHtml.match(/<table\b[^>]*>\s*<tbody\b[^>]*>([\s\S]*?)<\/tbody>\s*<\/table>/i);
  assert.ok(body, 'editor table must contain its rows in tbody');
  const rows = [...body[1].matchAll(/<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi)];
  assert.ok(rows.length);
  const marked = rows.map(([, attrs]) => (attrs.match(/\bclass=["']([^"']*)["']/i)?.[1] ?? '').split(/\s+/).includes('firstRow'));
  assert.deepEqual(marked, rows.map((_, i) => i === 0));
  return rows.map(match => match[2]);
}

function assertEditorTables(html) {
  const tables = [...html.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi)];
  assert.ok(tables.length > 0);
  for (const [table] of tables) editorRows(table);
}

test('inline rules apply to the correct edges and rows', () => {
  const { html, warnings } = renderTable({
    columns: ['Sample', 'Value'], rows: [['A', 1], ['B', 2], ['C', 3]], intro: 'Synthetic readings',
  });
  const [table] = styles(html, 'table');
  const [header, ...rows] = editorRows(html);
  const heads = styles(header, 'td');
  const cells = rows.flatMap(row => styles(row, 'td'));
  assert.equal(heads.length, 2);
  assert.equal(cells.length, 6);
  assert.equal(table['border-collapse'], 'collapse');
  assert.equal(table['border-top'], blackRule);
  assert.equal(table['border-bottom'], blackRule);
  assert.equal(styles(html, 'p')[0]['text-indent'], '2em');
  for (const style of [table, ...heads, ...cells]) {
    assert.equal(style['border-left'], 'none');
    assert.equal(style['border-right'], 'none');
    assert.equal(style['font-family'].replace(/['"]/g, ''), 'Times New Roman, SimSun, serif');
  }
  for (const head of heads) {
    assert.equal(head['border-top'], blackRule);
    assert.equal(head['border-bottom'], headerRule);
    assert.equal(head['text-align'], 'left');
    assert.equal(head['font-weight'], 'bold');
    assert.equal(head['background-color'], 'transparent');
  }
  for (const cell of cells) assert.equal(cell['border-top'] ?? cell.border, 'none');
  for (const cell of cells.slice(0, -2)) assert.equal(cell['border-bottom'] ?? cell.border, 'none');
  for (const cell of cells.slice(-2)) assert.equal(cell['border-bottom'], blackRule);
  assert.deepEqual(warnings, []);
});

test('text escaping, scientific notation and both input formats', () => {
  const label = 'Mock <b> & "ratio"';
  const row = ['<0.5 ng/μL', "μM ~ 1× > '0'"];
  const input = { columns: [label, 'Notes'], rows: [row], intro: '<script>mock()</script>' };
  const { html } = renderTable(JSON.stringify(input));
  for (const expected of ['Mock &lt;b&gt; &amp; &quot;ratio&quot;', '&lt;0.5 ng/μL',
    'μM ~ 1× &gt; &#39;0&#39;', '&lt;script&gt;mock()&lt;/script&gt;']) assert.ok(html.includes(expected));
  assert.doesNotMatch(html, /<script>|<b>/i);
  assert.ok(renderPreviewPage(input).includes(html));
  const md = '| Component | Note |\r\n|:---|---:|\r\n| A\\|B | <0.5 μM |';
  const markdown = renderTable(md).html;
  assert.equal(markdown, renderTable({ columns: ['Component', 'Note'], rows: [['A|B', '<0.5 μM']] }).html);
  assert.equal(editorRows(markdown).length, 2);
  assert.throws(() => renderTable('| A | B |\n|---|---|\n| 1 |'));
});

test('nucleic acid preset preserves all eight columns and units', () => {
  const { html } = renderTable({ preset: 'nucleic-acid', rows: [] });
  const [header] = editorRows(html);
  const headings = Array.from(withoutCellSpans(header).matchAll(/<td\b[^>]*>(.*?)<\/td>/g), match => match[1]);
  assert.deepEqual(headings, ['Sample', 'Conc. (ng/μL)', 'A260/A280', 'A260/A230', 'A260',
    'A280', 'Final Conc. (pmol/μL)', 'Final Conc. (μg/μL)']);
});

test('volume discrepancy uses only the named column and excludes a displaced Total', () => {
  const input = {
    columns: ['Final Conc.', 'Components', 'Volume (μL)'],
    rows: [['19', 'Buffer 10×', '5.0'], ['', 'Total', '50.0'], ['31', 'ddH2O', '43.75']],
  };
  const original = structuredClone(input);
  const { html, warnings } = renderTable(input);
  assert.deepEqual(input, original);
  assert.equal(warnings.length, 1);
  for (const expected of ['低于', '48.75 μL', '50.0 μL', '1.25 μL']) assert.ok(warnings[0].includes(expected));
  assert.ok(withoutCellSpans(html).includes('>50.0</td>'));
  assert.ok(renderPreviewPage(input).includes(warnings[0]));
});

test('declared Total remains exact across decimal addition, excess and unreadable volume', () => {
  const base = { preset: 'reaction', rows: [['Primer-F', '0.1 μL', '—'], ['Primer-R', '0.2', '—']] };
  const exact = renderTable({ ...base, total: '0.30' });
  assert.deepEqual(exact.warnings, []);
  assert.ok(withoutCellSpans(exact.html).includes('>0.30</td>'));
  assert.equal((exact.html.match(/>Total</g) ?? []).length, 1);
  const excess = renderTable({ ...base, total: '0.29' });
  assert.match(excess.warnings.join(' '), /高于.*0\.01 μL/);
  assert.ok(!renderTable(base).html.includes('>Total<'));
  const invalid = renderTable({ preset: 'reaction', rows: [['ddH2O', '~5', '']], total: 5 });
  assert.ok(withoutCellSpans(invalid.html).includes('>~5</td>'));
  assert.match(invalid.warnings.join(' '), /无法核验/);
});

const sentinel = 'Synthetic-RNA-Ctrl-01';
const host = 'synthetic-eln.invalid';
const uuid = 'aabbccdd-1234-abcd-8765-fedcba987654';
const richText = '<p>' + sentinel + ' &amp; 73481.259</p>';
function syntheticHar() {
  const body = {
    recordId: 992244, title: sentinel, sections: [{ html: richText, value: 73481.259, enabled: false }],
    metadata: { access_token: { value: sentinel }, refresh_token: sentinel, jwt: sentinel },
    [sentinel]: null, rows: [[], ['a', 2, true, null]],
  };
  return { log: { pages: [{ title: sentinel }], entries: [{
    request: {
      method: 'PATCH', url: 'https://user:pass@' + host + ':8743/api/v2/records/992244/sections/' + uuid + '/draft?key=' + sentinel + '#private',
      headers: [{ name: 'aUtHoRiZaTiOn', value: 'Bearer ' + sentinel }, { name: 'Cookie', value: sentinel },
        { name: 'X-CSRF-Token', value: sentinel }, { name: 'Content-Type', value: 'application/json; charset=utf-8' }],
      cookies: [{ name: sentinel, value: sentinel }], postData: { text: JSON.stringify(body) },
    },
    response: { status: 200, headers: [{ name: 'Set-Cookie', value: sentinel }], content: {
      mimeType: 'application/json', encoding: 'base64',
      text: Buffer.from(JSON.stringify({ success: true, data: { revision: 992244, title: sentinel } })).toString('base64'),
    } },
  }] } };
}

test('HAR removes secrets throughout, preserves request/response shape, never mutates input', () => {
  const har = syntheticHar();
  const before = structuredClone(har);
  const output = sanitizeHarObject(har);
  const serialized = JSON.stringify(output);
  for (const raw of [sentinel, host, uuid, '992244', '73481.259', 'user:pass', '#private', '?key=',
    har.log.entries[0].response.content.text]) assert.ok(!serialized.includes(raw));
  assert.deepEqual(har, before);
  const [{ request, response }] = output.entries;
  assert.equal(request.path, '<ELN_HOST>/api/v2/records/{id}/sections/{uuid}/draft');
  assert.equal(request.method, 'PATCH');
  assert.equal(request.contentType, 'application/json');
  assert.equal(response.contentType, 'application/json');
  for (const name of ['authorization', 'cookie', 'x-csrf-token']) {
    assert.equal(request.headers.find(h => h.name === name)?.value, '<REDACTED>');
  }
  assert.deepEqual(response.headers, [{ name: 'set-cookie', value: '<REDACTED>' }]);
  const shape = request.body.shape;
  assert.equal(request.body.kind, 'json');
  assert.equal(shape.title, 'string(plain)');
  assert.equal(shape.recordId, 'number');
  assert.deepEqual(shape.sections, [{ html: 'string(html, len=' + richText.length + ')', value: 'number', enabled: 'boolean' }]);
  assert.deepEqual(shape.metadata, { access_token: '<REDACTED>', refresh_token: '<REDACTED>', jwt: '<REDACTED>' });
  assert.deepEqual(shape.rows, [[], ['string(plain)', 'number', 'boolean', 'null']]);
  assert.deepEqual(response.body, { kind: 'json', shape: { success: 'boolean', data: { revision: 'number', title: 'string(plain)' } } });
});

test('unknown names cannot escape through paths, headers, methods, MIME parameters or invalid body', () => {
  const entry = syntheticHar().log.entries[0];
  const har = { log: { entries: [entry] } };
  Object.assign(entry.request, {
    method: sentinel, url: 'https://' + host + '/api/' + sentinel + '/%30%32',
    headers: [{ name: sentinel, value: sentinel }, { name: 'content-type', value: 'application/' + sentinel + '+json; private=' + sentinel }],
  });
  entry.response.content = { text: '{' + sentinel, mimeType: 'text/plain' };
  const strict = sanitizeHarObject(har);
  assert.ok(!JSON.stringify(strict).toLowerCase().includes(sentinel.toLowerCase()));
  assert.equal(strict.entries[0].request.path, '<ELN_HOST>/api/<segment>/{id}');
  assert.equal(strict.entries[0].request.contentType, 'application/*+json');
  assert.deepEqual(strict.entries[0].response.body, { kind: 'opaque' });
  const local = sanitizeHarObject(har, { preserveNames: true });
  assert.equal(local.localNames, true);
  assert.equal(local.entries[0].request.body.shape[sentinel], 'null');
  assert.equal(local.entries[0].request.body.shape.metadata.jwt, '<REDACTED>');
  assert.throws(() => sanitizeHarObject({}), /HAR/);
});

test('on-disk CLI example matches the module, including JSON bodies with empty HAR params', async () => {
  const inputFile = new URL('./fixtures/synthetic-draft.har', import.meta.url);
  const outputFile = new URL('../examples/sanitized-schema.json', import.meta.url);
  const har = JSON.parse(await readFile(inputFile, 'utf8'));
  const schema = JSON.parse(await readFile(outputFile, 'utf8'));
  har.log.entries[0].request.postData.params = [];
  assert.deepEqual(sanitizeHarObject(har), schema);
  assert.equal(schema.entries[0].request.body.shape.sections[0].html, 'string(html, len=11)');
  assert.equal(schema.entries[0].response.body.shape.revision, 'number');
});

test('standalone example contains both compiled tables, matching copy targets and old-format comparison', async () => {
  const page = await readFile(new URL('../examples/synthetic-eln-preview.html', import.meta.url), 'utf8');
  assert.equal((page.match(/<table\b/g) ?? []).length, 2);
  assert.match(page, /<pre>Synthetic-RNA-Ctrl-01 \| ng\/μl = 24\.0/);
  assert.ok(withoutCellSpans(page).includes('>50.0</td>'));
  const fragments = new Map(Array.from(page.matchAll(/class="fragment" id="([^"]+)">([\s\S]*?)<\/div>/g),
    ([, id, innerHTML]) => [id, { innerHTML, innerText: id }]));
  assert.equal(fragments.size, 2);
  const feedback = {};
  const buttons = Array.from(page.matchAll(/data-copy="([^"]+)" data-title="([^"]+)"/g), ([, copy, title]) => ({
    dataset: { copy, title }, addEventListener(type, click) { assert.equal(type, 'click'); this.click = click; },
  }));
  assert.equal(buttons.length, 2);
  const document = { querySelectorAll: () => buttons, getElementById: id => id === 'feedback' ? feedback : fragments.get(id) };
  let payload;
  const navigator = { clipboard: { write: async ([item]) => { payload = item.data; } } };
  class ClipboardItem { constructor(data) { this.data = data; } }
  const script = page.match(/<script>([\s\S]*?)<\/script>/)[1];
  let selected;
  const range = { selectNodeContents(node) { this.node = node; } };
  const selection = { removeAllRanges() { selected = null; }, addRange(r) { selected = r.node; } };
  const window = { getSelection: () => selection };
  document.createRange = () => range;
  document.execCommand = () => false;
  runInNewContext(script, { navigator, document, window, ClipboardItem, Blob });
  for (const button of buttons) {
    await button.click();
    const html = await payload['text/html'].text();
    assert.equal(html, fragments.get(button.dataset.copy).innerHTML);
    assertEditorTables(html);
    assert.ok(!html.includes('<button'));
    assert.ok(feedback.textContent.includes('已复制' + button.dataset.title));
  }
  navigator.clipboard.write = async () => { throw new Error('Synthetic clipboard denial'); };
  await buttons[0].click();
  assert.equal(selected, fragments.get(buttons[0].dataset.copy));
  assert.match(feedback.textContent, /Ctrl\+C/);
});

test('UEditor still has three lines and a font in every cell after dropping table attributes', () => {
  const input = { columns: ['', 'Stock', 'Amount', 'Notes'], rows: [
    ['Buffer', '1×', '2 L', ''], ['ddH2O', 'Add ddH2O to 2L'],
  ] };
  const options = { defaultEmptyHeader: 'Components', shortRowMode: 'colspan' };
  const filtered = renderTable(input, options).html.replace(/<table\b[^>]*>/, '<table>');
  const [header, middle, last] = editorRows(filtered);
  assert.equal(styles(header, 'td').length, 4);
  for (const style of styles(header, 'td')) {
    assert.equal(style['border-top'], blackRule);
    assert.equal(style['border-bottom'], headerRule);
  }
  for (const style of styles(middle, 'td')) {
    assert.equal(style['border-top'] ?? style.border, 'none');
    assert.equal(style['border-bottom'] ?? style.border, 'none');
  }
  for (const style of styles(last, 'td')) {
    assert.equal(style['border-top'], 'none');
    assert.equal(style['border-bottom'], blackRule);
  }
  const cells = [...filtered.matchAll(/<td\b[^>]*>(.*?)<\/td>/gs)];
  assert.equal(cells.length, 10);
  for (const [, contents] of cells) {
    assert.match(contents, /^<span\b[^>]*>[^<]*<\/span>$/);
    assert.equal(styles(contents, 'span')[0]['font-family'].replace(/["']/g, ''), 'Times New Roman, SimSun, serif');
  }
  for (const span of styles(header, 'span')) {
    assert.equal(span['font-weight'], 'bold');
  }
  assert.match(withoutCellSpans(filtered), /<td\b[^>]*colspan="3"[^>]*>Add ddH2O to 2L<\/td>/);
  assert.match(withoutCellSpans(header), /<td\b[^>]*>Components<\/td>/);
  assert.throws(() => renderTable(input));
  assert.throws(() => renderTable({ ...input, rows: [[]] }, options));
  assert.throws(() => renderTable({ ...input, rows: [[1, 2, 3, 4, 5]] }, options));
  assert.equal(input.columns[0], '');
});

test('at 12 and 13 data rows only the table-level page-break rule changes, including an automatically appended Total', () => {
  for (const rowCount of [12, 13]) {
    for (const appendTotal of [false, true]) {
      const rows = Array.from({ length: rowCount - Number(appendTotal) }, (_, i) => ['Mock tile ' + (i + 1), '1', '']);
      const { html, warnings } = renderTable({
        preset: 'reaction', rows, ...(appendTotal ? { total: String(rows.length) } : {}),
      });
      assert.deepEqual(warnings, []);
      const tables = styles(html, 'table');
      assert.equal(tables.length, 1);
      const rendered = editorRows(html);
      assert.equal(rendered.length, rowCount + 1);
      if (appendTotal) assert.match(rendered.at(-1), />Total</);
      const rowStyles = styles(html, 'tr');
      assert.equal(rowStyles.length, rendered.length);
      for (const property of ['break-inside', 'page-break-inside']) {
        assert.equal(tables[0][property] === 'avoid', rowCount === 12);
        for (const row of rowStyles) assert.equal(row[property], 'avoid');
      }
    }
  }
});

test('tempData is standard gzip/base64, round trips Unicode and checks the encoded length both ways', () => {
  const payload = { base_data: { id: '002', title: '虚构 μL' }, module_data: [] };
  const encoded = encodeTempData(payload);
  assert.match(encoded, /^H4sI[A-Za-z\d+/]*={0,2}$/);
  const gzip = Buffer.from(encoded, 'base64');
  assert.deepEqual(JSON.parse(gunzipSync(gzip)), payload);
  assert.deepEqual(decodeTempData(encoded), payload);
  assert.throws(() => decodeTempData('A'.repeat(9.5 * 1024 * 1024 + 1)));
  assert.throws(() => decodeTempData(encoded + '!'));
  assert.throws(() => encodeTempData({ ...payload, base_data: { value: randomBytes(8 * 1024 * 1024).toString('base64') } }));
});

test('draft view and save target specific form routes with redirects disabled', async () => {
  for (const action of ['submit-signing', 'submit-pretrial', 'sign-experiment', 'del-experiment', 'lock', 'sign-view']) {
    assert.throws(() => assertDraftOnlyEndpoint('/?r=experiment/' + action));
  }
  assert.throws(() => assertDraftOnlyEndpoint('/?r=experiment/view-exp&r=experiment/save-experiment'));
  assert.throws(() => assertDraftOnlyEndpoint('/?r=experiment/unknown'));
  const calls = [];
  const payload = { base_data: { id: '002' }, module_data: [] };
  const fetchImpl = async (url, init) => {
    calls.push({ url: new URL(url), ...init });
    return Response.json({ status: 1, data: payload });
  };
  const client = createInElnClient({ baseUrl: 'https://synthetic-eln.invalid', cookieHeader: 'synthetic=sample', fetchImpl });
  await client.viewExperiment('002');
  await client.saveExperimentDraft(payload);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.method, 'POST');
    assert.ok(['manual', 'error'].includes(call.redirect));
    assert.equal(call.url.origin, 'https://synthetic-eln.invalid');
    assert.ok(new Headers(call.headers).get('cookie') === 'synthetic=sample', 'Expected the normalized local header');
    assert.match(new Headers(call.headers).get('content-type'), /application\/x-www-form-urlencoded/i);
  }
  assert.equal(calls[0].url.searchParams.get('r'), 'experiment/view-exp');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(calls[0].body)), { id: '002', isPerson: '1' });
  assert.equal(calls[1].url.searchParams.get('r'), 'experiment/save-experiment');
  assert.deepEqual(decodeTempData(new URLSearchParams(calls[1].body).get('tempData')), payload);
});

test('route allowlist binds extra query fields to their exact draft actions', () => {
  for (const [route, suffix] of [
    ['experiment/view-exp', ''], ['experiment/save-experiment', ''], ['experiment/add-module', ''],
    ['experiment/reload-module', '&relay_id=157&for_edit=0'],
    ['upload/ue-editor-img-upload', '&action=uploadimage'],
  ]) assert.equal(assertDraftOnlyEndpoint('/?r=' + route + suffix), route);
  for (const query of [
    'r=experiment/view-exp&relay_id=157',
    'r=experiment/reload-module&relay_id=157&relay_id=158&for_edit=0',
    'r=experiment/reload-module&relay_id=157&for_edit=21',
    'r=upload/ue-editor-img-upload&action=uploadimage&action=other',
    'r=upload/ue-editor-img-upload&action=other',
  ]) assert.throws(() => assertDraftOnlyEndpoint('/?' + query));
});

test('DOCX compiles body relationships, metadata, short rows and separate result stages', () => {
  const buffer = syntheticDocx();
  const compiled = compileDocxBuffer(buffer, { fileName: 'synthetic.docx' });
  assert.equal(compiled.metadata.title, 'Synthetic layout study');
  assertEditorTables(compiled.procedureHtml);
  assert.doesNotMatch(compiled.procedureHtml,/Materials and Instruments|Mock stand/);
  assert.equal(compiled.metadata.keywords, 'mock; layout');
  for (const field of ['researcher', 'startDate', 'endDate']) assert.equal(compiled.metadata[field], '');
  assert.match(compiled.auditNotes.join(' '), /待补/);
  assert.ok(compiled.auditNotes.some(note => note.includes('Demo A') && note.includes('Demo A2')));
  assert.ok(compiled.materialsRows.some(row => row.length === 6 && row[0] === 'Mock stand' && row[1] === '' && row[3] === 'Frame A'));
  assert.match(compiled.procedureHtml, /colspan="3"/);
  assert.match(compiled.procedureHtml, /Add ddH2O to 2L/);
  assert.match(compiled.procedureHtml, /Components/);
  assert.equal(compiled.media.length, 1);
  const [image] = compiled.media;
  assert.equal(image.relId, 'rBody');
  assert.equal(image.fileName, 'image1.png');
  assert.equal(image.mimeType, 'image/png');
  assert.ok(compiled.procedureHtml.includes('data:image/png;base64,' + image.base64));
  assert.ok(compiled.resultsHtml.includes('data:image/png;base64,' + image.base64));
  assert.doesNotMatch(compiled.resultsHtml, /Purification Step Overview|Section Heading|Pooled Fractions \/ Notes/);
  assert.match(compiled.resultsHtml, /Collect tubes A2–A3\./);
  assert.match(compiled.resultsHtml, /Collect tubes B4–B5\./);
  assert.doesNotMatch(compiled.resultsHtml, /Record Cross-Check Notes/);
  assert.ok(Array.isArray(compiled.auditNotes));
  const mapped = compileDocxBuffer(buffer, { imageUrlMap: { 'media/image1.png': '/synthetic/view/overview.png' } });
  assert.ok(mapped.procedureHtml.includes('/synthetic/view/overview.png'));
  assert.ok(!mapped.procedureHtml.includes('data:image/png;base64,'));
});

test('a figure inside a Word results table stays with its original fraction and column', () => {
  const { resultsHtml, media } = compileDocxBuffer(syntheticDocx({ pictureInTable: true }));
  assert.equal(media.length, 1);
  const rows = Array.from(resultsHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g), match => match[1]);
  const a2 = rows.find(row => row.includes('>Fraction A2<'));
  const a3 = rows.find(row => row.includes('>Fraction A3<'));
  assert.ok(a2 && a3);
  const cells = Array.from(a2.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g), match => match[1]);
  assert.equal(cells.length, 2);
  assert.ok(!cells[0].includes('<img'));
  assert.ok(cells[1].includes('<img'));
  assert.ok(!a3.includes('<img'));
});

test('a DOCX image in a header stays with its bold Figure label in the second firstRow cell', () => {
  const { resultsHtml } = compileDocxBuffer(syntheticDocx({ pictureInHeader: true }), {
    imageUrlMap: { 'media/image1.png': '/synthetic/figures/header-square.png' },
  });
  const [table] = [...resultsHtml.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi)]
    .map(match => match[0]).filter(html => html.includes('>Fraction A2<'));
  assert.ok(table);
  const [header, ...rows] = editorRows(table);
  const cells = [...header.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(match => match[1]);
  assert.equal(cells.length, 2);
  assert.equal((table.match(/<img\b/gi) ?? []).length, 1);
  assert.match(cells[0], />Panel</);
  assert.match(cells[1], /<img\b[^>]*src="\/synthetic\/figures\/header-square\.png"/);
  assert.ok(rows.every(row => !row.includes('<img')));
  const label = cells[1].match(/<span\b[^>]*>Figure<\/span>/i)?.[0];
  assert.ok(label, 'header label keeps its own font span after inserting the image');
  const [font] = styles(label, 'span');
  assert.equal(font['font-weight'], 'bold');
  assert.equal(font['font-family'].replace(/["']/g, ''), 'Times New Roman, SimSun, serif');
});

test('unstyled DOCX preserves paragraphs, identifies recipe components and pairs each column stage with its evidence', () => {
  const { metadata, procedureHtml, resultsHtml, materialsRows, auditNotes, media } = compileDocxBuffer(nonstandardDocx(), {
    fileName: 'Different-filename.docx',
    imageUrlMap: { 'media/image1.png': '/fictional/flow.png', 'media/stage.png': '/fictional/result.png' },
  });
  assert.equal(metadata.title, 'Fictional index-card comparison');
  assert.equal(metadata.keywords, 'synthetic; typography');
  assert.match(procedureHtml, /<span\b[^>]*>Layout check &amp; proof\.<\/span>/);
  for (const [,content] of (procedureHtml + resultsHtml).matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/g)) {
    assert.ok(/<img\b/.test(content) || content.replace(/<[^>]*>/g,'').trim(), 'whitespace-only paragraph');
  }
  assert.equal(media.length, 2);
  assert.ok(procedureHtml.includes('src="/fictional/flow.png"') && !resultsHtml.includes('/fictional/flow.png'));
  assert.ok(resultsHtml.includes('src="/fictional/result.png"') && !procedureHtml.includes('/fictional/result.png'));
  const operations = ['Use the Micro-fluidizer and the Ultrasonic breaker',
    'Load the synthetic card onto the HiTrap Q HP 5ml column.',
    'Purification by affinity chromatography using HiTrap Q HP 5ml'];
  for (const operation of operations) assert.ok(procedureHtml.includes(operation) && !resultsHtml.includes(operation));
  const stageNames = ['His TrapTM HP 5ml', 'HiTrap Q HP 5ml', 'HiLoad™26/60 Superdex™ 200pg'];
  const headings = [...resultsHtml.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>/g)]
    .map(match => ({ text:match[1].replace(/<[^>]+>/g,''), index:match.index }));
  const stages = headings.filter(({text}) => stageNames.includes(text));
  assert.deepEqual(stages.map(({text}) => text), stageNames);
  for (const [,heading] of procedureHtml.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>/g)) {
    assert.ok(!operations.some(operation => heading.includes(operation)));
  }
  const batches = ['Collect mock cards A7–A8.', 'Collect mock cards Q3–Q4.', 'Collect mock cards S9–S10.'];
  for (const [index,stage] of stages.entries()) {
    const boundary = headings.find(heading => heading.index > stage.index)?.index ?? resultsHtml.length;
    const section = resultsHtml.slice(stage.index,boundary);
    assert.ok(section.includes(batches[index]) && !procedureHtml.includes(batches[index]));
    assert.equal(section.includes('/fictional/result.png'), index === 0);
  }
  const names = materialsRows.map(row => { assert.equal(row.length,6); return row[0]; });
  for (const component of ['Paper tracer','Mock pigment','Layout marker']) {
    assert.equal(names.filter(name => name === component).length,1,component);
  }
  for (const heading of ['Mock ledger buffer','Mock layout buffer','Stock concentration','Final concentration']) {
    assert.ok(procedureHtml.includes(heading));
    assert.ok(!names.includes(heading));
  }
  assert.ok(!names.some(name => /^(?:Components|8 proof units|2 tiles|HiTrap|HisTrap|HiLoad|Superdex)$/i.test(name)));
  const canonical = value => value.normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/tm|\s/g,'');
  for (const expected of ['ÄKTA pure 25','Micro-fluidizer','Ultrasonic breaker',...stageNames,'Mock Heparin 5ml']) {
    assert.equal(names.filter(name => canonical(name) === canonical(expected)).length,1,expected);
  }
  assert.ok(auditNotes.some(note => canonical(note).includes('hitrapqhp5ml') && canonical(note).includes('mockheparin5ml')));
  assert.ok(!auditNotes.some(note => /histraphp5ml|hiload26\/60superdex200pg/.test(canonical(note))),
    'typographical aliases should not trigger column mismatch notes');
});

async function mcpExchange(messages, dependencies = {}) {
  const input = Readable.from(messages.map(message => JSON.stringify(message) + '\n'));
  let wire = '';
  const output = new Writable({ write(chunk, encoding, callback) { wire += chunk.toString(); callback(); } });
  await runServer({ input, output, ...dependencies });
  return wire.trim().split('\n').map(line => JSON.parse(line));
}
const handshake = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
  protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fixture', version: '1' },
} };
const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' };

function mockWorkerArgs(mock, options) {
  if (mock.fetchImpl === globalThis.fetch) return [];
  // Workers use the same request handler when the OS denies loopback listen.
  const fixture = new URL('./fixtures/ineln-mock.mjs', import.meta.url).href;
  const preload = 'import { makeMock } from ' + JSON.stringify(fixture)
    + '; const { handle } = makeMock(' + JSON.stringify(options ?? {}) + '); globalThis.fetch = (url,init) => handle(new Request(url,init));';
  return ['--import', 'data:text/javascript,' + encodeURIComponent(preload)];
}

test('MCP executable initializes, lists tools, renders and publishes through its standard streams', { timeout: 10000 }, async t => {
  const mock = await startMock(t);
  const messages = [
    handshake, initialized, { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'eln_render_table', arguments: {
      input: { columns: ['Mock'], rows: [['<1 μL']] },
    } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'eln_publish_docx_headless', arguments: {
      exp_id: expId, bundle_path: syntheticBundle,
    } } },
  ];
  // A Node worker runs the same .mjs entry point with independent stdio.
  // The Windows sandbox forbids child-process pipes, including spawnSync.
  const server = new Worker(new URL('../src/ineln-mcp-server.mjs', import.meta.url), {
    stdin: true, stdout: true, stderr: true, execArgv: mockWorkerArgs(mock),
    env: { INELN_BASE_URL: mock.baseUrl, INELN_COOKIE_FILE: dummyFile },
  });
  t.after(() => server.terminate());
  const exited = once(server, 'exit');
  const chunks = [];
  server.stdout.on('data', chunk => chunks.push(chunk));
  server.stdin.end(messages.map(message => JSON.stringify(message)).join('\n') + '\n');
  const [code] = await exited;
  assert.equal(code, 0);
  const responses = Buffer.concat(chunks).toString('utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(responses.map(reply => reply.id), [1, 2, 3, 4]);
  assert.ok(responses[0].result.capabilities.tools);
  assert.deepEqual(responses[1].result.tools.map(tool => tool.name).sort(), [
    'eln_compile_docx', 'eln_list_targets', 'eln_publish_docx_headless', 'eln_render_table', 'eln_save_draft',
  ]);
  assert.match(responses[2].result.content[0].text, /&lt;1 μL/);
  assert.match(responses[2].result.content[0].text, /border-top: 1.5pt solid #000000/);
  const published = JSON.parse(responses[3].result.content[0].text);
  assert.equal(published.verified, true);
  assert.equal(published.modulesAdded, 5);
  assert.equal(published.readback.images, 2);
  assert.equal(published.readback.tables, 1);
});

test('MCP binds the viewed record, keeps attachments and existing links, rejects mismatched identity and revision', async () => {
  const current = {
    base_data: { exp_id: '002', revision: 7, keep: 'synthetic base' },
    module_data: [
      { id: 'p', type: 'editor_data', name: 'Experimental Procedure', data: { html: '', links: ['mock reference'] } },
      { id: 'a', type: 'upload_file_data', data: [{ file_name: 'mock.txt' }] },
    ],
  };
  let writes = [];
  const client = {
    viewExperiment: async id => { assert.equal(id, '002'); return { status: 1, data: structuredClone(current) }; },
    saveExperimentDraft: async draft => { writes.push(draft); return { status: 1 }; },
  };
  function call(args) {
    return mcpExchange([handshake, initialized, { jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'eln_save_draft', arguments: { exp_id: '002', ...args } } }], { client });
  }
  const patch = { base_data: { exp_id: '002' }, module_data: [
    { id: 'p', type: 'editor_data', data: { html: '<p>Synthetic</p>', links: [] } },
  ] };
  const [, ok] = await call({ payload: patch });
  assert.deepEqual(JSON.parse(ok.result.content[0].text), { saved: true, verified: false });
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].base_data, current.base_data);
  assert.deepEqual(writes[0].module_data[1], current.module_data[1]);
  assert.deepEqual(writes[0].module_data[0].data, { html: '<p>Synthetic</p>', links: ['mock reference'] });
  writes = [];
  for (const base_data of [{ exp_id: '003' }, { exp_id: '002', revision: 6 }]) {
    const [, rejected] = await call({ payload: { ...patch, base_data } });
    assert.equal(rejected.result.isError, true);
  }
  assert.deepEqual(writes, []);
});

test('offline file bundle can populate a verified empty-record template through MCP', async () => {
  const bundlePath = fileURLToPath(new URL('../examples/synthetic-output/bundle.json', import.meta.url));
  const bundle = JSON.parse(await readFile(bundlePath, 'utf8'));
  assert.equal(bundle.media.length, 1);
  const [{ mediaPath }] = bundle.media;
  assert.ok(!('base64' in bundle.media[0]));
  assert.ok(!JSON.stringify(bundle).includes('data:image/'));
  assert.ok(bundle.procedureHtml.includes(mediaPath));
  assert.ok(bundle.resultsHtml.includes(mediaPath));
  const template = { base_data: { id: '002', title: '' }, module_data: [
    { id: 'm', name: 'Materials & Instruments', type: 'define_data', data: { rows: [] } },
    { id: 'p', name: 'Experimental Procedure', type: 'editor_data', data: { html: '', links: [] } },
    { id: 'r', name: 'Results & Discussion', type: 'editor_data', data: { html: '', links: [] } },
    { id: 'a', name: '摘要', type: 'editor_data', data: { html: '', links: [] } },
  ] };
  const writes = [];
  const client = {
    viewExperiment: async () => ({ status: 1, data: { base_data: { id: '002', title: '' }, module_data: [] } }),
    saveExperimentDraft: async draft => { writes.push(draft); return { status: 1 }; },
  };
  const args = { exp_id: '002', bundle_path: bundlePath, template };
  const call = arguments_ => ({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'eln_save_draft', arguments: arguments_ } });
  const [, missing, ok] = await mcpExchange([handshake, initialized, call(args), call({ ...args,
    image_url_map: { [mediaPath]: '/synthetic/view/overview.png' },
  })], { client });
  assert.equal(missing.result.isError, true);
  assert.ok(!ok.result.isError, ok.result.content[0].text);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].base_data.title, 'Synthetic layout study');
  assert.deepEqual(writes[0].module_data[0].data.rows, bundle.materialsRows);
  assert.match(writes[0].module_data[1].data.html, /src="\/synthetic\/view\/overview\.png"/);
  assert.doesNotMatch(writes[0].module_data[2].data.html, /Record Cross-Check Notes/);
  assert.match(writes[0].module_data[3].data.html,/Purpose:/);
});

const syntheticBundle = fileURLToPath(new URL('../examples/synthetic-output/bundle.json', import.meta.url));
const gridBundle = fileURLToPath(new URL('./fixtures/synthetic-grid.json', import.meta.url));
const dummyFile = fileURLToPath(new URL('./fixtures/synthetic-input.txt', import.meta.url));
const routes = {
  view: 'experiment/view-exp', add: 'experiment/add-module', upload: 'upload/ue-editor-img-upload',
  save: 'experiment/save-experiment', reload: 'experiment/reload-module', repair: 'experiment/save-module',
};
const materialColumns = [
  ...fieldNames.map((_, i) => ({ name: 'define_field' + (i + 1), show: true, width: '15.5%' })),
  { name: 'define_upload', show: false, width: '0%' },
  { name: 'define_add', show: true, width: '7%' },
];

function publish(mock, options = {}) {
  return publishDocxHeadless({
    expId, baseUrl: mock.baseUrl, fetchImpl: mock.fetchImpl, verify: true, bundlePath: syntheticBundle,
    cookieHeader: 'Cookie: ' + dummyValue + '\r\n', ...options,
  });
}

function assertRequests({ baseUrl, state }) {
  for (const { method, route, headers, url, fields } of state.calls) {
    assert.equal(url.origin, baseUrl);
    assert.ok(headers.get('cookie') === dummyValue, 'Expected the normalized local header');
    assert.equal(headers.get('origin'), baseUrl);
    assert.equal(headers.get('referer'), baseUrl + '/');
    assert.equal(headers.get('x-requested-with'), 'XMLHttpRequest');
    assert.equal(headers.get('accept-language'), 'zh-CN,zh;q=0.9,en;q=0.8');
    assert.equal(headers.get('user-agent'), 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36');
    assert.ok(Object.values(routes).includes(route));
    if (route === routes.reload) {
      assert.equal(method, 'GET');
      assert.equal(url.searchParams.get('for_edit'), '0');
      assert.ok(state.modules.some(mod => String(mod.relay) === url.searchParams.get('relay_id')));
    } else {
      assert.equal(method, 'POST');
      if (route === routes.upload) {
        assert.match(headers.get('content-type'), /^multipart\/form-data;\s*boundary=/i);
        assert.equal(url.searchParams.get('action'), 'uploadimage');
        assert.deepEqual([...fields.keys()], ['upfile']);
      } else {
        assert.match(headers.get('content-type'), /^application\/x-www-form-urlencoded/i);
        if (route === routes.view) assert.deepEqual(Object.fromEntries(fields), { id: expId, isPerson: '1' });
        if (route === routes.save) assert.deepEqual([...fields.keys()], ['tempData']);
      }
    }
  }
}

test('empty editable record gets five native modules in sequence, authoritative relay IDs and one real multipart image', async t => {
  const mock = await startMock(t);
  const answer = await publish(mock);
  assert.equal(answer.saved, true);
  assert.equal(answer.verified, true);
  assert.equal(answer.modulesAdded, 5);
  assert.equal(answer.imagesUploaded, 1);
  assert.equal(answer.readback.attachments, 0);
  assert.ok(!JSON.stringify(answer).includes(dummyValue.split('=')[1]));
  assertRequests(mock);
  const { draft, calls } = mock.state;
  const order = calls.map(call => call.route).filter(route => route !== routes.reload);
  assert.deepEqual(order, [routes.view, routes.add, routes.add, routes.add, routes.add, routes.add,
    routes.view, routes.upload, routes.save, routes.view]);
  const additions = calls.filter(call => call.route === routes.add);
  const native=[{id:12,relay:1200,type:'abstract_data'},...components];
  const names = ['摘要', '材料与仪器', '实验操作', '结果与讨论', '上传文件'];
  for (const [index, { fields }] of additions.entries()) {
    const mod = native[index];
    assert.deepEqual(Object.fromEntries(fields), {
      type: '1', id: expId, componentId: String(mod.id), name: names[index], class: String(index + 1),
      ...(mod.id === 13 ? { componentType: '2' } : {}),
    });
  }
  assert.deepEqual(draft.base_data, {
    experiment_id: expId, book_id: '413', exp_page: '29', template_id: '18',
    title: 'Synthetic layout study', keywords: 'mock; layout',
    weather_json: JSON.stringify({ create_weather: 'Cloudy',
      create_temperature: '19', create_humidity: '47' }), define_item: '[]', last_tab_open_time: '1712345671',
  });
  assert.equal(draft.module_data.length, 5);
  for (const [index, entry] of draft.module_data.entries()) {
    const mod = native[index];
    assert.deepEqual(Object.keys(entry).sort(), ['data', 'info']);
    const { info } = entry;
    assert.equal(info.name, names[index]);
    assert.equal(info.component_id, mod.id);
    assert.equal(info.component_type, mod.id === 13 ? 2 : '');
    assert.equal(info.class, index + 1);
    assert.equal(info.exp_module_relay_id, mod.relay);
    assert.equal(info.real_id, String(mod.relay));
    if (mod.type === 'editor_data') {
      assert.equal(info.height, '250');
      assert.deepEqual(JSON.parse(info.config), { is_home_page_dir: false });
    }
  }
  const file = calls.find(call => call.route === routes.upload).fields.get('upfile');
  assert.equal(file.type, 'image/png');
  const bundle = JSON.parse(await readFile(syntheticBundle, 'utf8'));
  const bytes = await readFile(new URL('../examples/synthetic-output/' + bundle.media[0].mediaPath, import.meta.url));
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
  const [abstract,,procedure, results, attachment] = draft.module_data;
  assert.match(abstract.data.html,/Purpose:/);
  const displayedSrc = new URL(imagePath, mock.baseUrl).href;
  assertEditorTables(procedure.data.html);
  assert.doesNotMatch(procedure.data.html,/Mock stand|Experimental Procedure|Materials and Instruments/);
  assert.doesNotMatch(results.data.html,/<table\b|Purification Step Overview/);
  for (const { data } of [procedure, results]) {
    const [src] = [...data.html.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/gi)].map(match => match[1]);
    assert.ok(src);
    assert.equal(new URL(src, mock.baseUrl).href, displayedSrc);
    assert.deepEqual(data.links, []);
    assert.doesNotMatch(data.html, /data:image\/|src="media\//i);
  }
  assert.match(procedure.data.html, /border-bottom: 0\.75pt solid #000000/);
  assert.match(procedure.data.html, /font-family: ['"]Times New Roman['"]/);
  assert.match(procedure.data.html, /colspan="3"/);
  assert.deepEqual(attachment.data, { file_data: [] });
});

test('existing modules retain their relay IDs and attachment and send all six asymmetrical cells in each row', async t => {
  const mock = await startMock(t, { existing: true, bareDefine: true });
  const answer = await publish(mock, { bundlePath: gridBundle, cookieHeader: undefined, cookieFilePath: dummyFile });
  assert.equal(answer.verified, true);
  assert.equal(answer.modulesAdded, 0);
  assert.equal(answer.readback.attachments, 1);
  assert.equal(answer.readback.materialRows, 3);
  assertRequests(mock);
  const { draft, calls } = mock.state;
  assert.ok(!calls.some(call => [routes.add, routes.upload].includes(call.route)));
  const [materials] = draft.module_data;
  assert.deepEqual(draft.module_data.map(mod => mod.info.exp_module_relay_id), components.map(mod => mod.relay));
  assert.equal(materials.info.component_id, 13);
  assert.deepEqual(JSON.parse(materials.info.config).column_config, materialColumns);
  assert.deepEqual(materials.data.field_key, {
    upload_file: '文件', field1: '名称', field2: '批号', field3: '规格',
    field4: '货号 / 型号', field5: '生产厂家', field6: '备注',
  });
  const grid = JSON.parse(await readFile(gridBundle, 'utf8'));
  const expected = grid.materialsRows.map(row => ({
    data1: row[0], data2: row[1], data3: row[2], data4: row[3], data5: row[4], data6: row[5],
    upload_file_data: [], wms_product_id: '0', wms_batch_id: '0', wms_sync_status: '0',
    wms_inventory_id: '0', instrument_running_id: '', instrument_data_info: '{}',
  }));
  assert.deepEqual(materials.data.field_value, expected);
  assert.deepEqual(Object.keys(materials.data).sort(), ['field_key', 'field_value']);
  assert.deepEqual(draft.module_data[3].data, { file_data: [] });
});

test('headless readback accepts 上传文件 as the seventh header and resolves 实验操作 by name', async t => {
  const mock = await startMock(t, { existing: true, trailingUploadHeader: true });
  const [materials, procedure, results, attachments] = components;
  // Both editors lack component IDs, and the unlabelled results editor comes first.
  mock.state.modules = [
    materials, { ...results, title: 'Mock notes', componentValue: '' },
    { ...procedure, title: '实验操作', componentValue: '' }, attachments,
  ];
  const bundle = JSON.parse(await readFile(gridBundle, 'utf8'));
  const answer = await publish(mock, { bundlePath: gridBundle, verify: true });
  assert.equal(answer.verified, true);
  assert.equal(answer.modulesAdded, 0);
  assert.equal(answer.readback.materialRows, bundle.materialsRows.length);
  assert.equal(answer.readback.attachments, 1);
  const [, savedResults, savedProcedure] = mock.state.draft.module_data;
  assert.equal(savedProcedure.info.exp_module_relay_id, procedure.relay);
  assert.equal(savedProcedure.info.name, '实验操作');
  assert.equal(savedProcedure.data.html, bundle.procedureHtml);
  assert.equal(savedResults.info.exp_module_relay_id, results.relay);
  assert.equal(savedResults.data.html, bundle.resultsHtml);
  assert.deepEqual(mock.state.calls.map(call => call.route),
    [routes.view, routes.save, routes.view, routes.reload, routes.reload]);
});

const existingImageUrls = ['/synthetic/reused/steps.png?size=large&view=full', 'https://figures.example.invalid/results.png'];
function damagedDraft(columns, urls = existingImageUrls) {
  return { base_data: { experiment_id: expId }, module_data: [
    {
      info: { component_id: 13, exp_module_relay_id: components[0].relay, config: JSON.stringify({ column_config: columns }) },
      data: { field_key: {}, field_value: [] },
    },
    ...components.slice(1, 3).map((component, i) => ({
      info: { component_id: component.id, exp_module_relay_id: component.relay },
      data: { html: urls[i] ? '<img src="' + urls[i].replaceAll('&', '&amp;') + '">' : '', links: [] },
    })),
  ] };
}

test('missing materials controls break both reads with 错误 (#8), then the repair CLI restores the draft and reuses images', async t => {
  const options = { existing: true, trailingUploadHeader: true, initialDraft: damagedDraft(materialColumns.slice(0, 6)) };
  const mock = await startMock(t, options);
  const materialRelay = String(components[0].relay);
  const readBroken = async () => {
    const view = await mock.fetchImpl(mock.baseUrl + '/?r=' + routes.view, {
      method: 'POST', body: new URLSearchParams({ id: expId }),
    });
    const reload = await mock.fetchImpl(mock.baseUrl + '/?r=' + routes.reload + '&relay_id=' + materialRelay + '&for_edit=0');
    for (const response of [view, reload]) {
      assert.equal(response.status, 500);
      assert.equal(await response.text(), '错误 (#8)');
    }
  };
  await readBroken();
  mock.state.draft = damagedDraft(materialColumns.filter(column => column.name !== 'define_add'));
  await readBroken();
  mock.state.draft = damagedDraft(materialColumns.filter(column => column.name !== 'define_upload'));
  await readBroken();
  mock.state.calls.length = 0;
  const cli = new Worker(new URL('../src/ineln-headless-publisher.mjs', import.meta.url), {
    execArgv: mockWorkerArgs(mock, options), env: {}, stdout: true, stderr: true, argv: [
      '--bundle', syntheticBundle, '--exp-id', expId, '--base-url', mock.baseUrl, '--cookie-file', dummyFile,
      '--repair-materials-relay', materialRelay, '--reuse-existing-images', '--verify',
    ],
  });
  t.after(() => cli.terminate());
  const exited = once(cli, 'exit');
  let stdout = '', stderr = '';
  cli.stdout.on('data', chunk => { stdout += chunk; });
  cli.stderr.on('data', chunk => { stderr += chunk; });
  assert.deepEqual(await exited, [0]);
  assert.equal(stderr, '');
  const result = JSON.parse(stdout);
  assert.deepEqual([result.saved, result.verified, result.modulesAdded, result.imagesUploaded,
    result.readback.materialRows, result.readback.tables, result.readback.images], [true, true, 1, 1, 4, 1, 2]);
  if (mock.fetchImpl !== globalThis.fetch) {
    // An in-memory worker owns its own mock. Exercise the same request sequence on this test's mock.
    await publish(mock, { repairMaterialsRelayId: materialRelay, reuseExistingImages: true });
  }
  const apiRoutes = mock.state.calls.map(call => call.route).filter(Boolean);
  assert.deepEqual(apiRoutes, [routes.repair, routes.view, routes.add, routes.view, routes.upload, routes.save, routes.view, routes.reload, routes.reload, routes.reload]);
  const form = mock.state.calls[0].fields;
  const prefix = 'module_data[info]';
  assert.equal(form.get('exp_id'), expId);
  assert.equal(form.get(prefix + '[encode_type]'), 'gzip');
  const [,materials, procedure, results] = mock.state.draft.module_data;
  assert.deepEqual(Object.fromEntries(form), {
    exp_id: expId,
    [prefix + '[component_id]']: '13', [prefix + '[component_type]']: '2',
    [prefix + '[name]']: '材料与仪器', [prefix + '[class]']: '1',
    [prefix + '[real_id]']: materialRelay, [prefix + '[exp_module_relay_id]']: materialRelay,
    [prefix + '[config]']: materials.info.config, [prefix + '[encode_type]']: 'gzip',
    'module_data[data]': encodeTempData(materials.data),
  });
  assert.deepEqual(JSON.parse(form.get(prefix + '[config]')).column_config, materialColumns);
  assert.deepEqual(decodeTempData(form.get('module_data[data]')), materials.data);
  for (const editor of [procedure, results]) assert.ok(editor.data.html.includes(imagePath));
});

test('reuse falls back to one upload when either editor has unmatched or unsupported image references', async t => {
  for (const urls of [[existingImageUrls[0], ''], [existingImageUrls[0], 'http://figures.example.invalid/mock.png']]) {
    const mock = await startMock(t, { existing: true, initialDraft: damagedDraft(materialColumns, urls) });
    const result = await publish(mock, { reuseExistingImages: true });
    assert.equal(result.verified, true);
    assert.equal(result.imagesUploaded, 1);
    assert.equal(mock.state.calls.filter(call => call.route === routes.upload).length, 1);
    assert.ok(mock.state.draft.module_data.slice(2, 4).every(module => module.data.html.includes(imagePath)));
  }
});

test('single-module save requires business acknowledgement and suppresses reflected values', async t => {
  const moduleData = { info: { component_id: 13 }, data: { field_value: [] } };
  const mock = await startMock(t, { existing: true, reflectRoute: routes.repair });
  const client = createInElnClient({ baseUrl: mock.baseUrl, fetchImpl: mock.fetchImpl, cookieHeader: dummyValue });
  await assert.rejects(client.saveSingleModule({ expId, moduleData }), /returned safely/);
  const unconfirmed = createInElnClient({ baseUrl: mock.baseUrl, cookieHeader: dummyValue,
    fetchImpl: async () => Response.json({ data: {} }) });
  await assert.rejects(unconfirmed.saveSingleModule({ expId, moduleData }), /not acknowledged/);
});

test('MCP draft bundle and view parsing accept modules with only info and data', async () => {
  const draft = { base_data: { experiment_id: expId, title: '' }, module_data: components.map(component => ({
    info: { component_id: String(component.id), exp_module_relay_id: component.relay, name: component.title },
    data: component.id === 13 ? { field_key: {}, field_value: [] }
      : component.id === 7 ? { file_data: [{ fileId: '32', fileName: 'Mock.dat' }] }
      : { html: '', links: [] },
  })) };
  const writes = [];
  const client = {
    viewExperiment: async () => draft,
    saveExperimentDraft: async payload => { writes.push(payload); return { status: 1 }; },
  };
  const [, reply] = await mcpExchange([handshake, initialized, { jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'eln_save_draft', arguments: { exp_id: expId, bundle_path: gridBundle } } }], { client });
  assert.ok(!reply.result.isError, reply.result.content[0].text);
  assert.equal(writes.length, 1);
  const saved = writes[0];
  assert.ok(saved.module_data.every(module => !Object.hasOwn(module, 'type')));
  const [materials, procedure, results, attachments] = parseExperimentViewResponse(saved).modules;
  assert.deepEqual([materials, procedure, results, attachments].map(module => module.dataType), components.map(module => module.type));
  assert.deepEqual(JSON.parse(saved.module_data[0].info.config).column_config, materialColumns);
  const bundle = JSON.parse(await readFile(gridBundle, 'utf8'));
  assert.deepEqual(materials.defineRows, bundle.materialsRows);
  assert.equal(procedure.editorHtml, bundle.procedureHtml);
  assert.equal(results.editorHtml, bundle.resultsHtml);
  assert.deepEqual(attachments.uploadedFiles, [{ fileId: '32', fileName: 'Mock.dat' }]);
});

test('retry after an interrupted add reuses the mounted module and adds only the three missing slots', async t => {
  const mock = await startMock(t, { failRoute: routes.add, failOnCall: 2 });
  await assert.rejects(publish(mock, { bundlePath: gridBundle }));
  assert.deepEqual(mock.state.modules.map(mod => mod.id), [13]);
  assert.ok(!mock.state.calls.some(call => call.route === routes.save));
  const beforeRetry = mock.state.calls.length;
  const answer = await publish(mock, { bundlePath: gridBundle });
  assert.equal(answer.modulesAdded, 3);
  assert.equal(answer.verified, true);
  const resumed = mock.state.calls.slice(beforeRetry);
  assert.equal(resumed[0].route, routes.view);
  assert.deepEqual(resumed.filter(call => call.route === routes.add).map(call => [
    call.fields.get('componentId'), call.fields.get('class'),
  ]), [['2', '2'], ['3', '3'], ['7', '4']]);
  assert.deepEqual(mock.state.draft.module_data.map(mod => mod.info.exp_module_relay_id),
    components.map(mod => mod.relay));
});

test('explicit image mapping supplies the displayed URL without uploading', async t => {
  const mock = await startMock(t, { existing: true });
  const { media: [media] } = JSON.parse(await readFile(syntheticBundle, 'utf8'));
  const answer = await publish(mock, { imageUrlMap: { [media.mediaPath]: '/synthetic/figures/preexisting.png' } });
  assert.equal(answer.verified, true);
  assert.ok(!mock.state.calls.some(call => call.route === routes.upload));
  for (const { data } of mock.state.draft.module_data.filter(mod => mod.type === 'editor_data')) {
    assert.match(data.html, /\/synthetic\/figures\/preexisting\.png/);
  }
});

test('publisher CLI accepts a bundle and local header file and emits only its verified summary', { timeout: 10000 }, async t => {
  const mock = await startMock(t);
  const entry = new URL('../src/ineln-headless-publisher.mjs', import.meta.url);
  const cli = new Worker(entry, { execArgv: mockWorkerArgs(mock), env: {}, stdout: true, stderr: true, argv: [
    '--exp-id', expId, '--base-url', mock.baseUrl, '--bundle', syntheticBundle,
    '--cookie-file', dummyFile, '--title', 'CLI proof & draft', '--keywords', 'print & type', '--verify',
  ] });
  t.after(() => cli.terminate());
  const exited = once(cli, 'exit');
  let stdout = '', stderr = '';
  cli.stdout.on('data', chunk => { stdout += chunk; });
  cli.stderr.on('data', chunk => { stderr += chunk; });
  assert.deepEqual(await exited, [0]);
  assert.equal(stderr, '');
  assert.ok(!stdout.includes(dummyValue.split('=')[1]));
  const answer = JSON.parse(stdout);
  assert.equal(answer.saved, true);
  assert.equal(answer.verified, true);
  assert.ok(!Object.hasOwn(answer.readback, 'title'));
  assert.ok(!Object.hasOwn(answer.readback, 'keywords'));
  assert.equal(answer.modulesAdded, 5);
  assert.equal(answer.imagesUploaded, 1);
  assert.equal(answer.readback.materialRows, 4);
  assert.equal(answer.readback.tables, 1);
  assert.equal(answer.readback.images, 2);
});

test('readback rejects a change confined to one firstRow td top border', async t => {
  const mock = await startMock(t, { existing: true, tamper: 'header border' });
  await assert.rejects(publish(mock), /Readback editor/i);
  const order = mock.state.calls.map(call => call.route);
  assert.equal(order.filter(route => route === routes.save).length, 1);
  assert.ok(order.lastIndexOf(routes.reload) > order.lastIndexOf(routes.view));
  const procedure = mock.state.draft.module_data.find(mod => mod.info.component_id === 2);
  const source = procedure.data.html;
  const table = source.match(/<table\b[^>]*>[\s\S]*?<\/table>/i)[0];
  const [header] = editorRows(table);
  const start = source.indexOf('<td', source.indexOf(header));
  const declaration = 'border-top: ' + blackRule;
  const border = source.indexOf(declaration, start);
  assert.ok(border >= start && border < source.indexOf('>', start));
  const expected = source.slice(0, border) + 'border-top: none' + source.slice(border + declaration.length);
  const client = createInElnClient({ baseUrl: mock.baseUrl, fetchImpl: mock.fetchImpl, cookieHeader: dummyValue });
  const { html } = await client.reloadModule(procedure.info.exp_module_relay_id);
  const actual = html.match(/<script\b[^>]*class="tinymce_textarea"[^>]*>([\s\S]*?)<\/script>/i)[1];
  assert.equal(actual, expected);
});

for (const tamper of ['row order', 'material header', 'image', 'font', 'colspan', 'attachment']) {
  test('readback rejects a draft with altered ' + tamper, async t => {
    const mock = await startMock(t, { existing: true, tamper });
    await assert.rejects(publish(mock, { bundlePath: tamper === 'row order' ? gridBundle : syntheticBundle }));
    assert.equal(mock.state.calls.filter(call => call.route === routes.save).length, 1);
    const order = mock.state.calls.map(call => call.route);
    assert.ok(order.lastIndexOf(routes.view) > order.indexOf(routes.save));
    if (!['row order', 'material header', 'attachment'].includes(tamper)) assert.ok(order.lastIndexOf(routes.reload) > order.lastIndexOf(routes.view));
  });
}

test('HTTP failure suppresses reflected credential text and prevents further writes', async t => {
  const mock = await startMock(t, { existing: true, failRoute: routes.save });
  await assert.rejects(publish(mock, { bundlePath: gridBundle }), error => {
    assert.ok(!String(error.stack).includes(dummyValue.split('=')[1]));
    return true;
  });
  assert.equal(mock.state.calls.at(-1).route, routes.view);
  assert.equal(mock.state.calls.filter(call => call.route === routes.save).length, 1);
});

test('successful HTTP acknowledgement cannot expose reflected header text', async t => {
  const mock = await startMock(t, { existing: true, reflectRoute: routes.save });
  const client = createInElnClient({ baseUrl: mock.baseUrl, fetchImpl: mock.fetchImpl, cookieHeader: dummyValue });
  let result;
  try {
    result = await client.saveExperimentDraft({ base_data: { experiment_id: expId }, module_data: [] });
  } catch (error) {
    result = { message: error.message, stack: error.stack };
  }
  assert.ok(!JSON.stringify(result).includes(dummyValue.split('=')[1]));
  assert.equal(mock.state.calls.length, 1);
  assert.equal(mock.state.calls[0].route, routes.save);
  assert.throws(() => client.assertSafeResult({ headers: { 'set-cookie': 'rotated=fictitious' } }), /safely/);
});

test('view normalizes simplified and compressed wire shapes and requires positive edit evidence', () => {
  const wire = { base_data: { experiment_id: expId, title: 'Synthetic & layout' }, module_data: [{
    type: 'editor_data', info: { real_id: '319', component_id: 2, name: 'Procedure' },
    data: { html: '<p>one &amp; two</p>', links: [] },
  }] };
  assert.equal(parseExperimentViewResponse(wire).editable, false);
  const expected = parseExperimentViewResponse({ status: 1, data: { ...wire, edit: 1 } });
  assert.equal(expected.editable, true);
  assert.equal(expected.modules[0].relayId, '319');
  assert.equal(expected.modules[0].editorHtml, wire.module_data[0].data.html);
  assert.deepEqual(parseExperimentViewResponse({ status: 1, data: { edit: '1', tempData: encodeTempData(wire) } }), expected);
  const newWire = { ...wire, module_data: wire.module_data.map(({ info, data }) => ({ info, data })) };
  assert.deepEqual(parseExperimentViewResponse({ ...newWire, edit: 1 }), expected);
  assert.throws(() => parseExperimentViewResponse({ ...wire, expId: '573' }), /identity/);
});

test('image responses accept a safe uploaded URL and reject explicit failure or a non-resource URL', async () => {
  const upload = async response => createInElnClient({
    baseUrl: 'https://synthetic-eln.invalid', cookieHeader: dummyValue,
    fetchImpl: async () => Response.json(response),
  }).uploadEditorImage({ fileName: 'figure.png', bytes: new Uint8Array([1]) });
  const answer = await upload({ status: 1, data: { url: '/uploads/mock.png' } });
  assert.deepEqual(answer, { url: '/uploads/mock.png', original: '', title: '', state: '' });
  await assert.rejects(upload({ state: 'FAILED', url: '/uploads/mock.png' }));
  await assert.rejects(upload({ state: 'SUCCESS', url: '//synthetic-eln.invalid/mock.png' }));
});

test('multiline pasted headers become a single Cookie header on the wire', async t => {
  const mock = await startMock(t);
  const client = createInElnClient({
    baseUrl: mock.baseUrl, fetchImpl: mock.fetchImpl,
    cookieHeader: '\r\n Cookie: ' + dummyValue + ';\r\n   layout_size=synthetic-nine;\n',
  });
  await client.viewExperiment(expId);
  assert.ok(mock.state.calls[0].headers.get('cookie') === dummyValue + '; layout_size=synthetic-nine', 'Expected normalized multiline headers');
});

for (const options of [{ viewedId: '2948' }, { editable: 0 }]) {
  test('publishing stops after the first view with ' + JSON.stringify(options), async t => {
    const mock = await startMock(t, options);
    await assert.rejects(publish(mock, { bundlePath: gridBundle }));
    assert.deepEqual(mock.state.calls.map(call => call.route), [routes.view]);
  });
}

test('MCP dispatch converts headless tool arguments to the publisher interface', async () => {
  const seen = [];
  const args = { exp_id: expId, bundle_path: gridBundle, base_url: 'https://synthetic-eln.invalid',
    cookie_file: dummyFile, verify: true, title: 'Mock title', keywords: 'mock' };
  const [, reply] = await mcpExchange([handshake, initialized, { jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'eln_publish_docx_headless', arguments: args } }],
  { publishDocxHeadless: async options => { seen.push(options); return { saved: true, verified: true }; } });
  assert.equal(seen.length, 1);
  const [options] = seen;
  for (const [key, value] of Object.entries({
    expId, bundlePath: gridBundle, cookieFilePath: dummyFile, baseUrl: args.base_url,
    verify: true, title: args.title, keywords: args.keywords,
  })) assert.equal(options[key], value, key);
  assert.deepEqual(JSON.parse(reply.result.content[0].text), { saved: true, verified: true });
});

test('organizer-only MCP offers no login, file, network or draft actions and validates each batch',async()=>{
  let calls=0;
  const forbidden=()=>{calls++;throw Error('must not reach a publishing dependency');};
  const call=(id,name,args={})=>({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}});
  const lines=Array.from({length:57},(_,i)=>'第 '+(i+1)+' 张纸已贴好。');
  const replies=await mcpExchange([handshake,{jsonrpc:'2.0',id:2,method:'tools/list'},
    call(3,'record_guide'),call(4,'open_record',{input_path:'fictional.md'}),
    call(5,'eln_publish_docx_headless',{exp_id:12}),call(6,'eln_save_draft',{}),
    call(7,'open_record',{text:'# 卡片登记\n'+lines.join('\n')}),
    call(8,'check_layout',{batchId:1,abstract:[],procedure:[1,1],results:[56]}),
    call(9,'place_record',{batchId:1,abstract:[],procedure:[1],results:[]}),
    call(10,'place_record',{batchId:1,abstract:[],procedure:Array.from({length:55},(_,i)=>i+1),results:[]}),
    call(11,'place_record',{batchId:1,abstract:[],procedure:[1,2],results:[]}),
    call(12,'place_record',{batchId:2,abstract:[],procedure:[1,2],results:[]}),
    call(13,'check_layout',{batchId:2,abstract:[],procedure:[],results:[]}),
  ],{organizeOnly:true,createCredentialStore:forbidden,createAuthSession:forbidden,
    publishDocxHeadless:forbidden,compileDocx:forbidden,listTargets:forbidden});
  const read=id=>JSON.parse(replies[id-1].result.content[0].text);
  assert.equal(replies[0].result.serverInfo.name,'ineln-organize');
  assert.deepEqual(replies[1].result.tools.map(t=>t.name),['record_guide','open_record','place_record','inspect_table','check_layout']);
  assert.match(read(3).skill,/name: eln-organize/);
  assert.match(read(3).agent,/鹰谷/);
  for(const id of [4,5,6])assert.equal(replies[id-1].error.code,-32602);
  assert.equal(read(7).input.blocks.length,55);
  assert.equal(read(7).batchId,1);
  assert.deepEqual(read(8).duplicate,[1]);
  assert.deepEqual(read(8).unknown,[56]);
  assert.equal(read(9).issues.missing.length,54);
  assert.equal(read(10).batchId,2);
  assert.equal(read(10).input.blocks.length,2);
  assert.equal(replies[10].result.isError,true);
  assert.equal(read(12).done,true);
  assert.ok(lines.every(line=>read(12).preview.procedureHtml.includes(line)));
  assert.equal(replies[12].result.isError,true);
  assert.equal(calls,0);
});

test('the dedicated organizer command serves a real stdio preview and rejects publishing regardless of environment',async t=>{
  const worker=new Worker(new URL('../src/ineln-mcp-server.mjs',import.meta.url),{
    stdin:true,stdout:true,stderr:true,argv:['--organize-only'],
    env:{INELN_BASE_URL:'https://disabled.invalid',INELN_COOKIE_FILE:'unused-mock-cookie'},
  });
  t.after(()=>worker.terminate());
  const exited=once(worker,'exit'),chunks=[],errors=[];
  worker.stdout.on('data',s=>chunks.push(s));worker.stderr.on('data',s=>errors.push(s));
  const req=(id,name,args)=>({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}});
  for(const command of [handshake,initialized,req(2,'open_record',{text:'# 纸片\n想比较厚度。\n取了两个纸片。\n两者厚度相同。'}),
    req(3,'place_record',{batchId:1,abstract:[1],procedure:[2],results:[3]}),
    req(4,'eln_save_draft',{exp_id:'1',bundle_path:'unused.json'})])worker.stdin.write(JSON.stringify(command)+'\n');
  worker.stdin.end();
  assert.deepEqual(await exited,[0]);
  assert.equal(errors.length,0);
  const [init,open,place,forbidden]=Buffer.concat(chunks).toString().trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(init.result.serverInfo.name,'ineln-organize');
  assert.equal(JSON.parse(open.result.content[0].text).input.blocks.length,3);
  const preview=JSON.parse(place.result.content[0].text).preview;
  assert.match(preview.abstractHtml,/比较厚度/);
  assert.match(preview.procedureHtml,/两个纸片/);
  assert.match(preview.resultsHtml,/厚度相同/);
  assert.equal(forbidden.error.code,-32602);
});
