import assert from 'node:assert/strict';
import { mkdtemp, readFile, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCredentialStore } from '../src/credential-store.mjs';
import { runServer } from '../src/ineln-mcp-server.mjs';

const testDir = fileURLToPath(new URL('.', import.meta.url));
const account = {account:'fictional-account', password:'paper-secret', mfaKey:'old-mfa-secret'};
const rotatedKey = 'rotated-mfa-secret';
const cipher = Buffer.from('fixture-cipher-bytes').toString('base64');

function setEnvironment(t, key, value) {
  const original = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });
}

async function tool(args, deps, name = 'eln_list_targets') {
  const req = {jsonrpc:'2.0', id:1, method:'tools/call', params:{name, arguments:args}};
  const chunks = [];
  await runServer({
    ...deps, input:Readable.from([JSON.stringify(req) + '\n']),
    output:new Writable({write(chunk, _, done) { chunks.push(chunk.toString()); done(); }}),
  });
  const output = chunks.join('');
  for (const secret of [...Object.values(account), rotatedKey, cipher]) {
    assert.ok(!output.includes(secret), 'MCP response exposed a credential');
  }
  return JSON.parse(output);
}

test('MCP uses the default DPAPI store, writes back the MFA key, and suppresses credential reflection', async t => {
  const localData = await mkdtemp(path.join(testDir, '.mcp-credentials-'));
  setEnvironment(t, 'LOCALAPPDATA', localData);
  setEnvironment(t, 'INELN_AUTH_BASE', 'http://127.0.0.1:15631');
  setEnvironment(t, 'INELN_BASE_URL', 'http://127.0.0.1:15632');
  let plaintext;
  const provider = ({mode, stdin}) => {
    if (mode === 'encrypt') { plaintext = stdin; return cipher; }
    assert.equal(stdin, cipher);
    return plaintext;
  };
  const store = createCredentialStore({provider});
  const expectedFile = path.join(localData, 'InELNAssistant', 'credentials.dpapi.json');
  t.after(async () => {
    await store.clear();
    await rmdir(path.dirname(expectedFile));
    await rmdir(localData);
  });
  await store.save(account);
  assert.deepEqual(JSON.parse(await readFile(expectedFile, 'utf8')), {version:1, encrypted:cipher});
  const source = {use_saved_credentials:true};
  const deps = {
    createCredentialStore(options) {
      assert.deepEqual(options, {});
      return createCredentialStore({...options, provider});
    },
    async listTargets(options) {
      assert.deepEqual(options.credentials, account);
      assert.equal(options.authBase, process.env.INELN_AUTH_BASE);
      assert.equal(options.authSession.baseUrl, process.env.INELN_BASE_URL + '/');
      assert.ok(!Object.hasOwn(options, 'use_saved_credentials'));
      await options.onMfaKey(rotatedKey);
      return {books:[], templates:[], drafts:[]};
    },
  };
  const reply = await tool(source, deps);
  assert.deepEqual(JSON.parse(reply.result.content[0].text), {books:[], templates:[], drafts:[]});
  assert.deepEqual(await store.load(), {...account, mfaKey:rotatedKey});
  const reflected = await tool(source, {...deps, listTargets:async options => ({title:options.credentials.password})});
  assert.equal(reflected.result.isError, true);
  await store.clear();
  const empty = await tool({...source, exp_id:'9', bundle:{}}, deps, 'eln_publish_docx_headless');
  assert.equal(empty.result.isError, true);
  assert.match(empty.result.content[0].text, /No credentials/);
});

test('MCP rejects conflicting credential sources before opening any store or contacting the ELN', async () => {
  const calls = [];
  const deps = {
    createCredentialStore:() => { calls.push('store'); }, listTargets:() => { calls.push('list'); },
  };
  for (const args of [
    {use_saved_credentials:true, cookie_file:'fictional.cookie'},
    {use_saved_credentials:true, credentials:account},
    {credential_store_path:'fictional.dpapi', cookie_file:'fictional.cookie'},
    {credential_store_path:'fictional.dpapi', credentials:account},
    {use_saved_credentials:false, credential_store_path:'fictional.dpapi'},
    {credentials:account, cookie_file:'fictional.cookie'},
  ]) {
    const reply = await tool(args, deps);
    assert.equal(reply.result.isError, true);
    assert.match(reply.result.content[0].text, /Choose one credential source/);
  }
  assert.deepEqual(calls, []);
});

test('MCP opens a named store with or without the flag and leaves explicit credentials usable with the flag off', async () => {
  const selected = path.join(testDir, 'fictional.dpapi');
  const opened = [];
  const deps = {
    createCredentialStore(options) {
      opened.push(options);
      return {load:async () => account};
    },
    listTargets(options) {
      assert.deepEqual(options.credentials, account);
      assert.ok(!Object.hasOwn(options, 'use_saved_credentials'));
      assert.ok(!Object.hasOwn(options, 'credential_store_path'));
      return {books:[]};
    },
  };
  for (const args of [
    {credential_store_path:selected}, {use_saved_credentials:true, credential_store_path:selected},
    {use_saved_credentials:false, credentials:account},
  ]) {
    assert.deepEqual(JSON.parse((await tool(args, deps)).result.content[0].text), {books:[]});
  }
  assert.deepEqual(opened, [{filePath:selected}, {filePath:selected}]);
});

test('MCP binds stored and implicit credentials to trusted origins before reading them', async t => {
  setEnvironment(t, 'INELN_BASE_URL', undefined);
  setEnvironment(t, 'INELN_AUTH_BASE', undefined);
  let opened = 0;
  const deps = {createCredentialStore:() => { opened++; }, listTargets:() => { opened++; }};
  for (const source of [{}, {use_saved_credentials:true}, {credential_store_path:'fictional.dpapi'}]) {
    for (const site of ['auth_base', 'eln_base', 'base_url']) {
      const reply = await tool({...source, [site]:'http://127.0.0.1:15631'}, deps);
      assert.equal(reply.result.isError, true);
      assert.match(reply.result.content[0].text, /Configure the MCP origin/);
    }
  }
  assert.equal(opened, 0);
});
