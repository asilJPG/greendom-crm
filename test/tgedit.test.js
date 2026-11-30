// Исправление и отмена записи правят уже отправленное сообщение в Telegram, новое не отправляется.
const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');

process.env.SESSION_SECRET = 'session-secret-for-tests-0123456789';
const pg = new PGlite();
globalThis.__TEST_DB = {
  query: async (text, params) => (await pg.query(text, params)).rows,
  transaction: async (list) => pg.transaction(async (tx) => { const out = []; for (const [t, p] of list) out.push((await tx.query(t, p || [])).rows); return out; }),
};
const { ensureSchema } = require('../lib/db');
const { cleanPayload, submitOperation } = require('../lib/warehouse');
const { notifyIntake, notifySale } = require('../lib/telegram');
const { rememberMessages, refreshAfterChange, movRef, saleRef } = require('../lib/tgsync');

const ADMIN = { name: 'Админ', role: 'admin' };
const GRADES = ['Высший', 'Первый', 'Второй'];
const op = (kind, p, rid) => submitOperation(ADMIN, kind, cleanPayload(kind, p, GRADES), rid);

test('правка и отмена меняют отправленное сообщение, а не шлют новое', async () => {
  await ensureSchema();
  const log = [];
  let nextId = 100;
  globalThis.__TEST_TG = (html, meta) => { log.push({ html, ...meta }); return meta.method === 'send' ? { message_id: ++nextId } : null; };
  try {
    // приход → сообщение 101
    const rIn = await op('intake', { grade: 'Второй', net_kg: 2 }, 'te-in');
    await rememberMessages(movRef('web', rIn.rows[0].id), await notifyIntake({ grade: 'Второй', net_kg: 2, user_name: 'Админ' }));
    // продажа со скидкой весом → сообщение 102
    const rS = await op('sale', { customer: 'Lokmaco', items: [{ grade: 'Второй', net_kg: 0.875, free_kg: 0.075, price_per_kg: 80000, amount: 64000 }] }, 'te-s');
    await rememberMessages(saleRef('web', rS.sale_id), await notifySale({ sale_id: rS.sale_id, customer: 'Lokmaco', items: [], total_kg: rS.total_kg, total_amount: rS.total_amount, user_name: 'Админ' }));
    assert.equal(log.filter((x) => x.method === 'send').length, 2);

    // исправили вес прихода → правка сообщения 101
    const ed = await op('edit', { id: rIn.rows[0].id, device: 'web', net_kg: 2.5, reason: 'перевесили' }, 'te-ed');
    assert.equal(ed.status, 'applied');
    await refreshAfterChange('edit', { id: rIn.rows[0].id, device: 'web' }, 'Админ');
    let last = log[log.length - 1];
    assert.equal(last.method, 'edit');
    assert.equal(last.message_id, 101);
    assert.match(last.html, /2\.500 кг/);
    assert.match(last.html, /Исправлено: Админ/);

    // исправили цену позиции продажи → правка сообщения 102, скидка весом сохраняется
    const saleRow = rS.rows[0];
    await op('edit', { id: saleRow.id, device: 'web', amount: 60000, price_per_kg: 75000, reason: 'скидка' }, 'te-ed2');
    await refreshAfterChange('edit', { id: saleRow.id, device: 'web' }, 'Админ');
    last = log[log.length - 1];
    assert.equal(last.message_id, 102);
    assert.match(last.html, /Lokmaco/);
    assert.match(last.html, /0\.800 кг/);
    assert.match(last.html, /взвешено 0\.875, скидка 75 г/);
    assert.match(last.html, /60\s000/u);

    // отменили продажу → сообщение 102 зачёркнуто
    await op('cancel_sale', { id: rS.sale_id, device: 'web', reason: 'не тот сорт' }, 'te-c');
    await refreshAfterChange('cancel_sale', { id: rS.sale_id, device: 'web' }, 'Админ');
    last = log[log.length - 1];
    assert.equal(last.message_id, 102);
    assert.match(last.html, /ОТМЕНЕНО<\/b>: не тот сорт/);
    assert.match(last.html, /<s>/);

    // отменили приход → сообщение 101 зачёркнуто
    await op('cancel_movement', { id: rIn.rows[0].id, device: 'web', reason: 'ошибка' }, 'te-c2');
    await refreshAfterChange('cancel_movement', { id: rIn.rows[0].id, device: 'web' }, 'Админ');
    last = log[log.length - 1];
    assert.equal(last.message_id, 101);
    assert.match(last.html, /ОТМЕНЕНО<\/b>: ошибка/);

    assert.equal(log.filter((x) => x.method === 'send').length, 2, 'новых сообщений не было');
  } finally {
    delete globalThis.__TEST_TG;
  }
});

test('запись без сохранённого сообщения (старые) — ничего не правим', async () => {
  await ensureSchema();
  const log = [];
  globalThis.__TEST_TG = (html, meta) => { log.push(meta); };
  try {
    const r = await op('intake', { grade: 'Первый', net_kg: 1 }, 'te-old');
    await op('cancel_movement', { id: r.rows[0].id, device: 'web', reason: 'тест' }, 'te-old-c');
    assert.equal(await refreshAfterChange('cancel_movement', { id: r.rows[0].id, device: 'web' }, 'Админ'), null);
    assert.equal(log.length, 0);
  } finally {
    delete globalThis.__TEST_TG;
  }
});
