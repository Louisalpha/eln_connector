import {workbuddyFiles} from './runtime-files.mjs';
import {appVersion} from '../src/app-version.mjs';
import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {createBinding} from '../src/workbuddy-binding.mjs';

const name = 'ineln';
const checkout = path.resolve(import.meta.dirname, '..');
const template = path.join(checkout, 'integrations', 'workbuddy', name);
const resources = [
  '.codebuddy-plugin/plugin.json', 'mcp.json', 'ai.workbuddy/assets/icon.svg', 'README.md',
  'skills/ineln/SKILL.md', 'scripts/binding.mjs', 'scripts/start.mjs',
];
const stat = file => lstatSync(file, {throwIfNoEntry: false});

function folder(dir, create = false) {
  if (process.platform === 'win32' && !/^[A-Za-z]:\\/.test(dir)) throw Error('仅支持本机目录。');
  if (create && !stat(dir)) {
    if (path.dirname(dir) === dir) throw Error('目标盘不可用。');
    folder(path.dirname(dir), true);
    mkdirSync(dir, {mode: 0o700});
  }
  if (!stat(dir)?.isDirectory() || path.relative(dir, realpathSync.native(dir))) throw Error('目录无效。');
}

function bytes(file) {
  const info = stat(file);
  if (!info?.isFile() || info.nlink !== 1 || !info.size || info.size > 4 * 1024 * 1024 ||
      path.relative(file, realpathSync.native(file))) throw Error('文件无效。');
  return readFileSync(file);
}

function contents(binding) {
  // Never enumerate the target workspace, copy its config, or execute its code.
  const files = new Map(resources.map(file => [file, bytes(path.join(template, file))]));
  if(binding)files.set('scripts/binding.json', Buffer.from(JSON.stringify(binding, null, 2) + '\n'));
  const manifest=JSON.parse(files.get(resources[0]));
  if(manifest.name!==name||manifest.version!==appVersion)throw Error('插件版本与源码不同。');
  for(const file of workbuddyFiles) {
    if(file!=='launcher/keychain.js'&&!/^(?:src|ui|prompts|examples)\/[a-z0-9][a-z0-9\/.-]+$/i.test(file)||file.includes('..')||
       /(?:ineln-mcp-server|\/test\/|\.bat$|\.sqlite|\.txt$|\.docx$|\.json$)/i.test(file))throw Error('不应分发该文件。');
    files.set('scripts/'+file,bytes(path.join(checkout,file)));
  }
  return files;
}

// Deliberately separate from private generation. A corrupt or absent
// private binding must never fall through to a newly initialized library.
export function publicWorkBuddyFiles() {
  const files=contents();
  files.set('scripts/binding.mjs',bytes(path.join(template,'../distribution/binding.mjs')));
  files.set('scripts/src/personal-workspace.mjs',bytes(path.join(checkout,'src/personal-workspace.mjs')));
  return files;
}

function verify(directory, files) {
  const expected = new Map();
  for (const file of files.keys()) {
    let dir = '';
    for (const child of file.split('/')) {
      if (!expected.has(dir)) expected.set(dir, new Set());
      expected.get(dir).add(child);
      dir = path.posix.join(dir, child);
    }
  }
  // Check only fixed directories. Do not descend into unknown content.
  for (const [dir, names] of expected) {
    const folderPath = path.join(directory, dir);
    folder(folderPath);
    const actual = readdirSync(folderPath);
    if (actual.length !== names.size || actual.some(part => !names.has(part))) throw Error('已有其他内容。');
  }
  for (const [file, data] of files) {
    if (!bytes(path.join(directory, file)).equals(data)) throw Error('插件已有修改或绑定不同。');
  }
}

function inside(parent, target) {
  const relative = path.relative(parent, target);
  return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..';
}

export function prepareWorkBuddy({workspace, output}) {
  if (!workspace?.trim() || !output?.trim() || /^[\\/]{2}/.test(output)) throw Error('请指定本机工作区和输出目录。');
  const binding = createBinding(workspace);
  const destination = path.resolve(output);
  const directory = path.join(destination, name);
  if ([checkout, path.resolve(workspace, 'eln_connector'), path.resolve(workspace, '投递'), path.resolve(workspace,'本机数据','工作台'), path.resolve(workspace,'本机数据','配置')]
      .some(root => inside(root, directory))) throw Error('请在源码与数据目录之外生成。');
  const files = contents(binding);
  folder(destination, true);
  const created = !stat(directory);
  if (created) {
    const pending = mkdtempSync(path.join(destination, '.' + name + '-'));
    try {
      for (const [file, data] of files) {
        const target = path.join(pending, file);
        folder(path.dirname(target), true);
        writeFileSync(target, data, {flag: 'wx', mode: 0o600});
      }
      verify(pending, files);
      if (stat(directory)) throw Error('目标已存在。');
      renameSync(pending, directory);
    } finally {
      if (stat(pending)) {
        folder(pending);
        if (path.dirname(pending) === destination && path.basename(pending).startsWith('.' + name + '-')) {
          rmSync(pending, {recursive: true});
        }
      }
    }
  }
  verify(directory, files);
  return {directory, base: binding.base, created};
}

function argumentsFor(args) {
  const params = {};
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i], value = args[i + 1];
    if (!['--workspace', '--out'].includes(flag) || !value || value.startsWith('--') ||
        Object.hasOwn(params, flag)) throw Error('参数无效。');
    params[flag] = value;
  }
  return {workspace: params['--workspace'], output: params['--out']};
}

if (import.meta.main ?? (process.argv[1] && !path.relative(process.argv[1], import.meta.filename))) {
  try {
    const {base, created} = prepareWorkBuddy(argumentsFor(process.argv.slice(2)));
    const scope = base === 'home' ? '用户主目录下的相对路径' : '本机绝对路径';
    console.log((created ? '已生成并校验' : '已核对已有') + ' ineln 文件夹，含' + scope + '。仅限本机，未注册或安装。');
  } catch {
    console.error('生成失败。请使用 Node.js 24，检查 --workspace 是否已初始化，--out 下是否已有不同版本或修改过的插件。');
    process.exitCode = 1;
  }
}
