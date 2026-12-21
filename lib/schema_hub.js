// Схема входа через Lokma Hub (подключается в lib/db.js). Одна новая таблица, существующие не меняются.
// Серверная часть сессии сайта, открытой через хаб: связь с cookie cs (id), sid устройства в хабе,
// зашифрованный access_token для проверки статуса, режим, время последней проверки и абсолютный срок.
// Откат: таблицу можно оставить (код без хаба её не читает) или удалить: DROP TABLE hub_sessions.
module.exports = [
  `CREATE TABLE IF NOT EXISTS hub_sessions(
     id text PRIMARY KEY,
     user_id integer NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
     hub_sid text NOT NULL,
     token_enc text NOT NULL,
     mode text NOT NULL CHECK (mode IN ('trusted','guest')),
     session_exp timestamptz NOT NULL,
     checked_at timestamptz NOT NULL DEFAULT now(),
     created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE INDEX IF NOT EXISTS hub_sessions_exp_idx ON hub_sessions (session_exp)`,
];
