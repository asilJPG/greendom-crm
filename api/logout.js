const { ensureSchema } = require('../lib/db');
const { sessionCookie } = require('../lib/auth');
const { dropHubSessionOf } = require('../lib/hub');
const { logError } = require('../lib/http');

// Выход из сайта: закрывает только локальную сессию этого браузера (и её серверную часть, если вход был через хаб).
// Сессию в самом хабе не трогает и вход через хаб заново не запускает.
module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Set-Cookie', sessionCookie('', 0));
  try {
    await ensureSchema();
    await dropHubSessionOf(req);
  } catch (e) {
    logError('logout', e);
  }
  res.status(200).json({ ok: true });
};
