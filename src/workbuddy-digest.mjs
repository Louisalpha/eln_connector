// WorkBuddy delivery reports have no access to document bodies, titles,
// attachment data, account state or read receipts. A separate, local-only
// SQLite journal coordinates reports across processes and interrupted rounds.
import {createHash, randomBytes} from 'node:crypto';
import {lstatSync, realpathSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {intakeClaimActive, libraryPaths, librarySchema, LibraryError, reviewStatus} from './library-store.mjs';

const appId = 0x454c4e44;
const steps = ['eln_collect', 'eln_prepare', 'check_layout', 'inspect_table', 'place_record', 'eln_transcribe'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const validId = id => typeof id === 'string' && uuid.test(id);
const count = n => Number.isSafeInteger(n) && n >= 0;
const unavailable = () => { throw new LibraryError('收件摘要暂不可用。请检查本机工作区后重试。', 409); };
const own = (value, key) => value && typeof value === 'object' ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
// v1 owner keys are empty for the folder or 16 random bytes for unscoped
// errors. A 32-byte key follows one record across batches and connections.
const recordKey = id => validId(id) ?
  createHash('sha256').update('ineln-intake:' + id).digest() : undefined;
const completionKey = (id, v) => createHash('sha256').update(id + ':' + v).digest();

// The public queue is paged and includes unfinished work from earlier runs.
// Associate the actual additions with this result without enlarging MCP output.
const arrivals = new WeakMap();
export function trackArrivals(data, ids) {
  if (ids.length) arrivals.set(data, ids.map(recordKey));
}

function databaseIdentity(file) {
  const dir = path.dirname(file);
  if (!lstatSync(dir).isDirectory() || realpathSync.native(dir) !== dir) unavailable();
  let identity;
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const name = file + suffix;
    const stat = lstatSync(name, {bigint: true, throwIfNoEntry: false});
    if (!stat) continue;
    if (!stat.isFile() || stat.nlink !== 1n) unavailable();
    try {
      if (realpathSync.native(name) !== name) unavailable();
    } catch (error) {
      // Another connection can finish a commit and remove its journal
      // between lstat and realpath. A missing primary database is different.
      if (suffix && error.code === 'ENOENT') continue;
      throw error;
    }
    if (!suffix) identity = [stat.dev, stat.ino, stat.birthtimeNs].join(':');
    else if (!identity) unavailable();
  }
  return identity;
}

function openJournal(file) {
  const before = databaseIdentity(file);
  const db = new DatabaseSync(file, {allowExtension: false});
  try {
    const identity = databaseIdentity(file);
    if (!identity || (before && before !== identity)) unavailable();
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
    const {application_id: app} = db.prepare('PRAGMA application_id').get();
    const {user_version: version} = db.prepare('PRAGMA user_version').get();
    if (!app && !version && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
      db.exec('PRAGMA application_id=' + appId + '; PRAGMA user_version=1;' +
        'CREATE TABLE summary (id INTEGER PRIMARY KEY CHECK(id=1), signature TEXT, errors INTEGER NOT NULL,' +
        ' uncertain INTEGER NOT NULL, additions INTEGER NOT NULL, failures INTEGER NOT NULL, hadLibrary INTEGER NOT NULL) STRICT;' +
        'INSERT INTO summary VALUES (1,NULL,0,0,0,0,0);' +
        'CREATE TABLE faults (owner BLOB, step INTEGER, status INTEGER NOT NULL, reported INTEGER NOT NULL,' +
        ' PRIMARY KEY(owner,step)) STRICT, WITHOUT ROWID;' +
        'CREATE TABLE completions (hash BLOB PRIMARY KEY, reported INTEGER NOT NULL) STRICT, WITHOUT ROWID;' +
        'CREATE INDEX fresh_completion ON completions(reported) WHERE reported=0;');
    } else if (app !== appId || version !== 1 || db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger','view') LIMIT 1").get()) {
      unavailable();
    }
    db.exec('CREATE TABLE IF NOT EXISTS arrivals (owner BLOB PRIMARY KEY) STRICT, WITHOUT ROWID; COMMIT');
    return {db, identity};
  } catch (error) { db.close(); throw error; }
}

// Match the human review queue. Reading only durable record states avoids a
// false arrival/recovery whenever another process claims or releases a lease.
function snapshot(file, hadLibrary, hash, problems, events) {
  const before = databaseIdentity(file);
  if (!before) {
    if (hadLibrary) unavailable();
    return {pending: 0, photos: 0, uncertain: 0, errors: 0, present: 0};
  }
  const db = new DatabaseSync(file, {readOnly: true, allowExtension: false});
  let pending = 0, photos = 0, uncertain = 0, errors = 0;
  try {
    // Schema, tombstones and the visible queue must describe a single instant,
    // including the very first move to trash made by a different connection.
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=2000; BEGIN');
    const schema = librarySchema(db);
    if (!schema ||
        db.prepare("SELECT type FROM sqlite_schema WHERE name='records'").get()?.type !== 'table') unavailable();
    // Query an individual lease only when a previously reported record is
    // missing from a complete scan. Normal reports never inspect processes.
    let lease, versions;
    function claimed(id) {
      lease ??= db.prepare('SELECT pid,lease,started FROM intake_claims WHERE id=?');
      return intakeClaimActive(lease.get(id));
    }
    const rows = db.prepare(
      'SELECT r.id,r.head,r.stage,r.origin,r.protected,r.delivery,r.sentVersion,' +
      ' EXISTS(SELECT 1 FROM review_shelf s WHERE s.id=r.id AND s.v=r.head) AS held' +
      (schema === 2 ? ', t.removed,t.epoch FROM records r LEFT JOIN record_trash t ON t.id=r.id' : ' FROM records r') +
      ' ORDER BY r.id');
    for (const row of rows.iterate()) {
      if (row.epoch != null && !validId(row.epoch)) unavailable();
      if (row.removed != null) {
        if (!count(row.removed) || !row.removed || !validId(row.id) || !row.epoch) unavailable();
        if (events.added.size) events.added.delete(recordKey(row.id).toString('hex'));
        if (events.prepared.size && row.head > 1) {
          // Match v1 completion keys even when the owner was edited later.
          // Read only its version numbers, never document bodies.
          versions ??= db.prepare('SELECT v FROM versions WHERE id=? AND v>=2');
          for (const {v} of versions.iterate(row.id)) events.prepared.delete(completionKey(row.id, v).toString('hex'));
        }
        continue;
      }
      if (problems.size && row.origin === 'inbox' && row.head === 1 && !row.delivery && !row.protected) {
        const key = recordKey(row.id)?.toString('hex');
        const issue = problems.get(key);
        // A complete scan can omit work claimed by another connection.
        if (issue && (issue.reported !== 2 || claimed(row.id))) {
          hash.update(JSON.stringify([key, issue.step, issue.status]));
          problems.delete(key);
          errors++;
        }
      }
      const {actionable, uncertain: unclear} = reviewStatus(row);
      if (!actionable && !unclear) continue;
      if (!validId(row.id) || !count(row.head) || row.head < 1 || !['photos', 'review', 'preview'].includes(row.stage)) unavailable();
      pending += Number(actionable);
      if (actionable && row.stage === 'review') photos++;
      uncertain += Number(unclear);
      hash.update(JSON.stringify([row.id, row.head, row.stage, Number(actionable), Number(unclear)]));
    }
    if (databaseIdentity(file) !== before) unavailable();
    return {pending, photos, uncertain, errors, present: 1};
  } finally { db.close(); }
}

function observation(name, data, failed) {
  const step = steps.indexOf(name);
  if (step < 0) return;
  // No message, request arguments, filenames, retry counters or timestamps.
  if (failed) {
    const status = own(data, 'status');
    return {step, status: Number.isInteger(status) && status >= 400 && status <= 599 ? status : 0};
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  if (name === 'eln_collect') {
    const added = own(data, 'added'), failures = own(data, 'failed');
    if (!count(added) || !count(failures) || added > 1e7 || failures > 1e7) return;
    const items = own(data, 'items');
    const listed = !failures && own(data, 'pending') === 0 && own(data, 'remaining') === 0 &&
      Array.isArray(items) && items.length <= 20 ? items.map(item => recordKey(own(item, 'id'))) : undefined;
    const keys = arrivals.get(data);
    return {step, added: keys ? 0 : added, keys, failures, listed: listed?.every(Boolean) ? listed : undefined};
  }
  // A rejected placement may return structured issues instead of throwing.
  // The optional check_layout preview never accepts a batch.
  if (own(data, 'issues')) {
    if (name === 'place_record' && validId(own(data, 'batchId'))) return {step, status: 422};
    return;
  }
  if (own(data, 'done') === true) {
    const id = own(data, 'id'), v = own(data, 'v');
    if (!['eln_prepare', 'place_record', 'eln_transcribe'].includes(name) ||
        !validId(id) || !count(v) || v < 2) return;
    return {step, completion: completionKey(id, v)};
  }
  if (name === 'eln_transcribe' || ![own(data, 'id'), own(data, 'batchId')].some(validId)) return;
  return {step};
}

function remember(db, event, owner) {
  const {step, status, completion, record} = event;
  // Collect describes the entire monitored folder. A corrected tool call,
  // however, must not clear another connection's as-yet-unreported failure.
  if (!step) owner = Buffer.alloc(0);
  if (status !== undefined) {
    if (!step) db.exec('UPDATE summary SET failures=0');
    // Count one unresolved issue per record, even after multiple attempts.
    if (record) db.prepare('DELETE FROM faults WHERE owner=?').run(record);
    db.prepare('INSERT OR REPLACE INTO faults VALUES(?,?,?,0)').run(record ?? owner, step, status);
    return;
  }
  if (!step) {
    if (event.keys) {
      const insert = db.prepare('INSERT OR IGNORE INTO arrivals VALUES(?)');
      for (const key of event.keys) insert.run(key);
    }
    db.prepare('UPDATE summary SET additions=additions+?,failures=?').run(event.added, event.failures);
    db.exec('DELETE FROM faults WHERE reported=1 AND length(owner)<>32');
    // 0 = new, 1 = reported, 2 = absent from a subsequent complete scan.
    // A new failure resets this mark, including in a competing process.
    if (event.listed) {
      const slots = event.listed.map(() => '?').join(',');
      db.prepare('UPDATE faults SET reported=CASE WHEN owner IN (' + slots + ') THEN 1 ELSE 2 END ' +
        'WHERE length(owner)=32 AND reported>0').run(...event.listed);
    }
  }
  db.prepare('DELETE FROM faults WHERE owner=? AND step=?').run(owner, step);
  if (completion) {
    db.prepare('DELETE FROM faults WHERE owner=?').run(record);
    db.prepare('INSERT OR IGNORE INTO completions VALUES(?,0)').run(completion);
  } else if (record) db.prepare('DELETE FROM faults WHERE owner=? AND step=?').run(record, step);
}

function generate(db, file) {
  const state = db.prepare('SELECT * FROM summary WHERE id=1').get();
  if (!state || (state.signature !== null && !/^[a-f0-9]{64}$/.test(state.signature)) ||
      ![state.errors, state.uncertain, state.additions, state.failures].every(count) ||
      ![0, 1].includes(state.hadLibrary)) unavailable();
  const faults = db.prepare('SELECT DISTINCT step,status FROM faults WHERE length(owner)<>32 ORDER BY step,status LIMIT 1207').all();
  if (faults.length > steps.length * 201 || faults.some(({step, status}) =>
    !count(step) || step >= steps.length || !count(status) || (status !== 0 && (status < 400 || status > 599)))) unavailable();
  const hash = createHash('sha256').update(JSON.stringify([state.failures, faults]));
  const keys = sql => new Set(db.prepare(sql).iterate().map(row => row.key));
  const events = {
    added: keys('SELECT lower(hex(owner)) AS key FROM arrivals'),
    prepared: keys('SELECT lower(hex(hash)) AS key FROM completions WHERE reported=0'),
  };
  const hasEvents = events.added.size || events.prepared.size;
  const problems = new Map();
  for (const row of db.prepare('SELECT owner,step,status,reported FROM faults WHERE length(owner)=32').iterate()) {
    if (!count(row.step) || row.step >= steps.length || !count(row.status) ||
        (row.status !== 0 && (row.status < 400 || row.status > 599)) || ![0, 1, 2].includes(row.reported)) unavailable();
    problems.set(Buffer.from(row.owner).toString('hex'), row);
  }
  const {pending, photos, uncertain, present, errors: unresolved} =
    snapshot(file, state.hadLibrary || state.additions || hasEvents, hash, problems, events);
  const added = state.additions + events.added.size, prepared = events.prepared.size;
  // Remaining keys are stale, e.g. an error arrived after another worker
  // committed the review. Do not signal a second failure for those records.
  if (problems.size) {
    const remove = db.prepare('DELETE FROM faults WHERE owner=?');
    for (const {owner} of problems.values()) remove.run(owner);
  }
  const errors = state.failures + faults.length + unresolved;
  const signature = hash.digest('hex');
  if (!count(errors)) unavailable();
  const recovered = Boolean((state.errors || state.uncertain) && !errors && !uncertain);
  const changed = state.signature === null ? Boolean(pending || uncertain || errors) : signature !== state.signature;
  const notify = Boolean(added || prepared || changed);
  // Commit the cursor only with the successfully generated report. This never
  // acknowledges a user review, receipt, or remote delivery.
  if (signature !== state.signature || added || present !== state.hadLibrary) {
    db.prepare('UPDATE summary SET signature=?, errors=?, uncertain=?, additions=0, hadLibrary=?')
      .run(signature, errors, uncertain, present);
  }
  if (hasEvents) db.exec('DELETE FROM arrivals; UPDATE completions SET reported=1 WHERE reported=0');
  if (faults.length || unresolved) db.exec('UPDATE faults SET reported=1 WHERE reported<>1');
  return {notify, added, prepared, pending, photos, uncertain, errors, recovered, at: Date.now()};
}

export function createDigest(options = {}) {
  const workspace = own(options, 'workspace');
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace) || /^[\\/]{2}/.test(workspace) ||
      /(^|[\\/])\.\.([\\/]|$)|\0/.test(workspace) ||
      path.resolve(workspace) === path.parse(workspace).root) unavailable();
  let journal, batch, closed = false;
  const owner = randomBytes(16);
  const deferred = [];
  function transaction(action) {
    const {data} = libraryPaths(workspace);
    const file = path.join(data, '收件摘要.sqlite');
    journal ??= openJournal(file);
    const {db, identity} = journal;
    if (databaseIdentity(file) !== identity) unavailable();
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const event of deferred) remember(db, event, owner);
      const result = action?.(db, path.join(data, '记录库.sqlite'));
      if (databaseIdentity(file) !== identity) unavailable();
      db.exec('COMMIT');
      deferred.length = 0;
      return result;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function observe(name, data, failed, handle) {
    if (closed) return;
    try {
      const event = observation(name, data, failed);
      if (!event) return;
      // Layout tools carry a short-lived batch ID instead of a record ID.
      // Only this connection's current batch binding is held in memory.
      const ref = failed ? handle : data;
      const batchId = own(ref, 'batchId');
      if (!event.step) batch = undefined;
      else if (!failed || name === 'eln_prepare' || name === 'eln_transcribe') event.record = recordKey(own(ref, 'id'));
      if (batch && batch.id === batchId && ['place_record', 'check_layout', 'inspect_table'].includes(name)) {
        event.record ??= batch.record;
      }
      if (!failed && event.record && (name === 'eln_prepare' || name === 'place_record' || event.completion)) {
        batch = validId(batchId) ? {id: batchId, record: event.record} : undefined;
      }
      deferred.push(event);
      transaction();
    } catch {
      // A digest write is secondary to the intake operation. Retry the
      // anonymous observations with the next event, report or close.
    }
  }
  function report() {
    if (closed) unavailable();
    try { return transaction(generate); }
    catch { unavailable(); }
  }
  function close() {
    if (closed) return;
    try { if (deferred.length) transaction(); } catch {}
    closed = true;
    journal?.db.close();
  }
  return {
    note: (name, data) => observe(name, data, false),
    failed: (name, error, handle) => observe(name, error, true, handle),
    report, close,
  };
}
