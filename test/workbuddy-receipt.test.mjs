import assert from 'node:assert/strict';
import {test} from 'node:test';
import {deliveryResult} from '../src/draft-delivery.mjs';
import {publishDocxHeadless} from '../src/ineln-headless-publisher.mjs';
import {compileTextBuffer} from '../src/pdf-record-compiler.mjs';
import {expId, makeMock} from './fixtures/ineln-mock.mjs';

const bookId = '413';
const create = 'experiment/new-exp', save = 'experiment/save-experiment';
const view = 'experiment/view-exp', reload = 'experiment/reload-module';
const paper = {
  metadata: {title: '纸片归类', keywords: '色卡'},
  procedureHtml: '<p>按颜色整理纸片。</p>', resultsHtml: '<p>蓝色纸片表面平整。</p>',
  media: [], materialsRows: [],
};
const confirmed = () => Response.json({status: 1, data: {exp_id: expId}});
const disconnected = () => { throw new Error('synthetic-private'); };
const normalCreation = () => Response.json({status: 1, data: {id: expId, book_id: bookId}});
const noOp = () => {};

// All requests, including new-page allocation and save, terminate in memory.
function fixture({receipt = disconnected, creation = normalCreation, commit = true, mutateView = noOp, mutateReload = noOp,
  existing = false, initialDraft, filePresent = false, changeSession = false, blank = true} = {}) {
  const mock = makeMock({existing, filePresent, initialDraft});
  const calls = [], journal = [], logs = [];
  let writes = 0, before = 0, after = 0, renewals = 0;
  const authSession = {
    baseUrl: 'http://127.0.0.1:18942/', login: async () => ({authenticated: true}),
    headerFor: () => changeSession && writes ? 'other-session' : 'synthetic-private',
    ingest() {}, assertSafeResult: v => v, async renew() { renewals++; },
  };
  async function fetchImpl(url, init) {
    const route = new URL(url).searchParams.get('r');
    calls.push(route);
    const req = new Request(url, init);
    if (route === create) return creation(req);
    if (route === save) {
      writes++;
      if (commit) await mock.handle(req);
      return receipt();
    }
    const response = await mock.handle(req);
    if (route === view) {
      const round = writes ? ++after : -(++before);
      const {data} = await response.json();
      if (blank) data.contentHtml = data.contentHtml.replace('Synthetic untitled', '');
      // The server advances its open-tab clock on every read.
      data.contentHtml = data.contentHtml.replace('1712345671', String(1712345671 + calls.length));
      mutateView(data, round);
      return Response.json({status: 1, data});
    }
    if (route === reload) {
      const json = await response.json();
      mutateReload(json, writes ? after : -before);
      return Response.json(json);
    }
    return response;
  }
  function publish(options) {
    return publishDocxHeadless({
      authSession, fetchImpl, createNewPage: true, verify: true, recoverOnReadback: true, bookId,
      bundle: structuredClone(paper), onTargetResolved: target => { journal.push(target); },
      onLog: (level, event, message, meta) => logs.push({level, event, message, meta}), ...options,
    });
  }
  function once({created = 1, saved = 1, renewed = 0} = {}) {
    assert.equal(calls.filter(route => route === create).length, created);
    assert.equal(calls.filter(route => route === save).length, saved);
    assert.equal(renewals, renewed);
    if (saved) assert.ok(calls.slice(calls.indexOf(save) + 1).every(route => route === view || route === reload));
    assert.doesNotMatch(JSON.stringify(logs), /synthetic-private|other-session|纸片|色卡/);
  }
  return {calls, journal, mock, publish, once, logs, get readbacks() { return after; }};
}

async function ambiguous(f, options) {
  const report = await f.publish(options);
  assert.equal(deliveryResult(report), 'uncertain');
  assert.equal(report.saved, null);
  assert.equal(report.verified, true);
  assert.equal(report.receiptConfirmed, false);
  assert.equal(report.receiptRecovered, false);
  assert.equal(report.readbackRecovered, undefined);
  f.once({created: options?.createNewPage === false ? 0 : 1});
  return report;
}

async function occupied(f) {
  let released = false;
  const before = structuredClone(f.mock.state.draft);
  await assert.rejects(f.publish({onNoWrite: () => { released = true; }}), /已停止保存/);
  assert.deepEqual(f.journal, [{expId}]);
  assert.equal(released, false, 'The page allocation is a write and must stay bound to this attempt');
  assert.deepEqual(f.mock.state.draft, before);
  assert.ok(!f.calls.some(route => route.startsWith('upload/') || route === 'experiment/save-module'));
  f.once({saved: 0});
}

for (const [name, receipt, status] of [
  ['connection lost after storage', disconnected],
  ['empty 204 response', () => new Response(null, {status: 204}), 204],
  ['temporary HTTP 500', () => new Response(null, {status: 500}), 500],
]) test('one new paper draft can be confirmed by two read-only comparisons after ' + name, async () => {
  const f = fixture({receipt});
  const result = await f.publish();
  assert.equal(deliveryResult(result), 'verified');
  assert.deepEqual(f.journal, [{expId}]);
  assert.equal(result.expId, expId);
  assert.equal(result.receiptHttpStatus, status);
  assert.equal(result.saved, true);
  assert.equal(result.verified, true);
  assert.equal(result.receiptConfirmed, false);
  assert.equal(result.receiptRecovered, true);
  assert.equal(result.readbackRecovered, true);
  const receipts = f.logs.filter(log => log.event === 'publish.receipt');
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].meta.receiptRecovered, true);
  assert.equal(receipts[0].meta.receiptConfirmed, false);
  assert.deepEqual(f.calls.slice(f.calls.indexOf(save) + 1), [view, reload, reload, view, reload, reload]);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-private|纸片归类|色卡/);
  f.once();
});

test('a text-only page generated by the actual compiler qualifies with a complete blank template', async () => {
  const bundle = compileTextBuffer('# 纸片归类\n## 实验操作\n按颜色整理纸片。\n## 结果与讨论\n蓝色纸片表面平整。');
  const f = fixture({existing: true, receipt: () => new Response('', {headers: {'content-length': '0'}})});
  const result = await f.publish({bundle});
  assert.equal(deliveryResult(result), 'verified');
  assert.equal(result.readbackRecovered, true);
  assert.equal(f.readbacks, 2);
  f.once();
});

test('ordinary accepted receipts keep the original single verification, and recovery is opt-in', async () => {
  const good = fixture({receipt: confirmed});
  const result = await good.publish();
  assert.equal(deliveryResult(result), 'verified');
  assert.equal(result.receiptConfirmed, true);
  assert.equal(result.receiptRecovered, false);
  assert.equal(result.readbackRecovered, undefined);
  assert.equal(good.readbacks, 1);
  good.once();
  const spoof = fixture({receipt: () => Response.json({status: 1, recovered: true, readbackRecovered: true})});
  const wire = await spoof.publish();
  assert.equal(wire.receiptConfirmed, true);
  assert.equal(wire.receiptRecovered, false);
  assert.equal(wire.readbackRecovered, undefined);
  spoof.once();
  for (const options of [{recoverOnReadback: undefined}, {recoverOnReadback: false}, {onTargetResolved: undefined}]) {
    const f = fixture();
    await ambiguous(f, options);
    assert.equal(f.readbacks, 1);
  }
  const invalid = fixture();
  await assert.rejects(invalid.publish({recoverOnReadback: 'yes'}));
  invalid.once({created: 0, saved: 0});
});

test('an identical old page is never evidence of newly created work, even if the server already displays every byte', async () => {
  const source = fixture({existing: true, receipt: confirmed});
  await source.publish();
  const old = {existing: true, initialDraft: source.mock.state.draft, commit: false};
  await occupied(fixture(old));
  const unchanged = fixture(old);
  await ambiguous(unchanged, {expId, createNewPage: false});
  assert.equal(unchanged.readbacks, 1);
  const update = fixture({existing: true});
  await ambiguous(update, {expId, createNewPage: false});
  assert.equal(update.readbacks, 1);
});

test('ambiguous allocation or an unjournaled page cannot reach the draft save', async () => {
  for (const creation of [
    disconnected, () => Response.json({status: 1, data: {}}),
    () => Response.json({status: 1, data: {id: expId, exp_id: 'other'}}),
    () => Response.json({status: 1, data: {id: expId, book_id: 'other'}}),
    () => Response.json({status: 1, data: {id: expId, existing: true}}),
    () => Response.json({status: 1, data: {id: expId, created: '0'}}),
    () => Response.json({status: 1, data: {id: '0'}}),
  ]) {
    const f = fixture({creation});
    await assert.rejects(f.publish());
    f.once({saved: 0});
    assert.deepEqual(f.calls, [create]);
  }
  for (const onTargetResolved of [() => false, disconnected]) {
    const f = fixture();
    await assert.rejects(f.publish({onTargetResolved}));
    f.once({saved: 0});
    assert.deepEqual(f.calls, [create]);
  }
});

test('a response lost before the server writes is not retried, including expiry and explicit rejection', async () => {
  for (const [receipt, commit] of [
    [disconnected, false], [() => Response.json({status: '302', message: '请先登录'}), false],
    [() => Response.json({status: 0}), true],
    [() => Response.json({status: 1, data: {exp_id: 'other'}}), true],
  ]) {
    const f = fixture({receipt, commit});
    await assert.rejects(f.publish());
    f.once();
  }
});

test('session expiry never resends an opt-in save, even when the record cannot qualify for recovery', async () => {
  for (const commit of [false, true]) {
    const f = fixture({commit, receipt: () => Response.json({status: '302', message: '请先登录'})});
    const bundle = {...paper, materialsRows: [['白纸', '', '', '', '', '']]};
    await assert.rejects(f.publish({bundle}));
    assert.deepEqual(f.journal, [{expId}]);
    f.once({renewed: 1});
  }
});

test('unknown business messages, changed sessions and nonempty template titles retain an uncertain result', async () => {
  for (const scenario of [
    {receipt: () => Response.json({message: 'unknown'})},
    {receipt: () => Response.json({message: 'unknown'}, {headers: {'content-length': '0'}})},
    {receipt: () => Response.json({status: 0}, {status: 500})},
    {receipt: () => new Response('Draft not saved', {status: 500})},
    {receipt: () => new Response('<html>Login</html>')},
    {receipt: () => new Response(null, {status: 501})},
    {changeSession: true}, {blank: false},
  ]) await ambiguous(fixture(scenario));
});

test('materials, rich content and missing substantive editor text cannot use plain-text recovery', async () => {
  for (const fields of [
    {materialsRows: [['纸卡', '', '', '', '', '']]},
    {resultsHtml: '<p><img src="/synthetic/blue.png">蓝色纸片。</p>'},
    {resultsHtml: '<table><tr><td>纸片</td></tr></table>'},
    {resultsHtml: '<p><a href="/paper">蓝色纸片。</a></p>'},
    {resultsHtml: '<p style="opacity:0">蓝色纸片。</p>'},
    {procedureHtml: '<p>   </p>'},
  ]) {
    const f = fixture();
    await ambiguous(f, {bundle: {...paper, ...fields}});
    assert.equal(f.readbacks, 1);
  }
});

test('missing or changing initial controls and empty-editor evidence cannot prove the original was blank', async () => {
  for (const scenario of [
    {mutateView(data, round) {
      if (round === -1) data.contentHtml = data.contentHtml.replace('<input name="title" value="">', '');
    }},
    {mutateView(data, round) {
      if (round === -1) data.contentHtml += '<input name="title" value="旧记录">';
    }},
    {mutateView(data, round) {
      if (round === -1) data.tabName = 'A different tab';
    }},
    {mutateView(data, round) {
      if (round === -2) data.contentHtml = data.contentHtml.replace('value="18"', 'value="19"');
    }},
    {mutateReload(json, round) {
      if (round < 0) json.data = '';
    }},
  ]) await ambiguous(fixture(scenario));
});

function material(data, text) {
  const cells = [text, '', '', '', '', ''].map(value =>
    '<td><input class="form-control" value="' + value + '"></td>').join('');
  data.contentHtml = data.contentHtml.replace('<tbody></tbody>',
    '<tbody><tr class="defineData">' + cells + '</tr></tbody>');
}

test('a new ID with existing content stops before saving and retains the exact journaled ID', async () => {
  for (const scenario of [
    {existing: true, filePresent: true},
    {existing: true, mutateView(data) { material(data, '旧纸卡'); }},
    {existing: true, mutateView(data) {
      data.contentHtml = data.contentHtml.replace('</script>', '<img src="/paper.png"></script>');
    }},
    {mutateView(data, round) {
      if (round === -2) data.contentHtml = data.contentHtml.replace('</script>',
        '</script><script type="text/plain" class="tinymce_textarea">旧稿</script>');
    }},
    {mutateView(data, round) {
      if (round === -2) data.contentHtml = data.contentHtml.replace('</script>', '纸卡标签</script>');
    }},
    {mutateReload(json, round) {
      if (round < 0) json.data = json.data.replace('</script>', '旧版内容</script>');
    }},
  ]) await occupied(fixture(scenario));
});

test('normal saves allow stock titles, section labels and blank placeholders, but loss still requires review', async () => {
  for (const scenario of [
    {blank: false},
    {mutateView(data, round) { if (round < 0) material(data, '  '); }},
    ...['<p>&nbsp;<br></p>', '<h3>实验操作</h3>', '<span> \u200b </span>'].map(content => ({
      mutateView(data, round) {
        if (round < 0) data.contentHtml = data.contentHtml.replace('</script>', content + '</script>');
      },
      mutateReload(json, round) {
        if (round < 0 && json.data.includes('modul_line_416')) json.data = json.data.replace('</script>', content + '</script>');
      },
    })),
  ]) {
    const good = fixture({existing: true, ...scenario, receipt: confirmed});
    const report = await good.publish();
    assert.equal(report.receiptConfirmed, true);
    assert.equal(report.verified, true);
    assert.equal(report.readbackRecovered, undefined);
    good.once();
    await ambiguous(fixture({existing: true, ...scenario}));
  }
});

test('a second snapshot must agree on hidden controls, identity, metadata and every visible field', async () => {
  for (const change of [
    data => { data.expId = 'other'; },
    data => { data.tabName = 'other'; },
    data => { data.edit = 0; },
    data => { data.contentHtml = data.contentHtml.replace('value="413"', 'value="414"'); },
    data => { data.contentHtml = data.contentHtml.replace('2&#x39;', '30'); },
    data => { data.contentHtml = data.contentHtml.replace('纸片归类', '纸片复测'); },
    data => { data.contentHtml = data.contentHtml.replace('蓝色纸片', '白色纸片'); },
    data => { data.contentHtml = data.contentHtml.replace('data-id="416"', 'data-id="417"'); },
    data => { data.contentHtml += '<input type="hidden" name="draft_revision" value="changed">'; },
    () => { throw Error('synthetic-private'); },
  ]) {
    const f = fixture({mutateView(data, round) { if (round === 2) change(data); }});
    await ambiguous(f);
    assert.equal(f.readbacks, 2);
  }
});

test('two matching display summaries cannot excuse conflicting raw editor HTML, hidden fields or reload IDs', async () => {
  for (const scenario of [
    {mutateView(data, round) {
      if (round > 0) data.contentHtml += '<input type="hidden" name="new_field" value="changed">';
    }},
    {mutateView(data, round) {
      if (round > 0) data.contentHtml = data.contentHtml.replace('蓝色纸片', '蓝色纸片  ');
    }},
    {mutateReload(json, round) {
      if (round === 2) json.data = json.data.replace('data-id="416"', 'data-id="417"');
    }},
    {mutateReload(json, round) {
      if (round === 2) json.data = json.data.replace('modul_line_416', 'modul_line_417');
    }},
    {mutateReload(json, round) {
      if (round === 2) json.data = json.data.replace('蓝色纸片', '蓝色纸片  ');
    }},
    {mutateReload(json, round) {
      if (round === 2) json.data = json.data.replace('平整', '起皱');
    }},
  ]) await ambiguous(fixture(scenario));
});
