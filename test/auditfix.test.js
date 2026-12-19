// Исправления по аудиту: схема на холодном старте, переименование контрагента, пересчёт суммы при правке продажи.
const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');

process.env.SESSION_SECRET = 'session-secret-for-tests-0123456789';
process.env.INGEST_TOKEN = 'ingest-token-for-tests-0123456789';
const pg = new PGlite();
let queries = 0;
globalThis.__TEST_DB = {
  query: async (text, params) => { queries++; return (await pg.query(text, params)).rows; },
  transaction: async (list) => pg.transaction(async (tx) => { const out = []; for (const [t, p] of list) out.push((await tx.query(t, p || [])).rows); return out; }),
};
const db = globalThis.__TEST_DB;
const DB_PATH = require.resolve('../lib/db');
const freshDb = () => { delete require.cache[DB_PATH]; return require('../lib/db'); };

const { ensureSchema, SCHEMA_VERSION } = require('../lib/db');
const { cleanPayload, submitOperation } = require('../lib/warehouse');
const { handleRefs } = require('../lib/refs');
const { balanceAggregates } = require('../lib/reconcile');
const ingest = require('../api/ingest');

const ADMIN = { name: 'Админ', role: 'admin' };
const GRADES = ['Высший', 'Первый', 'Второй'];
const op = (kind, p, rid) => submitOperation(ADMIN, kind, cleanPayload(kind, p, GRADES), rid);
const mkRes = () => ({ code: 0, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });
const mkReq = (method, body, extra = {}) => ({ method, body, query: {}, headers: { host: 'x', 'x-forwarded-for': '1.1.1.1', ...(extra.headers || {}) }, user: ADMIN, ...extra });

test('схема: применяется один раз по версии, параллельные холодные старты не падают на constraint', async () => {
  await ensureSchema();
  const [v] = await db.query(`SELECT version FROM schema_meta WHERE id=1`);
  assert.equal(v.version, SCHEMA_VERSION);

  // Новый инстанс с той же версией: один запрос вместо всей схемы.
  const before = queries;
  await freshDb().ensureSchema();
  assert.equal(queries - before, 1, 'холодный старт с актуальной схемой = 1 запрос');

  // Два инстанса одновременно применяют схему (версия устарела): без 42710 «constraint already exists».
  await db.query(`UPDATE schema_meta SET version='old'`);
  const a = freshDb();
  const b = freshDb();
  await Promise.all([a.ensureSchema(), b.ensureSchema()]);
  const [c] = await db.query(`SELECT count(*)::int AS n FROM pg_constraint WHERE conname='app_users_role_check'`);
  assert.equal(c.n, 1);
  await assert.rejects(db.query(`INSERT INTO app_users(name, role, pass_hash) VALUES ('Левый','root','x')`));

  // Старая проверка роли без accountant пересоздаётся.
  await db.query(`ALTER TABLE app_users DROP CONSTRAINT app_users_role_check`);
  await db.query(`ALTER TABLE app_users ADD CONSTRAINT app_users_role_check CHECK (role IN ('admin','director','keeper'))`);
  await db.query(`UPDATE schema_meta SET version='old'`);
  await freshDb().ensureSchema();
  await db.query(`INSERT INTO app_users(name, role, pass_hash) VALUES ('Бух','accountant','x')`);
});

test('переименование контрагента переносит продажи, оплаты и расходы, долг не теряется', async () => {
  await ensureSchema();
  await op('intake', { grade: 'Высший', net_kg: 100 }, 'rn-in');
  const add = mkRes();
  await handleRefs(mkReq('POST', { target: 'customer', name: 'Ферузa', kind: 'buyer' }, { query: { resource: 'refs' } }), add);
  assert.equal(add.code, 200);
  const id = add.body.customer.id;
  await op('sale', { customer: 'Ферузa', items: [{ grade: 'Высший', net_kg: 10, price_per_kg: 1000, amount: 10000 }] }, 'rn-s');
  await db.query(`INSERT INTO payments(doc_date, counterparty, direction, amount) VALUES ('2026-12-01', ' ферузa ', 'in', 3000)`);
  const [cat] = await db.query(`SELECT id FROM expense_categories LIMIT 1`);
  await db.query(`INSERT INTO expenses(doc_date, category_id, amount, counterparty) VALUES ('2026-12-01', $1, 500, 'Ферузa')`, [cat.id]);
  assert.equal((await balanceAggregates()).balanceOf('ферузa'), 6500);

  const res = mkRes();
  await handleRefs(mkReq('PATCH', { target: 'customer', id, name: 'Феруза ООО' }), res);
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.renamed, { sales: 1, payments: 1, expenses: 1 });
  const bal = await balanceAggregates();
  assert.equal(bal.balanceOf('феруза ооо'), 6500, 'долг переехал на новое имя');
  assert.equal(bal.balanceOf('ферузa'), 0);

  // Моноблок прислал продажу со старым именем -> записывается на новое.
  process.env.TG_BOT_TOKEN = '';
  const ing = mkRes();
  await ingest({ method: 'POST', headers: { authorization: `Bearer ${process.env.INGEST_TOKEN}` }, body: {
    device: 'mono-1',
    movements: [
      { id: 1, ts: '2026-12-05 10:00:00', type: 'in', grade: 'Высший', net_kg: 5 },
      { id: 2, ts: '2026-12-05 11:00:00', type: 'out', grade: 'Высший', net_kg: 1, sale_id: 7, customer: 'ФЕРУЗA', price_per_kg: 2000, amount: 2000 },
    ],
  } }, ing);
  assert.equal(ing.code, 200, JSON.stringify(ing.body));
  const [m] = await db.query(`SELECT customer FROM movements WHERE device='mono-1' AND id=2`);
  assert.equal(m.customer, 'Феруза ООО');
  const [ghost] = await db.query(`SELECT count(*)::int AS n FROM customers WHERE lower(name)='ферузa'`);
  assert.equal(ghost.n, 0, 'старое имя не всплывает призраком');

  // Цепочка: переименовали ещё раз — алиас со старого имени ведёт на последнее.
  await handleRefs(mkReq('PATCH', { target: 'customer', id, name: 'Feruza LLC' }), mkRes());
  const [al] = await db.query(`SELECT new_name FROM customer_aliases WHERE old_key='ферузa'`);
  assert.equal(al.new_name, 'Feruza LLC');
  assert.equal((await balanceAggregates()).balanceOf('feruza llc'), 8500);
});

test('правка продажи: смена веса или цены пересчитывает сумму, явная сумма остаётся', async () => {
  await ensureSchema();
  await op('intake', { grade: 'Первый', net_kg: 50 }, 'ed-in');
  const s = await op('sale', { customer: 'Тест', items: [{ grade: 'Первый', net_kg: 10, price_per_kg: 1000, amount: 10000 }] }, 'ed-s');
  const row = s.rows[0];
  const amt = async () => Number((await db.query(`SELECT amount FROM movements WHERE device='web' AND id=$1`, [row.id]))[0].amount);

  await op('edit', { id: row.id, device: 'web', net_kg: 12, reason: 'перевесили' }, 'ed-1');
  assert.equal(await amt(), 12000);
  await op('edit', { id: row.id, device: 'web', price_per_kg: 1500, reason: 'цена' }, 'ed-2');
  assert.equal(await amt(), 18000);
  await op('edit', { id: row.id, device: 'web', net_kg: 10, amount: 14000, reason: 'договорились' }, 'ed-3');
  assert.equal(await amt(), 14000, 'явно указанная сумма не перезаписывается');
});
