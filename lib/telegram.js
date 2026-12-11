// Уведомления в Telegram-группу о приходе и продаже.
// Переменные окружения в Vercel:
//   TG_BOT_TOKEN  — токен бота от @BotFather
//   TG_CHAT_ID    — ID группы (например -1001234567890; можно несколько через запятую)
//   TG_THREAD_ID  — (необязательно) ID темы в группе-форуме

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const kg = (v) => Number(v || 0).toFixed(3);
const money = (v) => Number(v || 0).toLocaleString('ru-RU', { maximumFractionDigits: 2 });

const PER_MESSAGE_MS = 5000;

function tgConfig() {
  const token = (process.env.TG_BOT_TOKEN || '').trim();
  const rawChats = (process.env.TG_CHAT_ID || '').trim();
  const threadRaw = (process.env.TG_THREAD_ID || '').trim();
  const threadId = threadRaw && Number.isInteger(Number(threadRaw)) ? Number(threadRaw) : null;
  return { token, chats: rawChats.split(',').map((x) => x.trim()).filter(Boolean), threadId };
}

async function callTg(token, method, body, deadline) {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Math.max(200, Math.min(PER_MESSAGE_MS, (deadline || Infinity) - Date.now()))),
  });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, ok: r.ok && Boolean(data.ok), data };
}

const hideToken = (e) => String(e.message || '').replace(/bot[^/\s]+/g, 'bot***');

// opts.deadline (мс, Date.now()) — общий срок для пачки сообщений: запрос не ждёт дольше остатка.
// В results у каждого чата — chatId (с учётом переезда группы) и message_id отправленного сообщения.
async function sendTelegram(html, opts = {}) {
  if (typeof globalThis.__TEST_TG === 'function') {
    const ret = await globalThis.__TEST_TG(html, { method: 'send' });
    return { ok: true, configured: true, results: [{ chatId: 'test', ok: true, test: true, message_id: (ret && ret.message_id) || null }] };
  }
  const { token, chats, threadId } = tgConfig();
  if (!token || !chats.length) {
    return { ok: false, configured: false, has_token: Boolean(token), has_chat_id: Boolean(chats.length), results: [] };
  }

  const sendOnce = (chatId) => {
    const body = { chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true };
    if (threadId) body.message_thread_id = threadId;
    return callTg(token, 'sendMessage', body, opts.deadline);
  };
  // Одна повторная попытка, если сообщение точно не дошло: сбой соединения (не таймаут — тогда оно могло уйти),
  // ошибка сервера Telegram или «слишком часто».
  const timeLeft = () => (opts.deadline || Infinity) - Date.now() > 1500;
  const postOne = async (chatId) => {
    let res;
    try {
      res = await sendOnce(chatId);
    } catch (e) {
      const timedOut = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
      if (timedOut || !timeLeft()) throw e;
      await new Promise((r) => setTimeout(r, 300));
      return sendOnce(chatId);
    }
    if (!res.ok && (res.status >= 500 || res.status === 429) && timeLeft()) {
      const wait = Math.min(3000, 1000 * Number(res.data?.parameters?.retry_after || 0.3));
      await new Promise((r) => setTimeout(r, wait));
      return sendOnce(chatId);
    }
    return res;
  };

  const results = await Promise.all(
    chats.map(async (chatId) => {
      try {
        let res = await postOne(chatId);
        let usedChat = chatId;
        // Если Telegram перевёл группу в супергруппу, повторяем отправку на новый migrate_to_chat_id
        const migrated = res.data?.parameters?.migrate_to_chat_id;
        if (!res.ok && migrated) {
          usedChat = String(migrated);
          res = await postOne(usedChat);
        }
        if (!res.ok) {
          console.error('TG sendMessage error:', res.status, res.data?.description || '');
        }
        return { chatId: usedChat, ok: res.ok, status: res.status, description: res.data?.description || '', migrated_to: migrated || null,
                 message_id: res.data?.result?.message_id || null };
      } catch (e) {
        console.error('TG sendMessage failed:', e.name || 'Error', hideToken(e));
        return { chatId, ok: false, status: 0, description: hideToken(e) || e.name || 'Error' };
      }
    })
  );
  return { ok: results.every((x) => x.ok), configured: true, results };
}

// Заменить текст уже отправленных сообщений. targets: [{ chat_id, message_id }].
async function editTelegram(targets, html, opts = {}) {
  if (!targets || !targets.length) return { ok: true, edited: 0 };
  if (typeof globalThis.__TEST_TG === 'function') {
    for (const t of targets) await globalThis.__TEST_TG(html, { method: 'edit', chat_id: t.chat_id, message_id: Number(t.message_id) });
    return { ok: true, edited: targets.length };
  }
  const { token } = tgConfig();
  if (!token) return { ok: false, edited: 0 };
  const results = await Promise.all(targets.map(async (t) => {
    try {
      const res = await callTg(token, 'editMessageText',
        { chat_id: t.chat_id, message_id: Number(t.message_id), text: html, parse_mode: 'HTML', disable_web_page_preview: true }, opts.deadline);
      // «message is not modified» — текст тот же, это не ошибка
      if (!res.ok && !/not modified/i.test(res.data?.description || '')) {
        console.error('TG editMessageText error:', res.status, res.data?.description || '');
        return false;
      }
      return true;
    } catch (e) {
      console.error('TG editMessageText failed:', e.name || 'Error', hideToken(e));
      return false;
    }
  }));
  return { ok: results.every(Boolean), edited: results.filter(Boolean).length };
}

function intakeHtml({ grade, net_kg, balance_kg, user_name, note, source, mark }) {
  const lines = [
    `📥 <b>Приход на склад</b>${source ? ` <i>(${esc(source)})</i>` : ''}`,
    '',
    `Сорт: <b>${esc(grade)}</b>`,
    `Вес: <b>${kg(net_kg)} кг</b>`,
  ];
  if (balance_kg !== undefined && balance_kg !== null) {
    lines.push(`Остаток по сорту: ${kg(balance_kg)} кг`);
  }
  if (user_name) lines.push(`Сотрудник: ${esc(user_name)}`);
  if (note) lines.push(`Заметка: ${esc(note)}`);
  return withMark(lines, mark);
}

async function notifyIntake(data, opts) {
  return sendTelegram(intakeHtml(data), opts);
}

// mark: { cancelled, reason, edited_by, at } — пометка об отмене/исправлении поверх исходного текста
function withMark(lines, mark) {
  if (!mark) return lines.join('\n');
  if (mark.cancelled) {
    return [`❌ <b>ОТМЕНЕНО</b>${mark.reason ? `: ${esc(mark.reason)}` : ''}`, '', `<s>${lines.join('\n')}</s>`].join('\n');
  }
  return [...lines, '', `✏️ <i>Исправлено${mark.edited_by ? `: ${esc(mark.edited_by)}` : ''}${mark.at ? `, ${esc(mark.at)}` : ''}</i>`].join('\n');
}

// Много приходов в одной пачке моноблока — одно сводное сообщение вместо потока.
async function notifyIntakeSummary({ rows, balances = {}, source }, opts) {
  const by = new Map();
  for (const r of rows) {
    const g = by.get(r.grade) || { n: 0, kg: 0 };
    g.n += 1;
    g.kg = Math.round((g.kg + Number(r.net_kg || 0)) * 1000) / 1000;
    by.set(r.grade, g);
  }
  const total = [...by.values()].reduce((a, g) => a + g.kg, 0);
  const lines = [
    `📥 <b>Приход на склад: ${rows.length} записей</b>${source ? ` <i>(${esc(source)})</i>` : ''}`,
    '',
    ...[...by.entries()].map(([g, v]) => {
      const bal = balances[g] !== undefined && balances[g] !== null ? `, остаток ${kg(balances[g])} кг` : '';
      return `• ${esc(g)} — ${kg(v.kg)} кг (${v.n} шт.)${bal}`;
    }),
    '',
    `Итого: <b>${kg(total)} кг</b>`,
  ];
  return sendTelegram(lines.join('\n'), opts);
}

// Сводка о продажах, не поместившихся в лимит отдельных сообщений.
async function notifySalesSummary({ sales, currency = 'сум', source }, opts) {
  const totalKg = sales.reduce((a, s) => a + Number(s.total_kg || 0), 0);
  const totalAmt = sales.reduce((a, s) => a + Number(s.total_amount || 0), 0);
  const lines = [
    `💰 <b>Ещё продаж: ${sales.length}</b>${source ? ` <i>(${esc(source)})</i>` : ''}`,
    '',
    `Итого: <b>${kg(totalKg)} кг</b> на <b>${money(totalAmt)} ${esc(currency)}</b>`,
  ];
  return sendTelegram(lines.join('\n'), opts);
}

// Параллельная отправка с общим бюджетом времени: ответ моноблоку не задерживается дольше budgetMs.
async function sendMany(jobs, budgetMs = 7000) {
  if (!jobs.length) return { ok: true, sent: 0, timeout: false };
  const deadline = Date.now() + budgetMs;
  let timer;
  const all = Promise.allSettled(jobs.map((job) => job({ deadline })));
  const res = await Promise.race([all, new Promise((resolve) => { timer = setTimeout(() => resolve(null), budgetMs); })]);
  clearTimeout(timer);
  if (!res) {
    console.error('TG: бюджет времени исчерпан, часть сообщений не дождались');
    return { ok: false, sent: jobs.length, timeout: true };
  }
  return { ok: res.every((r) => r.status === 'fulfilled' && r.value && r.value.ok !== false), sent: jobs.length, timeout: false };
}

function saleHtml({ sale_id, customer, items, total_kg, total_amount, currency = 'сум', user_name, note, source, mark }) {
  const itemLines = (items || []).map((it) => {
    const pricePart = it.price_per_kg != null ? ` × ${money(it.price_per_kg)}` : '';
    const amtPart = it.amount != null ? ` = <b>${money(it.amount)} ${esc(currency)}</b>` : '';
    const free = Number(it.free_kg || 0);
    const billed = Number(it.net_kg) - free;
    const freePart = free > 0 ? ` <i>(взвешено ${kg(it.net_kg)}, скидка ${Math.round(free * 1000)} г)</i>` : '';
    return `• ${esc(it.grade)} — ${kg(billed)} кг${pricePart}${amtPart}${freePart}`;
  });
  const lines = [
    `💰 <b>Продажа${sale_id ? ` №${esc(sale_id)}` : ''}</b>${source ? ` <i>(${esc(source)})</i>` : ''}`,
    '',
    `Покупатель: <b>${esc(customer || '—')}</b>`,
    ...itemLines,
    '',
    `Итого: <b>${kg(total_kg)} кг</b> на <b>${money(total_amount)} ${esc(currency)}</b>`,
  ];
  if (user_name) lines.push(`Сотрудник: ${esc(user_name)}`);
  if (note) lines.push(`Заметка: ${esc(note)}`);
  return withMark(lines, mark);
}

async function notifySale(data, opts) {
  return sendTelegram(saleHtml(data), opts);
}

module.exports = { sendTelegram, editTelegram, sendMany, notifyIntake, notifyIntakeSummary, notifySale, notifySalesSummary, intakeHtml, saleHtml };
