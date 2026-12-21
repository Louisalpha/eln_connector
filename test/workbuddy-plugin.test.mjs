import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir, userInfo} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {prepareWorkBuddy} from '../scripts/prepare-workbuddy.mjs';
import {workbuddyFiles} from '../scripts/runtime-files.mjs';
import {appVersion} from '../src/app-version.mjs';
import {importGroup} from '../src/inbox.mjs';
import {openLibrary} from '../src/library-store.mjs';

const cli = path.resolve(import.meta.dirname, '../scripts/prepare-workbuddy.mjs');
const marker = 'synthetic-private-paper-98321';
const bindingName = 'scripts/binding.json';
const manifestName = '.codebuddy-plugin/plugin.json';
const entry = '${PLUGIN_ROOT}/scripts/start.mjs';
const expectedTools = ['check_layout', 'eln_collect', 'eln_digest', 'eln_edit', 'eln_prepare', 'eln_queue',
  'eln_record', 'eln_review', 'eln_transcribe', 'inspect_table', 'place_record'];
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const rpc = (id, method, params = {}) => ({jsonrpc:'2.0', id, method, params});

function put(file, text = marker) {
  mkdirSync(path.dirname(file), {recursive:true});
  writeFileSync(file, text, {flag:'wx'});
}

function initialize(folder) {
  mkdirSync(folder);
  const library = openLibrary(folder);
  library.close();
  return folder;
}

function fixture(t) {
  const parent = realpathSync.native(tmpdir());
  const root = mkdtempSync(path.join(parent, 'ineln-package-'));
  const links = [];
  function owned(file) {
    const relative = path.relative(root, file);
    assert.ok(relative && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..');
    assert.equal(realpathSync.native(path.dirname(file)), path.dirname(file));
    assert.equal(realpathSync.native(root), root);
  }
  t.after(() => {
    assert.equal(path.dirname(root), parent);
    assert.match(path.basename(root), /^ineln-package-[a-z0-9]+$/i);
    assert.equal(realpathSync.native(root), root);
    // Remove only the reparse points we created, before walking the temp tree.
    for (const [link, target] of links.reverse()) {
      owned(link);
      assert.ok(lstatSync(link).isSymbolicLink());
      assert.equal(realpathSync.native(link), target);
      unlinkSync(link);
    }
    rmSync(root, {recursive:true, maxRetries:4});
  });
  function junction(link, target) {
    owned(link);
    owned(target);
    assert.equal(realpathSync.native(target), target);
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    links.push([link, target]);
  }
  function move(from, to) {
    owned(from);
    owned(to);
    assert.equal(realpathSync.native(from), from);
    assert.equal(existsSync(to), false);
    renameSync(from, to);
  }
  const workspace = initialize(path.join(root, '工作区 A'));
  const output = path.join(root, '本地包 空格');
  const directory = path.join(output, 'ineln');
  const cwd = path.join(root, '不相关的目录');
  mkdirSync(cwd);
  const prepare = (params = {}) => prepareWorkBuddy({workspace, output, ...params});
  // No shell, inherited npm hooks, real preferences, network or WorkBuddy.
  const run = (args, input = '') => {
    const env = {HOME:cwd, USERPROFILE:cwd, APPDATA:cwd, LOCALAPPDATA:cwd, TEMP:root, TMP:root, TMPDIR:root,
      NODE_PATH:'', NODE_OPTIONS:''};
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    const child = spawnSync(process.execPath, args, {cwd, env, input, encoding:'utf8', windowsHide:true,
      timeout:15000, maxBuffer:1024*1024});
    assert.ifError(child.error);
    assert.equal(child.signal, null);
    for (const text of [child.stdout, child.stderr]) {
      assert.ok(!text.includes(marker));
      assert.ok(!text.includes(path.basename(root)));
    }
    return child;
  };
  function launch(input, extra = []) {
    const config = json(path.join(directory, 'mcp.json'));
    assert.deepEqual(Object.keys(config.mcpServers), ['ineln']);
    const server = config.mcpServers.ineln;
    assert.deepEqual(server, {type:'stdio', command:'node',
      args:['--disable-warning=ExperimentalWarning', entry], env:{NODE_OPTIONS:'', NODE_PATH:''}});
    const args = server.args.map(arg=>arg.replace('${PLUGIN_ROOT}',()=>directory));
    return run([...args, ...extra], input);
  }
  function blocked(extra) {
    const child = launch(JSON.stringify({jsonrpc:'2.0', method:'ping', id:1})+'\n', extra);
    assert.equal(child.status, 1);
    assert.equal(child.stdout, '');
    assert.match(child.stderr, /绑定/);
    assert.doesNotMatch(child.stderr, /\.mjs|\.sqlite|[a-z]:\\|node:/i);
  }
  return {root, workspace, output, directory, cwd, prepare, junction, move, run, launch, blocked};
}

function inventory(dir) {
  const result = new Map();
  function visit(relative) {
    for (const item of readdirSync(path.join(dir, relative), {withFileTypes:true})) {
      const name = path.posix.join(relative, item.name);
      assert.equal(item.isSymbolicLink(), false);
      if (item.isDirectory()) {visit(name); continue;}
      const file = path.join(dir, name);
      const info = lstatSync(file, {bigint:true});
      assert.ok(info.isFile() && info.nlink === 1n);
      assert.equal(readFileSync(file).includes(marker), false, name);
      result.set(name, [info.ino, info.size, info.mtimeNs]);
    }
  }
  visit('');
  return result;
}

test('generated WorkBuddy folder is a fixed runtime copy, with a local binding and a non-writing second run', t => {
  const {root, workspace, output, directory, cwd, prepare, run} = fixture(t);
  for (const file of ['投递/待处理.md','本机数据/配置/key.json','本机数据/复核原件/纸片.docx',
    '本机数据/工作台/附件.txt','eln_connector/src/workbuddy-mcp.mjs','.env','backup.sqlite']) {
    put(path.join(workspace, file));
  }
  put(path.join(output, '保留.txt'));
  const args = [cli, '--workspace', path.relative(cwd, workspace), '--out', path.relative(cwd, output)];
  const first = run(args);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /已生成/);
  const files = inventory(directory);
  assert.deepEqual([...files.keys()].sort(), [manifestName, bindingName, 'README.md', 'mcp.json',
    'ai.workbuddy/assets/icon.svg','skills/ineln/SKILL.md','scripts/binding.mjs','scripts/start.mjs',
    ...workbuddyFiles.map(file=>'scripts/'+file)].sort());
  for (const file of workbuddyFiles) {
    assert.match(file, /^(?:src\/[\w.-]+\.(?:mjs|ps1)|src\/macos-imaging\.js|launcher\/keychain\.js|ui\/[\w.-]+\.(?:html|css|js)|prompts\/(?:agent\.md|eln-organize\/SKILL\.md)|examples\/synthetic-handwriting\.png)$/);
    assert.doesNotMatch(file, /ineln-mcp-server|\.test\./i);
    const data = readFileSync(path.join(directory, 'scripts', file));
    assert.ok(readFileSync(path.resolve(import.meta.dirname, '..', file)).equals(data));
    if (!/\.m?js$/.test(file)) continue;
    // Review is opened lazily. Its dependencies should be present without
    // ever starting a browser, GUI, HTTP listener or account lookup here.
    const imports = /\b(?:from\s+|import\s*(?:\(\s*)?)['"](\.{1,2}\/[^'"]+\.m?js)['"]/g;
    for (const [, specifier] of data.toString().matchAll(imports)) {
      const target = path.posix.join('scripts', path.posix.dirname(file), specifier);
      assert.ok(files.has(target), file+' imports missing '+target);
    }
  }
  const manifest = json(path.join(directory, manifestName));
  assert.equal(manifest.name, 'ineln');
  assert.equal(manifest.version, appVersion);
  const extension = manifest.extensions['ai.workbuddy'];
  assert.equal(extension.display.displayName.zh, '鹰谷记录');
  assert.deepEqual(extension.connectors.map(c=>[c.id,c.name,c.provider]), [['ineln.ineln','ineln','ineln']]);
  const binding = json(path.join(directory, bindingName));
  assert.deepEqual(Object.keys(binding).sort(), ['anchor','base','format','workspace']);
  assert.equal(binding.format, 'ineln-workbuddy-v1');
  assert.match(binding.anchor, /^[a-f0-9]{64}$/);
  const relative = path.relative(userInfo().homedir, workspace);
  const home = !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..';
  assert.equal(binding.base, home?'home':'absolute');
  assert.equal(binding.workspace, home?relative:workspace);
  assert.deepEqual(prepare(), {directory, base:binding.base, created:false});
  const again = run(args);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /已核对/);
  assert.deepEqual(inventory(directory), files);
  assert.deepEqual(readdirSync(output).sort(), ['ineln','保留.txt']);
  assert.equal(readFileSync(path.join(output,'保留.txt'),'utf8'), marker);
  assert.deepEqual(readdirSync(cwd), []);
  assert.equal(existsSync(path.join(root,'.workbuddy')), false);
});

test('real Node stdio from another cwd advertises 11 local tools and two resources and only reads the bound queue', t => {
  const {workspace, cwd, prepare, launch} = fixture(t);
  const db = openLibrary(workspace);
  try {
    function add(title, protect = false) {
      const data = Buffer.from('# '+title+'\n## 实验操作\n排列纸片。\n## 结果与讨论\n'+marker);
      return importGroup(db, [{name:title+'.md', data}], {origin:protect?'reference':'manual', protect}).entry;
    }
    const pending = add('纸条甲');
    const reference = add('纸条乙', true);
    const untouched = path.join(db.paths.inbox, '尚未收取.md');
    put(untouched);
    put(path.join(workspace,'本机数据','配置','credentials.json'));
    put(path.join(workspace,'eln_connector','src','workbuddy-mcp.mjs'));
    const snapshot = () => [db.list(), db.history(pending.id), db.history(reference.id)];
    const before = snapshot();
    assert.equal(prepare().created, true);
    const input = [
      rpc(1,'initialize',{protocolVersion:'2025-06-18', capabilities:{}, clientInfo:{name:'paper',version:'1'}}),
      rpc(undefined,'notifications/initialized'), rpc(2,'tools/list'), rpc(3,'resources/list'),
      rpc(4,'tools/call',{name:'eln_queue', arguments:{}}),
      rpc(5,'tools/call',{name:'eln_queue', arguments:{workspace:cwd}}),
    ].map(message=>JSON.stringify(message)+'\n').join('');
    const child = launch(input);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stderr, '');
    assert.doesNotMatch(child.stdout, /纸条乙|尚未收取|\.sqlite|\.mjs|file:\/\/|[a-z]:\\\\/i);
    const frames = child.stdout.trimEnd().split(/\r?\n/).map(line=>JSON.parse(line));
    assert.deepEqual(frames.map(f=>f.id), [1,2,3,4,5]);
    assert.ok(frames.every(f=>f.jsonrpc==='2.0' && !f.error));
    const [hello, {tools}, {resources}, reply, invalid] = frames.map(f=>f.result);
    assert.deepEqual(hello.serverInfo, {name:'ineln',version:appVersion});
    assert.deepEqual(tools.map(tool=>tool.name).sort(), expectedTools);
    for (const tool of tools) {
      assert.equal(tool.annotations.openWorldHint, false);
      assert.equal(tool.annotations.destructiveHint, false);
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.doesNotMatch(JSON.stringify(tool.inputSchema), /"(?:workspace|path|url|apiKey|password|publish|bookId)":/i);
    }
    assert.equal(tools.find(tool=>tool.name==='eln_queue').annotations.readOnlyHint, true);
    assert.deepEqual(resources.map(r=>r.uri).sort(), ['ui://ineln/arrival.html','ui://ineln/review.html']);
    assert.ok(resources.every(r=>r.mimeType==='text/html;profile=mcp-app'));
    assert.equal(reply.isError, false);
    assert.deepEqual(JSON.parse(reply.content[0].text), reply.structuredContent);
    const queue = reply.structuredContent;
    assert.equal(queue.total, 1);
    assert.equal(queue.pending, 1);
    assert.deepEqual(queue.items.map(({id,v})=>({id,v})), [{id:pending.id,v:1}]);
    assert.equal(invalid.isError, true);
    assert.equal(invalid.structuredContent, undefined);
    assert.deepEqual(snapshot(), before);
    assert.equal(readFileSync(untouched,'utf8'), marker);
    assert.deepEqual(readdirSync(cwd), []);
  } finally {db.close();}
});

test('a plugin bound before the first trash move restarts and can be repackaged with the upgraded library', t => {
  const {root, workspace, prepare, launch} = fixture(t);
  assert.equal(prepare().created, true);
  const db = openLibrary(workspace);
  try {
    const data = Buffer.from('# 纸条甲\n## 实验操作\n排列纸片。\n## 结果与讨论\n'+marker);
    const {id} = importGroup(db, [{name:'纸条甲.md', data}], {origin:'manual'}).entry;
    const {head, life} = db.record(id);
    db.trash(id, head, db.trashPreview(id, head, life).stamp);
  } finally {db.close();}
  const file = path.join(workspace,'本机数据','工作台','记录库.sqlite');
  const check = new DatabaseSync(file, {readOnly:true});
  try {assert.equal(check.prepare('PRAGMA user_version').get().user_version, 2);} finally {check.close();}
  const before = readFileSync(file);
  const child = launch([
    rpc(1,'initialize',{protocolVersion:'2025-06-18', capabilities:{}, clientInfo:{name:'paper',version:'1'}}),
    rpc(undefined,'notifications/initialized'), rpc(2,'tools/list'),
    rpc(3,'tools/call',{name:'eln_queue', arguments:{all:true}}),
  ].map(message=>JSON.stringify(message)+'\n').join(''));
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  const [hello, list, queue] = child.stdout.trimEnd().split(/\r?\n/).map(line=>JSON.parse(line).result);
  assert.deepEqual(hello.serverInfo, {name:'ineln', version:appVersion});
  assert.deepEqual(list.tools.map(tool=>tool.name).sort(), expectedTools);
  assert.equal(queue.isError, false);
  assert.deepEqual(queue.structuredContent.items, []);
  assert.equal(prepare().created, false);
  assert.equal(prepare({output:path.join(root,'升级后打包')}).created, true);
  assert.deepEqual(readFileSync(file), before);
});

test('packaging and startup reject unknown library versions and missing or malformed trash tables', t => {
  const {workspace, prepare, blocked} = fixture(t);
  prepare();
  const file = path.join(workspace,'本机数据','工作台','记录库.sqlite');
  for (const sql of [
    'PRAGMA user_version=0',
    'PRAGMA user_version=3',
    'PRAGMA user_version=2',
    'CREATE TABLE record_trash(id TEXT PRIMARY KEY, removed INTEGER, epoch TEXT) STRICT',
    'PRAGMA user_version=1',
  ]) {
    const db = new DatabaseSync(file);
    try {db.exec(sql);} finally {db.close();}
    assert.throws(()=>prepare(), sql);
    blocked();
  }
});

test('uninitialized roots, protected output locations and conflicting CLI flags are rejected without creating files', t => {
  const {root, workspace, output, prepare, run} = fixture(t);
  const empty = path.join(root,'未初始化');
  mkdirSync(empty);
  assert.throws(()=>prepare({workspace:empty}));
  assert.deepEqual(readdirSync(empty), []);
  mkdirSync(path.join(empty,'本机数据','工作台'), {recursive:true});
  assert.throws(()=>prepare({workspace:empty}));
  assert.deepEqual(readdirSync(path.join(empty,'本机数据','工作台')), []);
  const blank=path.join(empty,'本机数据','工作台','记录库.sqlite');
  writeFileSync(blank,'',{flag:'wx'});
  assert.throws(()=>prepare({workspace:empty}));
  assert.equal(readFileSync(blank).length,0);
  assert.equal(existsSync(output), false);
  for (const folder of ['投递','本机数据/工作台','本机数据/配置','eln_connector']) {
    const target = path.join(workspace, folder, '不应创建');
    assert.throws(()=>prepare({output:target}));
    assert.equal(existsSync(target), false);
  }
  for (const args of [
    ['--workspace',empty,'--out',output],
    ['--workspace',workspace,'--workspace',workspace,'--out',output],
    ['--workspace',workspace,'--out',output,'--register',marker],
  ]) {
    const result = run([cli,...args]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /生成失败/);
    assert.equal(existsSync(output), false);
  }
});

test('generation never overwrites extra contents, local edits or a package bound to another workspace', t => {
  const {root, workspace, directory, prepare} = fixture(t);
  const other = initialize(path.join(root, '工作区 B'));
  prepare();
  const original = inventory(directory);
  assert.throws(()=>prepare({workspace:other}));
  assert.deepEqual(inventory(directory), original);
  const extra = path.join(directory,'scripts','额外目录','私人.txt');
  put(extra);
  assert.throws(()=>prepare());
  assert.equal(readFileSync(extra,'utf8'), marker);
  const newOutput = path.join(workspace,'本机数据','WorkBuddy');
  const copy = prepare({output:newOutput});
  assert.equal(copy.created, true);
  assert.equal(copy.directory, path.join(newOutput,'ineln'));
  assert.deepEqual([...inventory(copy.directory).keys()], [...original.keys()]);
  const file = path.join(copy.directory,'scripts','src','workbuddy-mcp.mjs');
  writeFileSync(file, marker);
  assert.throws(()=>prepare({output:newOutput}));
  assert.equal(readFileSync(file,'utf8'), marker);
});

test('a changed binding, injected startup options and replaced same-name workspace all fail closed before RPC', t => {
  const {root, workspace, directory, prepare, move, blocked} = fixture(t);
  prepare();
  blocked(['--workspace',workspace]);
  const binding = path.join(directory, bindingName);
  const original = readFileSync(binding);
  const data = JSON.parse(original);
  const other = initialize(path.join(root,'其他工作区'));
  const value = data.base==='home'?path.relative(userInfo().homedir,other):other;
  for (const text of [
    JSON.stringify({...data, anchor:'0'.repeat(64)}),
    JSON.stringify({...data, workspace:value}),
    JSON.stringify({...data, workspace:[data.workspace,'..',path.basename(workspace)].join(path.sep)}),
    JSON.stringify({...data, script:path.join(workspace,marker)}),
    JSON.stringify({...data, format:'unrelated'}),
    '{"workspace":',' '.repeat(65537),
  ]) {
    writeFileSync(binding,text);
    blocked();
    assert.throws(()=>prepare());
    assert.equal(readFileSync(binding,'utf8'),text);
  }
  writeFileSync(binding,original);
  assert.equal(prepare().created,false);
  move(workspace,path.join(root,'原工作区'));
  initialize(workspace);
  blocked();
  assert.throws(()=>prepare());
  assert.deepEqual(readFileSync(binding),original);
});

test('directory junctions and hard-linked bindings or databases cannot silently redirect an existing installation', t => {
  const {root, workspace, directory, prepare, junction, move, blocked} = fixture(t);
  prepare();
  const alias = path.join(root,'工作区别名');
  junction(alias,workspace);
  assert.throws(()=>prepare({workspace:alias,output:path.join(root,'别名包')}));
  assert.throws(()=>prepare({output:path.join(alias,'不应创建')}));
  assert.equal(existsSync(path.join(workspace,'不应创建')),false);
  const data = path.join(workspace,'本机数据');
  const database = path.join(data,'工作台','记录库.sqlite');
  for (const original of [path.join(directory,bindingName),database]) {
    const duplicate = path.join(root,'第二个链接');
    linkSync(original,duplicate);
    assert.throws(()=>prepare());
    blocked();
    unlinkSync(duplicate);
    assert.equal(prepare().created,false);
  }
  const relocated = path.join(root,'移动后的数据');
  move(data,relocated);
  junction(data,relocated);
  assert.throws(()=>prepare());
  blocked();
  assert.deepEqual(readdirSync(path.join(relocated,'工作台')).filter(name=>name.endsWith('.sqlite')),['记录库.sqlite']);
});
