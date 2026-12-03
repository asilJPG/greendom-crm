// ОПиУ: зарплата относится к месяцу «за который», а не к дню выдачи.
const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');

process.env.SESSION_SECRET = 'session-secret-for-tests-0123456789';
const pg = new PGlite();
globalThis.__TEST_DB = {
  query: async (text, params) => (await pg.query(text, params)).rows,
  transaction: async (list) => pg.transaction(async (tx) => { const out = []; for (const [t, p] of list) out.push((await tx.query(t, p || [])).rows); return out; }),
};
const db = globalThis.__TEST_DB;
const { ensureSchema } = require('../lib/db');
const { PNL_DATE_SQL } = require('../lib/expenses');

test('дата расхода для ОПиУ', async () => {
  await ensureSchema();
  const [sal] = await db.query(`SELECT id FROM expense_categories WHERE name='Зарплата'`);
  const [oth] = await db.query(`SELECT id FROM expense_categories WHERE name<>'Зарплата' LIMIT 1`);
  const add = (cat, day, comment) => db.query(
    `INSERT INTO expenses(doc_date, category_id, amount, comment) VALUES ($1::date, $2, 100, $3) RETURNING id`, [day, cat, comment]);
  const cases = [
    [sal.id, '2026-12-02', 'Зарплата · за 11.2026 · Дониер', '2026-11-30'],
    [sal.id, '2027-01-05', 'Зарплата · за 12.2026', '2026-12-31'],
    [sal.id, '2026-12-02', 'Аванс · за 2.2026', '2026-02-28'],
    [sal.id, '2026-12-02', 'Премия', '2026-12-02'],
    [sal.id, '2026-12-02', 'Зарплата · за ноябрь', '2026-12-02'],
    [oth.id, '2026-12-02', 'за 11.2026', '2026-12-02'],
  ];
  for (const [cat, day, comment, want] of cases) {
    const [{ id }] = await add(cat, day, comment);
    const [r] = await db.query(
      `SELECT to_char(${PNL_DATE_SQL}, 'YYYY-MM-DD') AS d FROM expenses e JOIN expense_categories c ON c.id=e.category_id WHERE e.id=$1`, [id]);
    assert.equal(r.d, want, comment);
  }
});
