// CYBERSPACE — сервер заказов (Cloudflare Worker + KV).
// Принимает заказы из магазина, хранит их и присылает уведомления админам в Telegram (и, по желанию, в WhatsApp).
//
// Настройки Worker (Settings → Variables and Secrets):
//   BOT_TOKEN        — Secret: токен бота от @BotFather
//   ADMIN_IDS        — Telegram ID админов через запятую (кому приходят заказы и кто видит список)
//   SHOP_URL         — адрес магазина, например https://luckysem13.github.io/cyberspace-shop/
//   CALLMEBOT_PHONE  — (необязательно) номер WhatsApp для уведомлений, только цифры
//   CALLMEBOT_KEY    — (необязательно) Secret: ключ CallMeBot
// Привязка KV (Settings → Bindings → KV namespace): имя переменной ORDERS.
// После сохранения откройте один раз  https://<адрес-воркера>/setup  — бот начнёт присылать заказы и принимать кнопки статусов.

const STATUSES = {
  new: '🆕 Новый', work: '🛠 В работе', done: '✅ Выдан', cancelled: '❌ Отменён',
};

const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const admins = env => String(env.ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
const money = c => { const s = ((+c || 0) / 100).toFixed(2).replace(/\.00$/, ''); const [a, b] = s.split('.'); return a.replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + (b ? '.' + b : '') + ' ₼'; };

function cors(req) {
  return { 'access-control-allow-origin': req.headers.get('origin') || '*', 'access-control-allow-methods': 'POST, GET, OPTIONS', 'access-control-allow-headers': 'content-type', vary: 'origin' };
}
const json = (req, d, status = 200) => new Response(JSON.stringify(d), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...cors(req) } });

async function hmac(key, text) {
  const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? enc.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, enc.encode(text));
}
// Проверка подписи Telegram Mini App (initData). Возвращает пользователя или null.
async function tgUser(initData, env) {
  const q = new URLSearchParams(String(initData || '')), hash = q.get('hash');
  if (!hash) return null;
  q.delete('hash');
  const check = [...q].map(([k, v]) => k + '=' + v).sort().join('\n');
  if (hex(await hmac(await hmac('WebAppData', env.BOT_TOKEN), check)) !== hash) return null;
  if (Date.now() / 1000 - Number(q.get('auth_date')) > 86400 * 7) return null;
  try { return JSON.parse(q.get('user') || 'null'); } catch { return null; }
}
async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const d = await r.json();
  if (!d.ok) throw new Error(`${method}: ${d.description}`);
  return d.result;
}
const trySend = (env, chat_id, text, extra = {}) => tg(env, 'sendMessage', { chat_id, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra }).catch(e => console.error(e.message));

// ---------- хранение
async function getIdx(env) { return JSON.parse((await env.ORDERS.get('idx')) || '[]'); }
async function saveOrder(env, o) { await env.ORDERS.put('o:' + o.n, JSON.stringify(o)); }
async function getOrder(env, n) { const s = await env.ORDERS.get('o:' + n); return s ? JSON.parse(s) : null; }

const clean = (s, n = 200) => String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);

function orderMsg(o, env) {
  const L = [`${o.kind === 'request' ? '📩 <b>Запрос срока и цены' : '🔔 <b>Заказ'} № ${esc(o.n)}</b>${o.test ? ' 🧪 ТЕСТ' : ''}  ·  ${STATUSES[o.status] || o.status}`, ''];
  o.i.forEach((it, k) => L.push(`${k + 1}. ${esc(it.name)} [${esc(it.sku)}] — ${it.q} × ${money(it.price)} = <b>${money(it.q * it.price)}</b>`));
  L.push('', `💰 <b>Итого: ${money(o.total)}</b>`, '', `👤 ${esc(o.c)}`, `📞 ${esc(o.p)}`);
  if (o.co) L.push(`🏢 ${esc(o.co)}`);
  L.push(`${o.delivery === 'pickup' ? '🏬 Самовывоз' : '🚚 Доставка'}${o.a ? ': ' + esc(o.a) : ''}`);
  if (o.comment) L.push(`💬 ${esc(o.comment)}`);
  if (o.tg) L.push(`✈️ Telegram: ${o.tg.username ? '@' + esc(o.tg.username) : esc(o.tg.name)} (ID ${o.tg.id})`);
  return L.join('\n');
}
function orderKb(o, env) {
  const phone = String(o.p || '').replace(/\D/g, '');
  const rows = [Object.keys(STATUSES).filter(s => s !== o.status).map(s => ({ text: STATUSES[s], callback_data: `st:${o.n}:${s}` }))];
  const links = [];
  if (o.inv) links.push({ text: '🧾 Накладная', url: o.inv });
  if (phone.length >= 9) links.push({ text: '💬 WhatsApp клиенту', url: `https://wa.me/${phone}` });
  if (links.length) rows.push(links);
  return { inline_keyboard: rows };
}

async function notify(env, o) {
  for (const a of admins(env)) {
    const m = await tg(env, 'sendMessage', { chat_id: a, text: orderMsg(o, env), parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: orderKb(o, env) }).catch(e => { console.error(e.message); return null; });
    if (m) (o.msgs = o.msgs || []).push([a, m.message_id]);
  }
  if (env.CALLMEBOT_PHONE && env.CALLMEBOT_KEY) {
    const text = `CYBERSPACE: заказ № ${o.n}\n${o.c}, ${o.p}\nИтого: ${money(o.total)}\n${o.i.map(x => `${x.q} × ${x.sku}`).join(', ')}`;
    await fetch(`https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(env.CALLMEBOT_PHONE)}&text=${encodeURIComponent(text)}&apikey=${encodeURIComponent(env.CALLMEBOT_KEY)}`).catch(() => {});
  }
}
async function refreshMsgs(env, o) {
  for (const [chat_id, message_id] of o.msgs || []) {
    await tg(env, 'editMessageText', { chat_id, message_id, text: orderMsg(o, env), parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: orderKb(o, env) }).catch(() => {});
  }
}

// ---------- API
async function createOrder(req, env) {
  const b = await req.json();
  const ip = req.headers.get('cf-connecting-ip') || 'x';
  const rl = 'rl:' + ip, cnt = +(await env.ORDERS.get(rl) || 0);
  if (cnt >= 10) return json(req, { error: 'too_many' }, 429);
  await env.ORDERS.put(rl, String(cnt + 1), { expirationTtl: 3600 });

  const u = b.initData ? await tgUser(b.initData, env) : null;
  const items = (Array.isArray(b.i) ? b.i : []).slice(0, 200).map(x => ({ sku: clean(x.sku, 60), name: clean(x.name, 200), q: Math.max(1, Math.min(100000, Math.round(+x.q || 1))), price: Math.max(0, Math.round(+x.price || 0)) })).filter(x => x.sku);
  if (!items.length || !clean(b.c) || String(b.p || '').replace(/\D/g, '').length < 7) return json(req, { error: 'bad_order' }, 400);
  let n = clean(b.n, 40).replace(/[^\w-]/g, '') || ('CS-' + Date.now());
  if (await getOrder(env, n)) n += '-' + Math.random().toString(36).slice(2, 5);
  const o = {
    n, created: Date.now(), status: 'new', lang: clean(b.lang, 2), kind: b.kind === 'request' ? 'request' : 'order',
    c: clean(b.c), p: clean(b.p, 40), co: clean(b.co), a: clean(b.a, 300), comment: clean(b.comment, 1000), delivery: b.delivery === 'pickup' ? 'pickup' : 'delivery',
    inv: /^https:\/\//.test(b.inv || '') ? String(b.inv).slice(0, 4000) : '', test: !!b.test,
    i: items, total: items.reduce((s, x) => s + x.q * x.price, 0),
    tg: u ? { id: u.id, username: u.username || '', name: [u.first_name, u.last_name].filter(Boolean).join(' ') } : null,
    verified: !!u, log: [[Date.now(), 'new', 'client']],
  };
  await notify(env, o);
  await saveOrder(env, o);
  const idx = await getIdx(env); idx.unshift(n); await env.ORDERS.put('idx', JSON.stringify(idx.slice(0, 2000)));
  if (u && o.kind !== 'request') trySend(env, u.id, (o.lang === 'ru' ? `✅ Заказ № ${n} принят! Мы скоро свяжемся с вами.` : o.lang === 'en' ? `✅ Order ${n} received! We will contact you shortly.` : `✅ Sifariş № ${n} qəbul olundu! Tezliklə sizinlə əlaqə saxlayacağıq.`));
  return json(req, { ok: true, n });
}

async function setStatus(env, n, status, who) {
  const o = await getOrder(env, n);
  if (!o || !STATUSES[status]) return null;
  o.status = status; (o.log = o.log || []).push([Date.now(), status, String(who)]);
  if (status === 'done' && !o.stockOff) o.stockPending = true;
  await saveOrder(env, o);
  await refreshMsgs(env, o);
  return o;
}

async function adminApi(req, env) {
  const b = await req.json();
  const u = await tgUser(b.initData, env);
  if (!u || !admins(env).includes(String(u.id))) return json(req, { error: 'forbidden' }, 403);
  if (b.action === 'orders') {
    const idx = (await getIdx(env)).slice(0, Math.min(300, +b.limit || 100));
    const list = (await Promise.all(idx.map(n => getOrder(env, n)))).filter(Boolean).map(({ msgs, ...o }) => o);
    return json(req, { orders: list, statuses: STATUSES });
  }
  if (b.action === 'status') {
    const o = await setStatus(env, clean(b.n, 60), b.status, u.id);
    return o ? json(req, { order: o }) : json(req, { error: 'not_found' }, 404);
  }
  if (b.action === 'stock_written') {
    const o = await getOrder(env, clean(b.n, 60));
    if (!o) return json(req, { error: 'not_found' }, 404);
    o.stockOff = Date.now(); delete o.stockPending; await saveOrder(env, o);
    return json(req, { order: o });
  }
  return json(req, { error: 'unknown' }, 400);
}

async function webhook(req, env) {
  if (req.headers.get('x-telegram-bot-api-secret-token') !== hex(await hmac(env.BOT_TOKEN, 'hook')).slice(0, 40)) return new Response('no', { status: 403 });
  const up = await req.json();
  const cq = up.callback_query;
  if (cq && /^st:/.test(cq.data || '')) {
    const [, n, s] = cq.data.split(':');
    if (!admins(env).includes(String(cq.from.id))) { await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'Нет доступа' }).catch(() => {}); return new Response('ok'); }
    const o = await setStatus(env, n, s, cq.from.id);
    await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: o ? `Статус: ${STATUSES[s]}${s === 'done' ? '. Спишите остаток в админке магазина.' : ''}` : 'Заказ не найден', show_alert: s === 'done' }).catch(() => {});
    return new Response('ok');
  }
  const m = up.message;
  if (m && m.text) {
    if (/^\/id/.test(m.text)) await trySend(env, m.chat.id, `Ваш Telegram ID: <code>${m.from.id}</code>`);
    else if (/^\/start/.test(m.text) && env.SHOP_URL) {
      await trySend(env, m.chat.id, '<b>CYBERSPACE</b>\nElektrotexnika, İT, şəbəkə, videomüşahidə, təhlükəsizlik.\nЭлектротехника, IT, сети, видеонаблюдение, безопасность.', { reply_markup: { inline_keyboard: [[{ text: '🛍 Mağaza / Магазин', web_app: { url: env.SHOP_URL } }]] } });
    }
  }
  return new Response('ok');
}

async function setup(req, env) {
  const base = new URL(req.url).origin;
  const out = [];
  try {
    await tg(env, 'setWebhook', { url: base + '/webhook', secret_token: hex(await hmac(env.BOT_TOKEN, 'hook')).slice(0, 40), allowed_updates: ['message', 'callback_query'] });
    out.push('✅ Webhook установлен');
  } catch (e) { out.push('❌ Webhook: ' + e.message); }
  if (env.SHOP_URL) {
    try { await tg(env, 'setChatMenuButton', { menu_button: { type: 'web_app', text: 'Mağaza', web_app: { url: env.SHOP_URL } } }); out.push('✅ Кнопка магазина в меню бота'); }
    catch (e) { out.push('❌ Кнопка меню: ' + e.message); }
  }
  out.push(env.ORDERS ? '✅ Хранилище заказов (KV ORDERS) подключено' : '❌ Нет привязки KV с именем ORDERS');
  out.push(admins(env).length ? `✅ Админы: ${admins(env).join(', ')}` : '❌ Не задан ADMIN_IDS');
  out.push(env.CALLMEBOT_PHONE && env.CALLMEBOT_KEY ? '✅ WhatsApp (CallMeBot) включён' : 'ℹ️ WhatsApp-уведомления выключены (необязательно)');
  for (const a of admins(env)) await trySend(env, a, '✅ Сервер заказов CYBERSPACE подключён. Новые заказы будут приходить сюда.');
  out.push('', 'Адрес для магазина (CONFIG.api): ' + base);
  return new Response(out.join('\n'), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors(req) });
    try {
      if (url.pathname === '/setup') return await setup(req, env);
      if (url.pathname === '/webhook' && req.method === 'POST') return await webhook(req, env);
      if (url.pathname === '/api/order' && req.method === 'POST') return await createOrder(req, env);
      if (url.pathname === '/api/admin' && req.method === 'POST') return await adminApi(req, env);
      if (url.pathname === '/') return new Response('CYBERSPACE orders server: OK', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      return new Response('Not found', { status: 404 });
    } catch (e) {
      console.error(e);
      return json(req, { error: 'server' }, 500);
    }
  },
};
