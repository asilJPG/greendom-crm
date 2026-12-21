// Вход владельца через Lokma Hub (single sign-on).
//
// Как это работает:
//  1. Владелец вводит пароль в хабе и нажимает карточку сайта. Хаб открывает в браузере
//     GET https://<этот сайт>/api/sso?code=<одноразовый код> (vercel.json переписывает /api/sso на api/login.js).
//  2. Сервер один раз меняет код у хаба: POST ${HUB_URL}/api/sso/exchange с ключом HUB_SSO_KEY.
//     Код живёт 60 секунд и одноразовый, его хранит только хаб.
//  3. Хаб отвечает ровно {"ok":true,"app":SITE_ID,"sub":"owner"}. Тогда входим в учётную запись HUB_USER_ID
//     (номер задаётся только в настройках сервера): та же cookie-сессия, что после входа по паролю.
//
// Из запроса берётся только код. Пользователь, роль, адрес хаба и адрес возврата из запроса не берутся.
// Код не пишется в журналы, ключ и код никогда не попадают в ответ, URL и клиентский код.
const { query, ensureSchema, housekeeping } = require('./db');
const { makeSessionValue, sessionCookie, audit } = require('./auth');
const { logError } = require('./http');

// Идентификатор этого сайта в хабе. Один и тот же в запросе к хабу и в проверке его ответа.
const SITE_ID = 'greenhouse';

const CODE_RE = /^[A-Za-z0-9_-]{43}$/;
const KEY_RE = /^[0-9a-f]{64}$/;
const TIMEOUT_MS = 8000;
const MAX_BODY = 4096;
const SESSION_SEC = 12 * 3600;
const ROLES = ['admin', 'director', 'keeper', 'accountant'];

const START_PAGE = '/';
const ERROR_PAGE = '/sso-error';

// Настройки только из переменных окружения сервера. Любая ошибка -> null (вход через хаб выключен).
function readConfig(env = process.env) {
  const rawUrl = String(env.HUB_URL || '').trim();
  const key = String(env.HUB_SSO_KEY || '').trim();
  const rawId = String(env.HUB_USER_ID || '').trim();
  if (!rawUrl || !KEY_RE.test(key) || !/^[1-9][0-9]{0,9}$/.test(rawId)) return null;
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  // Только https-origin без пути, параметров, якоря и логина.
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) return null;
  if (u.pathname !== '/') return null;
  const userId = Number(rawId);
  if (!Number.isSafeInteger(userId) || userId > 2147483647) return null;
  return { hubOrigin: u.origin, key, userId };
}

// Тело ответа хаба читаем с ограничением размера (весь запрос, включая чтение тела, укладывается в таймаут).
async function readLimited(res) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const t = await res.text();
    if (t.length > MAX_BODY) throw new Error('too_big');
    return t;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BODY) {
      reader.cancel().catch(() => {});
      throw new Error('too_big');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

// Один POST к хабу: без перенаправлений, без кеша, без повторов, 8 секунд на всё.
// Ответ: 'ok' | 'rejected' (хаб ответил не 200: код неверный, просрочен, уже использован, или ключ не принят)
//      | 'unavailable' (сеть, таймаут) | 'bad_response' (200, но тело не то).
async function exchangeCode(cfg, code, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS) {
  const signal = AbortSignal.timeout(timeoutMs);
  let res;
  try {
    res = await fetchImpl(`${cfg.hubOrigin}/api/sso/exchange`, {
      method: 'POST',
      redirect: 'manual',
      cache: 'no-store',
      headers: { Authorization: `Bearer ${cfg.key}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ app: SITE_ID, code }),
      signal,
    });
  } catch {
    return 'unavailable';
  }
  if (res.status !== 200) {
    try { res.body && res.body.cancel && (await res.body.cancel()); } catch {}
    return res.status === 503 || res.status === 502 || res.status === 504 ? 'unavailable' : 'rejected';
  }
  let text;
  try {
    text = await readLimited(res);
  } catch (e) {
    return signal.aborted ? 'unavailable' : 'bad_response';
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return 'bad_response';
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'bad_response';
  const keys = Object.keys(data).sort().join(',');
  if (keys !== 'app,ok,sub' || data.ok !== true || data.app !== SITE_ID || data.sub !== 'owner') return 'bad_response';
  return 'ok';
}

function setCommonHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function redirect(res, location, cookie) {
  if (cookie) res.setHeader('Set-Cookie', cookie);
  res.setHeader('Location', location);
  res.status(303);
  if (typeof res.end === 'function') return res.end();
  return res.json({});
}

// Причины в адресе страницы ошибки: короткие, без данных пользователя и без кода.
const REASONS = ['request', 'config', 'rejected', 'unavailable', 'bad_response', 'account', 'internal'];

async function handleSso(req, res, { fetchImpl, timeoutMs } = {}) {
  setCommonHeaders(res);
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'только GET' });
  }

  // Неудача: сессии нет (и прежняя в этом браузере закрыта, чтобы не открылся чужой аккаунт), код убран из адреса.
  const fail = async (reason) => {
    await audit(req, null, 'login_fail', `hub_sso ${reason}`);
    return redirect(res, `${ERROR_PAGE}?r=${REASONS.includes(reason) ? reason : 'internal'}`, sessionCookie('', 0));
  };

  const q = req.query || {};
  const keys = Object.keys(q);
  const cfg = readConfig();

  // Без параметров: кнопка «Попробовать снова» со страницы ошибки -> обратно в хаб (адрес только из настроек).
  if (keys.length === 0) return redirect(res, cfg ? cfg.hubOrigin + '/' : START_PAGE);

  if (keys.length !== 1 || keys[0] !== 'code' || typeof q.code !== 'string' || !CODE_RE.test(q.code)) {
    return fail('request');
  }
  try {
    await ensureSchema();
  } catch (e) {
    logError('sso', e);
    return fail('internal');
  }
  if (!cfg) return fail('config');

  const result = await exchangeCode(cfg, q.code, fetchImpl || globalThis.fetch, timeoutMs);
  if (result !== 'ok') return fail(result);

  let user;
  try {
    [user] = await query('SELECT id, name, role, active, must_change, token_version FROM app_users WHERE id=$1', [cfg.userId]);
  } catch (e) {
    logError('sso', e);
    return fail('internal');
  }
  // Учётная запись должна существовать и быть рабочей. Новых пользователей не создаём, роль берём из базы.
  if (!user || !user.active || user.must_change || !ROLES.includes(user.role)) return fail('account');

  try {
    await query('UPDATE app_users SET last_login=now() WHERE id=$1', [user.id]);
  } catch (e) {
    logError('sso', e);
    return fail('internal');
  }
  await audit(req, user.name, 'login_hub_sso', 'hub_sso');
  await housekeeping().catch((e) => logError('housekeeping', e));
  return redirect(res, START_PAGE, sessionCookie(makeSessionValue(user), SESSION_SEC));
}

module.exports = { handleSso, exchangeCode, readConfig, SITE_ID, CODE_RE };
