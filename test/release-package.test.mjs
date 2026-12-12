import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync,
  statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';
import { PORTABLE_SOURCES } from '../scripts/build-portable-dist.mjs';
import { createZipBuffer, inspectZipBuffer, packageRelease, parseReleaseArgs } from '../scripts/package-release.mjs';

const testDir = fileURLToPath(new URL('.', import.meta.url));
const projectRoot = path.resolve(testDir, '..');
const folder = '鹰谷实验记录助手-便携版';
const launcher = '鹰谷实验记录助手.exe';
const batch = '启动鹰谷实验记录助手.bat';
const portableFiles = [...PORTABLE_SOURCES, 'runtime/node.exe', launcher, batch];
const releaseVersion = '1.1.0';
const zipName = '鹰谷实验记录助手-v' + releaseVersion + '-win-x64-便携版.zip';
const checksumName = zipName + '.sha256';
const notesName = 'RELEASE_NOTES-v' + releaseVersion + '.md';

function inflated(zip, entry) {
  const bytes = zip.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
  if (entry.method === 0) return bytes;
  assert.equal(entry.method, 8);
  return inflateRawSync(bytes);
}

test('release ZIP preserves Chinese paths, empty files and binary bytes in Windows-compatible UTF-8 headers', () => {
  const mtime = new Date('2025-09-18T12:34:56Z');
  const entries = [
    {name:folder + '/' + launcher, data:Buffer.from([77,90,0,255,137,0]), mtime},
    {name:folder + '/docs/使用说明-发给同门.md', data:Buffer.from('虚构纸片记录\n'), mtime},
    {name:folder + '/说明/补充/空文件.txt', data:Buffer.alloc(0), mtime},
    {name:folder + '/test/校验.txt', data:Buffer.from('123456789'), mtime},
  ];
  const zip = createZipBuffer(entries);
  assert.deepEqual(createZipBuffer([...entries].reverse()),zip);
  const decoded = inspectZipBuffer(zip);
  assert.deepEqual(decoded.map(e=>e.name).sort(),entries.map(e=>e.name).sort());

  // Also read the wire headers independently of the release script's inspector.
  const end = zip.length - 22;
  assert.equal(zip.readUInt32LE(end),0x06054b50);
  assert.equal(zip.readUInt16LE(end+8),entries.length);
  assert.equal(zip.readUInt16LE(end+10),entries.length);
  const centralStart = zip.readUInt32LE(end+16);
  assert.equal(zip.readUInt32LE(end+12),end-centralStart);
  let cursor = centralStart;
  for (const entry of decoded) {
    assert.equal(zip.readUInt32LE(cursor),0x02014b50);
    const flags = zip.readUInt16LE(cursor+8);
    assert.equal(flags & 0x0800,0x0800);
    const length = zip.readUInt16LE(cursor+28);
    const rawName = zip.subarray(cursor+46,cursor+46+length);
    const name = rawName.toString('utf8');
    assert.equal(entry.name,name);
    assert.ok(name.startsWith(folder+'/'));
    assert.ok(!name.includes('\\'));
    const original = entries.find(e=>e.name===name).data;
    assert.deepEqual(rawName,Buffer.from(name,'utf8'));
    assert.deepEqual(inflated(zip,entry),original);
    assert.equal(entry.size,original.length);
    assert.equal(entry.crc32,crc32(original) >>> 0);
    if (name.endsWith('校验.txt')) assert.equal(entry.crc32,0xcbf43926);
    assert.equal(zip.readUInt32LE(cursor+16),entry.crc32);
    assert.equal(zip.readUInt32LE(cursor+20),entry.compressedSize);
    assert.equal(zip.readUInt32LE(cursor+24),entry.size);
    assert.equal(zip.readUInt16LE(cursor+10),entry.method);
    assert.equal(entry.flags,flags);
    assert.equal(zip.readUInt32LE(cursor+42),entry.localOffset);

    const header = entry.localOffset;
    assert.equal(zip.readUInt32LE(header),0x04034b50);
    assert.equal(zip.readUInt16LE(header+6),flags);
    assert.equal(zip.readUInt16LE(header+8),entry.method);
    assert.equal(zip.readUInt16LE(header+4),zip.readUInt16LE(cursor+6));
    assert.ok(zip.readUInt16LE(header+4)>=20);
    assert.equal(zip.readUInt32LE(header+10),zip.readUInt32LE(cursor+12)); // DOS time and date
    assert.ok((zip.readUInt16LE(header+12) & 31)>0);
    assert.equal(zip.readUInt32LE(header+14),entry.crc32);
    assert.equal(zip.readUInt32LE(header+18),entry.compressedSize);
    assert.equal(zip.readUInt32LE(header+22),original.length);
    assert.equal(zip.readUInt16LE(header+26),rawName.length);
    assert.deepEqual(zip.subarray(header+30,header+30+rawName.length),rawName);
    assert.equal(entry.dataOffset,header+30+rawName.length+zip.readUInt16LE(header+28));
    cursor += 46 + length + zip.readUInt16LE(cursor+30) + zip.readUInt16LE(cursor+32);
  }
  assert.equal(cursor,end);
  assert.throws(()=>inspectZipBuffer(zip.subarray(0,zip.length-1)));
  const damaged = Buffer.from(zip);
  damaged.writeUInt32LE((damaged.readUInt32LE(centralStart+16)^1) >>> 0,centralStart+16);
  assert.throws(()=>inspectZipBuffer(damaged));
  damaged.writeUInt32LE(damaged.readUInt32LE(centralStart+16),decoded[0].localOffset+14);
  assert.throws(()=>inspectZipBuffer(damaged)); // Both headers agree, but the payload still has its original CRC.
});

test('ZIP writer refuses misplaced entries, traversal and duplicate Windows names', () => {
  const data = Buffer.from('虚构纸片');
  for (const name of ['docs/折纸.md',folder+'/../折纸.md',folder+'/docs\\折纸.md']) {
    assert.throws(()=>createZipBuffer([{name,data}]));
  }
  assert.throws(()=>createZipBuffer([{name:folder+'/docs/A.md',data},{name:folder+'/docs/a.md',data}]));
});

test('release command reads its package version and rejects incomplete, unknown and unsafe arguments', () => {
  const pkg = JSON.parse(readFileSync(path.join(projectRoot,'package.json'),'utf8'));
  assert.equal(pkg.version,releaseVersion);
  assert.equal(pkg.scripts['release:pack'],'node scripts/package-release.mjs');
  assert.deepEqual(parseReleaseArgs([]),{version:pkg.version,outDir:path.join(projectRoot,'dist'),nodePath:process.execPath});
  const outDir = path.join(testDir,'拟发布目录');
  const nodePath = path.join(testDir,'fixture node.exe');
  const candidateVersion = releaseVersion + '-rc.1';
  assert.deepEqual(parseReleaseArgs(['--node-path',nodePath,'--out-dir',outDir,'--version',candidateVersion]),
    {version:candidateVersion,outDir,nodePath});
  for (const flag of ['--version','--out-dir','--node-path','--unknown']) assert.throws(()=>parseReleaseArgs([flag]));
  for (const version of ['', '../escape','..\\escape','1.0:stream','bad\nvalue','1.0 0']) {
    assert.throws(()=>parseReleaseArgs(['--version',version]));
  }
  assert.throws(()=>parseReleaseArgs(['--node-path','--version',releaseVersion]));
});

function buildFixture(t) {
  const root = mkdtempSync(path.join(testDir,'.test-release-'));
  const outDir = path.join(root,'release output');
  const portableDir = path.join(outDir,folder);
  const tmpDir = path.join(outDir,'.csc-tmp');
  const nodePath = path.join(root,'tools','fixture-node.exe');
  const compiler = path.join(root,'tools','fixture-csc.exe');
  const zipPath = path.join(outDir,zipName);
  const checksumPath = path.join(outDir,checksumName);
  const notesPath = path.join(outDir,notesName);
  const scratch = path.join(tmpDir,'virtual-compiler.tmp');
  const known = new Set([zipPath,checksumPath,notesPath,scratch,...portableFiles.map(name=>path.join(portableDir,name))]);
  const calls = [];
  function write(file,bytes) {
    known.add(file);
    mkdirSync(path.dirname(file),{recursive:true});
    writeFileSync(file,bytes);
  }
  t.after(()=>{
    const dirs = new Set([root]);
    for (const file of known) {
      const relative = path.relative(root,file);
      assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
      if (existsSync(file)) unlinkSync(file);
      for (let dir=path.dirname(file);dir!==root;dir=path.dirname(dir)) dirs.add(dir);
    }
    for (const dir of [...dirs].sort((a,b)=>b.length-a.length)) if (existsSync(dir)) rmdirSync(dir);
  });
  write(path.join(root,'package.json'),JSON.stringify({version:releaseVersion}));
  for (const name of [...PORTABLE_SOURCES,'launcher/'+batch,'launcher/InELNAssistantLauncher.cs']) {
    write(path.join(root,name),'虚构发布夹具 '+name+'\n');
  }
  write(nodePath,'MZ fixture runtime');
  write(compiler,'fixture compiler');
  const exeBytes = Buffer.from([77,90,0,17,255]);
  const fixture = {root,outDir,portableDir,tmpDir,zipPath,checksumPath,notesPath,write,calls,exeBytes};
  fixture.run = () => packageRelease({outDir,nodePath,version:releaseVersion},{
    projectRoot:root,compiler,
    execFileSync(file,args,opts) {
      assert.equal(opts.env.TEMP,tmpDir);
      assert.equal(opts.env.TMP,tmpDir);
      assert.ok(statSync(tmpDir).isDirectory());
      calls.push(file);
      if (file===nodePath) {
        assert.deepEqual(args,['--version']);
        assert.equal(opts.encoding,'utf8');
        return 'v24.0.0\n';
      }
      assert.equal(file,compiler);
      assert.equal(opts.cwd,root);
      assert.deepEqual(readdirSync(tmpDir),[]);
      const target = args.find(arg=>arg.startsWith('/out:')).slice(5);
      assert.equal(target,path.join(portableDir,launcher));
      write(scratch,'虚构临时数据');
      fixture.duringCompile?.();
      if (fixture.failCompile) throw new Error('虚构编译失败');
      writeFileSync(target,fixture.exeBytes);
    },
  });
  return fixture;
}

function checkPublished(fixture,result) {
  const {outDir,portableDir,tmpDir,zipPath,checksumPath,notesPath} = fixture;
  assert.deepEqual(readdirSync(outDir).sort(),[folder,zipName,checksumName,notesName].sort());
  assert.equal(existsSync(tmpDir),false);
  assert.equal(result.portableDir,portableDir);
  assert.equal(result.zipPath,zipPath);
  assert.equal(result.checksumPath,checksumPath);
  assert.equal(result.notesPath,notesPath);
  const archive = readFileSync(zipPath);
  const digest = createHash('sha256').update(archive).digest('hex');
  assert.equal(result.size,archive.length);
  assert.equal(result.sha256,digest);
  assert.equal(readFileSync(checksumPath,'utf8'),digest+'  '+zipName+'\n');
  const notes = readFileSync(notesPath,'utf8');
  for (const word of [zipName,digest,String(archive.length),launcher,'完整解压','双击']) assert.ok(notes.includes(word),word);
  const files = inspectZipBuffer(archive);
  assert.equal(files.length,portableFiles.length);
  assert.equal(result.entryCount,portableFiles.length);
  assert.deepEqual(files.map(e=>e.name).sort(),portableFiles.map(name=>folder+'/'+name).sort());
  for (const entry of files) {
    assert.equal(entry.flags & 0x0800,0x0800);
    const source = readFileSync(path.join(outDir,entry.name));
    assert.equal(entry.crc32,crc32(source) >>> 0);
    assert.equal(entry.size,source.length);
    assert.deepEqual(inflated(archive,entry),source);
  }
}

test('fresh build and in-place rebuild replace the three release artifacts with verified full archives', t=>{
  const f = buildFixture(t);
  const first = f.run();
  checkPublished(f,first);
  for (const target of [f.notesPath,f.checksumPath,f.zipPath]) writeFileSync(target,'虚构过期产物');
  const changed = PORTABLE_SOURCES[0];
  f.write(path.join(f.root,changed),'虚构第二版源文件');
  f.exeBytes = Buffer.from('MZ fixture release two');
  const second = f.run();
  checkPublished(f,second);
  assert.notEqual(first.sha256,second.sha256);
  assert.equal(f.calls.length,4);
  assert.deepEqual(readFileSync(path.join(f.portableDir,launcher)),f.exeBytes);
  assert.equal(readFileSync(path.join(f.portableDir,changed),'utf8'),'虚构第二版源文件');
});

test('empty portable destination is accepted and a failed compile leaves no compiler temporary files', t=>{
  const f = buildFixture(t);
  mkdirSync(f.portableDir,{recursive:true});
  f.failCompile = true;
  assert.throws(f.run,/虚构编译失败/);
  for (const file of [f.tmpDir,f.zipPath,f.checksumPath,f.notesPath]) assert.equal(existsSync(file),false);
  f.failCompile = false;
  checkPublished(f,f.run());
});

test('release rejects an executable without the MZ header', t=>{
  const f = buildFixture(t);
  f.exeBytes = Buffer.from('fixture compiler produced text');
  assert.throws(f.run,/MZ/);
  assert.equal(f.calls.length,2);
  for (const file of [f.tmpDir,f.zipPath,f.checksumPath,f.notesPath]) assert.equal(existsSync(file),false);
});

test('an invalid launcher from a repeat build preserves the installed launcher and all three release files', t=>{
  const f = buildFixture(t);
  const release = f.run();
  const paths = [path.join(f.portableDir,launcher),f.zipPath,f.checksumPath,f.notesPath];
  const before = paths.map(file=>readFileSync(file));
  f.exeBytes = Buffer.from('virtual second build produced an invalid executable');
  assert.throws(f.run,/MZ/);
  assert.deepEqual(paths.map(file=>readFileSync(file)),before);
  checkPublished(f,release);
});

test('compiler failure cleans nested temp files and unlinks a directory junction without following it', t=>{
  const f = buildFixture(t);
  const keep = path.join(f.root,'preserve','虚构纸片.txt');
  const link = path.join(f.tmpDir,'nested','paper-folder');
  f.write(keep,'虚构保留内容');
  f.duringCompile = () => {
    f.write(path.join(f.tmpDir,'nested','deeper','compiler.log'),'虚构日志');
    symlinkSync(path.dirname(keep),link,'junction');
  };
  f.failCompile = true;
  try {
    assert.throws(f.run,/虚构编译失败/);
    assert.equal(existsSync(f.tmpDir),false);
    assert.equal(readFileSync(keep,'utf8'),'虚构保留内容');
    assert.equal(existsSync(f.zipPath),false);
  } finally {
    if (existsSync(link)) unlinkSync(link);
  }
});

test('sensitive files remain untouched and prevent updating an existing portable folder', t=>{
  const f = buildFixture(t);
  for (const name of ['session.cookie','credentials.dpapi.json','虚构手稿.docx','旧稿.PDF','agent-override.md','ai-allowlist.json']) {
    const sensitive = path.join(f.portableDir,name);
    f.write(sensitive,'虚构本机文件');
    assert.throws(f.run);
    assert.equal(readFileSync(sensitive,'utf8'),'虚构本机文件');
    for (const output of [f.tmpDir,f.zipPath,f.checksumPath,f.notesPath]) assert.equal(existsSync(output),false);
    unlinkSync(sensitive);
  }
});

test('an occupied compiler temporary directory is left intact', t=>{
  const f = buildFixture(t);
  const marker = path.join(f.tmpDir,'existing.txt');
  f.write(marker,'虚构占用文件');
  assert.throws(f.run);
  assert.equal(readFileSync(marker,'utf8'),'虚构占用文件');
  assert.equal(existsSync(f.zipPath),false);
});

test('release scripts clean individual files and empty directories with native Node APIs', ()=>{
  const disallowed = [
    'rm'+'Sync',
    ['Remove','-Item\\b[^\\r\\n]*-Rec','urse'].join(''),
    ['\\br','m\\s+-','rf\\b'].join(''),
    ['\\b(?:d','el|r','d)\\s+\\/s\\b'].join(''),
    'Compress'+'-Archive',
  ];
  for (const file of ['package-release.mjs','release-zip.mjs']) {
    const source = readFileSync(new URL('../scripts/'+file,import.meta.url),'utf8');
    for (const pattern of disallowed) assert.doesNotMatch(source,new RegExp(pattern,'i'));
    for (const match of source.matchAll(/\brmdirSync\s*\(([^)]*)\)/g)) assert.doesNotMatch(match[1],/,|recursive/);
  }
});
