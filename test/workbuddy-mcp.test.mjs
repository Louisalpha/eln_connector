import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {crc32, deflateSync} from 'node:zlib';
import {importGroup} from '../src/inbox.mjs';
import {openLibrary} from '../src/library-store.mjs';
import {runWorkBuddyServer} from '../src/workbuddy-mcp.mjs';

const sample = '# 纸片观察\n## 实验操作\n将纸片按颜色归类。\n## 结果与讨论\n蓝色纸片共 3 张。';
const appUri = 'ui://ineln/review.html';
const digestUri = 'ui://ineln/arrival.html';
const appType = 'text/html;profile=mcp-app';
const prefix = 'io.modelcontextprotocol/';
const appSupport = {extensions: {[prefix + 'ui']: {mimeTypes: [appType]}}};
const modern = '2026-07-28';
const modernMeta = (caps = {}, version = modern) => ({
  [prefix + 'protocolVersion']: version, [prefix + 'clientCapabilities']: caps,
});
const tools = ['check_layout', 'eln_collect', 'eln_digest', 'eln_edit', 'eln_prepare', 'eln_queue', 'eln_record',
  'eln_review', 'eln_transcribe', 'inspect_table', 'place_record'];
const key = ({id, v}) => ({id, v});
const rename = (row, title = '纸片复测') => ({
  ...key(row), message: '把标题改为' + title, patches: [{op: 'update_metadata', title}],
});
const request = (id, method, params = {}) => ({jsonrpc: '2.0', id, method, params});
const frame = value => JSON.stringify(value) + '\n';
const forbidden = /synthetic-private|\.sqlite|ineln-mcp-|file:\/\/|[a-z]:\\\\/i;

// Exercise the real newline-delimited server. The only browser-shaped object
// records navigation requests in memory. Nothing listens on a TCP port.
function connection(options) {
  const input = new PassThrough();
  const output = new PassThrough({highWaterMark: 1});
  const reader = createInterface({input: output, crlfDelay: Infinity});
  const lines = reader[Symbol.asyncIterator]();
  const task = runWorkBuddyServer({...options, input, output}).finally(() => output.end());
  let seq = 0;
  const send = obj => input.write(frame(obj));
  async function receive(id) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Missing response for ' + id)), 10000);
    });
    const {value, done} = await Promise.race([lines.next(), timeout]).finally(() => clearTimeout(timer));
    assert.equal(done, false, 'Missing JSON-RPC response');
    assert.doesNotMatch(value, forbidden);
    const reply = JSON.parse(value);
    assert.equal(reply.jsonrpc, '2.0');
    assert.equal(reply.id, id);
    assert.notEqual('result' in reply, 'error' in reply);
    return reply;
  }
  async function rpc(method, params, error) {
    const id = ++seq;
    send(request(id, method, params));
    const reply = await receive(id);
    if (error !== undefined) {
      assert.equal(reply.error?.code, error, method);
      return reply.error;
    }
    assert.equal(reply.error, undefined, method + ': ' + JSON.stringify(reply.error));
    return reply.result;
  }
  async function init(capabilities = {}, protocolVersion = '2025-06-18') {
    const hello = await rpc('initialize', {protocolVersion, capabilities, clientInfo: {name: 'paper', version: '1'}});
    send(request(undefined, 'notifications/initialized'));
    return hello;
  }
  const invoke = (name, args, meta) => rpc('tools/call', {name, arguments: args, _meta: meta});
  async function full(name, args = {}, meta) {
    const result = await invoke(name, args, meta);
    assert.equal(result.isError, false, name + ': ' + result.content[0].text.slice(0, 120));
    assert.equal(result.content[0].type, 'text');
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result;
  }
  async function reject(name, args, reason) {
    const result = await invoke(name, args);
    assert.equal(result.isError, true, name + ' should reject invalid input');
    assert.equal(result.structuredContent, undefined);
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, 'text');
    assert.match(result.content[0].text, reason ?? /\S/);
    assert.doesNotMatch(result.content[0].text, /data:image|node:|\.mjs|password/i);
  }
  async function close() {
    if (!input.writableEnded) input.end();
    await task;
    reader.close();
  }
  const call = async (...args) => (await full(...args)).structuredContent;
  return {input, send, receive, rpc, init, call, full, reject, close};
}

function fixture(t) {
  const temp = realpathSync.native(tmpdir());
  const workspace = mkdtempSync(path.join(temp, 'ineln-mcp-'));
  const db = openLibrary(workspace);
  const sessions = [];
  const page = {
    origin: 'http://127.0.0.1:48152', started: 0, closed: 0, tickets: [], edits: [],
    issueEntry({id, embedded}) {
      assert.equal(typeof embedded, 'boolean');
      const n = this.tickets.push({id, embedded});
      return this.origin + '/?open=' + (embedded ? 'a' : 'b') + n.toString(16).padStart(63, '0');
    },
    notifyEdition(id, v) { this.edits.push({id, v}); },
    async close() { this.closed++; },
  };
  const connect = () => {
    const client = connection({
      workspace, scanOptions: {quietMs: 0, minAgeMs: 0},
      imageReader: async bytes => 'data:image/png;base64,' + bytes.toString('base64'),
      localReader: async () => { throw Error('synthetic-private'); },
      startPage: async root => { assert.equal(root, workspace); page.started++; return page; },
    });
    sessions.push(client);
    return client;
  };
  function drop(name, data = sample) {
    const file = path.join(db.paths.inbox, name);
    mkdirSync(path.dirname(file), {recursive: true});
    writeFileSync(file, data, {flag: 'wx'});
  }
  function record(text = sample, protect = false) {
    const file = {name: '纸片.md', data: Buffer.from(text)};
    const {entry} = importGroup(db, [file], {origin: protect ? 'reference' : 'manual', protect});
    return {id: entry.id, v: entry.head};
  }
  t.after(async () => {
    try {
      await Promise.all(sessions.map(client => client.close()));
      assert.equal(page.closed, page.started);
    } finally {
      db.close();
      assert.equal(realpathSync.native(workspace), workspace);
      assert.equal(path.dirname(workspace), temp);
      assert.match(path.basename(workspace), /^ineln-mcp-[a-z0-9]+$/i);
      rmSync(workspace, {recursive: true, maxRetries: 4});
    }
  });
  return {db, page, connect, drop, record};
}

function checkTools(result) {
  assert.deepEqual(result.tools.map(item => item.name).sort(), tools);
  for (const item of result.tools) {
    assert.equal(item.inputSchema.additionalProperties, false, item.name);
    assert.equal(item.annotations.openWorldHint, false);
    assert.equal(item.annotations.destructiveHint, false);
    assert.doesNotMatch(JSON.stringify(item.inputSchema), /"(?:apiKey|password|auth|path|url|upload|publish|schedule|bookId)":/i);
  }
  assert.equal(result.tools.find(item => item.name === 'eln_digest')._meta.ui.resourceUri, digestUri);
  assert.equal(result.tools.find(item => item.name === 'eln_review')._meta.ui.resourceUri, appUri);
}

test('legacy MCP rejects invalid handshakes without granting access and advertises only the local workflow', async t => {
  const {db, page, connect, drop} = fixture(t);
  drop('白纸.md');
  const c = connect();
  assert.deepEqual(await c.rpc('ping'), {});
  for (const method of ['tools/list', 'resources/list', 'tools/call']) {
    await c.rpc(method, {name: 'eln_collect'}, -32600);
  }
  for (const capabilities of [null, [], {extensions: true}, {extensions: {[prefix + 'ui']: {mimeTypes: 7}}}]) {
    await c.rpc('initialize', {protocolVersion: '2025-06-18', capabilities}, -32602);
    await c.rpc('tools/list', {}, -32600);
  }
  const hello = await c.init();
  assert.equal(hello.protocolVersion, '2025-06-18');
  assert.equal(hello.serverInfo.name, 'ineln');
  assert.ok(hello.serverInfo.version);
  assert.deepEqual(hello.capabilities, {tools: {}, resources: {}});
  checkTools(await c.rpc('tools/list'));
  const unsupported = connect();
  assert.equal((await unsupported.init({}, '2099-12-31')).protocolVersion, '2025-11-25');
  for (const name of ['eln_publish', 'eln_login', 'eln_save', 'read_file', 'shell', 'schedule']) {
    await c.rpc('tools/call', {name, arguments: {password: 'synthetic-private'}}, -32602);
  }
  await c.rpc('unknown/method', {}, -32601);
  await c.rpc('tools/call', null, -32602);
  await c.rpc('tools/list', {_meta: []}, -32602);
  c.send(request(undefined, 'tools/call', {name: 'eln_collect'}));
  c.send(request(undefined, 'tools/call', {name: 'eln_review'}));
  for (const [name, args] of [
    ['eln_collect', {path: 'file:///synthetic-private'}], ['eln_prepare', {id: '..', v: 1}],
    ['eln_review', {sidebar: 1}], ['eln_queue', {offset: -1}], ['eln_queue', {query: '\ud800'}],
    ['eln_record', {id: 'synthetic-private'}], ['eln_edit', []],
  ]) await c.reject(name, args);
  assert.deepEqual(db.list(), []);
  assert.equal(page.started, 0);
});

test('idle collection is silent and changed collections return a cached anonymous receipt without entering a review', async t => {
  const {connect, drop, page, record} = fixture(t);
  const c = connect();
  await c.init();
  await c.reject('eln_digest', {}, /先收取/);
  await c.reject('eln_digest', {url:'synthetic-private'});
  record(sample, true);
  const start = await c.call('eln_collect');
  assert.equal(start.summary.notify, false);
  drop('password=synthetic-private.md', sample + '\n白色纸片共 7 张。');
  const {items: [item], summary} = await c.call('eln_collect');
  assert.equal(summary, undefined);
  assert.deepEqual(Object.keys(item).sort(),['id','stage','v']);
  const work = await c.call('eln_prepare', key(item));
  assert.ok(work.input);
  const ids = work.input.blocks.map(block => block.id);
  const done = await c.call('place_record', {batchId: work.batchId, abstract: [], procedure: ids.slice(0,-1), results: ids.slice(-1)});
  assert.equal(done.done, true);
  const result = await c.call('eln_digest');
  assert.equal(result.notify, true);
  assert.deepEqual([result.added,result.prepared,result.pending,result.errors], [1,1,1,0]);
  assert.deepEqual(await c.call('eln_digest'), result);
  const {contents: [card]} = await c.rpc('resources/read', {uri:digestUri});
  assert.equal(card.mimeType, appType);
  assert.match(card.text, /ui\/notifications\/tool-result/);
  assert.match(card.text, /打开鹰谷待审/);
  assert.ok(Buffer.byteLength(card.text) < 16000);
  assert.doesNotMatch(JSON.stringify([card,result]), /synthetic-private|纸片|127\.0\.0\.1|\?open=|https?:|XMLHttpRequest|\bfetch\b|localStorage/);
  assert.ok(!JSON.stringify([card,result]).includes(item.id));
  const b = connect();
  await b.init();
  const idle = await b.call('eln_collect');
  assert.deepEqual(idle.items, []);
  assert.equal(idle.summary.notify, false);
  assert.equal(idle.summary.pending, 1);
  assert.deepEqual([page.started, page.tickets.length], [0,0]);
});

test('modern discovery and calls negotiate independently with private non-cacheable responses', async t => {
  const {connect, page} = fixture(t);
  const c = connect();
  const meta = modernMeta();
  const bad = modernMeta({extensions: {[prefix + 'ui']: {mimeTypes: 'not-an-array'}}});
  for (const _meta of [undefined, {}, bad, {[prefix + 'protocolVersion']: modern}]) {
    await c.rpc('server/discover', {_meta}, -32602);
  }
  const error = await c.rpc('tools/list', {_meta: modernMeta({}, '2099-12-31')}, -32022);
  assert.equal(error.data.requested, '2099-12-31');
  assert.ok(error.data.supported.includes(modern));
  const info = await c.rpc('server/discover', {_meta: meta});
  assert.deepEqual(info.supportedVersions, error.data.supported);
  assert.deepEqual(info.capabilities, {tools: {}, resources: {}});
  const registry = await c.rpc('tools/list', {_meta: meta});
  checkTools(registry);
  for (const result of [info, registry, await c.rpc('resources/list', {_meta: meta})]) {
    assert.equal(result.cacheScope, 'private');
    assert.equal(result.ttlMs, 0);
    assert.equal(result.resultType, 'complete');
    assert.equal(result._meta[prefix + 'serverInfo'].name, 'ineln');
  }
  const queue = await c.full('eln_queue', {}, meta);
  assert.deepEqual(queue.structuredContent, {total: 0, pending: 0, items: [], next: null});
  assert.equal(queue.resultType, 'complete');
  await c.rpc('tools/list', {}, -32600);
  assert.equal(page.started, 0);
});

test('stdio handles split UTF-8, CRLF, bad frames, exact byte limits and an unterminated last request', async t => {
  const {connect, db, page, drop} = fixture(t);
  const c = connect();
  await c.init();
  drop('纸片.md');
  c.input.write('\n \t\r\n');
  const msg = Buffer.from(JSON.stringify(request('蓝纸', 'ping')) + '\r\n');
  const split = msg.indexOf(Buffer.from('蓝')) + 1;
  c.input.write(msg.subarray(0, split));
  await setImmediate();
  c.input.write(msg.subarray(split));
  assert.deepEqual((await c.receive('蓝纸')).result, {});
  const max = 512 * 1024;
  const valid = Buffer.from(JSON.stringify(request('甲', 'ping')));
  c.input.write(Buffer.concat([valid, Buffer.alloc(max - valid.length, 32), Buffer.of(10)]));
  assert.deepEqual((await c.receive('甲')).result, {});
  c.input.write('{"broken":\n');
  c.input.write(Buffer.from([0xc0, 0x80, 10]));
  c.input.write(Buffer.alloc(max, 32));
  await setImmediate();
  c.input.write(' ');
  c.send(request('tail', 'tools/call', {name: 'eln_collect'}));
  for (let i = 0; i < 3; i++) assert.equal((await c.receive(null)).error.code, -32700);
  c.send(request(null, 'tools/call', {name: 'eln_collect'}));
  c.send({...request(80, 'tools/call', {name: 'eln_review'}), jsonrpc: '1.0'});
  assert.equal((await c.receive(null)).error.code, -32600);
  assert.equal((await c.receive(80)).error.code, -32600);
  c.input.end(JSON.stringify(request(0, 'ping')));
  assert.deepEqual((await c.receive(0)).result, {});
  await c.close();
  assert.deepEqual(db.list(), []);
  assert.equal(page.started, 0);
});

test('a paper moves from inbox through layout to a local edit, preserving the source and preventing replay', async t => {
  const {db, page, connect, drop} = fixture(t);
  const c = connect();
  await c.init();
  drop('纸片.md');
  const collected = await c.call('eln_collect');
  assert.equal(collected.added, 1);
  assert.equal(collected.items.length, 1);
  const row = collected.items[0], {id} = row;
  assert.equal(row.v, 1);
  const original = db.load(id, 1).state;
  const batch = await c.call('eln_prepare', key(row));
  assert.equal(batch.done, false);
  assert.equal(batch.id, id);
  const ids = batch.input.blocks.map(b => b.id);
  assert.ok(ids.length >= 2);
  const layout = {batchId: batch.batchId, abstract: [], procedure: ids.slice(0, -1), results: ids.slice(-1)};
  const invalid = await c.call('check_layout', {...layout, procedure: ids});
  assert.deepEqual(invalid.duplicate, layout.results);
  assert.equal(db.record(id).head, 1);
  const done = await c.call('place_record', layout);
  assert.equal(done.done, true);
  assert.deepEqual(key(done), {id, v: 2});
  assert.equal(done.stage, 'preview');
  await c.reject('place_record', layout);
  const queue = await c.call('eln_queue');
  assert.equal(queue.pending, 1);
  assert.deepEqual(queue.items.map(key), [key(done)]);
  await c.reject('eln_edit', rename(done), /重新读取/);
  const current = await c.call('eln_record', {id});
  assert.equal(current.v, 2);
  assert.equal(current.next, null);
  assert.match(current.text, /将纸片按颜色归类/);
  assert.match(current.text, /蓝色纸片共 3 张/);
  const before = db.load(id, 2).state;
  const edit = rename(current);
  const result = await c.call('eln_edit', edit);
  assert.deepEqual(result, {id, v: 3, changed: true, applied: 1, stage: 'preview'});
  await c.reject('eln_edit', edit, /重新读取/);
  await c.reject('eln_edit', rename(result, '纸片再次复测'), /重新读取/);
  assert.equal((await c.call('eln_queue', {query: '复测'})).items[0].title, '纸片复测');
  assert.deepEqual((await c.call('eln_collect')).items, []);
  assert.deepEqual(db.load(id, 1).state, original);
  assert.deepEqual(db.load(id, 2).state, before);
  const {state, entry} = db.load(id);
  assert.equal(state.history.at(-2).content, edit.message);
  assert.equal(state.history.at(-1).role, 'assistant');
  assert.equal(entry.expId, null);
  assert.equal(entry.delivery, null);
  assert.deepEqual(db.history(id).map(item => item.v), [3, 2, 1]);
  assert.equal(page.started, 0);
});

test('a generated patch cannot turn questions, acknowledgements or explicit refusals into edits', async t => {
  const {db, connect, record} = fixture(t);
  const row = record();
  const c = connect();
  await c.init();
  const before = await c.call('eln_record', {id: row.id});
  for (const message of ['蓝色纸片有几张？', '请解释为什么要修改标题。', '谢谢，知道了。', '先不要改标题。', '请问需要改成纸片复测吗？', '我改成纸片复测这个标题合适吗？']) {
    const result = await c.call('eln_edit', {...rename(row), message});
    assert.deepEqual(result, {...row, changed: false}, message);
  }
  assert.deepEqual(await c.call('eln_record', {id: row.id}), before);
  const patch = rename(row);
  for (const invalid of [
    {v: 0}, {scope: 'all-records'}, {reply: 'password=synthetic-private'}, {reply: 'file:///synthetic-private'},
    {targetBlockIds: ['P99999']}, {patches: [{op: 'send'}]}, {patches: [{...patch.patches[0], url: 'synthetic-private'}]},
    {corrections: [{from: '纸片', to: '纸张'}]}, {message: '改为' + '蓝'.repeat(4000)},
  ]) await c.reject('eln_edit', {...patch, ...invalid});
  assert.equal(db.history(row.id).length, 1);
  assert.equal((await c.call('eln_edit', patch)).changed, true);
});

test('reading in another connection cannot grant editing rights or override a newer local version', async t => {
  const {connect, db, record} = fixture(t);
  const row = record();
  const a = connect(), b = connect();
  await a.init();
  await b.init();
  const args = {id: row.id};
  await a.call('eln_record', args);
  await b.reject('eln_edit', rename(row), /重新读取/);
  await b.call('eln_record', args);
  const v2 = await a.call('eln_edit', rename(row, '蓝纸复测'));
  await b.reject('eln_edit', rename(row, '另一份颜色'), /重新读取/);
  await b.reject('eln_edit', rename(v2), /重新读取/);
  const fresh = await b.call('eln_record', args);
  assert.match(fresh.text, /蓝纸复测/);
  assert.doesNotMatch(fresh.text, /另一份颜色/);
  assert.equal((await b.call('eln_edit', rename(fresh, '纸张颜色'))).v, 3);
  assert.equal(db.history(row.id).length, 3);
  assert.equal(db.record(row.id).delivery, null);
});

test('references remain read-only, and a delivery started after reading prevents edits at the same head', async t => {
  const {db, connect, record} = fixture(t);
  const reference = record(sample, true);
  const pending = record(sample.replaceAll('蓝色', '黄色'));
  const c = connect();
  await c.init();
  const queue = await c.call('eln_queue');
  assert.deepEqual(queue.items.map(key), [pending]);
  const all = await c.call('eln_queue', {all: true});
  assert.equal(all.total, 2);
  assert.equal(all.pending, 1);
  assert.equal(all.items.find(item => item.id === reference.id).status, '复核参照');
  const read = await c.call('eln_record', {id: reference.id});
  assert.equal(read.protected, true);
  assert.match(read.text, /蓝色/);
  await c.reject('eln_edit', rename(read), /参照/);
  await c.call('eln_record', {id: pending.id});
  const attempt = db.claim(pending.id, pending.v, 'manual');
  assert.ok(attempt);
  await c.reject('eln_edit', rename(pending));
  db.outcome(attempt, 'uncertain');
  await c.reject('eln_edit', rename(pending));
  assert.equal((await c.call('eln_queue')).items[0].status, '需核对回执');
  for (const row of [reference, pending]) assert.equal(db.history(row.id).length, 1);
  assert.equal(db.record(pending.id).delivery, 'uncertain');
});

// Two self-contained single-pixel coloured cards, independently encoded and
// checked byte-for-byte on both the wire and local history.
function card(red, green, blue) {
  function chunk(name, data) {
    const result = Buffer.alloc(data.length + 12);
    result.writeUInt32BE(data.length);
    result.write(name, 4, 'ascii');
    data.copy(result, 8);
    result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
    return result;
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from('00000001000000010802000000', 'hex')),
    chunk('IDAT', deflateSync(Buffer.from([0, red, green, blue]))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function photoReview(t) {
  const {db, page, connect, drop} = fixture(t);
  const c = connect();
  await c.init();
  const blue = card(0, 0, 255), white = card(255, 255, 255);
  drop('纸卡/10.png', white);
  drop('纸卡/2.png', blue);
  const rows = (await c.call('eln_collect')).items;
  assert.equal(rows.length, 1);
  const [row] = rows;
  const {id} = row;
  const before = await c.call('eln_record', {id});
  assert.equal(before.stage, 'photos');
  assert.equal(before.text, undefined);
  await c.reject('eln_edit', rename(row));
  const pageQuotes = ['第一张纸片的颜色为【看不清】', '第二张纸片是白色'];
  const text = '# 纸片对照\n' + pageQuotes.join('。\n') + '。';
  const transcribe = {...key(row), text, pageQuotes, questions: [{quote: '【看不清】', question: '原稿的颜色是什么？'}]};
  for (const [index, bytes] of [blue, white].entries()) {
    const result = await c.full('eln_prepare', {...key(row), page: index + 1});
    assert.deepEqual(result.structuredContent, {...key(row), stage: 'photos', page: index + 1,
      totalPages: 2, nextPage: index === 0 ? 2 : null});
    assert.equal(result.content.length, 2);
    assert.deepEqual(result.content[1], {type: 'image', mimeType: 'image/png', data: bytes.toString('base64')});
    if (index === 0) {
      await c.reject('eln_transcribe', transcribe);
      assert.equal(db.record(id).head, 1);
    }
  }
  const result = await c.call('eln_transcribe', transcribe);
  assert.deepEqual(result, {id, v: 2, done: true, stage: 'review', method: 'workbuddy', questions: 1});
  const review = await c.full('eln_record', {id});
  assert.equal(review.content.length, 1);
  assert.doesNotMatch(JSON.stringify(review), /iVBOR|data:image|\.png|pageQuotes/);
  assert.equal(review.structuredContent.text, text);
  assert.equal(review.structuredContent.questions[0].quote, '【看不清】');
  assert.equal(review.structuredContent.hasUnsentAnswers, false);
  const correction = {...key(result), message: '把【看不清】改成蓝色', corrections: [{from: '【看不清】', to: '蓝色'}]};
  return {db, page, c, id, text, correction, blue, white};
}

test('photo reads use numeric page order and only an unambiguous correction can replace a marked word', async t => {
  const {db, page, c, id, text, correction, blue, white} = await photoReview(t);
  // The review form gets a fresh transient id on each load. Compare every persisted field.
  function snapshot() {
    const {state} = db.load(id, 2);
    assert.match(state.pictures.id, /^[a-f0-9-]{36}$/);
    delete state.pictures.id;
    return state;
  }
  const original = snapshot();
  for (const from of ['纸片', '深蓝色', '  ']) {
    await c.reject('eln_edit', {...correction, corrections: [{from, to: '蓝色'}]}, /原句/);
  }
  await c.reject('eln_edit', {...correction, patches: rename(correction).patches});
  await c.reject('eln_edit', {...correction, corrections: [...correction.corrections, {from: '不存在', to: '白色'}]});
  assert.equal(db.record(id).head, 2);
  assert.deepEqual(snapshot(), original);
  assert.deepEqual(await c.call('eln_edit', correction), {id, v: 3, changed: true, applied: 1, stage: 'review'});
  const read = await c.call('eln_record', {id});
  assert.equal(read.text, text.replace('【看不清】', '蓝色'));
  assert.deepEqual(read.questions, []);
  assert.deepEqual(snapshot(), original);
  const {state, entry} = db.load(id);
  assert.equal(state.pictures.original, text);
  assert.equal(state.pictures.version, original.pictures.version + 1);
  assert.deepEqual(state.pictures.pages, [blue, white].map(b => 'data:image/png;base64,' + b.toString('base64')));
  assert.deepEqual(state.photos.map(photo => db.bytes(photo.hash)), [blue, white]);
  assert.equal(entry.delivery, null);
  assert.equal(page.started, 0);
});

test('photo corrections preserve an unapplied response in the human review form', async t => {
  const {db, c, id, text, correction} = await photoReview(t);
  const {state} = db.load(id);
  const draft = {text, notes: '待复看', answers: [{id: 1, kind: 'answer', answer: '橙色'}]};
  state.pictures.draft = draft;
  db.save({id, base: 2, stage: 'review', state, reason: '临时核对意见'});
  await c.reject('eln_edit', correction, /重新读取/);
  const read = await c.call('eln_record', {id});
  assert.equal(read.hasUnsentAnswers, true);
  assert.doesNotMatch(JSON.stringify(read), /橙色|待复看/);
  await c.reject('eln_edit', {...correction, v: read.v}, /尚未应用/);
  assert.deepEqual(db.load(id).state.pictures.draft, draft);
  assert.equal(db.record(id).head, 3);
});

test('only an explicit review opens a sidebar with a fresh navigation ticket and tracks local edits', async t => {
  const {page, connect, record} = fixture(t);
  const row = record();
  const c = connect();
  await c.init();
  const resources = await c.rpc('resources/list');
  assert.equal(resources.resources.length, 2);
  assert.equal(resources.resources[1].uri, digestUri);
  assert.equal(resources.resources[0].uri, appUri);
  assert.equal(resources.resources[0].mimeType, appType);
  assert.deepEqual(await c.rpc('resources/templates/list'), {resourceTemplates: []});
  await c.rpc('resources/read', {uri: 'file:///synthetic-private'}, -32002);
  const {contents:[preload]}=await c.rpc('resources/read',{uri:appUri});
  assert.deepEqual(preload._meta.ui.csp.frameDomains,[]);
  assert.doesNotMatch(preload.text,/127\.0\.0\.1|[a-f0-9]{64}/);
  assert.equal(page.tickets.length,0);
  await c.reject('eln_review', {id: row.id, url: 'synthetic-private'});
  await c.call('eln_record', {id: row.id});
  assert.equal(page.started, 0);
  const first = await c.call('eln_review');
  assert.equal(first.view, 'sidebar');
  assert.equal(first.expiresInSeconds, 120);
  assert.equal(first.record.id, row.id);
  assert.equal(first.url, page.origin + '/?open=b' + '1'.padStart(63, '0'));
  assert.deepEqual(page.tickets, [{id: row.id, embedded: false}]);
  const next = await c.call('eln_edit', rename(row));
  assert.deepEqual(page.edits, [key(next)]);
  const again = await c.call('eln_review', {id: row.id});
  assert.equal(again.record.v, next.v);
  assert.notEqual(again.url, first.url);
  assert.equal(page.started, 1);
  await c.close();
  assert.equal(page.closed, 1);
});

test('a restored record binds both review entry points privately without exposing the lifecycle ID', async t => {
  const {db, connect, page, record} = fixture(t);
  const {id, v} = record();
  const removed = db.trash(id, v, db.trashPreview(id, v).stamp);
  const client = connect();
  await client.init();
  await client.reject('eln_review', {id});
  assert.equal(page.started, 0);
  db.untrash(id, v, removed.life);
  const {life} = db.record(id);
  assert.ok(life && life !== removed.life);
  const issue = page.issueEntry;
  page.issueEntry = function(entry) {
    assert.equal(entry.life, life);
    return issue.call(this, entry);
  };
  for (const sidebar of [true, false]) {
    const result = await client.full('eln_review', {id, sidebar}, modernMeta(appSupport));
    assert.equal(result.structuredContent.view, sidebar ? 'sidebar' : 'app');
    assert.ok(!JSON.stringify(result).includes(life));
    assert.ok(!JSON.stringify(result).includes(removed.life));
  }
  assert.deepEqual(page.tickets, [{id, embedded: false}, {id, embedded: true}]);
});

test('MCP App frames use isolated result grants and reads never switch the record or issue another ticket', async t => {
  const {connect, page, record} = fixture(t);
  const row = record(), other = record('# 另一张纸片\n## 结果\n白色。');
  const c = connect();
  const meta = modernMeta(appSupport);
  const grant = result => result._meta['ineln/review'];
  const a = await c.full('eln_review', {id: row.id}, meta);
  const b = await c.full('eln_review', {id: other.id}, meta);
  assert.equal(a.structuredContent.view, 'app');
  assert.match(a.structuredContent.context,/^[a-f0-9-]{36}$/);
  assert.notEqual(a.structuredContent.context,b.structuredContent.context);
  assert.equal(a.structuredContent.url, undefined);
  assert.equal(a._meta[prefix + 'serverInfo'].name, 'ineln');
  assert.deepEqual(grant(a), {origin:page.origin,id:row.id,context:a.structuredContent.context,ticket:'a'+'1'.padStart(63,'0')});
  assert.deepEqual(grant(b), {origin:page.origin,id:other.id,context:b.structuredContent.context,ticket:'a'+'2'.padStart(63,'0')});
  for(const result of [a,b]){
    assert.ok(!JSON.stringify(result.content).includes(grant(result).ticket));
    assert.ok(!JSON.stringify(result.structuredContent).includes(grant(result).ticket));
  }
  const forced = await c.full('eln_review', {id: row.id, sidebar: true}, meta);
  assert.equal(grant(forced),undefined);
  assert.equal(forced.structuredContent.view, 'sidebar');
  assert.equal(forced.structuredContent.url, page.origin + '/?open=b' + '3'.padStart(63, '0'));
  const issued=[{id:row.id,embedded:true},{id:other.id,embedded:true},{id:row.id,embedded:false}];
  assert.deepEqual(page.tickets,issued);
  let shell;
  for (const call of [b,a,forced]) {
    const result = await c.rpc('resources/read', {uri: appUri, _meta: meta});
    assert.equal(result.contents.length, 1);
    const [app] = result.contents;
    assert.equal(app.uri, appUri);
    assert.equal(app.mimeType, appType);
    assert.deepEqual(app._meta.ui.csp.frameDomains, [page.origin]);
    assert.match(app.text, /referrerpolicy="no-referrer"/);
    assert.match(app.text, /ui\/initialize/);
    assert.match(app.text, /ui\/notifications\/tool-result/);
    assert.ok(!app.text.includes(call.structuredContent.record.id));
    assert.ok(!app.text.includes(grant(a).ticket) && !app.text.includes(grant(b).ticket));
    assert.doesNotMatch(app.text, /纸片|颜色|cookie|password|apiKey|authorization|https:\/\//i);
    assert.equal(app.text, shell??=app.text);
    assert.deepEqual(page.tickets,issued);
  }
  assert.equal((await c.call('eln_review', {}, modernMeta())).view, 'sidebar');
  const legacy = connect();
  await legacy.init(appSupport);
  const opened=await legacy.full('eln_review',{id:row.id});
  assert.equal(opened.structuredContent.view,'app');
  assert.equal(grant(opened).id,row.id);
  const ticket = '/?open=' + 'f'.repeat(64);
  for (const invalid of ['https://invalid.example' + ticket, 'http://127.0.0.1:48153' + ticket,
    page.origin + ticket + '&extra=1', page.origin + '/?open=bad']) {
    const modes = [];
    page.issueEntry = ({embedded}) => { modes.push(embedded); return invalid; };
    await legacy.reject('eln_review',{id:row.id});
    await legacy.reject('eln_review', {id: row.id, sidebar: true});
    assert.deepEqual(modes, [true, false]);
  }
});

test('a scoped block change is atomic if another generated operation would modify an unselected paragraph', async t => {
  const {connect, db, record} = fixture(t);
  const row = record();
  const c = connect();
  await c.init();
  const initial = await c.call('eln_record', {id: row.id});
  const blocks = [...initial.text.matchAll(/^\[([A-Z]\d+)\] (.*)$/gm)];
  const procedure = blocks.find(b => b[2].includes('将纸片按颜色归类'))?.[1];
  const result = blocks.find(b => b[2].includes('蓝色纸片共 3 张'))?.[1];
  assert.ok(procedure && result && procedure !== result, initial.text);
  const replace = {op: 'replace_block', id: result, block: {kind: 'paragraph', text: '蓝色卡纸共 3 张。'}};
  const edit = {...row, targetBlockIds: [result], message: '把结果里的纸片改为卡纸。'};
  const changedNumber = {...replace, block: {kind: 'paragraph', text: '蓝色卡纸共 4 张。'}};
  await c.reject('eln_edit', {...edit, patches: [changedNumber]});
  await c.reject('eln_edit', {...edit, patches: [replace, {op: 'delete_block', id: procedure}]});
  assert.equal(db.record(row.id).head, 1);
  assert.deepEqual(await c.call('eln_record', {id: row.id}), initial);
  const updated = await c.call('eln_edit', {...edit, patches: [replace]});
  assert.equal(updated.applied, 1);
  const current = await c.call('eln_record', {id: row.id});
  assert.match(current.text, /蓝色卡纸共 3 张/);
  assert.match(current.text, /将纸片按颜色归类/);
  assert.equal(db.history(row.id).length, 2);
});

test('queue pagination returns every matching record exactly once and never includes the text of private fields', async t => {
  const {connect, record} = fixture(t);
  const rows = Array.from({length: 21}, (_, n) => record(sample.replace('纸片观察', '色卡编号' + n)));
  const privateRow = record(sample.replace('纸片观察', 'password=synthetic-private'));
  const c = connect();
  await c.init();
  const first = await c.call('eln_queue', {query: '色卡编号'});
  assert.equal(first.pending, 22);
  assert.equal(first.total, 21);
  assert.equal(first.next, 20);
  const second = await c.call('eln_queue', {query: '色卡编号', offset: first.next});
  assert.equal(second.next, null);
  assert.equal(second.items.length, 1);
  const items = [...first.items, ...second.items];
  assert.deepEqual(items.map(item => item.id).sort(), rows.map(item => item.id).sort());
  assert.doesNotMatch(JSON.stringify(items), /蓝色|颜色归类/);
  const secret = await c.call('eln_queue', {query: 'password'});
  assert.deepEqual(secret.items.map(key), [privateRow]);
  assert.equal(secret.items[0].title, '请在审阅页查看');
  await c.reject('eln_record', {id: privateRow.id}, /隐私/);
  await c.reject('eln_edit', rename(privateRow), /重新读取/);
});

test('a dropped connection releases unfinished layout while the previous batch id remains unusable', async t => {
  const {db, connect, drop, page} = fixture(t);
  drop('蓝纸.md');
  const a = connect(), b = connect();
  await a.init();
  await b.init();
  const [row] = (await a.call('eln_collect')).items;
  const first = await a.call('eln_prepare', key(row));
  assert.deepEqual((await b.call('eln_collect')).items, []);
  await a.close();
  const recovered = await b.call('eln_collect');
  assert.equal(recovered.added, 0);
  assert.deepEqual(recovered.items, [row]);
  const second = await b.call('eln_prepare', key(row));
  assert.notEqual(second.batchId, first.batchId);
  const layout = {abstract: [], procedure: first.input.blocks.map(block => block.id), results: []};
  await b.reject('place_record', {...layout, batchId: first.batchId});
  assert.equal(db.record(row.id).head, 1);
  assert.equal((await b.call('place_record', {...layout, batchId: second.batchId})).v, 2);
  assert.equal(db.record(row.id).delivery, null);
  assert.equal(page.started, 0);
});

test('long paper outlines page cleanly and expand the requested paragraph without opening the review window', async t => {
  const {connect, page, record, db} = fixture(t);
  const body = Array.from({length: 220}, (_, i) => '色卡编号' + i + '蓝色纸片长边整齐。'.repeat(12));
  const {id} = record('# 纸张观察\n## 实验操作\n' + body.join('\n\n') + '\n## 结果与讨论\n最后一张纸片。');
  const c = connect();
  await c.init();
  await c.reject('eln_record', {id, offset: Number.MAX_SAFE_INTEGER});
  await c.reject('eln_record', {id, targetBlockIds: ['../P1']});
  const first = await c.call('eln_record', {id});
  assert.equal(first.text.length, 18000);
  assert.equal(first.next, first.text.length);
  assert.ok(!first.text.includes(body[0]));
  const second = await c.call('eln_record', {id, offset: first.next});
  assert.equal(second.next, null);
  assert.match(second.text, /最后一张纸片/);
  const combined = first.text + second.text;
  assert.deepEqual([...combined.matchAll(/色卡编号(\d+)/g)].map(m => Number(m[1])), body.map((_, i) => i));
  const target = first.text.match(/^\[(P\d+)\] .*色卡编号0蓝/m)?.[1];
  assert.ok(target);
  const detailed = await c.call('eln_record', {id, targetBlockIds: [target]});
  assert.ok(detailed.text.includes(body[0]));
  assert.equal(db.history(id).length, 1);
  assert.equal(page.started, 0);
});
