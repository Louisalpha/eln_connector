import assert from 'node:assert/strict';
import test from 'node:test';
import { createCredentialStore } from '../src/credential-store.mjs';

test('Mac credential operations scope each store and pass credentials only on stdin', async () => {
  const entries = new Map();
  const fixture = {account:'示例', password:'fictional-秘密', mfaKey:'fixture-key'};
  const provider = async ({command, args, stdin}) => {
    assert.equal(command, '/usr/bin/osascript');
    const [mode, service] = args.slice(-2);
    for (const value of Object.values(fixture)) assert.ok(!args.join(' ').includes(value));
    if (mode === 'save') {
      assert.deepEqual(JSON.parse(Buffer.from(stdin, 'base64')), fixture);
      entries.set(service, stdin);
      return 'ok';
    }
    assert.equal(stdin, '');
    if (mode === 'has') return entries.has(service) ? 'present' : 'missing';
    if (mode === 'load') return entries.get(service) ?? 'missing';
    assert.equal(mode, 'clear');
    entries.delete(service);
    return 'ok';
  };
  const store = createCredentialStore({platform:'darwin', provider});
  const other = createCredentialStore({platform:'darwin', provider, filePath:'/tmp/fictional-store'});
  assert.equal(await store.load(), null);
  await store.save({...fixture, mfaCode:'1234'});
  assert.equal(await store.has(), true);
  assert.equal(await other.has(), false);
  assert.deepEqual(await store.load(), fixture);
  await store.clear();
  await store.clear();
  assert.equal(await store.has(), false);
});

test('native Mac keychain accepts the query for a missing service', {skip:process.platform !== 'darwin'}, async () => {
  const store = createCredentialStore({filePath:'/tmp/fixture-' + crypto.randomUUID()});
  assert.equal(await store.has(), false);
  assert.equal(await store.load(), null);
});
