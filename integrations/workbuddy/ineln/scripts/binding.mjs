import {lstatSync, readFileSync, realpathSync} from 'node:fs';
import {userInfo} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createBinding} from './src/workbuddy-binding.mjs';

export function boundWorkspace() {
  const file = fileURLToPath(new URL('binding.json', import.meta.url));
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536 || path.relative(file, realpathSync.native(file))) throw Error();
  const binding = JSON.parse(readFileSync(file, 'utf8'));
  const value = binding?.workspace;
  if (typeof value !== 'string' || !value || /[\x00-\x1f]/.test(value) ||
      !['home', 'absolute'].includes(binding.base) || value.split(/[\\/]/).includes('..') ||
      path.isAbsolute(value) !== (binding.base === 'absolute')) throw Error();
  const root = binding.base === 'home' ? path.join(userInfo().homedir, value) : value;
  if (JSON.stringify(binding) !== JSON.stringify(createBinding(root))) throw Error();
  return realpathSync.native(root);
}
