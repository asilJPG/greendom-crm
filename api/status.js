const { query } = require('../lib/db');
const { handler, todayStr, fail } = require('../lib/http');
const { resendRecord } = require('../lib/tgsync');
const { getRefs, handleRefs } = require('../lib/refs');

// Кто вошёл, состояние моноблока и справочники (сорта, покупатели).
module.exports = handler(
  async (req, res) => {
    if (req.query.resource === 'refs') return handleRefs(req, res);
    if (req.query.resource === 'tg_resend') return handleTgResend(req, res);
    if (req.method !== 'GET') return res.status(405).json({ error: 'только GET' });

    const user = { id: req.user.id, name: req.user.name, role: req.user.role, must_change: false };
    const today = todayStr(); // «сегодня» по Ташкенту: фронтенд не должен считать дату по часам устройства
    const [devices, refs] = await Promise.all([
      query(
        `SELECT device, crop, currency, grades, pending,
                floor(extract(epoch FROM (now() - last_seen)))::int AS seconds_ago
         FROM devices ORDER BY device`
      ),
      getRefs(),
    ]);
    res.status(200).json({
      user,
      today,
      devices,
      grades: refs.grades.filter((g) => g.active).map((g) => g.name),
      customers: refs.customers.filter((c) => c.active),
    });
  },
  { method: ['GET', 'POST', 'PATCH'], allowMustChange: true }
);

// Отправить в Telegram сообщение о приходе/продаже, которое не дошло (только админ, только если сообщения ещё нет).
async function handleTgResend(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'только POST' });
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'только администратор' });
  const b = req.body || {};
  const device = String(b.device || '').trim();
  const id = Number(b.id);
  if (!device || device.length > 100 || !Number.isInteger(id) || id < 1) throw fail('Неверная запись');
  const r = await resendRecord(device, id);
  if (r.reason === 'not_found') throw fail('Запись не найдена', 404);
  if (r.reason === 'already') throw fail('Сообщение об этой записи уже есть в Telegram', 409);
  if (!r.sent) {
    const d = (r.result && r.result.results && r.result.results.find((x) => !x.ok)) || {};
    throw fail(r.result && r.result.configured === false ? 'Telegram не настроен' : `Telegram не принял сообщение${d.description ? ': ' + d.description : ''}`, 502);
  }
  return res.status(200).json({ ok: true });
}
