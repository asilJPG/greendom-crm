// Связь записей склада с сообщениями в Telegram: номер сообщения запоминается при отправке,
// а при исправлении, отмене или восстановлении записи сообщение перерисовывается на месте (без новой отправки).
const { query } = require('./db');
const { editTelegram, intakeHtml, saleHtml } = require('./telegram');

const TZ = () => process.env.TZ_NAME || 'Asia/Tashkent';
const r3 = (v) => Math.round(Number(v) * 1000) / 1000;
const r2 = (v) => Math.round(Number(v) * 100) / 100;

const movRef = (device, id) => `mov:${device}:${id}`;
const saleRef = (device, saleId) => `sale:${device}:${saleId}`;

// Сохранить номера отправленных сообщений (результат sendTelegram).
async function rememberMessages(ref, sendResult) {
  const rows = ((sendResult && sendResult.results) || []).filter((r) => r.ok && r.message_id);
  for (const r of rows) {
    await query(
      `INSERT INTO tg_messages(ref, chat_id, message_id) VALUES ($1, $2, $3)
       ON CONFLICT (ref, chat_id) DO UPDATE SET message_id=EXCLUDED.message_id`,
      [ref, String(r.chatId), r.message_id]
    );
  }
}

async function targetsFor(ref) {
  return query('SELECT chat_id, message_id FROM tg_messages WHERE ref=$1', [ref]);
}

function nowStr() {
  return new Date().toLocaleString('ru-RU', { timeZone: TZ(), day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

async function refreshIntake(device, id, editor) {
  const targets = await targetsFor(movRef(device, id));
  if (!targets.length) return null;
  const [m] = await query('SELECT * FROM movements WHERE device=$1 AND id=$2', [device, id]);
  if (!m) return null;
  const html = intakeHtml({
    grade: m.grade,
    net_kg: m.net_kg,
    user_name: m.user_name,
    note: m.note,
    mark: m.status === 'active' ? { edited_by: editor, at: nowStr() } : { cancelled: true, reason: m.cancel_reason },
  });
  return editTelegram(targets, html);
}

async function refreshSale(device, saleId, editor) {
  const targets = await targetsFor(saleRef(device, saleId));
  if (!targets.length) return null;
  const rows = await query('SELECT * FROM movements WHERE device=$1 AND sale_id=$2 ORDER BY id', [device, saleId]);
  if (!rows.length) return null;
  const active = rows.filter((r) => r.status === 'active');
  const cancelled = !active.length;
  const use = cancelled ? rows : active;
  // Позиции продажи — строки 'out'; строка-скидка весом (writeoff) того же сорта добавляется к позиции как free_kg.
  const items = [];
  for (const r of use) {
    if (r.type === 'out') {
      items.push({ grade: r.grade, net_kg: r3(r.net_kg), free_kg: 0, price_per_kg: r.price_per_kg, amount: r.amount });
    } else if (r.type === 'writeoff') {
      // строка-скидка вставляется сразу после своей позиции
      const it = items[items.length - 1];
      if (it && it.grade === r.grade && !it.free_kg) { it.free_kg = r3(r.net_kg); it.net_kg = r3(it.net_kg + Number(r.net_kg)); }
    }
  }
  const outRows = use.filter((r) => r.type === 'out');
  const [dev] = await query('SELECT currency FROM devices ORDER BY last_seen DESC LIMIT 1').catch(() => []);
  const first = outRows[0] || use[0];
  const html = saleHtml({
    sale_id: saleId,
    customer: first.customer,
    items,
    total_kg: r3(outRows.reduce((a, r) => a + Number(r.net_kg), 0)),
    total_amount: r2(outRows.reduce((a, r) => a + Number(r.amount || 0), 0)),
    currency: (dev && dev.currency) || 'сум',
    user_name: first.user_name,
    note: first.note,
    mark: cancelled ? { cancelled: true, reason: rows[0].cancel_reason } : { edited_by: editor, at: nowStr() },
  });
  return editTelegram(targets, html);
}

// Вызывается после применённой правки/отмены/восстановления. kind и payload — как в /api/command.
async function refreshAfterChange(kind, payload, editor) {
  const device = payload.device;
  if (kind === 'cancel_sale' || kind === 'restore_sale') return refreshSale(device, payload.id, editor);
  const [m] = await query('SELECT type, sale_id FROM movements WHERE device=$1 AND id=$2', [device, payload.id]);
  if (!m) return null;
  if (m.sale_id) return refreshSale(device, m.sale_id, editor);
  if (m.type === 'in') return refreshIntake(device, payload.id, editor);
  return null;
}

module.exports = { rememberMessages, refreshAfterChange, movRef, saleRef };
