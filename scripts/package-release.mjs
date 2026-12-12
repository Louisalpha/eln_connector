import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  realpathSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32 } from 'node:zlib';
import { buildPortableDist, PORTABLE_SOURCES } from './build-portable-dist.mjs';
import { createZipBuffer, inspectZipBuffer, PORTABLE_FOLDER } from './release-zip.mjs';

export { createZipBuffer, inspectZipBuffer };

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const launcherName = '鹰谷实验记录助手.exe';
const manifest = new Set([...PORTABLE_SOURCES, launcherName, '启动鹰谷实验记录助手.bat', 'runtime/node.exe']);
const expectedCount = PORTABLE_SOURCES.length + 3;
const expectedDirs = new Set([...manifest].map(name => path.posix.dirname(name)));
const statIfPresent = filename => lstatSync(filename, {throwIfNoEntry:false});
const sha256Of = buffer => createHash('sha256').update(buffer).digest('hex');

function releaseOptions(options, root) {
  const version = options.version === undefined
    ? JSON.parse(readFileSync(path.join(root,'package.json'),'utf8')).version : options.version;
  if (typeof version !== 'string' || !/^[A-Za-z0-9]/.test(version) ||
      /[^A-Za-z0-9._-]/.test(version) || version.includes('..')) throw new Error('发布版本号无效。');
  function resolveFile(value) {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0') ||
        (process.platform === 'win32' && /^[a-z]:(?![\\/])/i.test(value))) throw new Error('请输入有效的项目相对路径或绝对路径。');
    return path.resolve(root,value);
  }
  return {version, outDir:resolveFile(options.outDir ?? 'dist'), nodePath:resolveFile(options.nodePath ?? process.execPath)};
}

export function parseReleaseArgs(argv) {
  const options = {};
  const keys = new Map([['--version','version'],['--out-dir','outDir'],['--node-path','nodePath']]);
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i], key = keys.get(flag);
    if (!key) throw new Error('未知参数：' + flag);
    const value = argv[++i];
    if (typeof value !== 'string' || !value.trim() || value.startsWith('--')) throw new Error(flag + ' 缺少参数值。');
    options[key] = value;
  }
  return releaseOptions(options,projectRoot);
}

function checkLauncher(filename) {
  if (!statIfPresent(filename)?.isFile()) throw new Error('缺少便携版启动器。');
  const bytes = readFileSync(filename);
  if (bytes[0] !== 0x4d || bytes[1] !== 0x5a) throw new Error('启动器缺少 MZ 文件头。');
}

function portableFiles(portableDir) {
  if (!statIfPresent(portableDir)?.isDirectory()) throw new Error('便携版目录无效。');
  const found = [];
  function walk(relativeDir) {
    for (const entry of readdirSync(path.join(portableDir,relativeDir), {withFileTypes:true})) {
      const name = path.posix.join(relativeDir,entry.name);
      if (/\.(?:cookie|dpapi|docx|pdf)(?:\.|$)|^(?:agent-override\.md|ai-allowlist\.json)$/i.test(entry.name)) {
        throw new Error('便携包包含禁止分发的文件：' + name);
      }
      if (entry.isDirectory() && expectedDirs.has(name)) walk(name);
      else if (entry.isFile() && manifest.has(name)) found.push(name);
      else throw new Error('便携包包含清单以外的条目：' + name);
    }
  }
  walk('');
  if (manifest.size !== expectedCount || found.length !== expectedCount) throw new Error('便携包文件清单不完整，应为 ' + expectedCount + ' 个文件。');
  return found.sort();
}

function verifyArchive(bytes, portableDir) {
  const remaining = new Set(portableFiles(portableDir).map(relative => PORTABLE_FOLDER + '/' + relative));
  const entries = inspectZipBuffer(bytes);
  if (entries.length !== expectedCount) throw new Error('ZIP 条目数应为 ' + expectedCount + '。');
  for (const entry of entries) {
    if (!remaining.delete(entry.name) || !(entry.flags & 0x0800)) throw new Error('ZIP 条目路径或 UTF-8 标记校验失败。');
    const source = readFileSync(path.join(portableDir,entry.name.slice(PORTABLE_FOLDER.length + 1)));
    if (entry.size !== source.length || entry.crc32 !== (crc32(source) >>> 0)) {
      throw new Error('ZIP 内容与便携版源文件不一致：' + entry.name);
    }
  }
  return entries.length;
}

// Only a directory exclusively created by this invocation can reach this function.
function clearCompilerTemp(dir, root) {
  const real = realpathSync(dir);
  const relative = path.relative(root,real);
  if (!lstatSync(dir).isDirectory() || path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') {
    throw new Error('编译临时目录的位置发生了变化。');
  }
  for (const entry of readdirSync(dir,{withFileTypes:true})) {
    const filename = path.join(dir,entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink()) clearCompilerTemp(filename,root);
    else unlinkSync(filename);
  }
  rmdirSync(dir);
}

function checkReleaseTarget(filename) {
  const info = statIfPresent(filename);
  if (info && !info.isFile()) throw new Error('发布目标必须是普通文件：' + filename);
  return info;
}

// Keep the previous release intact if any of its three files cannot be written or verified.
function replaceArtifacts(artifacts, verify) {
  const backups = new Map(), written = [];
  try {
    for (const [filename,content] of artifacts) {
      if (checkReleaseTarget(filename)) {
        const old = readFileSync(filename);
        unlinkSync(filename);
        backups.set(filename,old);
      }
      const fd = openSync(filename,'wx');
      written.push(filename);
      try { writeFileSync(fd,content); } finally { closeSync(fd); }
    }
    return verify();
  } catch (error) {
    const failures = [];
    for (const filename of written.reverse()) {
      try { unlinkSync(filename); } catch (cause) { if (cause.code !== 'ENOENT') failures.push(cause); }
    }
    for (const [filename,content] of backups) {
      try { writeFileSync(filename,content,{flag:'wx'}); } catch (cause) { failures.push(cause); }
    }
    if (failures.length) throw new AggregateError([error,...failures],error.message + '；无法完整恢复旧发布文件：' + failures[0].message);
    throw error;
  }
}

export function packageRelease(options = {}, deps = {}) {
  const root = deps.projectRoot ?? projectRoot;
  const {version,outDir,nodePath} = releaseOptions(options,root);
  const portableDir = path.join(outDir,PORTABLE_FOLDER);
  const zipName = '鹰谷实验记录助手-v' + version + '-win-x64-便携版.zip';
  const zipPath = path.join(outDir,zipName);
  const checksumPath = zipPath + '.sha256';
  const notesPath = path.join(outDir,'RELEASE_NOTES-v' + version + '.md');
  const cscTmpDir = path.join(outDir,'.csc-tmp');
  const run = deps.execFileSync ?? execFileSync;

  mkdirSync(outDir,{recursive:true});
  if (!lstatSync(outDir).isDirectory()) throw new Error('发布输出目录无效。');
  const ownedTemp = path.join(realpathSync(outDir),'.csc-tmp');
  try { mkdirSync(cscTmpDir); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('编译临时目录 .csc-tmp 已存在，请检查是否已有构建在运行。');
    throw error;
  }
  let failure;
  try {
    for (const filename of [zipPath,checksumPath,notesPath]) checkReleaseTarget(filename);
    const existing = statIfPresent(portableDir);
    if (existing && !existing.isDirectory()) throw new Error('便携版输出路径必须是本机目录。');
    const update = Boolean(existing && readdirSync(portableDir).length);
    buildPortableDist({outDir:portableDir,nodePath,update},{
      projectRoot:root, compiler:deps.compiler,
      execFileSync(file,args,opts) {
        const result = run(file,args,{...opts,env:{...process.env,...opts?.env,TEMP:cscTmpDir,TMP:cscTmpDir}});
        // Check before the portable builder discards an existing installation's backups.
        if (args.includes('/target:winexe')) checkLauncher(path.join(portableDir,launcherName));
        return result;
      },
    });
    const names = portableFiles(portableDir);
    checkLauncher(path.join(portableDir,launcherName));
    const zip = createZipBuffer(names.map(name => ({
      name:PORTABLE_FOLDER + '/' + name, data:readFileSync(path.join(portableDir,name)),
    })));
    const sha256 = sha256Of(zip);
    const checksum = sha256 + '  ' + zipName + '\n';
    const notes = [
      '# 鹰谷实验记录助手 v' + version, '',
      '- Windows x64 便携包：`' + zipName + '`',
      '- 文件大小：' + zip.length + ' 字节，共 ' + expectedCount + ' 个文件。',
      '- SHA-256：`' + sha256 + '`',
      '- 校验文件：`' + zipName + '.sha256`', '',
      '下载 zip 后务必先完整解压再双击 `鹰谷实验记录助手.exe`。', '',
    ].join('\n');
    const entryCount = replaceArtifacts([[zipPath,zip],[checksumPath,checksum],[notesPath,notes]],() => {
      const saved = readFileSync(zipPath);
      if (sha256Of(saved) !== sha256) throw new Error('写出的 ZIP 未通过 SHA-256 校验。');
      return verifyArchive(saved,portableDir);
    });
    return {portableDir,zipPath,checksumPath,notesPath,entryCount,size:zip.length,sha256};
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try { clearCompilerTemp(cscTmpDir,ownedTemp); }
    catch (cleanupError) {
      if (failure) throw new AggregateError([failure,cleanupError],failure.message + '；清理编译临时目录失败：' + cleanupError.message);
      throw cleanupError;
    }
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const result = packageRelease(parseReleaseArgs(process.argv.slice(2)));
    process.stdout.write([result.zipPath,result.checksumPath,result.notesPath,
      '已验证 ' + result.entryCount + ' 个文件，共 ' + result.size + ' 字节。','SHA-256  ' + result.sha256,''].join('\n'));
  } catch (error) {
    process.stderr.write('发布打包失败：' + error.message + '\n');
    process.exitCode = 1;
  }
}
