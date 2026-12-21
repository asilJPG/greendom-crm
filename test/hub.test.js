// Вход владельца через Lokma Hub (OIDC Code + PKCE): локальный тестовый issuer, временные ключи, вымышленные профили.
// Рабочий хаб и рабочие ключи не используются. Проверяем контракт Lokma Hub v2 со стороны сайта.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { PGlite } = require('@electric-sql/pglite');
let jose; // только ES-модуль: загружается в первом тесте через import(), как в среде Vercel

process.env.INGEST_TOKEN = 'ingest-token-for-tests-0123456789abcdef';
process.env.SESSION_SECRET = 'session-secret-for-tests-0123456789';
process.env.SETUP_KEY = 'setup-key-for-tests-0123456789abcdef';
delete process.env.HUB_PUBLIC_JWKS;

const pg = new PGlite();
const db = {
  query: async (text, params) => (await pg.query(text, params)).rows,
  transaction: async (list) => pg.transaction(async (tx) => { const out = []; for (const [t, p] of list) out.push((await tx.query(t, p || [])).rows); return out; }),
};
globalThis.__TEST_DB = db;

const ISS = 'https://hub.test';
const REDIRECT = 'https://site.test/api/hub/callback';

// ───── тестовый хаб ─────
const hub = {
  codes: new Map(), // code -> привязки
  tokens: new Map(), // access_token -> { sid, session_exp, revoked }
  down: false,
  statusCalls: [],
  tamper: null, // (claims, header, body) => правка ответа токена
};

function issueCode(authUrl, { uid = '1', mode = 'guest', sessionExp = null, sid = 'sid-' + crypto.randomBytes(6).toString('hex') } = {}) {
  const p = new URL(authUrl).searchParams;
  const code = crypto.randomBytes(32).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  hub.codes.set(code, {
    client_id: p.get('client_id'), redirect_uri: p.get('redirect_uri'), challenge: p.get('code_challenge'), nonce: p.get('nonce'),
    uid, mode, sid, session_exp: sessionExp || now + 8 * 3600, exp: now + 60,
  });
  return { code, state: p.get('state'), sid };
}

let keys; // { priv, kid }
async function tokenEndpoint(body) {
  const f = new URLSearchParams(body);
  const c = hub.codes.get(f.get('code'));
  hub.codes.delete(f.get('code')); // атомарное погашение
  const bad = () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400, headers: { 'content-type': 'application/json' } });
  if (!c || f.get('grant_type') !== 'authorization_code' || c.client_id !== f.get('client_id') || c.redirect_uri !== f.get('redirect_uri')) return bad();
  const chal = crypto.createHash('sha256').update(f.get('code_verifier') || '').digest('base64url');
  if (chal !== c.challenge || c.exp < Date.now() / 1000) return bad();
  const now = Math.floor(Date.now() / 1000);
  const at = crypto.randomBytes(32).toString('base64url');
  hub.tokens.set(at, { sid: c.sid, session_exp: c.session_exp, revoked: false });
  let claims = { iss: ISS, aud: c.client_id, sub: 'owner-pairwise', local_user_id: c.uid, sid: c.sid, nonce: c.nonce, jti: crypto.randomUUID(),
    iat: now, exp: now + 60, auth_time: now - 10, hub_mode: c.mode, session_exp: c.session_exp };
  let header = { alg: 'RS256', typ: 'JWT', kid: keys.kid };
  let resp = { token_type: 'Bearer', expires_in: Math.min(8 * 3600, c.session_exp - now), access_token: at, scope: 'openid' };
  let signKey = keys.priv;
  if (hub.tamper) ({ claims = claims, header = header, resp = resp, signKey = signKey } = hub.tamper({ claims, header, resp, signKey }) || {});
  resp.id_token = await new jose.SignJWT(claims).setProtectedHeader(header).sign(signKey);
  return new Response(JSON.stringify(resp), { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

globalThis.__TEST_HUB = {
  issuer: ISS,
  redirectUri: REDIRECT,
  fetch: async (url, opts) => {
    assert.equal(opts.redirect, 'manual');
    if (hub.down) throw new TypeError('fetch failed');
    if (url === ISS + '/oidc/token') {
      assert.equal(opts.method, 'POST');
      assert.ok(!opts.headers.authorization, 'без авторизации клиента');
      return tokenEndpoint(String(opts.body));
    }
    if (url === ISS + '/api/hub/session/status') {
      const at = String(opts.headers.Authorization || '').replace(/^Bearer /, '');
      const body = JSON.parse(opts.body);
      hub.statusCalls.push(body);
      const t = hub.tokens.get(at);
      const out = !t || t.revoked || body.client_id !== 'greenhouse' ? { active: false } : { active: true, sid: t.sid, session_exp: t.session_exp };
      return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error('неожиданный адрес ' + url);
  },
};

const login = require('../api/login');
const logout = require('../api/logout');
const status = require('../api/status');
const movements = require('../api/movements');
const { hashPassword } = require('../lib/auth');
const { readJwks } = require('../lib/hub');

// ───── вызов обработчиков ─────
function call(fn, { method = 'GET', body, query = {}, cookie = '' } = {}) {
  return new Promise((resolve, reject) => {
    const res = {
      code: 200, headers: {}, body: null,
      status(c) { this.code = c; return this; },
      setHeader(k, v) { this.headers[k] = v; },
      json(o) { this.body = o; resolve(this); return this; },
      end(o) { this.body = o; resolve(this); return this; },
    };
    const headers = { 'x-forwarded-for': '10.9.0.1', host: 'site.test' };
    if (cookie) headers.cookie = cookie;
    Promise.resolve(fn({ method, body, query, headers }, res)).catch(reject);
  });
}
const cookies = (r) => [].concat(r.headers['Set-Cookie'] || []);
const pick = (r, name) => cookies(r).find((c) => c.startsWith(name.endsWith('_') ? name : name + '='));
const pair = (c) => c.split(';')[0];
const start = (query = {}) => call(login, { query: { __hub: 'start', ...query } });
const callback = (query, cookie) => call(login, { query: { __hub: 'callback', ...query }, cookie });

// Полный вход: start -> «хаб» выдаёт код -> callback. Возвращает ответ callback и cookie cs.
async function hubLogin(opts = {}, { cookie = '', query } = {}) {
  const s = await start(opts.ret ? { ret: opts.ret } : {});
  assert.equal(s.code, 303);
  const tx = pair(pick(s, 'hubtx_'));
  const { code, state, sid } = issueCode(s.headers.Location, opts);
  const r = await callback(query ? query({ code, state }) : { code, state }, [tx, cookie].filter(Boolean).join('; '));
  const cs = pick(r, 'cs');
  return { r, cs: cs && !/Max-Age=0/.test(cs) ? pair(cs) : null, sid, tx, code, state, authUrl: s.headers.Location };
}
const errOf = (r) => (r.code === 303 && r.headers.Location.startsWith('/hub-error') ? new URL(r.headers.Location, 'https://x').searchParams.get('r') : null);

let OWNER, KEEPER, OFF;
test('подготовка: ключи тестового хаба и профили', async () => {
  jose = await import('jose');
  const { publicKey, privateKey } = await jose.generateKeyPair('RS256', { extractable: true });
  keys = { priv: privateKey, kid: 'test-2026-01' };
  const jwk = await jose.exportJWK(publicKey);
  process.env.HUB_PUBLIC_JWKS = JSON.stringify({ keys: [{ ...jwk, kid: keys.kid, use: 'sig', alg: 'RS256' }] });
  await call(status, {}); // схема
  const ins = async (name, role, active = true) =>
    (await db.query('INSERT INTO app_users(name, role, pass_hash, active) VALUES ($1,$2,$3,$4) RETURNING id', [name, role, hashPassword(name + '-pw-1'), active]))[0].id;
  OWNER = await ins('Владелец', 'admin');
  KEEPER = await ins('Кладовщик', 'keeper');
  OFF = await ins('Уволенный', 'director', false);
});

test('без HUB_PUBLIC_JWKS или с неверным значением вход через хаб выключен, кнопки нет', async () => {
  const saved = process.env.HUB_PUBLIC_JWKS;
  for (const v of [undefined, '', '{', '{"keys":[]}', JSON.stringify({ keys: [{ kty: 'oct', kid: 'x', k: 'AAAA' }] }),
    JSON.stringify({ keys: [{ ...JSON.parse(saved).keys[0], d: 'secret' }] }), JSON.stringify({ keys: [{ ...JSON.parse(saved).keys[0], alg: 'HS256' }] })]) {
    if (v === undefined) delete process.env.HUB_PUBLIC_JWKS; else process.env.HUB_PUBLIC_JWKS = v;
    assert.equal(readJwks(), null, String(v).slice(0, 40));
    const p = await start({ probe: '1' });
    assert.deepEqual(p.body, { enabled: false });
    const s = await start();
    assert.equal(errOf(s), 'unavailable');
    assert.ok(!pick(s, 'hubtx_'), 'транзакции нет');
  }
  process.env.HUB_PUBLIC_JWKS = saved;
  assert.deepEqual((await start({ probe: '1' })).body, { enabled: true });
});

test('start: 303 на authorize с PKCE S256, три независимых случайных значения, защищённая cookie транзакции', async () => {
  const s = await start();
  assert.equal(s.code, 303);
  assert.equal(s.headers['Referrer-Policy'], 'no-referrer');
  assert.equal(s.headers['Cache-Control'], 'no-store');
  const u = new URL(s.headers.Location);
  assert.equal(u.origin + u.pathname, ISS + '/oidc/authorize');
  const p = u.searchParams;
  assert.equal(p.get('response_type'), 'code');
  assert.equal(p.get('scope'), 'openid');
  assert.equal(p.get('client_id'), 'greenhouse');
  assert.equal(p.get('redirect_uri'), REDIRECT);
  assert.equal(p.get('code_challenge_method'), 'S256');
  for (const k of ['state', 'nonce']) assert.match(p.get(k), /^[A-Za-z0-9_-]{43}$/);
  assert.match(p.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(p.get('state'), p.get('nonce'));
  const c = pick(s, 'hubtx_');
  assert.match(c, /HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=300$/);
  assert.ok(!/Domain=/i.test(c));
  for (const k of ['state', 'nonce', 'code_challenge']) assert.ok(!c.includes(p.get(k)), 'значения транзакции в cookie зашифрованы');
  // client_id и redirect_uri из браузера не берутся
  const s2 = await start({ client_id: 'pipls', redirect_uri: 'https://evil.test/cb' });
  const p2 = new URL(s2.headers.Location).searchParams;
  assert.equal(p2.get('client_id'), 'greenhouse');
  assert.equal(p2.get('redirect_uri'), REDIRECT);
});

test('успешный вход: существующий профиль с локальной ролью, 303 без параметров, токены не в браузере, аудит hub_sso', async () => {
  const { r, cs, sid } = await hubLogin({ uid: String(OWNER), mode: 'guest' });
  assert.equal(r.code, 303);
  assert.equal(r.headers.Location, '/');
  assert.equal(r.headers['Referrer-Policy'], 'no-referrer');
  assert.ok(cs, 'сессия выдана');
  assert.match(pick(r, 'hubtx_'), /Max-Age=0/, 'транзакция удалена');
  assert.ok(!/Max-Age/.test(pick(r, 'cs')), 'гость: cookie до закрытия браузера');
  const me = await call(status, { cookie: cs });
  assert.equal(me.code, 200);
  assert.deepEqual([me.body.user.id, me.body.user.name, me.body.user.role], [OWNER, 'Владелец', 'admin']);
  const [row] = await db.query('SELECT * FROM hub_sessions WHERE hub_sid=$1', [sid]);
  assert.equal(row.user_id, OWNER);
  assert.equal(row.mode, 'guest');
  const tokens = [...hub.tokens.keys()];
  for (const t of tokens) {
    assert.ok(!row.token_enc.includes(t), 'access_token в базе зашифрован');
    assert.ok(!cs.includes(t) && !JSON.stringify(me.body).includes(t), 'access_token не попадает в браузер');
  }
  const [a] = await db.query(`SELECT action, detail, user_name FROM audit_log WHERE detail LIKE 'hub_sso%' ORDER BY id DESC LIMIT 1`);
  assert.deepEqual([a.action, a.detail, a.user_name], ['login', 'hub_sso ok (guest)', 'Владелец']);
});

test('trusted: cookie живёт до меньшего из 8 часов и конца сессии хаба; страница возврата только внутренняя', async () => {
  const soon = Math.floor(Date.now() / 1000) + 3600;
  const { r, cs } = await hubLogin({ uid: String(OWNER), mode: 'trusted', sessionExp: soon, ret: '/stock' });
  assert.equal(r.headers.Location, '/stock');
  const age = Number(/Max-Age=(\d+)/.exec(pick(r, 'cs'))[1]);
  assert.ok(age <= 3600 && age > 3500, String(age));
  const exp = JSON.parse(Buffer.from(cs.slice(3).split('.')[0], 'base64url').toString()).exp;
  assert.ok(exp <= soon * 1000);
  for (const ret of ['//evil.test', 'https://evil.test', '/api/users', '/stock?x=1']) {
    const x = await hubLogin({ uid: String(OWNER), ret });
    assert.equal(x.r.headers.Location, '/', ret);
  }
  const t8 = await hubLogin({ uid: String(OWNER), mode: 'trusted', sessionExp: Math.floor(Date.now() / 1000) + 30 * 86400 });
  assert.ok(Number(/Max-Age=(\d+)/.exec(pick(t8.r, 'cs'))[1]) <= 8 * 3600);
});

test('ошибки callback: подмена state, нет транзакции, повтор кода, неверный verifier, отказ, code+error, дубли', async () => {
  // подмена state
  let x = await hubLogin({ uid: String(OWNER) }, { query: ({ code, state }) => ({ code, state: state.slice(0, -1) + (state.endsWith('A') ? 'B' : 'A') }) });
  assert.ok(['expired', 'request'].includes(errOf(x.r)), x.r.headers.Location);
  assert.equal(x.cs, null);
  // без cookie транзакции (другой браузер)
  const s = await start();
  const { code, state } = issueCode(s.headers.Location, { uid: String(OWNER) });
  x = { r: await callback({ code, state }, '') };
  assert.equal(errOf(x.r), 'expired');
  // повторное использование того же кода
  const ok = await hubLogin({ uid: String(OWNER) });
  assert.ok(ok.cs);
  const again = await callback({ code: ok.code, state: ok.state }, ok.tx);
  assert.equal(errOf(again), 'invalid_grant');
  // неверный verifier: код выдан под challenge другой транзакции
  const s1 = await start();
  const s2 = await start();
  const c1 = issueCode(s1.headers.Location, { uid: String(OWNER) });
  const st2 = new URL(s2.headers.Location).searchParams.get('state');
  const r = await callback({ code: c1.code, state: st2 }, pair(pick(s2, 'hubtx_')));
  assert.equal(errOf(r), 'invalid_grant');
  // отказ хаба
  const s3 = await start();
  const st3 = new URL(s3.headers.Location).searchParams.get('state');
  assert.equal(errOf(await callback({ error: 'access_denied', state: st3 }, pair(pick(s3, 'hubtx_')))), 'denied');
  // code и error вместе; дубли параметров; чужой iss
  const s4 = await start();
  const st4 = new URL(s4.headers.Location).searchParams.get('state');
  const tx4 = pair(pick(s4, 'hubtx_'));
  assert.equal(errOf(await callback({ code: 'x', error: 'access_denied', state: st4 }, tx4)), 'request');
  assert.equal(errOf(await callback({ code: ['a', 'b'], state: st4 }, tx4)), 'request');
  const s5 = await start();
  const c5 = issueCode(s5.headers.Location, { uid: String(OWNER) });
  assert.equal(errOf(await callback({ code: c5.code, state: c5.state, iss: 'https://evil.test' }, pair(pick(s5, 'hubtx_')))), 'request');
  // ни одна ошибка не открыла сессию
  const fails = await db.query(`SELECT count(*)::int AS n FROM audit_log WHERE action='login_fail' AND detail LIKE 'hub_sso:%'`);
  assert.ok(fails[0].n >= 7);
});

test('просроченная транзакция (больше 5 минут) отклоняется до обмена', async () => {
  const realNow = Date.now;
  const s = await start();
  const c = issueCode(s.headers.Location, { uid: String(OWNER) });
  Date.now = () => realNow() + 5 * 60 * 1000 + 1000;
  try {
    assert.equal(errOf(await callback({ code: c.code, state: c.state }, pair(pick(s, 'hubtx_')))), 'expired');
  } finally {
    Date.now = realNow;
  }
  assert.ok(hub.codes.has(c.code), 'к хабу не обращались');
});

test('два одновременных обмена одного кода: вход только один', async () => {
  const s = await start();
  const c = issueCode(s.headers.Location, { uid: String(OWNER) });
  const tx = pair(pick(s, 'hubtx_'));
  const [a, b] = await Promise.all([callback({ code: c.code, state: c.state }, tx), callback({ code: c.code, state: c.state }, tx)]);
  const okN = [a, b].filter((r) => r.headers.Location === '/').length;
  assert.equal(okN, 1);
  assert.equal([a, b].map(errOf).filter(Boolean)[0], 'invalid_grant');
});

test('ID Token: подмена nonce, kid, iss, aud, azp, alg, typ, local_user_id, сроков и типа токена отклоняется', async () => {
  const { privateKey: otherKey } = await jose.generateKeyPair('RS256');
  const now = Math.floor(Date.now() / 1000);
  const cases = {
    nonce: ({ claims }) => ({ claims: { ...claims, nonce: 'other' } }),
    kid: ({ header }) => ({ header: { ...header, kid: 'unknown' } }),
    'чужой ключ': () => ({ signKey: otherKey }),
    iss: ({ claims }) => ({ claims: { ...claims, iss: 'https://evil.test' } }),
    aud: ({ claims }) => ({ claims: { ...claims, aud: 'pipls' } }),
    'aud массив': ({ claims }) => ({ claims: { ...claims, aud: ['greenhouse', 'pipls'] } }),
    azp: ({ claims }) => ({ claims: { ...claims, azp: 'pipls' } }),
    HS256: ({ header }) => ({ header: { ...header, alg: 'HS256' }, signKey: new TextEncoder().encode('x'.repeat(32)) }),
    typ: ({ header }) => ({ header: { ...header, typ: 'at+jwt' } }),
    jku: ({ header }) => ({ header: { ...header, jku: 'https://evil.test/jwks' } }),
    'exp-iat > 60': ({ claims }) => ({ claims: { ...claims, exp: claims.iat + 3600 } }),
    'iat в будущем': ({ claims }) => ({ claims: { ...claims, iat: now + 120, exp: now + 150 } }),
    'нет sid': ({ claims }) => { const c = { ...claims }; delete c.sid; return { claims: c }; },
    'нет jti': ({ claims }) => { const c = { ...claims }; delete c.jti; return { claims: c }; },
    'session_exp прошёл': ({ claims }) => ({ claims: { ...claims, session_exp: now - 10 } }),
    'hub_mode': ({ claims }) => ({ claims: { ...claims, hub_mode: 'admin' } }),
    'local_user_id число': ({ claims }) => ({ claims: { ...claims, local_user_id: Number(claims.local_user_id) } }),
    'local_user_id 01': ({ claims }) => ({ claims: { ...claims, local_user_id: '0' + claims.local_user_id } }),
    'local_user_id 1abc': ({ claims }) => ({ claims: { ...claims, local_user_id: claims.local_user_id + 'abc' } }),
    'local_user_id SQL': ({ claims }) => ({ claims: { ...claims, local_user_id: '1 OR 1=1' } }),
    token_type: ({ resp }) => ({ resp: { ...resp, token_type: 'DPoP' } }),
    refresh_token: ({ resp }) => ({ resp: { ...resp, refresh_token: 'r'.repeat(43) } }),
  };
  for (const [name, fn] of Object.entries(cases)) {
    hub.tamper = fn;
    const { r, cs } = await hubLogin({ uid: String(OWNER) });
    assert.ok(errOf(r), `${name}: ${r.headers.Location}`);
    assert.ok(['token', 'expired', 'hub_error'].includes(errOf(r)), `${name}: ${errOf(r)}`);
    assert.equal(cs, null, name);
  }
  hub.tamper = null;
});

test('local_user_id: несуществующий и отключённый профиль не входят; аккаунты не создаются', async () => {
  const [{ n: before }] = await db.query('SELECT count(*)::int AS n FROM app_users');
  for (const uid of ['999999', String(OFF)]) {
    const { r, cs } = await hubLogin({ uid });
    assert.equal(errOf(r), 'user');
    assert.equal(cs, null);
  }
  const [{ n: after }] = await db.query('SELECT count(*)::int AS n FROM app_users');
  assert.equal(after, before);
});

test('старая сессия другого сотрудника: успех заменяет её, ошибка не открывает прежний профиль', async () => {
  const pw = await call(login, { method: 'POST', body: { password: 'Кладовщик-pw-1' } });
  assert.equal(pw.code, 200, 'обычный вход по паролю работает');
  const keeperCs = pair(pick(pw, 'cs'));
  assert.equal((await call(status, { cookie: keeperCs })).body.user.role, 'keeper');

  const ok = await hubLogin({ uid: String(OWNER) }, { cookie: keeperCs });
  assert.equal((await call(status, { cookie: ok.cs })).body.user.name, 'Владелец');

  const bad = await hubLogin({ uid: '999999' }, { cookie: keeperCs });
  assert.equal(errOf(bad.r), 'user');
  assert.match(pick(bad.r, 'cs'), /^cs=; .*Max-Age=0/, 'прежняя сессия в браузере сброшена');
});

test('две вкладки: параллельные транзакции не мешают друг другу', async () => {
  const s1 = await start();
  const s2 = await start();
  const c1 = issueCode(s1.headers.Location, { uid: String(OWNER) });
  const c2 = issueCode(s2.headers.Location, { uid: String(OWNER) });
  const both = [pair(pick(s1, 'hubtx_')), pair(pick(s2, 'hubtx_'))].join('; ');
  const r2 = await callback({ code: c2.code, state: c2.state }, both);
  const r1 = await callback({ code: c1.code, state: c1.state }, both);
  assert.equal(r2.headers.Location, '/');
  assert.equal(r1.headers.Location, '/');
});

test('отзыв в хабе: запись — сразу, чтение — не позже 60 секунд; другой браузер продолжает работать', async () => {
  const a = await hubLogin({ uid: String(OWNER) });
  const b = await hubLogin({ uid: String(OWNER) });
  assert.equal((await call(movements, { cookie: a.cs })).code, 200);
  for (const t of hub.tokens.values()) if (t.sid === a.sid) t.revoked = true;
  // чтение в пределах кеша ещё проходит, но запись проверяется у хаба сразу
  assert.equal((await call(movements, { cookie: a.cs })).code, 200);
  const w = await call(status, { method: 'POST', query: { resource: 'tg_resend' }, body: { device: 'web', id: 1 }, cookie: a.cs });
  assert.equal(w.code, 401);
  assert.equal((await call(movements, { cookie: a.cs })).code, 401, 'сессия закрыта');
  // браузер B не задет
  await db.query(`UPDATE hub_sessions SET checked_at = now() - interval '61 seconds' WHERE hub_sid=$1`, [b.sid]);
  assert.equal((await call(movements, { cookie: b.cs })).code, 200);
  // чтение после истечения кеша тоже видит отзыв
  for (const t of hub.tokens.values()) if (t.sid === b.sid) t.revoked = true;
  assert.equal((await call(movements, { cookie: b.cs })).code, 200);
  await db.query(`UPDATE hub_sessions SET checked_at = now() - interval '61 seconds' WHERE hub_sid=$1`, [b.sid]);
  assert.equal((await call(movements, { cookie: b.cs })).code, 401);
});

test('статус: фоновое чтение не продлевает сессию (activity=false), действие пользователя — activity=true', async () => {
  const a = await hubLogin({ uid: String(OWNER) });
  hub.statusCalls.length = 0;
  await db.query(`UPDATE hub_sessions SET checked_at = now() - interval '61 seconds' WHERE hub_sid=$1`, [a.sid]);
  await call(movements, { cookie: a.cs });
  await call(status, { method: 'POST', query: { resource: 'tg_resend' }, body: { device: 'web', id: 999 }, cookie: a.cs });
  assert.deepEqual(hub.statusCalls, [{ client_id: 'greenhouse', activity: false }, { client_id: 'greenhouse', activity: true }]);
});

test('хаб недоступен после истечения кеша: 503, сессия не продлевается; срок вышел — 401 с hub_reauth', async () => {
  const a = await hubLogin({ uid: String(OWNER) });
  const [before] = await db.query('SELECT session_exp FROM hub_sessions WHERE hub_sid=$1', [a.sid]);
  hub.down = true;
  try {
    assert.equal((await call(movements, { cookie: a.cs })).code, 200, 'кеш ещё действует');
    await db.query(`UPDATE hub_sessions SET checked_at = now() - interval '61 seconds' WHERE hub_sid=$1`, [a.sid]);
    const r = await call(movements, { cookie: a.cs });
    assert.equal(r.code, 503);
  } finally {
    hub.down = false;
  }
  const [after] = await db.query('SELECT session_exp FROM hub_sessions WHERE hub_sid=$1', [a.sid]);
  assert.equal(String(after.session_exp), String(before.session_exp));
  // сетевой сбой при обмене кода
  hub.down = true;
  const x = await hubLogin({ uid: String(OWNER) }).catch((e) => ({ e }));
  hub.down = false;
  assert.equal(errOf(x.r), 'unavailable');
  // истёк серверный срок: 401 и подсказка начать вход через хаб заново
  await db.query(`UPDATE hub_sessions SET session_exp = now() - interval '1 second' WHERE hub_sid=$1`, [a.sid]);
  const r = await call(movements, { cookie: a.cs });
  assert.equal(r.code, 401);
  assert.equal(r.body.hub_reauth, true);
  assert.equal((await db.query('SELECT 1 FROM hub_sessions WHERE hub_sid=$1', [a.sid])).length, 0);
});

test('старая долгая cookie не обходит сроки: без серверной записи сессия хаба не действует', async () => {
  const a = await hubLogin({ uid: String(OWNER), mode: 'trusted' });
  await db.query('DELETE FROM hub_sessions WHERE hub_sid=$1', [a.sid]);
  assert.equal((await call(movements, { cookie: a.cs })).code, 401);
});

test('выход из сайта удаляет серверную часть и не запускает вход через хаб; обычный вход после этого работает', async () => {
  const a = await hubLogin({ uid: String(OWNER) });
  const out = await call(logout, { method: 'POST', cookie: a.cs });
  assert.equal(out.code, 200);
  assert.match(pick(out, 'cs'), /Max-Age=0/);
  assert.ok(!out.headers.Location);
  assert.equal((await db.query('SELECT 1 FROM hub_sessions WHERE hub_sid=$1', [a.sid])).length, 0);
  const r = await call(movements, { cookie: a.cs });
  assert.equal(r.code, 401);
  assert.ok(!r.body.hub_reauth, 'после выхода вход через хаб сам не начинается');
  const pw = await call(login, { method: 'POST', body: { password: 'Владелец-pw-1' } });
  assert.equal(pw.code, 200);
  assert.equal((await call(status, { cookie: pair(pick(pw, 'cs')) })).body.user.role, 'admin');
});
