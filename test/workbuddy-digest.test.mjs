import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync, linkSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {Worker} from 'node:worker_threads';
import {LibraryError, libraryPaths, openLibrary} from '../src/library-store.mjs';
import {createDigest} from '../src/workbuddy-digest.mjs';
import {createIntake} from '../src/workbuddy-intake.mjs';
import {createWorkBuddy} from '../src/workbuddy-mcp.mjs';

const blank = {notify: false, added: 0, prepared: 0, pending: 0, photos: 0, uncertain: 0, errors: 0, recovered: false};
const scan = {added: 0, skipped: 0, failed: 0, remaining: 0, pending: 0, items: []};
const blocked = error => error instanceof LibraryError && error.status === 409 &&
  !/ineln-digest|synthetic-private|\.sqlite|[a-z]:\\/i.test(error.message);
const secret = 'synthetic-private';
const paper = '# 纸色观察\n## 实验操作\n将卡纸按颜色分类。\n## 结果与讨论\n蓝色纸片平整。';

function check(digest, expected = {}) {
  const report = digest.report();
  assert.deepEqual(report, JSON.parse(JSON.stringify(report)));
  const {at, ...data} = report;
  assert.ok(Number.isSafeInteger(at) && at > 0);
  assert.deepEqual(data, {...blank, ...expected});
}

function fixture(t) {
  const base = realpathSync.native(tmpdir());
  const workspace = mkdtempSync(path.join(base, 'ineln-digest-'));
  const {data, inbox} = libraryPaths(workspace);
  const main = path.join(data, '记录库.sqlite'), state = path.join(data, '收件摘要.sqlite');
  const sessions = [];
  const connect = () => {
    const instance = createDigest({workspace});
    sessions.push(instance);
    return instance;
  };
  let library;
  function db() { return library ??= openLibrary(workspace); }
  function release() { library?.close(); library = undefined; }
  t.after(() => {
    for (const session of sessions) session.close();
    release();
    assert.equal(realpathSync.native(workspace), workspace);
    assert.equal(path.dirname(workspace), base);
    assert.match(path.basename(workspace), /^ineln-digest-[a-z0-9]+$/i);
    rmSync(workspace, {recursive: true, maxRetries: 4});
  });
  function save(options = {}) {
    const state = {name: secret + '.md', notes: secret, attachments: [{name: secret + '.png'}],
      history: [], bundle: {metadata: {title: secret}}};
    return db().save({stage: 'preview', reason: '色卡', state, ...options}).entry;
  }
  return {connect, save, db, release, main, state, workspace, inbox};
}

test('empty scans, still-copying files and argument noise stay silent and do not create a record database', t => {
  const {connect, main} = fixture(t);
  const d = connect();
  check(d);
  d.note('eln_collect', {...scan, skipped: 820, pending: 4});
  d.note('eln_collect', {...scan, failed: -1, added: 3});
  d.note('eln_collect', {...scan, added: Infinity});
  d.note('eln_collect', {...scan, added: '1'});
  d.note('eln_collect', null);
  d.note('place_record', {done: true, id: secret, v: 2});
  d.note('eln_prepare', {done: true, id: 'not-a-uuid', v: -1});
  d.failed('eln_review', new Error(secret));
  d.failed(null, null);
  check(d);
  d.close();
  d.close();
  assert.throws(d.report, blocked);
  check(connect());
  assert.equal(existsSync(main), false);
  for (const workspace of ['', '..', '//example/share', null]) assert.throws(() => createDigest({workspace}), blocked);
  assert.throws(() => createDigest(null), blocked);
});

function discard(lib, id) {
  const {head, life} = lib.record(id);
  return lib.trash(id, head, lib.trashPreview(id, head, life).stamp);
}

test('a removed record cannot count as new, prepared or failed after a restart, even past the first 20 items', async t => {
  const {workspace, inbox, connect, db, state} = fixture(t);
  const intake = createIntake({workspace, scanOptions: {quietMs: 0, minAgeMs: 0}});
  const first = connect();
  for (let i = 0; i < 23; i++) writeFileSync(path.join(inbox, '纸卡-' + i + '.md'), paper + '\n纸卡 ' + i);
  try {
    const {data} = await intake.call('eln_collect');
    assert.deepEqual([data.added, data.items.length, data.remaining], [23, 20, 3]);
    first.note('eln_collect', data);
    const [finished, failed, kept] = data.items;
    const lib = db();
    const extra = lib.list().find(row => !data.items.some(item => item.id === row.id));
    assert.ok(extra);
    assert.ok(!JSON.stringify(data).includes(extra.id));
    for (const {id} of [finished, kept]) {
      const {state} = lib.load(id);
      lib.save({id, base: 1, state, force: true, stage: 'preview', reason: '纸卡整理'});
      first.note('place_record', {id, v: 2, done: true});
    }
    // Completion was observed at v2, not the revision ultimately removed.
    lib.save({id: finished.id, base: 2, state: lib.load(finished.id).state, force: true,
      stage: 'preview', reason: '补充说明'});
    first.failed('eln_prepare', {status: 422}, {id: failed.id});
    first.close();
    const removed = discard(lib, finished.id);
    discard(lib, failed.id);
    discard(lib, extra.id);
    const next = connect();
    check(next, {notify: true, pending: 1, added: 20, prepared: 1});
    check(next, {pending: 1});
    lib.untrash(finished.id, 3, removed.life);
    check(next, {notify: true, pending: 2});
    check(next, {pending: 2});
    next.close();
    const bytes = readFileSync(state);
    for (const item of [finished, failed, kept, extra]) assert.ok(!bytes.includes(Buffer.from(item.id)));
  } finally { await intake.close(); }
});

test('cached reports follow a move and a restore by a second window without another collection', async t => {
  const {workspace, db, save} = fixture(t);
  const lib = db(), row = save();
  const app = createWorkBuddy({workspace, scanOptions: {quietMs: 0, minAgeMs: 0}});
  const summary = async () => (await app.call('eln_digest')).data;
  try {
    const before = (await app.call('eln_collect')).data.summary;
    assert.equal(before.pending, 1);
    assert.deepEqual(await summary(), before);
    const removed = discard(lib, row.id);
    const empty = await summary();
    assert.equal(empty.pending, 0);
    assert.deepEqual(await summary(), empty);
    lib.untrash(row.id, 1, removed.life);
    const restored = await summary();
    assert.deepEqual([restored.pending, restored.added, restored.prepared], [1, 0, 0]);
    assert.deepEqual(await summary(), restored);
    assert.equal((await app.call('eln_collect')).data.summary.notify, false);
  } finally { await app.close(); }
});

for (const version of [0, 2, 3]) {
  test('digest rejects an uninitialized, incomplete or unknown library schema ' + version, t => {
    const {save, main, release, connect} = fixture(t);
    save();
    release();
    const raw = new DatabaseSync(main);
    try { raw.exec('PRAGMA user_version=' + version); } finally { raw.close(); }
    assert.throws(connect().report, blocked);
  });
}

test('malformed lifecycle metadata cannot publish a misleading digest or consume unreported events', async t => {
  const {workspace, inbox, main, db, connect} = fixture(t);
  const intake = createIntake({workspace, scanOptions: {quietMs: 0, minAgeMs: 0}});
  const digest = connect();
  try {
    writeFileSync(path.join(inbox, '纸卡.md'), paper);
    const {data} = await intake.call('eln_collect');
    digest.note('eln_collect', data);
    const removed = discard(db(), data.items[0].id);
    const raw = new DatabaseSync(main);
    try {
      raw.exec('UPDATE record_trash SET removed=0');
      assert.throws(digest.report, blocked);
      raw.exec("UPDATE record_trash SET removed=NULL, epoch='invalid'");
      assert.throws(digest.report, blocked);
      raw.prepare('UPDATE record_trash SET removed=NULL, epoch=?').run(removed.life);
    } finally { raw.close(); }
    check(digest, {notify: true, added: 1});
    check(digest);
  } finally { await intake.close(); }
});

test('real intake reports once after successful layout, with no names, titles, paths, or content in the journal', async t => {
  const {connect, db, inbox, workspace, state} = fixture(t);
  const d = connect();
  const intake = createIntake({workspace, scanOptions: {quietMs: 0, minAgeMs: 0}});
  const call = async (name, args) => {
    const {data} = await intake.call(name, args);
    d.note(name, data);
    return data;
  };
  writeFileSync(path.join(inbox, '纸色-' + secret + '.md'), paper);
  let id, done;
  try {
    const {items} = await call('eln_collect');
    assert.equal(items.length, 1);
    id = items[0].id;
    const batch = await call('eln_prepare', {id, v: 1});
    const procedure = batch.input.blocks.map(b => b.id);
    const invalid = await call('place_record', {batchId: batch.batchId, abstract: [], procedure: [], results: []});
    assert.ok(invalid.issues);
    done = await call('place_record', {batchId: batch.batchId, abstract: [], procedure, results: []});
    assert.equal(done.done, true);
    const before = db().load(id);
    check(d, {notify: true, added: 1, prepared: 1, pending: 1});
    d.note('place_record', done);
    check(d, {pending: 1});
    assert.deepEqual(db().load(id), before);
    assert.equal(db().record(id).delivery, null);
    assert.equal(db().history(id).length, 2);
  } finally { await intake.close(); d.close(); }
  const again = connect();
  again.note('eln_collect', scan);
  again.note('place_record', done);
  check(again, {pending: 1});
  again.close();
  const bytes = readFileSync(state);
  for (const value of [workspace, secret, id, '纸色观察', '蓝色纸片平整', paper]) {
    assert.equal(bytes.includes(Buffer.from(value)), false);
  }
});

test('pending counts only actionable drafts, ignoring a first-pass lease, superseded records and protected references', t => {
  const {connect, db, save} = fixture(t);
  const d = connect(), lib = db();
  const raw = save({origin: 'inbox'});
  save({origin: 'inbox', stage: 'photos'});
  save({origin: 'manual', stage: 'photos'});
  save({protect: true, stage: 'review'});
  const saved = save();
  lib.outcome(lib.claim(saved.id, 1, 'manual'), 'verified', 'paper-1');
  check(d);
  const lease = lib.claimIntake(raw.id);
  assert.ok(lease);
  check(d);
  lib.releaseIntake(raw.id, lease);
  check(d);
  save({origin: 'inbox', sourceKey: 'paper'});
  const incoming = save({origin: 'inbox', sourceKey: 'paper'});
  check(d); // Both are original, unprocessed sources.
  const {state} = lib.load(incoming.id);
  lib.save({id: incoming.id, base: 1, state, stage: 'preview', force: true, reason: '人工核对'});
  save({stage: 'review'});
  save();
  check(d, {notify: true, pending: 3, photos: 1});
  check(d, {pending: 3, photos: 1});
});

test('a new record replacing a completed one still notifies even when every count is identical', t => {
  const {connect, db, save} = fixture(t);
  const a = save(), d = connect(), lib = db();
  check(d, {notify: true, pending: 1});
  lib.outcome(lib.claim(a.id, 1, 'manual'), 'verified', 'paper-2');
  const b = save();
  check(d, {notify: true, pending: 1});
  lib.outcome(lib.claim(b.id, 1, 'manual'), 'login');
  check(d, {pending: 1});
  save({id: b.id, base: 1, force: true});
  check(d, {notify: true, pending: 1});
  lib.outcome(lib.claim(b.id, 2, 'manual'), 'unchanged', 'paper-3');
  check(d, {notify: true});
  check(d);
});

test('reports never mark a receipt read and repeated attempts do not produce a second warning', t => {
  const {connect, db, save} = fixture(t);
  const lib = db(), item = save();
  const attempt = lib.claim(item.id, 1, 'manual');
  const d = connect();
  check(d, {notify: true, pending: 1, uncertain: 1});
  lib.outcome(attempt, 'uncertain', 'paper-4');
  const before = lib.record(item.id);
  check(d, {pending: 1, uncertain: 1});
  check(connect(), {pending: 1, uncertain: 1});
  assert.deepEqual(lib.record(item.id), before);
  lib.acknowledge(item.id, 1, 'paper-4');
  check(d, {notify: true, recovered: true, pending: 1});
  check(d, {pending: 1});
  assert.equal(lib.record(item.id).delivery, 'reviewed');
});

test('distinct failure states notify once each and recovery requires fresh evidence', t => {
  const {connect, state} = fixture(t);
  const d = connect();
  function failRound(status, failed = 2) {
    d.note('eln_collect', {...scan, failed, issues: [{name: secret}]});
    for (let retry = 0; retry < 3; retry++) {
      d.failed('eln_prepare', {status, message: secret + retry, at: Date.now(), retry});
    }
  }
  failRound(409);
  check(d, {notify: true, errors: 3});
  check(d, {errors: 3});
  failRound(409);
  check(d, {errors: 3});
  failRound(422);
  check(d, {notify: true, errors: 3});
  failRound(422, 1);
  check(d, {notify: true, errors: 2});
  d.close();
  assert.equal(readFileSync(state).includes(Buffer.from(secret)), false);
  const again = connect();
  check(again, {errors: 2});
  again.note('eln_collect', scan);
  check(again, {notify: true, recovered: true});
  check(again);
  again.failed('eln_collect', Error(secret));
  check(again, {notify: true, errors: 1});
  again.failed('eln_collect', Error(secret + ' changed'));
  check(again, {errors: 1});
});

test('corrected transcription arguments and successful layout retries leave no false alarm', t => {
  const {connect, save} = fixture(t);
  const d = connect();
  const {id} = save({origin: 'inbox', stage: 'photos'});
  d.note('eln_collect', {...scan, added: 1});
  d.failed('eln_prepare', {status: 400});
  d.note('eln_prepare', {id, v: 1, page: 1, stage: 'photos'});
  d.failed('eln_transcribe', {status: 400});
  save({id, base: 1, stage: 'review'});
  d.note('eln_transcribe', {id, v: 2, stage: 'review', done: true, text: secret, pictures: secret});
  check(d, {notify: true, added: 1, prepared: 1, pending: 1, photos: 1});
  check(d, {pending: 1, photos: 1});
});

test('observations survive disconnects and two connections atomically share one report without duplicate completions', t => {
  const {connect, save} = fixture(t);
  const a = connect(), b = connect();
  const {id} = save({origin: 'inbox'});
  a.note('eln_collect', {...scan, added: 1});
  a.close();
  b.note('eln_collect', scan);
  save({id, base: 1, force: true});
  const c = connect();
  for (const session of [b, c]) session.note('place_record', {id, v: 2, done: true});
  check(c, {notify: true, pending: 1, added: 1, prepared: 1});
  check(b, {pending: 1});
  b.failed('place_record', Error(secret));
  b.close();
  check(c, {notify: true, pending: 1, errors: 1});
  check(connect(), {pending: 1, errors: 1});
});

test('a successful retry in one conversation does not hide an unrelated failure in another', t => {
  const {connect, save} = fixture(t);
  const a = connect(), b = connect();
  const {id} = save({origin: 'inbox', stage: 'photos'});
  a.failed('eln_prepare', {status: 422});
  b.failed('eln_prepare', {status: 422});
  b.note('eln_prepare', {id, v: 1, stage: 'photos', page: 1});
  check(b, {notify: true, errors: 1});
  b.failed('eln_prepare', {status: 422});
  check(a, {errors: 1});
  b.note('eln_collect', scan);
  check(a, {notify: true, recovered: true});
});

test('a later document completing in the same WorkBuddy round cannot hide the first failed layout', async t => {
  const {workspace, inbox, state} = fixture(t);
  const app = createWorkBuddy({workspace, scanOptions: {quietMs: 0, minAgeMs: 0},
    startPage: () => assert.fail('Collection must not start a review page')});
  const call = async (name, args) => (await app.call(name, args)).data;
  const open = ({id, v}) => call('eln_prepare', {id, v});
  const layout = batch => ({batchId: batch.batchId, abstract: [], results: [],
    procedure: batch.input.blocks.map(block => block.id)});
  const details = [];
  try {
    writeFileSync(path.join(inbox, secret + '-1.md'), paper);
    writeFileSync(path.join(inbox, secret + '-2.md'), paper + '\n第二张纸色卡。');
    const {items: [a, b]} = await call('eln_collect');
    const first = await open(a);
    details.push(a.id, b.id, first.batchId);
    await assert.rejects(call('place_record', {...layout(first), procedure: [0]}), LibraryError);
    const second = await open(b);
    assert.ok((await call('place_record', layout(second))).done);
    const report = await call('eln_digest');
    assert.deepEqual([report.added, report.prepared, report.pending, report.errors, report.notify], [2, 1, 1, 1, true]);
    assert.deepEqual(await call('eln_digest'), report);
    const next = await call('eln_collect');
    assert.deepEqual(next.items.map(item => item.id), [a.id]);
    const retry = await open(a);
    details.push(retry.batchId);
    await assert.rejects(call('place_record', {...layout(retry), procedure: [0]}), LibraryError);
    const unchanged = await call('eln_digest');
    assert.deepEqual([unchanged.errors, unchanged.notify, unchanged.recovered], [1, false, false]);
    assert.ok((await call('place_record', layout(retry))).done);
    const recovered = await call('eln_digest');
    assert.deepEqual([recovered.pending, recovered.prepared, recovered.errors, recovered.recovered, recovered.notify],
      [2, 1, 0, true, true]);
    assert.equal((await call('eln_collect')).summary.notify, false);
  } finally { await app.close(); }
  const bytes = readFileSync(state);
  for (const value of [workspace, secret, paper, '第二张纸色卡', ...details]) assert.ok(!bytes.includes(Buffer.from(value)));
});

test('a delayed placement after a human edit or protection is not a fault, but a changed input still is', async t => {
  const {workspace, inbox, db} = fixture(t);
  const app = createWorkBuddy({workspace, scanOptions: {quietMs: 0, minAgeMs: 0},
    startPage: () => assert.fail('Collection must not start a review page')});
  const call = async (name, args) => (await app.call(name, args)).data;
  const lib = db();
  async function delayed({id, v}, change) {
    const batch = await call('eln_prepare', {id, v});
    await change(lib.load(id));
    await assert.rejects(call('place_record', {batchId: batch.batchId, abstract: [], results: [],
      procedure: batch.input.blocks.map(block => block.id)}), blocked);
    return call('eln_digest');
  }
  try {
    for (const n of [1, 2, 3]) writeFileSync(path.join(inbox, '纸卡-' + n + '.md'), paper + '\n纸卡 ' + n);
    const {items: [manual, locked, changed]} = await call('eln_collect');
    const afterEdit = await delayed(manual, async ({entry}) => {
      const {id, v} = await call('eln_record', {id: entry.id});
      const edit = await call('eln_edit', {id, v, message: '把这张纸卡的标题改为人工改过的纸卡',
        patches: [{op: 'update_metadata', title: '人工改过的纸卡'}]});
      assert.deepEqual([edit.changed, edit.v], [true, 2]);
    });
    assert.deepEqual([afterEdit.added, afterEdit.prepared, afterEdit.pending, afterEdit.errors], [3, 0, 1, 0]);
    assert.equal(lib.load(manual.id).state.bundle.metadata.title, '人工改过的纸卡');
    const afterLock = await delayed(locked, ({entry, state}) => {
      lib.save({fingerprint: entry.fingerprint, protect: true, stage: 'preview', state, reason: '设为参照'});
    });
    assert.ok(lib.record(locked.id).protected);
    assert.deepEqual([afterLock.notify, afterLock.prepared, afterLock.pending, afterLock.errors], [false, 0, 1, 0]);
    const actualFault = await delayed(changed, ({entry}) => {
      writeFileSync(path.join(inbox, entry.label), paper + '\n原件已替换。');
    });
    assert.equal(lib.record(changed.id).head, 1);
    assert.deepEqual([actualFault.notify, actualFault.prepared, actualFault.pending, actualFault.errors], [true, 0, 1, 1]);
  } finally { await app.close(); }
});

test('unresolved layout issues survive a batch switch and replacing one failed record with another notifies', t => {
  const {connect, save} = fixture(t);
  const a = save({origin: 'inbox'}), b = save({origin: 'inbox'});
  const d = connect();
  const batchA = randomUUID(), batchB = randomUUID();
  const issues = {missing: [2], duplicate: [3], unknown: []};
  d.note('eln_collect', {...scan, items: [a, b]});
  d.note('eln_prepare', {id: a.id, batchId: batchA});
  d.note('place_record', {batchId: batchA, issues});
  d.note('eln_prepare', {id: b.id, batchId: batchB});
  d.note('check_layout', {batchId: batchB, ...issues});
  check(d, {notify: true, errors: 1});
  d.note('eln_collect', {...scan, items: [a, b]});
  const retryB = randomUUID();
  d.note('eln_prepare', {id: a.id, batchId: randomUUID()});
  d.note('place_record', {id: a.id, done: false, batchId: randomUUID()});
  d.note('eln_prepare', {id: b.id, batchId: retryB});
  d.note('place_record', {batchId: retryB, issues});
  check(d, {notify: true, errors: 1});
  check(d, {errors: 1});
  d.note('place_record', {id: b.id, done: false, batchId: randomUUID()});
  check(d, {notify: true, recovered: true});
});

test('the same fault on two records counts twice and only a matching retry clears each one', t => {
  const {connect, save, state} = fixture(t);
  const a = save({origin: 'inbox', stage: 'photos'}), b = save({origin: 'inbox', stage: 'photos'});
  const d = connect(), next = connect();
  const fail = (session, item) => session.failed('eln_prepare', {status: 422, message: secret}, {id: item.id});
  d.note('eln_collect', {...scan, items: [a, b]});
  fail(d, a); fail(d, a); fail(d, b);
  check(d, {notify: true, errors: 2});
  const active = readFileSync(state);
  for (const value of [secret, a.id, b.id]) assert.ok(!active.includes(Buffer.from(value)));
  d.close();
  next.note('eln_collect', {...scan, items: [b, a]});
  check(next, {errors: 2});
  fail(next, b); fail(next, a);
  check(next, {errors: 2});
  next.note('eln_prepare', {id: a.id, v: 1, stage: 'photos', page: 1});
  check(next, {notify: true, errors: 1});
  check(next, {errors: 1});
  next.note('eln_prepare', {id: b.id, v: 1, stage: 'photos', page: 1});
  check(next, {notify: true, recovered: true});
  check(next);
  next.close();
});

test('interleaved workers keep an unrelated failure across partial collections and ignore a late error for a finished record', t => {
  const {connect, save, db} = fixture(t);
  const first = connect(), other = connect();
  const a = save({origin: 'inbox'}), b = save({origin: 'inbox'});
  first.note('eln_collect', {...scan, items: [a, b]});
  first.failed('eln_prepare', {status: 422}, {id: a.id});
  other.note('eln_collect', {...scan, items: [b], remaining: 1});
  other.note('eln_prepare', {id: b.id, v: 1});
  check(other, {notify: true, errors: 1});
  other.note('eln_collect', {...scan, remaining: 1});
  check(first, {errors: 1});
  const lib = db(), lease = lib.claimIntake(a.id);
  assert.ok(lease);
  other.note('eln_collect', scan);
  check(other, {errors: 1});
  lib.releaseIntake(a.id, lease);
  save({id: a.id, base: 1, force: true});
  other.note('place_record', {id: a.id, v: 2, done: true});
  first.failed('eln_prepare', {status: 409}, {id: a.id});
  check(first, {notify: true, prepared: 1, pending: 1, recovered: true});
  check(other, {pending: 1});
});

test('a disappeared failed item recovers only after a complete scan, never while a file is copying', t => {
  const {connect, save} = fixture(t);
  const a = save({origin: 'inbox'});
  const d = connect();
  d.note('eln_collect', {...scan, items: [a]});
  d.failed('eln_prepare', {status: 409}, {id: a.id});
  check(d, {notify: true, errors: 1});
  d.note('eln_collect', {...scan, pending: 1});
  check(d, {errors: 1});
  d.note('eln_collect', scan);
  check(d, {notify: true, recovered: true});
  check(d);
});

test('an expired intake lease cannot keep a removed source in the warning count forever', t => {
  const {connect, save, db, main} = fixture(t);
  const a = save({origin: 'inbox'});
  const d = connect();
  d.note('eln_collect', {...scan, items: [a]});
  d.failed('eln_prepare', {status: 422}, {id: a.id});
  check(d, {notify: true, errors: 1});
  const lib = db(), lease = lib.claimIntake(a.id);
  assert.ok(lease);
  d.note('eln_collect', scan);
  check(d, {errors: 1});
  const raw = new DatabaseSync(main, {allowExtension: false});
  try { raw.prepare('UPDATE intake_claims SET started=1 WHERE id=?').run(a.id); }
  finally { raw.close(); }
  d.note('eln_collect', scan);
  check(d, {notify: true, recovered: true});
  check(d);
  lib.releaseIntake(a.id, lease);
});

test('concurrent SQLite readers publish one digest for the same pending changes', async t => {
  const {connect, save, workspace} = fixture(t);
  const d = connect();
  save();
  d.note('eln_collect', {...scan, added: 1});
  d.close();
  const module = new URL('../src/workbuddy-digest.mjs', import.meta.url).href;
  const script = [
    "import {workerData, parentPort} from 'node:worker_threads';",
    'const {createDigest} = await import(workerData.module);',
    'const digest = createDigest({workspace: workerData.workspace});',
    'try { parentPort.postMessage(digest.report()); } finally { digest.close(); }',
  ].join('\n');
  const source = new URL('data:text/javascript,' + encodeURIComponent(script));
  const results = await Promise.all(Array.from({length: 4}, () => new Promise((resolve, reject) => {
    const worker = new Worker(source, {workerData: {workspace, module}});
    let report;
    worker.once('message', data => { report = data; });
    worker.once('error', reject);
    worker.once('exit', code => code === 0 && report ? resolve(report) : reject(Error('Missing summary')));
  })));
  assert.equal(results.filter(r => r.notify).length, 1);
  assert.equal(results.reduce((sum, r) => sum + r.added, 0), 1);
  assert.ok(results.every(r => r.pending === 1 && !r.errors));
});

test('failed report generation retains unreported additions and completions until another process can read the library', t => {
  const {connect, db, save, release, main} = fixture(t);
  db();
  const d = connect();
  check(d);
  const {id} = save({origin: 'inbox'});
  save({id, base: 1, force: true});
  d.note('eln_collect', {...scan, added: 1});
  d.note('place_record', {done: true, id, v: 2});
  release();
  const unavailable = main + '.unavailable';
  renameSync(main, unavailable);
  assert.throws(d.report, blocked);
  d.close();
  renameSync(unavailable, main);
  const retry = connect();
  retry.note('eln_collect', scan);
  check(retry, {notify: true, pending: 1, added: 1, prepared: 1});
  check(retry, {pending: 1});
});

test('an unavailable digest does not change an intake receipt, replaying observations after the file is restored', t => {
  const {connect, state, save} = fixture(t);
  const d = connect();
  save();
  writeFileSync(state, secret, {flag: 'wx'});
  assert.doesNotThrow(() => d.note('eln_collect', {...scan, added: 1}));
  assert.throws(d.report, blocked);
  assert.equal(readFileSync(state, 'utf8'), secret);
  unlinkSync(state);
  check(d, {notify: true, pending: 1, added: 1});
});

test('the local journal can be removed independently of the record library, and hard links fail closed', t => {
  const {connect, state, save, main, release} = fixture(t);
  save();
  release();
  const before = readFileSync(main);
  const d = connect();
  check(d, {notify: true, pending: 1});
  d.close();
  unlinkSync(state);
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const alias = state + suffix;
    linkSync(main, alias);
    try { assert.throws(connect().report, blocked); } finally { unlinkSync(alias); }
    assert.deepEqual(readFileSync(main), before);
  }
  check(connect(), {notify: true, pending: 1});
  assert.deepEqual(readFileSync(main), before);
});
