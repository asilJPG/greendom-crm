// Связь записей склада с сообщениями в Telegram: номер сообщения запоминается при отправке,
// а при исправлении, отмене или восстановлении записи сообщение перерисовывается на месте (без новой отправки).
const { query } = require('./db');
const { sendTelegram, editTelegram, intakeHtml, saleHtml } = require('./telegram');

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

// Текст сообщения о приходе по текущему состоянию записи. markFor(m) — пометка (или null для первой отправки).
async function intakeHtmlFor(device, id, markFor) {
  const [m] = await query('SELECT * FROM movements WHERE device=$1 AND id=$2', [device, id]);
  if (!m || m.type !== 'in') return null;
  return intakeHtml({ grade: m.grade, net_kg: m.net_kg, user_name: m.user_name, note: m.note, mark: markFor(m.status === 'active' ? null : m) });
}

// Текст сообщения о продаже по текущим строкам. markFor(cancelledRow|null) — пометка.
async function saleHtmlFor(device, saleId, markFor) {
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
  return saleHtml({
    sale_id: saleId,
    customer: first.customer,
    items,
    total_kg: r3(outRows.reduce((a, r) => a + Number(r.net_kg), 0)),
    total_amount: r2(outRows.reduce((a, r) => a + Number(r.amount || 0), 0)),
    currency: (dev && dev.currency) || 'сум',
    user_name: first.user_name,
    note: first.note,
    mark: markFor(cancelled ? rows[0] : null),
  });
}

const cancelMark = (row) => (row ? { cancelled: true, reason: row.cancel_reason } : null);

async function refreshIntake(device, id, editor) {
  const targets = await targetsFor(movRef(device, id));
  if (!targets.length) return null;
  const html = await intakeHtmlFor(device, id, (c) => cancelMark(c) || { edited_by: editor, at: nowStr() });
  return html ? editTelegram(targets, html) : null;
}

async function refreshSale(device, saleId, editor) {
  const targets = await targetsFor(saleRef(device, saleId));
  if (!targets.length) return null;
  const html = await saleHtmlFor(device, saleId, (c) => cancelMark(c) || { edited_by: editor, at: nowStr() });
  return html ? editTelegram(targets, html) : null;
}

// Ссылка (ref) на сообщение для записи: приход — сама запись, строка продажи — вся продажа.
async function refFor(device, id) {
  const [m] = await query('SELECT type, sale_id FROM movements WHERE device=$1 AND id=$2', [device, id]);
  if (!m) return null;
  if (m.sale_id) return { ref: saleRef(device, m.sale_id), saleId: m.sale_id };
  if (m.type === 'in') return { ref: movRef(device, id), id };
  return null;
}

async function hasMessage(ref) {
  return (await targetsFor(ref)).length > 0;
}

// Отправить сообщение о приходе/продаже заново (первое не дошло). Только если сообщения ещё нет.
// Возвращает { sent: true, result } | { sent: false, reason }.
async function resendRecord(device, id) {
  const t = await refFor(device, id);
  if (!t) return { sent: false, reason: 'not_found' };
  if (await hasMessage(t.ref)) return { sent: false, reason: 'already' };
  const html = t.saleId ? await saleHtmlFor(device, t.saleId, cancelMark) : await intakeHtmlFor(device, t.id, cancelMark);
  if (!html) return { sent: false, reason: 'not_found' };
  // Пометка: сообщение досылается позже, время — когда была сделана запись
  const [row] = await query(`SELECT to_char(MIN(ts),'DD.MM HH24:MI') AS at FROM movements WHERE device=$1 AND ${t.saleId ? 'sale_id' : 'id'}=$2`, [device, t.saleId || t.id]);
  const late = `🔁 <i>Досылка: сообщение не ушло вовремя${row && row.at ? ` (запись от ${row.at})` : ''}</i>`;
  const result = await sendTelegram(`${late}\n\n${html}`);
  await rememberMessages(t.ref, result);
  return { sent: Boolean(result && result.ok), result };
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

module.exports = { rememberMessages, refreshAfterChange, resendRecord, hasMessage, movRef, saleRef };
