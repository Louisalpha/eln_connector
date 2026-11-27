import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { ACCEPT_LANGUAGE, AuthError, createAuthSession, createCookieSession, HTML_ACCEPT, MfaRequiredError } from '../src/ineln-auth.mjs';
import { assertDraftOnlyEndpoint, createInElnClient, decodeTempData, parseExperimentViewResponse } from '../src/ineln-protocol.mjs';

const credentials = { account: 'fictional-reader', password: '演示-纸灯42', mfaKey: 'fictional-first-key' };
const nextKey = 'fictional-renewed-key';
const dummySession = 'fictional-eln-session';

async function mockService(t, { ldap = '0', preflight, onLogin, mfa = false, business, redirect, redirectSession, challengeEmail } = {}) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://' + req.headers.host);
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const fields = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()));
    const route = url.searchParams.get('r') ?? url.pathname;
    calls.push({ route, headers: req.headers, fields, method: req.method, url });
    function json(value) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(value));
    }
    if (route === '/site/login-account') {
      if (preflight) return preflight({req, res, url});
      res.setHeader('set-cookie', ['ldap_check=' + ldap + '; Path=/', 'preflight=fictional-context; Path=/site']);
      return res.end('preflight');
    }
    if (route === '/site/login') {
      if (onLogin) return onLogin({req, res, fields, json});
      if (mfa && !fields['mfaCodeInfo[code]']) return json({ status: 0, data: { mfaVF: true,
        email: challengeEmail ?? 'f***@example.invalid', isVerifyCodeSend: 1, codeInfo: { attempt: 7 } } });
      res.setHeader('set-cookie', ['sims_u=fictional-plug-ticket; Path=/', 'last_active_time=888888; Path=/']);
      return json({ status: '1', data: { mfa_key: nextKey } });
    }
    if (route === '/') {
      if (redirectSession) res.setHeader('set-cookie', 'integle_session=' + dummySession + '; Path=/; HttpOnly');
      res.writeHead(302, { location: typeof redirect === 'function' ? redirect(url) : redirect || '/site/callback' });
      return res.end();
    }
    if (route === '/site/callback') {
      res.setHeader('set-cookie', 'integle_session=' + dummySession + '; Path=/; HttpOnly');
      return res.end('ready');
    }
    if (route === 'site/is-login') return json({ status: '1' });
    if (business) return business({ route, req, res, json, fields });
    return json({ status: 1, data: { notUploaded: [0] } });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  return { calls, base, options: { credentials, authBase: base, elnBase: base } };
}

for (const ldap of ['0','1']) test('Plug LDAP mode ' + ldap + ' performs the JIT SSO handshake on loopback', async t => {
  const { options, calls, base } = await mockService(t, { ldap });
  const keys = [];
  const client = createInElnClient({ ...options, onMfaKey: key => keys.push(key) });
  assert.equal(calls.length, 0);
  assert.deepEqual(await client.viewExperiment('42'), { status: 1, data: { notUploaded: [0] } });
  assert.deepEqual(calls.map(call => call.route), ['/site/login-account','/site/login','/','/site/callback','site/is-login','experiment/view-exp']);
  for (const call of calls.filter(call => ['/site/login-account','/','/site/callback'].includes(call.route))) {
    assert.equal(call.headers.accept, HTML_ACCEPT);
    assert.match(call.headers['user-agent'], /Mozilla/);
  }
  assert.equal(calls[0].url.searchParams.get('referer'), base + '/');
  assert.equal(ACCEPT_LANGUAGE, 'zh-CN,zh;q=0.9,en;q=0.8');
  assert.ok(calls.every(call => call.headers['accept-language'] === ACCEPT_LANGUAGE));
  const encoded = ldap === '0' ? createHash('md5').update(credentials.password).digest('hex') :
    gzipSync(Buffer.from(credentials.password)).toString('base64');
  assert.deepEqual(calls[1].fields, { account: credentials.account, password: encoded, mfa: credentials.mfaKey });
  assert.equal(calls[1].headers['content-type'], 'application/x-www-form-urlencoded;charset=UTF-8');
  assert.match(calls[1].headers.cookie, /preflight=fictional-context/);
  assert.doesNotMatch(calls[2].headers.cookie, /preflight=|last_active_time=/);
  assert.match(calls[2].headers.cookie, /sims_u=/);
  assert.equal(calls[4].headers['x-requested-with'], 'XMLHttpRequest');
  assert.match(calls[5].headers.cookie, /integle_session=/);
  assert.deepEqual(keys, [nextKey]);
  for (const secret of [credentials.password, credentials.mfaKey, encoded, nextKey, dummySession, 'fictional-context', 'fictional-plug-ticket']) {
    assert.throws(() => client.assertSafeResult({ data: 'echo ' + secret }), /safely/);
  }
});

test('MFA challenge keeps preflight cookies and posts flat 4-digit form fields', async t => {
  const { options, calls } = await mockService(t, { mfa: true });
  const authSession = createAuthSession(options);
  const client = createInElnClient({ authSession });
  await assert.rejects(client.viewExperiment('42'), error => {
    assert.ok(error instanceof MfaRequiredError);
    assert.deepEqual(error.challenge, { mfaRequired: true, email: 'f***@example.invalid', isVerifyCodeSend: true, codeInfo: { attempt: 7 } });
    return true;
  });
  await assert.rejects(authSession.login({ mfaCodeInfo: { code: '24' } }));
  assert.deepEqual(await authSession.login({ mfaCodeInfo: { code: '0246' } }), { authenticated: true });
  await client.viewExperiment('42');
  const logins = calls.filter(call => call.route === '/site/login');
  assert.equal(logins.length, 2);
  assert.equal(calls.filter(call => call.route === '/site/login-account').length, 1);
  assert.equal(logins[1].fields['mfaCodeInfo[attempt]'], '7');
  assert.equal(logins[1].fields['mfaCodeInfo[code]'], '0246');
  assert.throws(() => client.assertSafeResult({ echo: '0246' }), /safely/);
});

test('MFA response does not expose an account echoed as email', async t => {
  const { options } = await mockService(t, { mfa: true, challengeEmail: credentials.account });
  const challenge = await createAuthSession(options).login();
  assert.equal(challenge.email, '');
});

test('Plug preflight follows two login-page redirects, carries cookies, and reads inline LDAP_CHECK', async t => {
  let visits = 0;
  const { options, calls } = await mockService(t, { preflight({req, res, url}) {
    visits++;
    if (req.headers['accept-language'] !== 'zh-CN,zh;q=0.9,en;q=0.8') return res.writeHead(302, {location:'/site/login-account'}).end();
    if (visits === 1) return res.writeHead(301, {location:'/site/login-account', 'set-cookie':'preA=fictional-A; Path=/site'}).end();
    if (visits === 2) return res.writeHead(307, {location:'/site/login-account?referer=' + encodeURIComponent(url.origin + '/'),
      'set-cookie':'preB=fictional-B; Path=/site'}).end();
    // This final response has no Set-Cookie. The inline script selects the gzip form.
    return res.end('<html><script>var LDAP_CHECK = "1";</script></html>');
  } });
  const session = createAuthSession({...options, credentials:{account:'  fictional-reader  ', password:credentials.password}});
  assert.deepEqual(await session.login(), {authenticated:true});
  const submitted = calls.find(c => c.route === '/site/login');
  assert.equal(visits, 3);
  assert.deepEqual(submitted.fields, {account:credentials.account, password:gzipSync(Buffer.from(credentials.password)).toString('base64'), mfa:''});
  assert.match(submitted.headers.cookie, /preA=fictional-A/);
  assert.match(submitted.headers.cookie, /preB=fictional-B/);
});

test('Plug preflight stops at two hops and rejects invalid login-page destinations before POST', async t => {
  const foreign = await mockService(t);
  for (const [location, expectedVisits] of [
    ['/site/login-account',3], ['/site/login',1], ['/?r=experiment/del-experiment',1],
    [foreign.base + '/site/login-account',1], ['/site/login-account?referer=' + encodeURIComponent(foreign.base),1],
  ]) {
    const {options, calls} = await mockService(t, {preflight:({res}) => res.writeHead(302, {location}).end()});
    await assert.rejects(createAuthSession(options).login(), error => error instanceof AuthError && /预检跳转/.test(error.message));
    assert.equal(calls.length, expectedVisits);
    assert.ok(calls.every(c => c.route === '/site/login-account'));
  }
  assert.deepEqual(foreign.calls, []);
});

test('inline LDAP_CHECK overrides a stale cookie and remains in effect during the MFA continuation', async t => {
  const {options, calls} = await mockService(t, {mfa:true, preflight:({res}) => {
    res.writeHead(200, {'set-cookie':'ldap_check=0; Path=/'});
    res.end("<script>var LDAP_CHECK = '1';</script>");
  }});
  const session = createAuthSession(options);
  assert.equal((await session.login()).mfaRequired, true);
  assert.deepEqual(await session.login({mfaCodeInfo:{code:'0246'}}), {authenticated:true});
  const digest = gzipSync(Buffer.from(credentials.password)).toString('base64');
  assert.deepEqual(calls.filter(c => c.route === '/site/login').map(c => c.fields.password), [digest, digest]);
});

test('preference cookies and account names are safe in titles while password, codes, session tokens and raw Cookie remain protected', async t => {
  const {options} = await mockService(t);
  const session = createAuthSession(options);
  const url = new URL(options.elnBase);
  const prefs = ['ldap_check=0','page_type=summary','eln_page_limit=5','lock_interval=30','center_language=zh-CN',
    'language=english','lang=sample','last_active_time=987654','UM_distinctid=synthetic-stat',
    'Hm_lvt_abcd=fictional-visit','Hm_lpvt_abcd=fictional-page','short=small'];
  session.ingest(url, new Response('', {headers:[...prefs, 'ticket=opaque-session-secret'].map(v => ['set-cookie',v])}));
  for (const pair of prefs) {
    const value = pair.split('=')[1];
    const result = {title:credentials.account + ' ' + value, message:value};
    assert.deepEqual(session.assertSafeResult(result), result);
  }
  assert.throws(() => session.assertSafeResult({title:'opaque-session-secret'}), /safely/);
  const raw = 'Cookie: page_type=summary; ldap_check=0';
  const seeded = createCookieSession({baseUrl:url.href, cookieHeader:raw});
  assert.throws(() => seeded.assertSafeResult({title:raw}), /safely/);
  assert.equal(seeded.assertSafeResult({title:'summary',message:'0'}).title, 'summary');
  const shortPassword = createAuthSession({...options, credentials:{account:'paper',password:'xy'}});
  assert.throws(() => shortPassword.assertSafeResult({title:'paper xy'}), /safely/);
});

test('incorrect and expired codes preserve the MFA context; resend obtains a fresh challenge', async t => {
  let attempts = 0;
  const {options, calls} = await mockService(t, {onLogin({fields, json}) {
    if (!fields['mfaCodeInfo[code]']) return json({status:0,data:{mfaVF:true, isVerifyCodeSend:true, codeInfo:{attempt:++attempts}}});
    if (fields['mfaCodeInfo[code]'] === '1111') return json({status:0,data:{email_verify:false,message:credentials.password}});
    if (fields['mfaCodeInfo[code]'] === '2222') return json({status:0,data:{email_verify:false,message:'code out off expire'}});
    return json({status:1});
  }});
  const session = createAuthSession(options);
  assert.deepEqual((await session.login()).codeInfo,{attempt:1});
  for (const [code, reason] of [['1111',/不正确/], ['2222',/过期/]]) {
    await assert.rejects(session.login({mfaCodeInfo:{code}}), e =>
      e instanceof AuthError && reason.test(e.message) && !e.message.includes(credentials.password));
    assert.equal(calls.at(-1).fields['mfaCodeInfo[attempt]'], '1');
  }
  assert.deepEqual((await session.resendMfa()).codeInfo,{attempt:2});
  assert.deepEqual(await session.login({mfaCodeInfo:{code:'3333'}}), {authenticated:true});
  assert.equal(calls.filter(c => c.route === '/site/login').at(-1).fields['mfaCodeInfo[attempt]'], '2');
  assert.equal(calls.filter(c => c.route === '/site/login-account').length, 2);
  for (const code of ['1111','2222','3333']) assert.throws(() => session.assertSafeResult({title:code}), /safely/);
});

test('typed authentication errors describe connectivity, preflight HTTP, disabled account, failed mail, bad password and missing ELN session', async t => {
  const network = await mockService(t);
  await assert.rejects(createAuthSession({...network.options, fetchImpl:async () => { throw new Error(credentials.password); }}).login(),
    e => e instanceof AuthError && /连接登录站点/.test(e.message) && !e.message.includes(credentials.password));
  const failed = await mockService(t, {preflight:({res}) => res.writeHead(503).end(credentials.password)});
  await assert.rejects(createAuthSession(failed.options).login(), e => e instanceof AuthError && /预检.*HTTP 503/.test(e.message));
  for (const [data, reason] of [[{forbidden:true},/禁用/], [{mfaVF:true,isVerifyCodeSend:0},/邮件发送失败/], [{},/账号或密码不正确/]]) {
    const {options} = await mockService(t, {onLogin:({json}) => json({status:0,data:{...data,message:credentials.password}})});
    await assert.rejects(createAuthSession(options).login(), e => e instanceof AuthError && reason.test(e.message) && !e.message.includes(credentials.password));
  }
  const missing = await mockService(t, {redirect:'/portal/landing'});
  await assert.rejects(createAuthSession(missing.options).login(), e => e instanceof AuthError && /未取得 ELN 会话/.test(e.message));
});

test('sibling Plug and ELN hosts share only matching domain/path/secure cookies', () => {
  const plug = new URL('https://plug.synthetic.invalid/site/login');
  const session = createCookieSession({baseUrl:plug.origin, cookieHeader:'layout=0'});
  const response = new Response('', {headers:[
    ['set-cookie','sims_u=synthetic-shared; Domain=.synthetic.invalid; Path=/; Secure'],
    ['set-cookie','scoped=synthetic-scoped; Domain=.synthetic.invalid; Path=/site'],
    ['set-cookie','wrong=synthetic-foreign; Domain=foreign.invalid; Path=/'],
    ['set-cookie','expired=synthetic-old; Max-Age=0; Path=/'],
    ['set-cookie','last_active_time=synthetic-clock; Path=/'],
  ]});
  session.ingest(plug, response);
  assert.equal(session.headerFor(new URL('http://eln.synthetic.invalid/')), '');
  assert.equal(session.headerFor(new URL('https://eln.synthetic.invalid/sitewide')), 'sims_u=synthetic-shared');
  assert.equal(session.headerFor(new URL('https://eln.synthetic.invalid/site/next')), 'scoped=synthetic-scoped; sims_u=synthetic-shared');
  assert.equal(session.headerFor(new URL('https://eln.synthetic.invalid.bad.invalid/')), '');
  session.ingest(plug, new Response('', {headers:{'set-cookie':'sims_u=; Domain=.synthetic.invalid; Path=/; Max-Age=0'}}));
  assert.equal(session.headerFor(new URL('https://eln.synthetic.invalid/')), '');
  assert.throws(() => session.assertSafeResult({ echo:'synthetic-shared' }));
});

test('SSO stops after eight redirect hops', async t => {
  const { options, calls } = await mockService(t, { redirect:'/' });
  await assert.rejects(createAuthSession(options).login());
  assert.equal(calls.filter(call => call.route === '/').length, 9);
});

for (const redirect of ['/?r=experiment/experiment/index', '/index.php?r=experiment/index', '/workspace/open?r=experiment/index']) {
  test('ELN SSO follows its own index and carries the session cookie from the 302: ' + redirect, async t => {
    const plug = await mockService(t);
    const eln = await mockService(t, { redirect, redirectSession: true });
    const session = createAuthSession({ ...eln.options, authBase: plug.base });
    assert.deepEqual(await session.login(), { authenticated: true });
    assert.deepEqual(plug.calls.map(call => call.route), ['/site/login-account','/site/login']);
    assert.deepEqual(eln.calls.map(call => call.url.pathname + call.url.search), ['/', redirect, '/?r=site/is-login']);
    const [, landing, confirmation] = eln.calls;
    assert.equal(landing.method, 'GET');
    assert.equal(landing.headers.accept, HTML_ACCEPT);
    for (const call of [landing, confirmation]) assert.match(call.headers.cookie, /integle_session=fictional-eln-session/);
  });
}

test('SSO rejects protected actions and ambiguous index redirects before issuing the GET', async t => {
  for (const redirect of [
    '/?r=experiment/del-experiment', '/?r=experiment/submit-signing', '/?r=experiment/save-experiment',
    '/?r=experiment/sign-view', '/?r=experiment/index&r=experiment/index',
    '/?r=experiment/index&r%5B%5D=experiment/index', '/test/%64el-experiment', '/book/ajax-remove-book',
    '/upload/create-log', '/?r=experiment/new-exp', '/?r=experiment/add-module', '/?r=experiment/archive',
  ]) {
    const { options, calls } = await mockService(t, { redirect });
    await assert.rejects(createAuthSession(options).login(), /ELN 单点登录跳转超出允许范围/);
    assert.deepEqual(calls.map(call => call.route), ['/site/login-account','/site/login','/']);
  }
});

test('SSO can follow Plug landing routes but rejects third origins and URL credentials', async t => {
  const plug = await mockService(t);
  const foreign = await mockService(t);
  const landing = await mockService(t, { redirect:plug.base + '/portal/exchange?r=experiment/index', redirectSession:true });
  assert.deepEqual(await createAuthSession({ ...landing.options, authBase:plug.base }).login(), {authenticated:true});
  assert.deepEqual(plug.calls.map(call => call.route), ['/site/login-account','/site/login','experiment/index']);
  const foreignLanding = await mockService(t, { redirect:foreign.base + '/?r=experiment/index' });
  await assert.rejects(createAuthSession({ ...foreignLanding.options, authBase:plug.base }).login(), /ELN 单点登录跳转超出允许范围/);
  assert.deepEqual(foreignLanding.calls.map(call => call.route), ['/']);
  const eln = await mockService(t, { redirect: url => 'http://fictional-user@' + url.host + '/?r=experiment/index' });
  await assert.rejects(createAuthSession({ ...eln.options, authBase: plug.base }).login(), /ELN 单点登录跳转超出允许范围/);
  assert.deepEqual(eln.calls.map(call => call.route), ['/']);
  assert.deepEqual(foreign.calls, []);
});

test('expired read-only requests renew at most once, masking the response', async t => {
  let attempts = 0;
  const { options, calls } = await mockService(t, { business({ json }) { attempts++; json({ status: 302, msg: credentials.password }); } });
  await assert.rejects(createInElnClient(options).viewExperiment('42'), error => !error.message.includes(credentials.password));
  assert.equal(attempts, 2);
  assert.equal(calls.filter(call => call.route === '/site/login').length, 2);
});

for (const verdict of ['saved','unchanged','partial']) test('expired save is reconciled before retry (' + verdict + ')', async t => {
  let saves = 0;
  const { calls, options } = await mockService(t, { business({ route, res, json }) {
    if (route === 'experiment/save-experiment' && ++saves === 1) {
      res.writeHead(302, { location: '/site/login-account' }); return res.end();
    }
    if (route === 'experiment/reload-module') return json({status: 1, data: '<p>fixture</p>'});
    return json({status: 1});
  } });
  const client = createInElnClient(options);
  const saving = client.saveExperimentDraft({ base_data: { experiment_id: '42' }, module_data: [] }, { async reconcile() {
    await client.viewExperiment('42');
    await client.reloadModule('31');
    return verdict;
  } });
  if (verdict === 'partial') await assert.rejects(saving);
  else assert.equal((await saving).status, 1);
  const routes = calls.map(call => call.route);
  assert.equal(routes.filter(route => route === 'experiment/save-experiment').length, verdict === 'unchanged' ? 2 : 1);
  assert.ok(routes.lastIndexOf('experiment/reload-module') > routes.indexOf('experiment/save-experiment'));
  if (verdict === 'unchanged') assert.equal(routes.at(-1), 'experiment/save-experiment');
});

test('new upload log rotation is protected on the same response; preference cookie 0 permits chunk zero', async t => {
  const { base } = await mockService(t, { business({ res, json }) {
    res.setHeader('set-cookie', 'rotated=fictional-replacement; Path=/');
    return json({ status: 1, data: { notUploaded: [0], html: 'fictional-replacement' } });
  } });
  const client = createInElnClient({ baseUrl: base, cookieHeader: 'ldap_check=0' });
  assert.deepEqual(client.assertSafeResult({ status: 1, data: { notUploaded: [0] } }).data.notUploaded, [0]);
  await assert.rejects(client.requestDraftRoute('upload/create-log', { body: new FormData() }), /safely/);
});

test('irreversible endpoints are absent from the extended allowlist', () => {
  assert.equal(assertDraftOnlyEndpoint('/site/login'), 'site/login');
  assert.equal(assertDraftOnlyEndpoint('/site/login-account?referer=https%3A%2F%2Fsynthetic.invalid'), 'site/login-account');
  assert.throws(() => assertDraftOnlyEndpoint('/site/login?r=experiment/del-experiment'));
  for (const route of ['experiment/submit-signing','experiment/submit-pretrial','experiment/sign-experiment',
    'experiment/del-experiment','experiment/del-experiment-module','experiment/lock','upload/delete-file',
    'book/ajax-remove-book','experiment/sign-view']) assert.throws(() => assertDraftOnlyEndpoint('/?r=' + route));
});

test('conflicting HTML editable flags cannot unlock a draft', () => {
  for (const [edit, field, editable] of [[0,'1',false], [1,'0',false], [1,'1',true]]) {
    const data = { edit, expId: '51', contentHtml:'<input id="exp_edit" value="' + field + '">' };
    assert.equal(parseExperimentViewResponse({status:1, data}).editable, editable);
  }
});

for (const mode of ['all','none','some','unreadable']) test('direct JIT save compares actual view and reloaded editor: ' + mode, async t => {
  let draft = { base_data: { experiment_id:'51', title:'before', keywords:'paper' },
    module_data: [{info:{real_id:'8',component_id:2,name:'Procedure'},data:{html:'<p>original</p>'}}] };
  const desired = structuredClone(draft);
  desired.base_data.title = 'after';
  desired.module_data[0].data.html = '<p>edited</p>';
  let saves = 0;
  const { options, calls } = await mockService(t, { business({ route, fields, json }) {
    if (route === 'experiment/view-exp') return json({ status:1, data:{edit:1, ...draft} });
    if (route === 'experiment/reload-module') return json({ status:1,
      data: mode === 'unreadable' && saves ? null : draft.module_data[0].data.html });
    if (route === 'experiment/save-experiment') {
      saves++;
      if (mode === 'all' || saves === 2) draft = decodeTempData(fields.tempData);
      else if (mode === 'some') draft.base_data.title = desired.base_data.title;
      return json(saves === 1 ? {status:0, msg:'请先登录'} : {status:1});
    }
  } });
  const saving = createInElnClient(options).saveExperimentDraft(desired);
  if (['some','unreadable'].includes(mode)) await assert.rejects(saving);
  else assert.equal((await saving).status, 1);
  assert.equal(saves, mode === 'none' ? 2 : 1);
  assert.deepEqual(calls.filter(call => call.route.startsWith('experiment/')).map(call => call.route), [
    'experiment/view-exp','experiment/reload-module','experiment/save-experiment',
    'experiment/view-exp','experiment/reload-module',...(mode === 'none' ? ['experiment/save-experiment'] : []),
  ]);
});
