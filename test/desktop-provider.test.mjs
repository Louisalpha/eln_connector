import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, rmdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {createAiKeyStore, createCredentialStore, createDesktopAiKeyStore} from '../src/credential-store.mjs';
import {createDesktopProvider} from '../src/desktop-provider.mjs';
import {DEFAULT_ALLOWED_AI_BASE_URLS, networkConfig} from '../src/network-ai.mjs';

const [legacy, standard] = DEFAULT_ALLOWED_AI_BASE_URLS;
const apiKey = 'fake-desktop-credential';
const remote = {enabled:true, provider:'external', baseUrl:'https://service.invalid:8443/team/v1', model:'vendor/text:2'};
const local = {enabled:true, campusOnly:true, baseUrl:standard, model:'deepseek-v4-flash',
  visionModel:'@test/image', reasoningEffort:'high'};
const empty = {saved:false, available:true, temporary:false};
const savedRemote = {...empty, saved:true, baseUrl:remote.baseUrl, model:remote.model, visionModel:'', reasoningEffort:'auto'};
const cleanError = error => error.name === 'AiError' && !error.message.includes(apiKey);

function memory(initial, temporary = false) {
  let value = initial;
  const secrets = [];
  const store = {
    temporary, async load() { return value; },
    async save(next) { assert.ok(secrets.includes(next.apiKey)); value = next; },
    async clear() { value = null; },
  };
  const provider = createDesktopProvider({store, rememberSecret:text=>secrets.push(text)});
  return {provider, secrets, stored:()=>value};
}

test('desktop restores only public preferences and resolves a remembered HTTPS Key at use time', async () => {
  const {provider, stored} = memory();
  assert.deepEqual(await provider.status(), empty);
  const submitted = {...remote, apiKey, baseUrl:'HTTPS://SERVICE.invalid:8443/team/', visionModel:'',
    backup:{provider:'external'}, allowedBaseUrls:['https://other.invalid'], workflow:'classic'};
  assert.deepEqual(await provider.save(submitted), savedRemote);
  assert.deepEqual(await provider.status(), savedRemote);
  assert.deepEqual(stored(), {baseUrl:remote.baseUrl, apiKey, model:remote.model, visionModel:'', reasoningEffort:'auto'});
  const selection = {...remote, useSavedKey:true};
  const ai = await provider.resolve({...selection, backup:{}, allowedBaseUrls:[], resolve:'override'});
  assert.deepEqual(ai, {...remote, apiKey, useSavedKey:false, visionModel:remote.model});
  assert.equal(networkConfig(ai).baseUrl, remote.baseUrl);
  const updated = {...selection, model:'next', visionModel:'@test/image'};
  assert.deepEqual(await provider.save(updated), {...savedRemote, model:updated.model, visionModel:updated.visionModel});
  assert.equal((await provider.resolve(updated)).visionModel, updated.visionModel);
  assert.deepEqual(await provider.clear(), empty);
  await assert.rejects(provider.resolve(updated), cleanError);
  assert.deepEqual(await provider.status(), empty);
});

test('a remembered Key stays at its exact origin and path, even if resubmitted as a typed Key', async () => {
  const {provider} = memory();
  await provider.save({...remote, apiKey});
  for (const target of [
    {...remote, baseUrl:'https://other.invalid:8443/team/v1'},
    {...remote, baseUrl:'https://service.invalid/team/v1'},
    {...remote, baseUrl:'https://service.invalid:8443/Team/v1'},
    {...remote, baseUrl:remote.baseUrl+'/project/v1'}, local, {...local, baseUrl:legacy},
  ]) {
    for (const source of [{apiKey}, {useSavedKey:true}]) {
      await assert.rejects(provider.resolve({...target, ...source}), cleanError);
      await assert.rejects(provider.save({...target, ...source}), cleanError);
    }
  }
  assert.deepEqual(await provider.status(), savedRemote);
  const replacement = 'new-fake-desktop-key';
  await provider.save({...local, apiKey:replacement});
  assert.deepEqual(await provider.resolve({...local, useSavedKey:true}), {...local, apiKey:replacement, useSavedKey:false});
  await assert.rejects(provider.resolve({...remote, useSavedKey:true}), cleanError);
});

test('probing needs no model, but saving an external service does; the built-in service can auto-select', async () => {
  const {provider} = memory();
  const query = {...remote, model:'', apiKey};
  assert.equal((await provider.resolve(query)).model, '');
  await assert.rejects(provider.save(query), /文字模型/);
  await provider.save({...remote, apiKey});
  const list = await provider.resolve({...remote, useSavedKey:true, model:'', visionModel:''});
  assert.equal(list.apiKey, apiKey);
  assert.equal(list.model, '');
  await provider.clear();
  const auto = {...local, model:'', visionModel:'', reasoningEffort:'auto'};
  assert.equal((await provider.save({...auto, apiKey})).model, '');
  assert.deepEqual(await provider.resolve({...auto, useSavedKey:true}),
    {enabled:true, campusOnly:true, baseUrl:standard, model:'', apiKey, useSavedKey:false, reasoningEffort:'auto'});
  await assert.rejects(provider.resolve({...auto, baseUrl:legacy, useSavedKey:true}), cleanError);
  await provider.clear();
  const old = {...local, baseUrl:legacy};
  assert.equal((await provider.save({...old, apiKey})).baseUrl, legacy);
  await assert.rejects(provider.resolve({...old, enabled:false, useSavedKey:true}), cleanError);
  assert.equal((await provider.resolve({...old, useSavedKey:true})).baseUrl, legacy);
});

test('invalid settings are rejected before persistence and neither diagnostics nor status echo a secret', async () => {
  const {provider, secrets} = memory();
  for (const invalid of [
    {enabled:false}, {apiKey:''}, {apiKey:apiKey+'\r\n'}, {provider:'other'}, {campusOnly:true},
    {useSavedKey:true}, {useSavedKey:'true'}, {visionModel:'bad image'}, {model:'bad\nid'}, {model:apiKey},
    {reasoningEffort:'maximum'}, {baseUrl:remote.baseUrl+'?token='+apiKey}, {baseUrl:'https://test.invalid/'+apiKey},
    {baseUrl:'http://test.invalid'}, {baseUrl:standard}, {baseUrl:'https://console.cfff.fudan.edu.cn/token'},
    {baseUrl:remote.baseUrl+'/chat/completions'}, {baseUrl:'https://test.invalid/../token'},
  ]) {
    const body = {...remote, apiKey, ...invalid};
    await assert.rejects(provider.save(body), cleanError);
    await assert.rejects(provider.resolve(body), cleanError);
  }
  assert.ok(secrets.includes(apiKey+'\r\n'));
  await assert.rejects(provider.save({...local, apiKey, model:'glm-5.3-flash', reasoningEffort:'none'}), cleanError);
  assert.deepEqual(await provider.status(), empty);
  const broken = memory({...remote, apiKey, model:apiKey});
  await assert.rejects(broken.provider.status(), cleanError);
  assert.ok(broken.secrets.includes(apiKey));
});

test('unavailable, temporary or failing stores never fall back to saving plaintext', async () => {
  const off = createDesktopProvider({store:null});
  assert.deepEqual(await off.status(), {...empty, available:false});
  assert.equal((await off.resolve({...remote, apiKey})).apiKey, apiKey);
  await assert.rejects(off.save({...remote, apiKey}), cleanError);
  const session = memory({...local, apiKey}, true);
  const status = await session.provider.status();
  assert.ok(status.saved && status.temporary && !status.available);
  await assert.rejects(session.provider.save({...local, useSavedKey:true}), cleanError);
  const fail = async () => { throw Error(apiKey); };
  const broken = createDesktopProvider({store:{load:async()=>null, save:fail, clear:fail}});
  await assert.rejects(broken.save({...remote, apiKey}), cleanError);
  await assert.rejects(broken.clear(), cleanError);
  await assert.rejects(createDesktopProvider({store:{load:fail}}).status(), cleanError);
});

test('desktop uses a separate encrypted DPAPI envelope; no settings reach the command line', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'desktop-provider-'));
  const filePath = path.join(dir, 'desktop-ai.dpapi.json');
  t.after(async () => { await rm(filePath, {force:true}); await rmdir(dir); });
  const encrypted = Buffer.from('fake encrypted envelope').toString('base64');
  let input;
  const store = createDesktopAiKeyStore({platform:'win32', filePath, provider:async request => {
    assert.equal(request.command, 'powershell.exe');
    assert.match(request.args.join(' '), /CurrentUser/);
    assert.ok(!request.args.join(' ').includes(apiKey));
    if (request.mode === 'encrypt') {
      input = request.stdin;
      assert.equal(JSON.parse(Buffer.from(input, 'base64')).apiKey, apiKey);
      return encrypted;
    }
    assert.equal(request.stdin, encrypted);
    return input;
  }});
  await createDesktopProvider({store}).save({...remote, apiKey});
  assert.deepEqual(JSON.parse(await readFile(filePath, 'utf8')), {version:1, encrypted});
  const reopened = createDesktopProvider({store});
  assert.deepEqual(await reopened.status(), savedRemote);
  await reopened.clear();
  assert.equal(await store.has(), false);
});

test('Windows DPAPI can reopen and forget an isolated desktop service',{skip:process.platform!=='win32'},async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'ineln-synthetic-dpapi-'));
  const filePath=path.join(dir,'测试服务.dpapi.json');
  t.after(async()=>{await rm(filePath,{force:true});await rmdir(dir);});
  const open=()=>createDesktopProvider({store:createDesktopAiKeyStore({filePath})});
  await open().save({...remote,apiKey});
  const data=await readFile(filePath,'utf8');
  for(const value of [apiKey,remote.baseUrl,remote.model])assert.equal(data.includes(value),false);
  assert.deepEqual(await open().status(),savedRemote);
  assert.equal((await open().resolve({...remote,useSavedKey:true})).apiKey,apiKey);
  await open().clear();
  assert.equal((await open().status()).saved,false);
});

test('the simulated Keychain scopes the desktop service separately from login and WorkBuddy', async () => {
  const records = new Map();
  const options = {platform:'darwin', provider:async ({args, stdin}) => {
    const [mode, service] = args.slice(-2);
    assert.ok(!args.join(' ').includes(apiKey));
    if (mode === 'load') return records.get(service) ?? 'missing';
    if (mode === 'save') records.set(service, stdin);
    if (mode === 'clear') records.delete(service);
    return 'ok';
  }};
  const login = createCredentialStore(options), manual = createAiKeyStore(options);
  const account = {account:'fictional-user', password:'fictional-password'};
  const previous = {baseUrl:standard, model:'', apiKey:'fictional-previous-key'};
  await login.save(account);
  await manual.save(previous);
  const desktop = createDesktopProvider({store:createDesktopAiKeyStore(options)});
  assert.deepEqual(await desktop.status(), empty);
  await desktop.save({...remote, apiKey});
  assert.equal(records.size, 3);
  await desktop.clear();
  assert.deepEqual(await login.load(), account);
  assert.deepEqual(await manual.load(), previous);
});
