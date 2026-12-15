import { execFileSync as runExecutable } from 'node:child_process';
import {
  closeSync, constants, copyFileSync, lstatSync, mkdirSync, openSync, readdirSync,
  rmdirSync, statSync, unlinkSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const defaultOutput = path.join('dist', '鹰谷实验记录助手-便携版');
const batchName = '启动鹰谷实验记录助手.bat';
const launcherName = '鹰谷实验记录助手.exe';

export const PORTABLE_SOURCES = Object.freeze([
  'src/docx-package.mjs', 'src/docx-record-compiler.mjs', 'src/table-renderer.mjs',
  'src/ineln-view.mjs', 'src/ineln-protocol.mjs', 'src/ineln-auth.mjs',
  'src/ineln-headless-publisher.mjs', 'src/ineln-targets-attachments.mjs',
  'src/credential-store.mjs', 'src/ai-transport.mjs', 'src/local-ai-assistant.mjs', 'src/local-gui-server.mjs', 'src/ineln-mcp-server.mjs',
  'src/pdf-record-compiler.mjs', 'src/record-blocks.mjs', 'src/record-sections.mjs', 'src/runtime-logger.mjs', 'prompts/agent.md',
  'src/record-tools.mjs', 'prompts/eln-organize/SKILL.md',
  'ui/index.html', 'ui/style.css', 'ui/app.js', 'docs/使用说明-发给同门.md', 'docs/round-two-usage.md',
]);

function resolvePath(root, value) {
  if (process.platform === 'win32' && /^[a-z]:(?![\\/])/i.test(value)) {
    throw new Error('请使用完整盘符路径或项目相对路径：' + value);
  }
  return path.resolve(root, value);
}

export function parseBuildArgs(argv) {
  const options = { nodePath: process.execPath, outDir: path.join(projectRoot, defaultOutput) };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--update') { options.update = true; continue; }
    if (flag !== '--node-path' && flag !== '--out-dir') throw new Error('未知参数：' + flag);
    const value = argv[++i];
    if (!value?.trim() || value.startsWith('--')) throw new Error(flag + ' 需要路径参数。');
    options[flag === '--node-path' ? 'nodePath' : 'outDir'] = resolvePath(projectRoot, value);
  }
  return options;
}

function scanContents(destination, expectedPaths, updateDirectory) {
  const allowedDirectories = new Set([...expectedPaths].map(filename => path.dirname(filename)));
  const directories = [destination];
  const files = [];
  while (directories.length) {
    const directory = directories.pop();
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (filename === updateDirectory && entry.isDirectory()) continue;
      if (entry.isDirectory() && allowedDirectories.has(filename)) directories.push(filename);
      else {
        if (!entry.isFile() || /\.(cookie|dpapi|docx)(\.|$)/i.test(entry.name) || !expectedPaths.has(filename)) {
          throw new Error('便携包包含清单以外的文件：' + filename);
        }
        files.push(filename);
      }
    }
  }
  return files;
}

export function buildPortableDist({ nodePath = process.execPath, outDir = defaultOutput, update = false } = {}, {
  projectRoot: root = projectRoot,
  compiler = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
  execFileSync = runExecutable,
} = {}) {
  const destination = resolvePath(root, outDir);
  const node = resolvePath(root, nodePath);
  const launcherSource = path.join(root, 'launcher', 'InELNAssistantLauncher.cs');
  const exePath = path.join(destination, launcherName);
  const copies = [
    ...PORTABLE_SOURCES.map(relative => [path.join(root, relative), path.join(destination, relative)]),
    [node, path.join(destination, 'runtime', 'node.exe')],
    [path.join(root, 'launcher', batchName), path.join(destination, batchName)],
  ];
  const expected = new Set([exePath, ...copies.map(([, target]) => target)]);

  for (const filename of [launcherSource, compiler, ...copies.map(([source]) => source)]) {
    if (!statSync(filename, { throwIfNoEntry: false })?.isFile()) throw new Error('输入文件缺失或无效：' + filename);
  }
  const existing = lstatSync(destination, { throwIfNoEntry: false });
  if (existing && (!existing.isDirectory() || (!update && readdirSync(destination).length))) {
    throw new Error('请使用空的输出目录：' + destination);
  }
  if (existing && update) scanContents(destination, expected);
  const version = execFileSync(node, ['--version'], { encoding: 'utf8', windowsHide: true });
  if (!/^v24\./.test(String(version).trim())) throw new Error('便携包需要 Node.js v24。');

  const createdDirs = [];
  const writtenFiles = [];
  const backups = new Map();
  const removed = [];
  let updateDirectory;
  try {
    const missing = [];
    for (let dir = destination; !lstatSync(dir, { throwIfNoEntry: false }); dir = path.dirname(dir)) {
      if (dir === path.dirname(dir)) throw new Error('找不到输出目录所在的卷：' + destination);
      missing.push(dir);
    }
    for (const dir of missing.reverse()) {
      mkdirSync(dir);
      createdDirs.push(dir);
    }

    // Both fresh builds and in-place updates hold this lock through final verification.
    const lock = path.join(destination, '.ineln-update');
    mkdirSync(lock);
    updateDirectory = lock;
    createdDirs.push(lock);
    if (update) {
      const oldFiles = scanContents(destination, expected, updateDirectory);
      for (const file of oldFiles) {
        const backup = path.join(lock, String(backups.size));
        copyFileSync(file, backup, constants.COPYFILE_EXCL);
        backups.set(file, backup);
      }
      for (const file of oldFiles) {
        unlinkSync(file);
        removed.push(file);
      }
    } else if (readdirSync(destination).some(name => name !== path.basename(lock))) {
      throw new Error('请使用空的输出目录：' + destination);
    }
    for (const folder of ['runtime', 'src', 'ui', 'docs', 'prompts', 'prompts/eln-organize']) {
      const dir = path.join(destination, folder);
      if (update && lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
      mkdirSync(dir);
      createdDirs.push(dir);
    }

    // Claim the output before invoking csc so a partial executable can be cleaned up safely.
    const handle = openSync(exePath, 'wx');
    writtenFiles.push(exePath);
    closeSync(handle);
    execFileSync(compiler, [
      '/nologo', '/target:winexe', '/platform:anycpu', '/langversion:5', '/codepage:65001',
      '/reference:System.Windows.Forms.dll', '/reference:System.Web.Extensions.dll', '/out:' + exePath, launcherSource,
    ], { cwd: root, stdio: 'inherit', windowsHide: true });
    const executable = lstatSync(exePath);
    if (!executable.isFile() || !executable.size) throw new Error('启动器编译未生成有效文件。');
    for (const [source, target] of copies) {
      copyFileSync(backups.get(source) ?? source, target, constants.COPYFILE_EXCL);
      writtenFiles.push(target);
    }
    if (scanContents(destination, expected, updateDirectory).length !== expected.size) {
      throw new Error('便携包文件清单应恰好包含 '+expected.size+' 个文件。');
    }
  } catch (error) {
    const cleanupErrors = [];
    for (const file of writtenFiles) {
      try { unlinkSync(file); }
      catch (cause) { if (cause.code !== 'ENOENT') cleanupErrors.push(cause); }
    }
    for (const file of removed) {
      try { copyFileSync(backups.get(file), file, constants.COPYFILE_EXCL); }
      catch (cause) { cleanupErrors.push(cause); }
    }
    for (const dir of createdDirs.reverse()) {
      // Keep the backup and lock in place if restoring an old file failed.
      if (dir === updateDirectory && cleanupErrors.length) break;
      try {
        if (dir === updateDirectory) clearBackups(backups, dir);
        else rmdirSync(dir);
      }
      catch (cause) { if (cause.code !== 'ENOENT') cleanupErrors.push(cause); }
    }
    if (cleanupErrors.length) throw new AggregateError([error, ...cleanupErrors],
      error.message + '；恢复或清理未完成：' + cleanupErrors[0].message + (updateDirectory ? '。备份位于 ' + updateDirectory : ''));
    throw error;
  }
  if (updateDirectory) clearBackups(backups, updateDirectory);
  return destination;
}

function clearBackups(backups, directory) {
  for (const backup of backups.values()) unlinkSync(backup);
  rmdirSync(directory);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const destination = buildPortableDist(parseBuildArgs(process.argv.slice(2)));
    process.stdout.write('已生成 ' + destination + '。扫描结果：0 个 .cookie、.dpapi 或 .docx 文件。\n');
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  }
}
