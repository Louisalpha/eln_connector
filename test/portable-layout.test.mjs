import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildPortableDist, parseBuildArgs, PORTABLE_SOURCES } from '../scripts/build-portable-dist.mjs';

const testDir = fileURLToPath(new URL('.', import.meta.url));
const projectRoot = path.resolve(testDir, '..');
const nodeFixture = path.join(testDir, 'fixtures', 'synthetic-input.txt');
const compilerFixture = path.join(testDir, 'fixtures', 'synthetic-grid.json');

test('source checkout entry points work independently of portable artifacts', async () => {
  const [pkgFile, readme, batch, ignore] = await Promise.all(['package.json','README.md','启动源码工作台.bat','.gitignore']
    .map(name=>readFile(path.join(projectRoot,name),'utf8')));
  const pkg = JSON.parse(pkgFile);
  assert.equal(pkg.type,'module');
  assert.equal(pkg.scripts.start,'node src/local-gui-server.mjs --open');
  assert.equal(pkg.scripts.serve,'node src/local-gui-server.mjs');
  assert.equal(pkg.scripts.mcp,'node src/ineln-mcp-server.mjs');
  assert.equal(pkg.scripts.test,'node --test --test-isolation=none test/*.test.mjs');
  assert.equal(pkg.scripts['build:portable'],'node scripts/build-portable-dist.mjs');
  assert.match(batch,/^@echo off\r\nchcp 65001/);
  assert.match(batch,/src\\local-gui-server\.mjs" --open/);
  assert.match(batch,/%USERPROFILE%\\\.cache\\codex-runtimes/);
  for (const filename of ['src/pdf-record-compiler.mjs','src/record-blocks.mjs','src/runtime-logger.mjs','prompts/agent.md','src/record-tools.mjs','prompts/eln-organize/SKILL.md']) {
    assert.ok(PORTABLE_SOURCES.includes(filename));
    await access(path.join(projectRoot,filename));
  }
  assert.match(readme,/启动源码工作台\.bat/);
  assert.match(readme,/prompts\/agent\.md/);
  for (const pattern of ['dist/','.ineln-*','*.cookie*','*.dpapi*','node_modules/']) assert.ok(ignore.includes(pattern));
});

test('portable build, Windows launcher and user guide agree on the UTF-8 executable name', async () => {
  const [build, batch, guide] = await Promise.all([
    '../scripts/build-portable-dist.ps1', '../launcher/启动鹰谷实验记录助手.bat', '../docs/使用说明-发给同门.md',
  ].map(relative => readFile(new URL(relative, import.meta.url), 'utf8')));
  assert.equal(build.charCodeAt(0), 0xfeff); // Windows PowerShell 5.1 recognizes UTF-8 through the BOM.
  const name = '鹰谷实验记录助手.exe';
  assert.ok(build.includes("$launcherName = '" + name + "'"));
  assert.ok(batch.startsWith('@echo off\r\nchcp 65001 >nul\r\n'));
  assert.ok(batch.split('\r\n').includes('start "" "%~dp0' + name + '"'));
  assert.ok(guide.includes('`' + name + '`'));
  assert.doesNotMatch(build, /(?:Remove-Item|\brm|\brd|\bdel)\s+[^\r\n}]*(?:-Recurse|-rf\b|\/s\b|\*)/i);
  for (const match of build.matchAll(/\bRemove-Item\b([^}\r\n]*)/gi)) assert.match(match[1], /^ -LiteralPath /);
  assert.match(build, /Get-ChildItem -LiteralPath \$destination -Recurse -Force -File/);
});

test('Node packaging uses the same project files and single-file cleanup as the Windows build', async () => {
  const [powershell, node] = await Promise.all(['ps1', 'mjs'].map(ext =>
    readFile(new URL('../scripts/build-portable-dist.' + ext, import.meta.url), 'utf8')));
  const sourceBlock = powershell.match(/^\$sources\s*=\s*@\(([\s\S]*?)^\)/m);
  assert.ok(sourceBlock, 'PowerShell package source list');
  const expected = Array.from(sourceBlock[1].matchAll(/'([^']+)'/g), match => match[1].replaceAll('\\', '/'));
  assert.equal(new Set(expected).size, 25);
  assert.ok(PORTABLE_SOURCES.includes('src/record-sections.mjs'));
  assert.deepEqual(PORTABLE_SOURCES.map(file => file.replaceAll('\\', '/')).sort(), expected.sort());
  assert.ok(node.includes('鹰谷实验记录助手.exe'));
  assert.doesNotMatch(node, /\b(?:rm(?:Sync)?|rmdir)\s*\(/);
  for (const match of node.matchAll(/\brmdirSync\s*\(([^)]*)\)/g)) assert.doesNotMatch(match[1], /,|recursive/);
  assert.doesNotMatch(node, /(?:Remove-Item\b[^\r\n]*-Recurse|\brm\s+-rf\b|\b(?:rd|del)\s+\/s\b)/i);
});

test('portable CLI anchors defaults and relative overrides at the project and rejects unknown or incomplete options', () => {
  assert.deepEqual(parseBuildArgs([]), {
    nodePath:process.execPath, outDir:path.join(projectRoot, 'dist', '鹰谷实验记录助手-便携版'),
  });
  assert.deepEqual(parseBuildArgs(['--out-dir', 'fixture output', '--node-path', 'fixture runtime/node.exe']), {
    nodePath:path.join(projectRoot, 'fixture runtime', 'node.exe'), outDir:path.join(projectRoot, 'fixture output'),
  });
  assert.throws(() => parseBuildArgs(['--unknown']), /--unknown/);
  assert.deepEqual(parseBuildArgs(['--update']), {...parseBuildArgs([]), update:true});
  for (const args of [['--out-dir'], ['--node-path'], ['--node-path', '--out-dir', 'folder']]) {
    assert.throws(() => parseBuildArgs(args));
  }
});

test('update refuses any unlisted file, directory, or directory junction before changing known files', async () => {
  const outDir = await mkdtemp(path.join(testDir, '.portable-update-'));
  const known = path.join(outDir, '鹰谷实验记录助手.exe');
  const opts = {nodePath:nodeFixture, outDir, update:true};
  try {
    await writeFile(known, 'old fictional launcher');
    for (const name of ['personal.docx', 'layout.cookie', 'credentials.dpapi.json', 'paper.txt']) {
      const unexpected = path.join(outDir, name);
      await writeFile(unexpected, 'synthetic');
      try {
        assert.throws(() => buildPortableDist(opts, preflight(projectRoot)), /清单/);
        assert.equal(await readFile(unexpected, 'utf8'), 'synthetic');
      } finally { await unlink(unexpected); }
    }
    const emptyFolder = path.join(outDir, 'extra');
    await mkdir(emptyFolder);
    try { assert.throws(() => buildPortableDist(opts, preflight(projectRoot)), /清单/); }
    finally { await rmdir(emptyFolder); }
    const junction = path.join(outDir, 'src');
    await symlink(testDir, junction, 'junction');
    try { assert.throws(() => buildPortableDist(opts, preflight(projectRoot)), /清单/); }
    finally { await unlink(junction); }
    assert.deepEqual(await readdir(outDir), ['鹰谷实验记录助手.exe']);
    assert.equal(await readFile(known,'utf8'), 'old fictional launcher');
  } finally {
    await unlink(known);
    await rmdir(outDir);
  }
});

test('update restores its old files on a simulated compile failure, then updates the fictional installation', async () => {
  const root = await mkdtemp(path.join(testDir, '.portable-fictional-'));
  const outDir = path.join(root, 'output');
  const files = [], dirs = [];
  const batch = '启动鹰谷实验记录助手.bat', exe = '鹰谷实验记录助手.exe';
  const names = [...PORTABLE_SOURCES, 'runtime/node.exe', batch, exe];
  try {
    for (const dir of ['src', 'launcher', 'ui', 'docs', 'prompts', 'prompts/eln-organize', 'output', 'output/src']) {
      const full = path.join(root, dir);
      await mkdir(full);
      dirs.push(full);
    }
    for (const relative of [...PORTABLE_SOURCES, 'launcher/' + batch, 'launcher/InELNAssistantLauncher.cs']) {
      const file = path.join(root, relative);
      await writeFile(file, 'fixture source ' + relative);
      files.push(file);
    }
    for (const name of [exe, PORTABLE_SOURCES[0]]) {
      const file = path.join(outDir, name);
      await writeFile(file, 'old ' + name);
      files.push(file);
    }
    const options = {nodePath:nodeFixture, outDir, update:true};
    let failCompile = true;
    const deps = {...preflight(root), execFileSync(program, args) {
      if (program === nodeFixture) return 'v24.0.0';
      assert.equal(program, compilerFixture);
      const file = args.find(arg => arg.startsWith('/out:')).slice(5);
      writeFileSync(file, 'fixture compiled');
      if (failCompile) throw new Error('synthetic compile failure');
    }};
    assert.throws(() => buildPortableDist(options, deps), /synthetic compile failure/);
    assert.deepEqual((await readdir(outDir)).sort(), ['src', exe]);
    for (const name of [exe, PORTABLE_SOURCES[0]]) assert.equal(await readFile(path.join(outDir,name),'utf8'), 'old ' + name);
    failCompile = false;
    assert.equal(buildPortableDist(options, deps), outDir);
    for (const name of names.filter(name => ![exe, PORTABLE_SOURCES[0]].includes(name))) files.push(path.join(outDir, name));
    for (const dir of ['ui','runtime','docs','prompts','prompts/eln-organize']) dirs.push(path.join(outDir,dir));
    assert.equal(await readFile(path.join(outDir,exe),'utf8'), 'fixture compiled');
    assert.equal(await readFile(path.join(outDir,PORTABLE_SOURCES[0]),'utf8'), 'fixture source ' + PORTABLE_SOURCES[0]);
    assert.deepEqual((await readdir(outDir)).sort(), ['docs','prompts','runtime','src','ui',batch,exe].sort());
    await Promise.all(names.map(name => access(path.join(outDir, name))));
  } finally {
    for (const file of files) await unlink(file);
    for (const dir of dirs.reverse()) await rmdir(dir);
    await rmdir(root);
  }
});

function preflight(root, version = 'v24.0.0') {
  return {
    projectRoot:root, compiler:compilerFixture,
    execFileSync(file, args) {
      assert.equal(file, nodeFixture, 'preflight must stop before compiling');
      assert.deepEqual(args, ['--version']);
      return version + '\n';
    },
  };
}

test('nonempty portable output is rejected with its original file intact', async () => {
  const outDir = await mkdtemp(path.join(testDir, '.portable-output-'));
  const original = path.join(outDir, 'paper.txt');
  try {
    await writeFile(original, 'fictional paper model');
    assert.throws(() => buildPortableDist({nodePath:nodeFixture, outDir}, preflight(projectRoot)), /空|empty/i);
    assert.deepEqual(await readdir(outDir), ['paper.txt']);
    assert.equal(await readFile(original, 'utf8'), 'fictional paper model');
  } finally {
    await unlink(original);
    await rmdir(outDir);
  }
});

test('a concurrent update cannot claim a fresh build, and compile failure releases the lock before cleaning its parents', async () => {
  const sandbox = await mkdtemp(path.join(testDir, '.portable-lock-'));
  const outDir = path.join(sandbox,'new parent','portable');
  const options = {nodePath:nodeFixture, outDir};
  const deps = preflight(projectRoot);
  try {
    assert.throws(() => buildPortableDist(options, {...deps, execFileSync(file,args) {
      if (file === nodeFixture) return deps.execFileSync(file,args);
      assert.equal(file,compilerFixture);
      const exe = args.find(arg => arg.startsWith('/out:')).slice(5);
      writeFileSync(exe,'compiling fixture');
      assert.throws(() => buildPortableDist({...options,update:true},deps), /清单|正在构建|占用/);
      assert.equal(readFileSync(exe,'utf8'),'compiling fixture');
      throw new Error('fixture compile interrupted');
    }}), /fixture compile interrupted/);
    assert.deepEqual(await readdir(sandbox),[]);
  } finally {
    await rmdir(sandbox);
  }
});

test('missing package input or wrong Node version leaves the requested output absent', async () => {
  const sandbox = await mkdtemp(path.join(testDir, '.portable-input-'));
  const outDir = path.join(sandbox, 'new output');
  const options = {nodePath:nodeFixture, outDir};
  try {
    const missingSource = path.join(sandbox, 'empty project');
    await mkdir(missingSource);
    try {
      assert.throws(() => buildPortableDist(options, preflight(missingSource)), /缺少|缺失|不存在|找不到|missing|ENOENT/i);
      await assert.rejects(access(outDir), {code:'ENOENT'});
    } finally {
      await rmdir(missingSource);
    }
    assert.throws(() => buildPortableDist(options, preflight(projectRoot, 'v23.0.0')), /v24/);
    await assert.rejects(access(outDir), {code:'ENOENT'});
  } finally {
    await rmdir(sandbox);
  }
});
