import {createHash} from 'node:crypto';
import {lstatSync, realpathSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {userInfo} from 'node:os';
import path from 'node:path';
import {librarySchema} from './library-store.mjs';

// Do not resolve relative to WorkBuddy's cwd, HOME or USERPROFILE. The binding
// identifies a data directory only. It never supplies a module or a command.
export function createBinding(workspace, {profile = userInfo().homedir} = {}) {
  const root = path.resolve(workspace);
  if (/^[\\/]{2}/.test(workspace) || (process.platform === 'win32' && !/^[A-Za-z]:\\/.test(root))) throw Error();
  for (const name of ['', '本机数据', '本机数据/工作台']) {
    const dir = path.join(root, name);
    if (!lstatSync(dir).isDirectory() || path.relative(realpathSync.native(dir), dir)) throw Error();
  }
  const file=path.join(root,'本机数据','工作台','记录库.sqlite');
  const info=lstatSync(file);
  if(!info.isFile() || info.nlink!==1 || path.relative(file,realpathSync.native(file)))throw Error();
  for(const suffix of ['-journal','-wal','-shm']) {
    const side=lstatSync(file+suffix,{throwIfNoEntry:false});
    if(side&&(!side.isFile()||side.nlink!==1))throw Error();
  }
  const db=new DatabaseSync(file,{readOnly:true,allowExtension:false});
  try {
    // Read a single snapshot even if the first move to trash upgrades the
    // schema concurrently. An uninitialized (version 0) library cannot bind.
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=2500; BEGIN');
    if(!librarySchema(db)||
       db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('records','objects','versions','attempts','observations')").get().n!==5||
       db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger','view') LIMIT 1").get())throw Error();
  } finally {db.close();}
  const canonical = realpathSync.native(root);
  const relative = path.relative(profile, canonical) || '.';
  const home = !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..';
  // Catch a replaced workspace or a copy installed in a different profile.
  // This is an identity check, not a secret or an authorization mechanism.
  const {dev, ino} = lstatSync(canonical, {bigint: true});
  const anchor = createHash('sha256').update(JSON.stringify([canonical, String(dev), String(ino)])).digest('hex');
  return {format: 'ineln-workbuddy-v1', base: home ? 'home' : 'absolute', workspace: home ? relative : canonical, anchor};
}
