// Доступ к Postgres (Neon). В тестах подменяется локальным PGlite через globalThis.__TEST_DB.
let neonSql;

function client() {
  if (globalThis.__TEST_DB) return globalThis.__TEST_DB;
  if (!neonSql) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL не задан');
    const { neon } = require('@neondatabase/serverless');
    neonSql = neon(url);
  }
  return neonSql;
}

async function query(text, params = []) {
  return client().query(text, params);
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS movements(
     device text NOT NULL,
     id integer NOT NULL,
     ts timestamp NOT NULL,
     type text NOT NULL,
     grade text NOT NULL,
     gross_kg double precision,
     tare_kg double precision,
     net_kg double precision NOT NULL,
     manual boolean NOT NULL DEFAULT false,
     worker text NOT NULL DEFAULT '',
     note text NOT NULL DEFAULT '',
     sale_id integer,
     customer text,
     price_per_kg double precision,
     amount double precision,
     user_name text,
     status text NOT NULL DEFAULT 'active',
     cancel_reason text,
     cancelled_ts timestamp,
     updated_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (device, id))`,
  `CREATE INDEX IF NOT EXISTS movements_ts_idx ON movements (ts)`,
  `CREATE INDEX IF NOT EXISTS movements_grade_status_idx ON movements (grade, status)`,
  `CREATE TABLE IF NOT EXISTS devices(
     device text PRIMARY KEY,
     last_seen timestamptz NOT NULL,
     crop text,
     currency text,
     grades jsonb,
     pending integer NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS login_fails(ip text NOT NULL, ts timestamptz NOT NULL DEFAULT now())`,
  `ALTER TABLE login_fails ADD COLUMN IF NOT EXISTS name text`,
  `CREATE INDEX IF NOT EXISTS login_fails_ts_idx ON login_fails (ts)`,
  `CREATE TABLE IF NOT EXISTS app_users(
     id serial PRIMARY KEY,
     name text NOT NULL,
     role text NOT NULL,
     pass_hash text NOT NULL,
     active boolean NOT NULL DEFAULT true,
     must_change boolean NOT NULL DEFAULT false,
     token_version integer NOT NULL DEFAULT 1,
     last_login timestamptz,
     created_at timestamptz NOT NULL DEFAULT now())`,
  `UPDATE app_users SET role='director' WHERE role='viewer'`,
  // Проверка роли: пересоздаём только если её нет или в ней нет роли accountant (старые базы).
  // Раньше здесь были DROP + ADD на каждом холодном старте: два инстанса сталкивались и падали с 42710.
  `DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conname='app_users_role_check' AND conrelid='app_users'::regclass
                      AND pg_get_constraintdef(oid) LIKE '%accountant%') THEN
       ALTER TABLE app_users DROP CONSTRAINT IF EXISTS app_users_role_check;
       ALTER TABLE app_users ADD CONSTRAINT app_users_role_check CHECK (role IN ('admin','director','keeper','accountant'));
     END IF;
   END $$`,
  `ALTER TABLE app_users ADD COLUMN IF NOT EXISTS pass_enc text`,
  `CREATE UNIQUE INDEX IF NOT EXISTS app_users_name_idx ON app_users (lower(name))`,
  `CREATE TABLE IF NOT EXISTS audit_log(
     id serial PRIMARY KEY,
     ts timestamptz NOT NULL DEFAULT now(),
     user_name text,
     action text NOT NULL,
     detail text NOT NULL DEFAULT '',
     ip text)`,
  `CREATE TABLE IF NOT EXISTS commands(
     id serial PRIMARY KEY,
     ts timestamptz NOT NULL DEFAULT now(),
     device text NOT NULL,
     user_name text NOT NULL,
     user_role text NOT NULL,
     kind text NOT NULL,
     payload jsonb NOT NULL,
     req_id text,
     status text NOT NULL DEFAULT 'pending',
     result text,
     done_ts timestamptz)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS commands_req_idx ON commands (req_id) WHERE req_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS commands_dev_idx ON commands (device, status)`,
  `CREATE TABLE IF NOT EXISTS passkeys(
     id text PRIMARY KEY,
     user_id integer NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
     public_key text NOT NULL,
     alg integer NOT NULL DEFAULT -7,
     counter bigint NOT NULL DEFAULT 0,
     device_name text NOT NULL DEFAULT '',
     created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE INDEX IF NOT EXISTS passkeys_user_idx ON passkeys (user_id)`,
  `CREATE TABLE IF NOT EXISTS expense_categories(
     id serial PRIMARY KEY,
     name text NOT NULL,
     active boolean NOT NULL DEFAULT true,
     created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE UNIQUE INDEX IF NOT EXISTS exp_cat_name_idx ON expense_categories (lower(name))`,
  `INSERT INTO expense_categories(name)
     SELECT v FROM (VALUES ('Зарплата'),('Удобрения и химия'),('Тара и упаковка'),('Транспорт и доставка'),('Коммуналка и газ'),('Ремонт и инвентарь'),('Прочее')) AS t(v)
     WHERE NOT EXISTS (SELECT 1 FROM expense_categories)`,
  `CREATE TABLE IF NOT EXISTS expenses(
     id serial PRIMARY KEY,
     doc_date date NOT NULL,
     category_id integer NOT NULL REFERENCES expense_categories(id),
     amount double precision NOT NULL,
     counterparty text NOT NULL DEFAULT '',
     payment_method text NOT NULL DEFAULT 'cash',
     comment text NOT NULL DEFAULT '',
     user_name text,
     status text NOT NULL DEFAULT 'active',
     cancel_reason text,
     cancelled_by text,
     cancelled_ts timestamptz,
     created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE INDEX IF NOT EXISTS expenses_date_status_idx ON expenses (doc_date, status)`,
  `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS doc_number text NOT NULL DEFAULT ''`,
  `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS items jsonb NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS employee text NOT NULL DEFAULT ''`,
  // Справочники: сорта и покупатели (без хардкода)
  `CREATE TABLE IF NOT EXISTS grades(
     id serial PRIMARY KEY,
     name text NOT NULL,
     sort_order integer NOT NULL DEFAULT 0,
     active boolean NOT NULL DEFAULT true,
     created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE UNIQUE INDEX IF NOT EXISTS grades_name_idx ON grades (lower(name))`,
  `INSERT INTO grades(name, sort_order)
     SELECT v, o FROM (VALUES ('Высший',1),('Первый',2),('Второй',3)) AS t(v, o)
     WHERE NOT EXISTS (SELECT 1 FROM grades)`,
  `CREATE TABLE IF NOT EXISTS customers(
     id serial PRIMARY KEY,
     name text NOT NULL,
     kind text NOT NULL DEFAULT 'buyer',
     inn text NOT NULL DEFAULT '',
     phone text NOT NULL DEFAULT '',
     note text NOT NULL DEFAULT '',
     active boolean NOT NULL DEFAULT true,
     created_at timestamptz NOT NULL DEFAULT now())`,
  `ALTER TABLE customers ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'buyer'`,
  `ALTER TABLE customers ADD COLUMN IF NOT EXISTS inn text NOT NULL DEFAULT ''`,
  `ALTER TABLE customers ADD COLUMN IF NOT EXISTS contact_person text NOT NULL DEFAULT ''`,
  `ALTER TABLE customers ADD COLUMN IF NOT EXISTS telegram text NOT NULL DEFAULT ''`,
  `ALTER TABLE customers ADD COLUMN IF NOT EXISTS address text NOT NULL DEFAULT ''`,
  `ALTER TABLE customers ADD COLUMN IF NOT EXISTS payment_terms text NOT NULL DEFAULT ''`,
  `ALTER TABLE customers ADD COLUMN IF NOT EXISTS bank_details text NOT NULL DEFAULT ''`,
  `DROP INDEX IF EXISTS customers_name_idx`,
  `CREATE UNIQUE INDEX IF NOT EXISTS customers_active_name_idx ON customers (lower(name)) WHERE active = true`,
  `INSERT INTO customers(name)
     SELECT DISTINCT trim(customer) FROM movements
     WHERE customer IS NOT NULL AND trim(customer) <> ''
       AND NOT EXISTS (SELECT 1 FROM customers c WHERE lower(c.name) = lower(trim(movements.customer)))`,
  // Оплаты по контрагентам (для актов сверки и контроля долгов)
  `CREATE TABLE IF NOT EXISTS payments(
     id serial PRIMARY KEY,
     doc_date date NOT NULL,
     counterparty text NOT NULL,
     direction text NOT NULL CHECK(direction IN ('in','out')),
     amount double precision NOT NULL,
     payment_method text NOT NULL DEFAULT 'cash',
     comment text NOT NULL DEFAULT '',
     user_name text,
     status text NOT NULL DEFAULT 'active',
     cancel_reason text,
     cancelled_by text,
     cancelled_ts timestamptz,
     created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE INDEX IF NOT EXISTS payments_cp_date_idx ON payments (lower(counterparty), doc_date)`,
  // Инвестиции и капитальные вложения в теплицу (отдельно от операционных расходов)
  `CREATE TABLE IF NOT EXISTS investments(
     id serial PRIMARY KEY,
     doc_date date NOT NULL,
     category text NOT NULL DEFAULT 'Постройка и оборудование',
     title text NOT NULL,
     investor text NOT NULL DEFAULT '',
     amount double precision NOT NULL,
     payment_method text NOT NULL DEFAULT 'transfer',
     doc_number text NOT NULL DEFAULT '',
     comment text NOT NULL DEFAULT '',
     user_name text,
     status text NOT NULL DEFAULT 'active',
     cancel_reason text,
     cancelled_by text,
     cancelled_ts timestamptz,
     created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE INDEX IF NOT EXISTS investments_date_status_idx ON investments (doc_date, status)`,
  // Штатные работники теплицы для учёта ЗП (без доступа к сайту)
  `CREATE TABLE IF NOT EXISTS staff(
     id serial PRIMARY KEY,
     name text NOT NULL,
     position text NOT NULL DEFAULT '',
     salary double precision NOT NULL DEFAULT 0,
     phone text NOT NULL DEFAULT '',
     note text NOT NULL DEFAULT '',
     active boolean NOT NULL DEFAULT true,
     created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE UNIQUE INDEX IF NOT EXISTS staff_name_idx ON staff (lower(name))`,
  // Атомарные последовательности для записей, создаваемых с сайта (device='web')
  `CREATE SEQUENCE IF NOT EXISTS web_mov_seq START 1`,
  `CREATE SEQUENCE IF NOT EXISTS web_sale_seq START 1`,
  `SELECT setval('web_mov_seq', GREATEST(COALESCE((SELECT MAX(id) FROM movements WHERE device='web'), 0), 1), COALESCE((SELECT MAX(id) FROM movements WHERE device='web'), 0) > 0)`,
  `SELECT setval('web_sale_seq', GREATEST(COALESCE((SELECT MAX(sale_id) FROM movements WHERE device='web'), 0), 1), COALESCE((SELECT MAX(sale_id) FROM movements WHERE device='web'), 0) > 0)`,
  // Номера сообщений Telegram: чтобы при исправлении/отмене записи править уже отправленное сообщение
  `CREATE TABLE IF NOT EXISTS tg_messages(
     ref text NOT NULL,
     chat_id text NOT NULL,
     message_id bigint NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (ref, chat_id))`,
  // Снимаем устаревший флаг временного пароля у уже созданных сотрудников
  `UPDATE app_users SET must_change=false WHERE must_change=true`,
  // Переименования контрагентов: старое имя (lower/trim) -> новое. Моноблок ещё может прислать старое имя в продаже —
  // приёмник переводит его в новое, чтобы продажа не ушла «в призрака» с отдельным долгом.
  `CREATE TABLE IF NOT EXISTS customer_aliases(
     old_key text PRIMARY KEY,
     new_name text NOT NULL,
     ts timestamptz NOT NULL DEFAULT now())`,
  ...require('./schema_sync'),
  ...require('./schema_auth'),
  ...require('./schema_hub'),
];

// Несколько запросов одной транзакцией: [[text, params], ...] -> массив результатов (массивы строк).
// Neon: HTTP-транзакция (все запросы атомарно, по очереди); тесты: PGlite transaction (если есть в __TEST_DB).
async function transaction(list) {
  const c = client();
  if (globalThis.__TEST_DB) {
    if (globalThis.__TEST_DB.transaction) return globalThis.__TEST_DB.transaction(list);
    const out = [];
    for (const [t, p] of list) out.push(await c.query(t, p || []));
    return out;
  }
  return c.transaction(list.map(([t, p]) => c.query(t, p || [])));
}

// Версия схемы = хэш текста SCHEMA: меняете список — версия меняется, и схема применяется один раз.
const SCHEMA_VERSION = require('crypto').createHash('sha256').update(SCHEMA.join('\n')).digest('hex').slice(0, 16);
// Ключ блокировки применения схемы: параллельные холодные старты применяют её по очереди, а не наперегонки.
const SCHEMA_LOCK = 774200;

// Холодный старт: один запрос, если схема уже этой версии. Иначе весь SCHEMA одной транзакцией под блокировкой
// (один HTTP-запрос к Neon вместо ~60 по очереди) и запись версии в schema_meta.
async function applySchema(force) {
  if (!force) {
    try {
      const [row] = await query(`SELECT version FROM schema_meta WHERE id=1`);
      if (row && row.version === SCHEMA_VERSION) return;
    } catch (e) {
      if (!e || e.code !== '42P01') throw e; // 42P01: таблицы schema_meta ещё нет — значит, применяем схему
    }
  }
  await transaction([
    [`SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`, []],
    ...SCHEMA.map((sql) => [sql, []]),
    [`CREATE TABLE IF NOT EXISTS schema_meta(id integer PRIMARY KEY, version text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`, []],
    [`INSERT INTO schema_meta(id, version) VALUES (1, $1)
      ON CONFLICT (id) DO UPDATE SET version=EXCLUDED.version, applied_at=now()`, [SCHEMA_VERSION]],
  ]);
}

let schemaReady;
let forceNext = false;
function ensureSchema() {
  if (!schemaReady) {
    const force = forceNext;
    forceNext = false;
    schemaReady = applySchema(force).catch((e) => {
      schemaReady = null;
      throw e;
    });
  }
  return schemaReady;
}

// Тесты: следующий ensureSchema применит схему целиком, даже если версия совпадает.
function resetSchemaCache() {
  schemaReady = null;
  forceNext = true;
}

// Уборка старых служебных записей (раньше шла на каждом холодном старте). Вызывается после успешного входа.
async function housekeeping() {
  await query(`DELETE FROM login_fails WHERE ts < now() - interval '24 hours'`);
  await query(`DELETE FROM idempotency_keys WHERE created_at < now() - interval '30 days'`);
  await query(`DELETE FROM hub_sessions WHERE session_exp < now()`);
}

module.exports = { query, transaction, ensureSchema, resetSchemaCache, housekeeping, SCHEMA_VERSION };
