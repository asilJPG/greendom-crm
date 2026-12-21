// Вход владельца через Lokma Hub (lib/sso.js) на настоящем Postgres (PGlite). Хаб подменяется функцией fetch.
const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');

process.env.INGEST_TOKEN = 'ingest-token-for-tests-0123456789abcdef';
process.env.SESSION_SECRET = 'session-secret-for-tests-0123456789';
process.env.SETUP_KEY = 'setup-key-for-tests-0123456789abcdef';

const pg = new PGlite();
globalThis.__TEST_DB = {
  query: async (text, params) => (await pg.query(text, params)).rows,
  transaction: async (list) => pg.transaction(async (tx) => { const out = []; for (const [t, p] of list) out.push((await tx.query(t, p || [])).rows); return out; }),
};
const db = globalThis.__TEST_DB;

const { ensureSchema } = require('../lib/db');
const { hashPassword } = require('../lib/auth');
const { handleSso, readConfig, SITE_ID } = require('../lib/sso');
const login = require('../api/login');
const status = require('../api/status');

const HUB = 'https://hub.example.test';
const KEY = 'ab'.repeat(32);
const CODE = 'A'.repeat(20) + '_-' + 'z9'.repeat(10) + 'q';
const OWNER_PW = 'owner-test-pw-1';
const KEEPER_PW = 'keeper-test-pw-1';
let ownerId, keeperId;

function call(fn, { method = 'GET', body, query = {}, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const res = {
      code: 200, headers: {}, body: null,
      status(c) { this.code = c; return this; },
      setHeader(k, v) { this.headers[k] = v; },
      json(o) { this.body = o; resolve(this); return this; },
      end(o) { this.body = o; resolve(this); return this; },
    };
    Promise.resolve(fn({ method, body, query, headers: { 'x-forwarded-for': '10.9.0.1', ...headers } }, res)).catch(reject);
  });
}
const cookieOf = (r) => String(r.headers['Set-Cookie'] || '').split(';')[0];

function setEnv(over = {}) {
  const base = { HUB_URL: HUB, HUB_SSO_KEY: KEY, HUB_USER_ID: String(ownerId) };
  for (const [k, v] of Object.entries({ ...base, ...over })) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

// Подменный хаб: отвечает тем, что задано, и запоминает запросы.
function hub(reply) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return typeof reply === 'function' ? reply(url, opts) : reply();
  };
  return { calls, fetchImpl };
}
const json = (obj, status = 200) => () => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
const OK = json({ ok: true, app: SITE_ID, sub: 'owner' });

// Перехват журнала сервера: код из адреса не должен туда попадать.
const logged = [];
for (const m of ['log', 'error', 'warn', 'info']) {
  const orig = console[m].bind(console);
  console[m] = (...a) => { logged.push(a.map(String).join(' ')); orig(...a); };
}

async function sso(query, opts = {}) {
  const { fetchImpl, calls } = opts.hub || hub(OK);
  const r = await call((req, res) => handleSso(req, res, { fetchImpl, timeoutMs: opts.timeoutMs }), { query });
  return Object.assign(r, { calls });
}

function assertFailed(r, reason) {
  assert.equal(r.code, 303);
  assert.equal(r.headers.Location, `/sso-error?r=${reason}`);
  assert.match(r.headers['Set-Cookie'], /^cs=; .*Max-Age=0/, 'прежняя сессия закрыта');
  assert.equal(r.headers['Cache-Control'], 'no-store');
  assert.equal(r.headers['Referrer-Policy'], 'no-referrer');
}

test.before(async () => {
  await ensureSchema();
  [{ id: ownerId }] = await db.query(`INSERT INTO app_users(name, role, pass_hash) VALUES ('Владелец','admin',$1) RETURNING id`, [hashPassword(OWNER_PW)]);
  [{ id: keeperId }] = await db.query(`INSERT INTO app_users(name, role, pass_hash) VALUES ('Склад','keeper',$1) RETURNING id`, [hashPassword(KEEPER_PW)]);
  setEnv();
});

test('успех: один POST к хабу, сессия владельца, журнал hub_sso, 303 на стартовую', async () => {
  const h = hub(OK);
  const r = await sso({ code: CODE }, { hub: h });
  assert.equal(r.code, 303);
  assert.equal(r.headers.Location, '/');
  assert.equal(r.headers['Cache-Control'], 'no-store');
  assert.equal(r.headers['Referrer-Policy'], 'no-referrer');
  assert.match(r.headers['Set-Cookie'], /^cs=[^;]+; HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=43200$/);

  assert.equal(h.calls.length, 1);
  const { url, opts } = h.calls[0];
  assert.equal(url, `${HUB}/api/sso/exchange`);
  assert.equal(opts.method, 'POST');
  assert.equal(opts.redirect, 'manual');
  assert.equal(opts.cache, 'no-store');
  assert.equal(opts.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(opts.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(opts.body), { app: SITE_ID, code: CODE });
  assert.ok(opts.signal);

  // Свежий браузер: с этой cookie /api/status сразу узнаёт владельца, роль из базы.
  const st = await call(status, { headers: { cookie: cookieOf(r) } });
  assert.equal(st.code, 200);
  assert.deepEqual(st.body.user, { name: 'Владелец', role: 'admin', must_change: false });

  const [a] = await db.query(`SELECT user_name, action, detail FROM audit_log ORDER BY id DESC LIMIT 1`);
  assert.deepEqual(a, { user_name: 'Владелец', action: 'login_hub_sso', detail: 'hub_sso' });
});

test('HUB_USER_ID определяет учётную запись, а не первый администратор', async () => {
  setEnv({ HUB_USER_ID: String(keeperId) });
  const r = await sso({ code: CODE });
  const st = await call(status, { headers: { cookie: cookieOf(r) } });
  assert.equal(st.body.user.name, 'Склад');
  assert.equal(st.body.user.role, 'keeper');
  setEnv();
});

test('чужой app, другой sub, лишние поля, ok:false -> отказ без сессии', async () => {
  const bad = [
    { ok: true, app: SITE_ID === 'sklad' ? 'greenhouse' : 'sklad', sub: 'owner' },
    { ok: true, app: SITE_ID, sub: 'admin' },
    { ok: true, app: SITE_ID, sub: 'owner', uid: 1 },
    { ok: false, app: SITE_ID, sub: 'owner' },
    { ok: 'true', app: SITE_ID, sub: 'owner' },
    [true],
  ];
  for (const body of bad) assertFailed(await sso({ code: CODE }, { hub: hub(json(body)) }), 'bad_response');
  assertFailed(await sso({ code: CODE }, { hub: hub(() => new Response('не json', { status: 200 })) }), 'bad_response');
  assertFailed(await sso({ code: CODE }, { hub: hub(() => new Response('x'.repeat(10000), { status: 200 })) }), 'bad_response');
});

test('повторный или просроченный код (хаб 401), перенаправление от хаба -> отказ', async () => {
  // Хаб как настоящий: код одноразовый.
  const used = new Set();
  const h = hub((url, opts) => {
    const { code } = JSON.parse(opts.body);
    if (used.has(code)) return new Response(JSON.stringify({ ok: false }), { status: 401 });
    used.add(code);
    return OK();
  });
  const first = await sso({ code: CODE }, { hub: h });
  assert.equal(first.headers.Location, '/');
  assertFailed(await sso({ code: CODE }, { hub: h }), 'rejected');
  assert.equal(h.calls.length, 2, 'без автоматических повторов');

  assertFailed(await sso({ code: CODE }, { hub: hub(json({ ok: false }, 401)) }), 'rejected');
  assertFailed(await sso({ code: CODE }, { hub: hub(() => new Response(null, { status: 302, headers: { Location: 'https://evil.test/' } })) }), 'rejected');
});

test('хаб недоступен: 503, сеть, таймаут', async () => {
  assertFailed(await sso({ code: CODE }, { hub: hub(json({ ok: false }, 503)) }), 'unavailable');
  assertFailed(await sso({ code: CODE }, { hub: hub(() => { throw new TypeError('fetch failed'); }) }), 'unavailable');
  const slow = hub((url, opts) => new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason))));
  const t0 = Date.now();
  const keepAlive = setTimeout(() => {}, 5000); // таймер AbortSignal.timeout не держит процесс, на сервере его держит запрос
  assertFailed(await sso({ code: CODE }, { hub: slow, timeoutMs: 50 }), 'unavailable');
  clearTimeout(keepAlive);
  assert.ok(Date.now() - t0 < 2000);
});

test('нет или неверные настройки -> хаб не вызывается', async () => {
  const cases = [
    { HUB_URL: undefined }, { HUB_SSO_KEY: undefined }, { HUB_USER_ID: undefined },
    { HUB_URL: 'http://hub.example.test' }, { HUB_URL: 'https://hub.example.test/api' }, { HUB_URL: 'https://hub.example.test?x=1' },
    { HUB_URL: 'https://u:p@hub.example.test' }, { HUB_URL: 'не адрес' },
    { HUB_SSO_KEY: 'AB'.repeat(32) }, { HUB_SSO_KEY: 'ab'.repeat(31) }, { HUB_USER_ID: '0' }, { HUB_USER_ID: '1abc' }, { HUB_USER_ID: '-1' },
  ];
  for (const c of cases) {
    setEnv(c);
    const h = hub(OK);
    assertFailed(await sso({ code: CODE }, { hub: h }), 'config');
    assert.equal(h.calls.length, 0, JSON.stringify(c));
  }
  setEnv({ HUB_URL: 'https://hub.example.test/' });
  assert.equal(readConfig().hubOrigin, HUB);
  setEnv();
});

test('отключённый или несуществующий пользователь -> без сессии', async () => {
  await db.query(`UPDATE app_users SET active=false WHERE id=$1`, [ownerId]);
  assertFailed(await sso({ code: CODE }), 'account');
  await db.query(`UPDATE app_users SET active=true WHERE id=$1`, [ownerId]);

  setEnv({ HUB_USER_ID: '999999' });
  assertFailed(await sso({ code: CODE }), 'account');
  setEnv();
  const [{ n }] = await db.query(`SELECT count(*)::int AS n FROM app_users`);
  assert.equal(n, 2, 'пользователи не создаются');
});

test('из запроса берётся только code нужного вида', async () => {
  const bad = [
    { code: CODE.slice(1) }, { code: CODE + 'a' }, { code: CODE.slice(0, 42) + '=' }, { code: CODE.slice(0, 42) + '.' },
    { code: [CODE, CODE] }, { code: CODE, uid: '1' }, { code: CODE, return: 'https://evil.test' }, { token: CODE },
  ];
  for (const q of bad) {
    const h = hub(OK);
    assertFailed(await sso(q, { hub: h }), 'request');
    assert.equal(h.calls.length, 0);
  }
});

test('без параметров -> обратно в хаб (адрес из настроек), без настроек -> на вход', async () => {
  let r = await sso({});
  assert.equal(r.code, 303);
  assert.equal(r.headers.Location, HUB + '/');
  assert.equal(r.headers['Set-Cookie'], undefined);
  setEnv({ HUB_URL: undefined });
  r = await sso({});
  assert.equal(r.headers.Location, '/');
  setEnv();
});

test('через api/login: GET идёт в SSO, POST по паролю работает как раньше', async () => {
  const r = await call(login, { method: 'GET', query: {} });
  assert.equal(r.code, 303);
  const p = await call(login, { method: 'POST', body: { password: KEEPER_PW } });
  assert.equal(p.code, 200);
  assert.equal(p.body.name, 'Склад');
  const st = await call(status, { headers: { cookie: cookieOf(p) } });
  assert.equal(st.body.user.role, 'keeper');
  const wrong = await call(login, { method: 'POST', body: { password: 'nope-nope' } });
  assert.equal(wrong.code, 401);
  const put = await call(login, { method: 'PUT' });
  assert.equal(put.code, 405);
});

test('код не попадает ни в журнал сервера, ни в адреса, ни в audit_log', async () => {
  const all = logged.join('\n');
  assert.ok(!all.includes(CODE));
  assert.ok(!all.includes(KEY));
  const rows = await db.query(`SELECT detail FROM audit_log`);
  assert.ok(rows.every((x) => !x.detail.includes(CODE)));
});
