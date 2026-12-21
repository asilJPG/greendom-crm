// Вход владельца через Lokma Hub: OpenID Connect Authorization Code Flow + PKCE S256 (контракт Lokma Hub v2).
//
//   GET /api/hub/start     -> 303 на хаб /oidc/authorize (новая транзакция на 5 минут в зашифрованной HttpOnly cookie)
//   GET /api/hub/callback  -> обмен кода на сервере (POST /oidc/token), проверка ID Token по закреплённому JWKS,
//                             вход в существующий профиль local_user_id штатной сессией (cookie cs) с меткой hub
//
// Оба адреса vercel.json переписывает на api/login.js (отдельные файлы в api/ не заводим: лимит функций Vercel Hobby).
// Настройка — одна переменная HUB_PUBLIC_JWKS (открытые ключи хаба). Issuer, client_id, адреса — константы ниже.
// Пока переменной нет или она некорректна, вход через хаб выключен; остальные способы входа не затрагиваются.
//
// Токены и код не попадают в браузер, URL, ответы API и журналы. access_token хранится только на сервере
// (таблица hub_sessions, зашифрован) и нужен лишь для проверки статуса сессии у хаба.
const crypto = require('crypto');
// oauth4webapi и jose — только ES-модули: среда Vercel не даёт require() их, поэтому загрузка через import() по требованию.
let libsP = null;
const libs = () => (libsP ||= Promise.all([import('oauth4webapi'), import('jose')]).then(([oauth, jose]) => ({ oauth, jose })));
const { query } = require('./db');

const ISSUER = 'https://lokma-hub.vercel.app';
const CLIENT_ID = 'greenhouse';
const REDIRECT_URI = 'https://sklad-urozhay.vercel.app/api/hub/callback';

const TX_TTL_MS = 5 * 60 * 1000; // транзакция входа
const LOCAL_MAX_MS = 8 * 3600 * 1000; // сессия сайта, открытая через хаб, — не дольше 8 часов
const STATUS_CACHE_MS = 60 * 1000; // успешный статус от хаба кешируется не дольше минуты
const TOKEN_TIMEOUT_MS = 8000;
const STATUS_TIMEOUT_MS = 5000;
const SKEW_S = 5;
const ERROR_PAGE = '/hub-error';
const TX_COOKIE = 'hubtx_';

// Разрешённые страницы возврата после входа (внутренние маршруты сайта).
const RETURN_RE = /^\/(stock|report|history|intake|sale|writeoff|queue|expenses|payments|payroll|counterparties|investments|refs|users|log)?$/;

// Тесты подменяют issuer, redirect_uri и сеть (отдельный тестовый issuer и ключи). Из окружения и запроса — никогда.
function env() {
  const t = globalThis.__TEST_HUB;
  return {
    issuer: (t && t.issuer) || ISSUER,
    redirectUri: (t && t.redirectUri) || REDIRECT_URI,
    fetch: (t && t.fetch) || globalThis.fetch,
  };
}

// ───── HUB_PUBLIC_JWKS: только открытые RSA-ключи подписи RS256 с уникальным kid ─────
let jwksCache = { raw: null, value: null };
function readJwks(raw = process.env.HUB_PUBLIC_JWKS) {
  raw = String(raw || '').trim();
  if (jwksCache.raw === raw) return jwksCache.value;
  let value = null;
  try {
    const j = JSON.parse(raw);
    const keys = j && Array.isArray(j.keys) ? j.keys : null;
    const kids = new Set();
    const ok = keys && keys.length > 0 && keys.length <= 10 && keys.every((k) => {
      if (!k || typeof k !== 'object' || k.kty !== 'RSA') return false;
      if (typeof k.kid !== 'string' || !k.kid || k.kid.length > 200 || kids.has(k.kid)) return false;
      kids.add(k.kid);
      if (typeof k.n !== 'string' || k.n.length < 340 || typeof k.e !== 'string' || !k.e) return false; // n не короче 2048 бит
      if (k.use !== undefined && k.use !== 'sig') return false;
      if (k.alg !== undefined && k.alg !== 'RS256') return false;
      if (['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'].some((f) => f in k)) return false; // закрытые части недопустимы
      return true;
    });
    if (ok) {
      const pub = { keys: keys.map(({ kty, kid, n, e }) => ({ kty, kid, n, e, use: 'sig', alg: 'RS256' })) };
      value = { kids, pub, set: null };
    }
  } catch {
    value = null;
  }
  jwksCache = { raw, value };
  return value;
}

const enabled = () => Boolean(readJwks());

// ───── ключи сайта с разделением назначения (из SESSION_SECRET) ─────
function purposeKey(purpose) {
  const s = process.env.SESSION_SECRET;
  if (!s || s.length < 16) throw new Error('SESSION_SECRET не задан или короче 16 символов');
  return crypto.createHmac('sha256', s).update(`lokma-hub:${purpose}`).digest();
}

function seal(purpose, obj, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', purposeKey(purpose), iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64url');
}

function unseal(purpose, value, aad) {
  try {
    const b = Buffer.from(String(value || ''), 'base64url');
    if (b.length < 29) return null;
    const d = crypto.createDecipheriv('aes-256-gcm', purposeKey(purpose), b.subarray(0, 12));
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(b.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
  } catch {
    return null;
  }
}

const rand32 = () => crypto.randomBytes(32).toString('base64url');
const txId = (state) => crypto.createHash('sha256').update(String(state)).digest('base64url').slice(0, 22);

function safeEq(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return rest.join('=');
  }
  return null;
}

const txCookie = (id, value, maxAge) => `${TX_COOKIE}${id}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;

function navHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function redirect(res, location, cookies = []) {
  if (cookies.length) res.setHeader('Set-Cookie', cookies);
  res.setHeader('Location', location);
  res.status(303);
  return res.end ? res.end() : res.json({});
}

// ───── GET /api/hub/start ─────
async function handleStart(req, res) {
  navHeaders(res);
  // Странице входа нужно знать, показывать ли кнопку (без запросов к хабу)
  if (req.query && req.query.probe === '1') return res.status(200).json({ enabled: enabled() });
  if (!enabled()) return redirect(res, `${ERROR_PAGE}?r=unavailable`);

  const state = rand32();
  const nonce = rand32();
  const verifier = rand32();
  const { oauth } = await libs();
  const challenge = await oauth.calculatePKCECodeChallenge(verifier);
  const ret = typeof req.query?.ret === 'string' && RETURN_RE.test(req.query.ret) ? req.query.ret : '/';
  const id = txId(state);
  const tx = seal('tx', { s: state, n: nonce, v: verifier, e: Date.now() + TX_TTL_MS, r: ret }, id);

  const { issuer, redirectUri } = env();
  const params = new URLSearchParams({
    response_type: 'code',
    scope: 'openid',
    client_id: CLIENT_ID,
    redirect_uri: redirectUri,
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  return redirect(res, `${issuer}/oidc/authorize?${params.toString()}`, [txCookie(id, tx, TX_TTL_MS / 1000)]);
}

// ───── GET /api/hub/callback ─────
const CALLBACK_KEYS = ['code', 'state', 'iss', 'error', 'error_description', 'error_uri'];

class HubError extends Error {
  constructor(category) {
    super(category);
    this.category = category;
  }
}

function checkClaims(c, tx, now) {
  const str = (v) => typeof v === 'string' && v.length > 0 && v.length <= 255;
  const int = (v) => Number.isSafeInteger(v);
  if (c.iss !== env().issuer) throw new HubError('token');
  if (typeof c.aud !== 'string' || c.aud !== CLIENT_ID) throw new HubError('token');
  if (c.azp !== undefined && c.azp !== CLIENT_ID) throw new HubError('token');
  if (!str(c.sub) || !str(c.sid) || !str(c.jti)) throw new HubError('token');
  if (typeof c.nonce !== 'string' || !safeEq(c.nonce, tx.n)) throw new HubError('token');
  if (![c.iat, c.exp, c.auth_time, c.session_exp].every(int)) throw new HubError('token');
  if (c.iat > now + SKEW_S || c.auth_time > now + SKEW_S) throw new HubError('token');
  if (!(c.exp > c.iat) || c.exp - c.iat > 60 || c.exp <= now - SKEW_S) throw new HubError('token');
  if (c.session_exp <= now) throw new HubError('expired');
  if (c.hub_mode !== 'trusted' && c.hub_mode !== 'guest') throw new HubError('token');
  // Номер профиля — строка из цифр, проверяется целиком до приведения типа
  if (typeof c.local_user_id !== 'string' || !/^[1-9][0-9]{0,9}$/.test(c.local_user_id)) throw new HubError('token');
  const uid = Number(c.local_user_id);
  if (uid > 2147483647) throw new HubError('token');
  return uid;
}

// fetch к хабу: без перенаправлений, без кеша, без повторов
function hubFetch(url, opts) {
  return env().fetch(url, { ...opts, redirect: 'manual', cache: 'no-store' });
}

async function exchange(params, tx) {
  const jwks = readJwks();
  if (!jwks) throw new HubError('unavailable');
  const { oauth, jose } = await libs();
  if (!jwks.set) jwks.set = jose.createLocalJWKSet(jwks.pub);
  const { issuer, redirectUri } = env();
  const as = {
    issuer,
    authorization_endpoint: `${issuer}/oidc/authorize`,
    token_endpoint: `${issuer}/oidc/token`,
    id_token_signing_alg_values_supported: ['RS256'],
  };
  const client = { client_id: CLIENT_ID, id_token_signed_response_alg: 'RS256', [oauth.clockTolerance]: SKEW_S };

  let cb;
  try {
    cb = oauth.validateAuthResponse(as, client, params, tx.s);
  } catch (e) {
    if (e instanceof oauth.AuthorizationResponseError) throw new HubError(e.error === 'access_denied' ? 'denied' : 'hub_error');
    throw new HubError('request');
  }

  let response;
  try {
    response = await oauth.authorizationCodeGrantRequest(as, client, oauth.None(), cb, redirectUri, tx.v, {
      [oauth.customFetch]: hubFetch,
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
  } catch {
    throw new HubError('unavailable');
  }

  let result;
  try {
    result = await oauth.processAuthorizationCodeResponse(as, client, response, { expectedNonce: tx.n, requireIdToken: true });
  } catch (e) {
    if (e instanceof oauth.ResponseBodyError) {
      throw new HubError(e.error === 'invalid_grant' ? 'invalid_grant' : e.status >= 500 ? 'unavailable' : 'hub_error');
    }
    throw new HubError(response && response.status >= 500 ? 'unavailable' : 'token');
  }
  if (String(result.token_type || '').toLowerCase() !== 'bearer') throw new HubError('token');
  if (typeof result.access_token !== 'string' || result.access_token.length < 32 || result.access_token.length > 2048) throw new HubError('token');
  if (!Number.isSafeInteger(result.expires_in) || result.expires_in <= 0) throw new HubError('token');
  if (result.refresh_token !== undefined) throw new HubError('token');

  // Подпись ID Token — только по закреплённому JWKS, только RS256, ровно один ключ с этим kid
  const raw = result.id_token;
  let header;
  try {
    header = jose.decodeProtectedHeader(raw);
  } catch {
    throw new HubError('token');
  }
  if (header.alg !== 'RS256' || header.typ !== 'JWT' || typeof header.kid !== 'string' || !jwks.kids.has(header.kid)) throw new HubError('token');
  if (['jku', 'jwk', 'x5u', 'x5c', 'crit', 'b64', 'zip', 'enc'].some((h) => h in header)) throw new HubError('token');
  let claims;
  try {
    ({ payload: claims } = await jose.jwtVerify(raw, jwks.set, {
      algorithms: ['RS256'],
      issuer,
      audience: CLIENT_ID,
      typ: 'JWT',
      clockTolerance: SKEW_S,
    }));
  } catch {
    throw new HubError('token');
  }
  const now = Math.floor(Date.now() / 1000);
  const uid = checkClaims(claims, tx, now);
  if (claims.at_hash !== undefined) {
    const h = crypto.createHash('sha256').update(result.access_token, 'ascii').digest();
    if (claims.at_hash !== h.subarray(0, 16).toString('base64url')) throw new HubError('token');
  }
  return { claims, uid, accessToken: result.access_token, expiresIn: result.expires_in };
}

async function handleCallback(req, res) {
  navHeaders(res);
  const { audit, makeSessionValue, sessionCookie, sessionCookieNoAge } = require('./auth');
  const cookies = [];
  let user = null;
  try {
    // Параметры: только известные, каждый ровно один раз; code и error вместе недопустимы
    const q = req.query || {};
    const params = new URLSearchParams();
    for (const k of CALLBACK_KEYS) {
      const v = q[k];
      if (v === undefined) continue;
      if (typeof v !== 'string') throw new HubError('request');
      params.set(k, v);
    }
    const state = params.get('state');
    if (!state || state.length > 100) throw new HubError('request');
    if (params.has('code') && params.has('error')) throw new HubError('request');

    const id = txId(state);
    const sealed = readCookie(req, TX_COOKIE + id);
    if (!sealed) throw new HubError('expired');
    cookies.push(txCookie(id, '', 0)); // транзакция одноразовая
    const tx = unseal('tx', sealed, id);
    if (!tx || !safeEq(tx.s, state)) throw new HubError('request');
    if (!(tx.e > Date.now())) throw new HubError('expired');
    if (!params.has('code') && !params.has('error')) throw new HubError('request');

    if (!enabled()) throw new HubError('unavailable');
    const { claims, uid, accessToken, expiresIn } = await exchange(params, tx);

    // Профиль — только из своей базы; права, роль и ограничения — локальные
    const [u] = await query('SELECT id, name, role, active, token_version FROM app_users WHERE id=$1', [uid]);
    if (!u || !u.active) throw new HubError('user');
    user = u;

    const nowMs = Date.now();
    const expMs = Math.min(nowMs + LOCAL_MAX_MS, claims.session_exp * 1000, nowMs + expiresIn * 1000);
    if (!(expMs > nowMs + 5000)) throw new HubError('expired');

    // Прежняя сессия в этом браузере не используется; её серверная часть удаляется
    await dropHubSessionOf(req);
    const hs = rand32();
    await query(
      `INSERT INTO hub_sessions(id, user_id, hub_sid, token_enc, mode, session_exp, checked_at)
       VALUES ($1,$2,$3,$4,$5,to_timestamp($6::float8/1000),now())`,
      [hs, u.id, claims.sid, seal('token', { t: accessToken }, hs), claims.hub_mode, expMs]
    );
    await query('UPDATE app_users SET last_login=now() WHERE id=$1', [u.id]);
    await audit(req, u.name, 'login', `hub_sso ok (${claims.hub_mode})`);

    const value = makeSessionValue(u, { exp: expMs, hs });
    // Гость — cookie без срока (до закрытия браузера); свой компьютер — до конца сессии. Сервер проверяет срок в любом случае.
    cookies.push(claims.hub_mode === 'trusted' ? sessionCookie(value, Math.floor((expMs - nowMs) / 1000)) : sessionCookieNoAge(value));
    return redirect(res, tx.r || '/', cookies);
  } catch (e) {
    const category = e instanceof HubError ? e.category : 'internal';
    if (!(e instanceof HubError)) console.error('hub', (e && e.name) || 'Error');
    // При ошибке прежний профиль автоматически не открывается
    await dropHubSessionOf(req).catch(() => {});
    cookies.push(sessionCookie('', 0));
    await audit(req, user ? user.name : null, 'login_fail', `hub_sso: ${category}`).catch(() => {});
    return redirect(res, `${ERROR_PAGE}?r=${encodeURIComponent(category)}`, cookies);
  }
}

// ───── серверная часть сессии, открытой через хаб ─────
function sessionPayload(req) {
  const v = readCookie(req, 'cs');
  if (!v) return null;
  try {
    return JSON.parse(Buffer.from(v.split('.')[0], 'base64url').toString());
  } catch {
    return null;
  }
}

// Удалить серверную часть hub-сессии этого браузера (выход, новый вход). Подпись cookie здесь не важна:
// удаляется только запись с этим случайным идентификатором.
async function dropHubSessionOf(req) {
  const p = sessionPayload(req);
  if (p && typeof p.hs === 'string' && p.hs.length <= 64) await query('DELETE FROM hub_sessions WHERE id=$1', [p.hs]);
}

const unavailable = () => Object.assign(new Error('Хаб недоступен, вход через хаб сейчас не проверить. Попробуйте позже или войдите обычным способом'), { status: 503 });

// Проверка на каждом защищённом запросе (вызывается из getUser). true — сессия действует.
// Чтение — не чаще раза в минуту на сессию; запись (POST/PUT/PATCH/DELETE) — сразу и считается действием пользователя.
async function checkHubSession(hs, user, req) {
  if (typeof hs !== 'string' || hs.length > 64) return false;
  const [row] = await query(
    `SELECT id, user_id, hub_sid, token_enc, mode,
            (extract(epoch FROM session_exp) * 1000)::float8 AS exp_ms,
            (extract(epoch FROM checked_at) * 1000)::float8 AS checked_ms
     FROM hub_sessions WHERE id=$1`,
    [hs]
  );
  if (!row || row.user_id !== user.id) return false;
  const now = Date.now();
  if (!(row.exp_ms > now)) {
    await query('DELETE FROM hub_sessions WHERE id=$1', [hs]);
    req.hubReauth = true; // срок вышел (не отзыв и не выход): страница может начать вход через хаб заново
    return false;
  }
  const write = !['GET', 'HEAD'].includes(req.method);
  if (!write && now - row.checked_ms < STATUS_CACHE_MS) return true;

  const tok = unseal('token', row.token_enc, row.id);
  if (!tok || typeof tok.t !== 'string') {
    await query('DELETE FROM hub_sessions WHERE id=$1', [hs]);
    return false;
  }
  let r;
  try {
    const resp = await hubFetch(`${env().issuer}/api/hub/session/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok.t}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ client_id: CLIENT_ID, activity: write }),
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    });
    if (resp.status !== 200) throw new Error('status ' + resp.status);
    r = await resp.json();
  } catch {
    throw unavailable(); // кеш истёк, хаб не ответил: защищённые операции временно закрыты, сессия не продлевается
  }
  if (!r || typeof r !== 'object' || typeof r.active !== 'boolean') throw unavailable();
  if (!r.active || typeof r.sid !== 'string' || !safeEq(r.sid, row.hub_sid) || !Number.isSafeInteger(r.session_exp) || r.session_exp * 1000 <= now) {
    await query('DELETE FROM hub_sessions WHERE id=$1', [hs]);
    return false;
  }
  // Срок только сокращается, никогда не продлевается
  await query(
    `UPDATE hub_sessions SET checked_at=now(), session_exp=LEAST(session_exp, to_timestamp($2::float8)) WHERE id=$1`,
    [hs, r.session_exp]
  );
  return true;
}

module.exports = {
  handleStart,
  handleCallback,
  checkHubSession,
  dropHubSessionOf,
  readJwks,
  enabled,
  CLIENT_ID,
  ISSUER,
  REDIRECT_URI,
};
