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
// Партнёры (корпоративный кабинет): компании, их скидки, сессии и история предложений тоже хранятся в KV ORDERS.
// После сохранения откройте один раз  https://<адрес-воркера>/setup  — бот начнёт присылать заказы и принимать кнопки статусов.

const STATUSES = {
  new: '🆕 Новый', work: '🛠 В работе', done: '✅ Выдан', cancelled: '❌ Отменён',
};

const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// Переменные читаем без учёта регистра имени (ADMIN_IDS = admin_ids). Если ID админа не задан, используется ID владельца магазина.
const envv = (env, k) => { for (const [n, v] of Object.entries(env)) if (n.toUpperCase().replace(/\s/g, '') === k && typeof v !== 'object') return String(v).trim(); return ''; };
const admins = env => String(envv(env, 'ADMIN_IDS') || '210353794').split(/[,;\s]+/).map(s => s.trim()).filter(Boolean);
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
  const head = { request: '📩 <b>Запрос срока и цены', partner: '🤝 <b>Заявка «Стать партнёром»', offer: '📊 <b>Заказ из предложения' }[o.kind] || '🔔 <b>Заказ';
  const L = [`${head} № ${esc(o.n)}</b>${o.test ? ' 🧪 ТЕСТ' : ''}  ·  ${STATUSES[o.status] || o.status}`, ''];
  o.i.forEach((it, k) => L.push(`${k + 1}. ${esc(it.name)} [${esc(it.sku)}] — ${it.q} × ${money(it.price)} = <b>${money(it.q * it.price)}</b>`));
  if (o.i.length) L.push('', `💰 <b>Итого: ${money(o.total)}</b>`);
  if (o.i.length) L.push('');
  L.push(`👤 ${esc(o.c)}`, `📞 ${esc(o.p)}`);
  if (o.co) L.push(`🏢 ${esc(o.co)}${o.coId ? ' · партнёр' : ''}`);
  if (o.voen) L.push(`🧾 VÖEN: ${esc(o.voen)}`);
  if (o.kind !== 'partner') L.push(`${o.delivery === 'pickup' ? '🏬 Самовывоз' : '🚚 Доставка'}${o.a ? ': ' + esc(o.a) : ''}`);
  else if (o.a) L.push(`🏗 ${esc(o.a)}`);
  if (o.comment) L.push(`💬 ${esc(o.comment)}`);
  if (o.tg) L.push(`✈️ Telegram: ${o.tg.username ? '@' + esc(o.tg.username) : esc(o.tg.name)} (ID ${o.tg.id})`);
  return L.join('\n');
}
function orderKb(o, env) {
  const phone = String(o.p || '').replace(/\D/g, '');
  const rows = [Object.keys(STATUSES).filter(s => s !== o.status).map(s => ({ text: STATUSES[s], callback_data: `st:${o.n}:${s}` }))];
  const links = [];
  if (o.inv) { const m = o.inv.match(/#inv=([A-Za-z0-9_-]+)/), base = String(env.SHOP_URL || o.inv.split('#')[0]).split('#')[0].split('?')[0];
    links.push(m && base.length + m[1].length < 3500 ? { text: '🧾 Накладная', web_app: { url: base + '?inv=' + m[1] } } : { text: '🧾 Накладная', url: o.inv }); }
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
async function rateLimit(env, key, max, ttl = 3600) {
  const cnt = +(await env.ORDERS.get(key) || 0);
  if (cnt >= max) return false;
  await env.ORDERS.put(key, String(cnt + 1), { expirationTtl: ttl });
  return true;
}
const cleanItems = arr => (Array.isArray(arr) ? arr : []).slice(0, 200).map(x => ({ sku: clean(x.sku, 60), name: clean(x.name, 200), q: Math.max(1, Math.min(100000, Math.round(+x.q || 1))), price: Math.max(0, Math.round(+x.price || 0)) })).filter(x => x.sku);
async function makeOrder(env, b, u, co) {
  const items = cleanItems(b.i);
  let n = clean(b.n, 40).replace(/[^\w-]/g, '') || ('CS-' + Date.now());
  if (await getOrder(env, n)) n += '-' + Math.random().toString(36).slice(2, 5);
  const kind = ['request', 'partner', 'offer'].includes(b.kind) ? b.kind : 'order';
  const o = {
    n, created: Date.now(), status: 'new', lang: clean(b.lang, 2), kind,
    c: clean(b.c), p: clean(b.p, 40), co: co ? co.name : clean(b.co), coId: co ? co.id : undefined, voen: clean(b.voen, 20),
    a: clean(b.a, 300), comment: clean(b.comment, 1000), delivery: b.delivery === 'pickup' ? 'pickup' : 'delivery',
    inv: /^https:\/\//.test(b.inv || '') ? String(b.inv).slice(0, 4000) : '', test: !!b.test,
    i: items, total: items.reduce((s, x) => s + x.q * x.price, 0),
    tg: u ? { id: u.id, username: u.username || '', name: [u.first_name, u.last_name].filter(Boolean).join(' ') } : null,
    verified: !!u, log: [[Date.now(), 'new', 'client']],
  };
  await notify(env, o);
  await saveOrder(env, o);
  const idx = await getIdx(env); idx.unshift(n); await env.ORDERS.put('idx', JSON.stringify(idx.slice(0, 2000)));
  return o;
}
async function createOrder(req, env) {
  const b = await req.json();
  if (!(await rateLimit(env, 'rl:' + (req.headers.get('cf-connecting-ip') || 'x'), 10))) return json(req, { error: 'too_many' }, 429);
  const u = b.initData ? await tgUser(b.initData, env) : null;
  const ses = b.token ? await getSession(env, b.token) : null, co = ses ? await getCo(env, ses.co) : null;
  if (b.kind === 'partner') {
    if (!clean(b.co) || !clean(b.c) || String(b.p || '').replace(/\D/g, '').length < 7) return json(req, { error: 'bad_order' }, 400);
    const o = await makeOrder(env, { ...b, i: [], n: 'PR-' + Date.now().toString(36).toUpperCase() }, u, null);
    return json(req, { ok: true, n: o.n });
  }
  if (!cleanItems(b.i).length || !clean(b.c) || String(b.p || '').replace(/\D/g, '').length < 7) return json(req, { error: 'bad_order' }, 400);
  const o = await makeOrder(env, b, u, co);
  if (u && o.kind === 'order') trySend(env, u.id, (o.lang === 'ru' ? `✅ Заказ № ${o.n} принят! Мы скоро свяжемся с вами.` : o.lang === 'en' ? `✅ Order ${o.n} received! We will contact you shortly.` : `✅ Sifariş № ${o.n} qəbul olundu! Tezliklə sizinlə əlaqə saxlayacağıq.`));
  return json(req, { ok: true, n: o.n });
}

// ---------- файлы в чат: Excel/PDF из магазина присылаются пользователю ботом (в Telegram скачивание из мини-приложения не работает)
async function docApi(req, env) {
  const b = await req.json(), u = await tgUser(b.initData, env);
  if (!u) return json(req, { error: 'auth' }, 401);
  if (!(await rateLimit(env, 'rld:' + u.id, 40))) return json(req, { error: 'too_many' }, 429);
  const name = clean(b.name, 120).replace(/[\\/:*?"<>|]/g, '_') || 'file';
  if (!/\.(xlsx|pdf)$/i.test(name)) return json(req, { error: 'bad_type' }, 400);
  let bytes;
  try { bytes = Uint8Array.from(atob(String(b.b64 || '')), c => c.charCodeAt(0)); } catch { return json(req, { error: 'bad_file' }, 400); }
  if (!bytes.length || bytes.length > 9e6) return json(req, { error: 'bad_file' }, 400);
  const fd = new FormData();
  fd.append('chat_id', String(u.id));
  fd.append('document', new Blob([bytes], { type: /pdf$/i.test(name) ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), name);
  if (b.caption) fd.append('caption', clean(b.caption, 900));
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: 'POST', body: fd });
  const d = await r.json().catch(() => ({}));
  if (!d.ok) return json(req, { error: 'start_bot', detail: d.description || '' }, 400);
  return json(req, { ok: true });
}

// ---------- партнёры (корпоративный кабинет)
const ph9 = s => String(s || '').replace(/\D/g, '').slice(-9);
const rnd = n => hex(crypto.getRandomValues(new Uint8Array(n)));
async function getCo(env, id) { const s = id && await env.ORDERS.get('co:' + id); return s ? JSON.parse(s) : null; }
async function getSession(env, tok) { const s = /^[0-9a-f]{64}$/.test(String(tok || '')) && await env.ORDERS.get('s:' + tok); return s ? JSON.parse(s) : null; }
const pubCo = co => ({ id: co.id, name: co.name, disc: co.disc || 0, brands: co.brands || {}, manager: co.manager || '' });
async function getOffers(env, id) { return JSON.parse((await env.ORDERS.get('of:' + id)) || '[]'); }
function cleanCo(c, old) {
  const brands = {};
  for (const [k, v] of Object.entries(c.brands || {})) { const b = clean(k, 60), p = Math.max(0, Math.min(90, +v || 0)); if (b && p) brands[b] = p; }
  return {
    id: old ? old.id : rnd(6), name: clean(c.name, 120), voen: clean(c.voen, 20), manager: clean(c.manager, 120), note: clean(c.note, 500),
    phones: [...new Set((Array.isArray(c.phones) ? c.phones : String(c.phones || '').split(/[,;\n]/)).map(ph9).filter(p => p.length === 9))].slice(0, 20),
    disc: Math.max(0, Math.min(90, +c.disc || 0)), brands, tg: old ? old.tg || [] : [], created: old ? old.created : Date.now(), updated: Date.now(),
  };
}
async function corpApi(req, env) {
  const b = await req.json(), a = b.action;
  if (a === 'code' || a === 'verify') {
    const ph = ph9(b.phone);
    if (ph.length !== 9) return json(req, { error: 'bad_phone' }, 400);
    const id = await env.ORDERS.get('ph:' + ph), co = await getCo(env, id);
    if (!co) return json(req, { error: 'not_partner' }, 404);
    if (a === 'code') {
      if (!(await rateLimit(env, 'cdr:' + ph, 5))) return json(req, { error: 'too_many' }, 429);
      const u = b.initData ? await tgUser(b.initData, env) : null, to = u ? u.id : (co.tg || [])[0];
      if (!to) return json(req, { error: 'open_in_tg' }, 400);
      const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
      try { await tg(env, 'sendMessage', { chat_id: to, text: `🔐 Код входа в кабинет партнёра CYBERSPACE: <b>${code}</b>\nНикому не сообщайте этот код. Он действует 10 минут.`, parse_mode: 'HTML' }); }
      catch (e) { return json(req, { error: 'start_bot' }, 400); }
      await env.ORDERS.put('cd:' + ph, JSON.stringify({ code, tg: to, tries: 0 }), { expirationTtl: 600 });
      return json(req, { ok: true, via: u ? 'this' : 'linked' });
    }
    const rec = JSON.parse((await env.ORDERS.get('cd:' + ph)) || 'null');
    if (!rec) return json(req, { error: 'expired' }, 400);
    if (String(b.code || '').trim() !== rec.code) {
      rec.tries++;
      if (rec.tries >= 5) await env.ORDERS.delete('cd:' + ph); else await env.ORDERS.put('cd:' + ph, JSON.stringify(rec), { expirationTtl: 600 });
      return json(req, { error: 'bad_code' }, 400);
    }
    await env.ORDERS.delete('cd:' + ph);
    if (!(co.tg || []).includes(rec.tg)) { co.tg = [...(co.tg || []), rec.tg].slice(-10); await env.ORDERS.put('co:' + co.id, JSON.stringify(co)); }
    const token = rnd(32);
    await env.ORDERS.put('s:' + token, JSON.stringify({ co: co.id, ph, tg: rec.tg, t: Date.now() }), { expirationTtl: 86400 * 90 });
    return json(req, { token, me: pubCo(co) });
  }
  const ses = await getSession(env, b.token), co = ses && await getCo(env, ses.co);
  if (!co) return json(req, { error: 'auth' }, 401);
  if (a === 'me') return json(req, { me: pubCo(co) });
  if (a === 'logout') { await env.ORDERS.delete('s:' + b.token); return json(req, { ok: true }); }
  if (a === 'offers') return json(req, { offers: await getOffers(env, co.id) });
  if (a === 'save_offer') {
    const f = b.offer || {}, items = (Array.isArray(f.i) ? f.i : []).slice(0, 200).map(x => [clean(x[0], 60), Math.max(1, Math.round(+x[1] || 1)), Math.max(0, Math.round(+x[2] || 0))]).filter(x => x[0]);
    if (!items.length) return json(req, { error: 'empty' }, 400);
    const of = { n: clean(f.n, 40), d: Date.now(), c: clean(f.c), p: clean(f.p, 40), co: clean(f.co), a: clean(f.a, 300), mk: clean(f.mk, 10), i: items, total: items.reduce((s, x) => s + x[1] * x[2], 0) };
    const list = (await getOffers(env, co.id)).filter(x => x.n !== of.n); list.unshift(of);
    await env.ORDERS.put('of:' + co.id, JSON.stringify(list.slice(0, 100)));
    return json(req, { ok: true });
  }
  if (a === 'to_order') {
    if (!(await rateLimit(env, 'rlo:' + co.id, 20))) return json(req, { error: 'too_many' }, 429);
    const u = b.initData ? await tgUser(b.initData, env) : null;
    const i = cleanItems(b.i);
    if (!i.length) return json(req, { error: 'empty' }, 400);
    const o = await makeOrder(env, { kind: 'offer', n: 'CO-' + clean(b.n, 30), c: b.c || co.manager || co.name, p: b.p || (co.phones[0] ? '+994' + co.phones[0] : ''), a: b.a, comment: b.comment, i, lang: b.lang }, u, co);
    return json(req, { ok: true, n: o.n });
  }
  return json(req, { error: 'unknown' }, 400);
}
// ---------- мини-отчёт: просмотры, добавления в корзину, поиски.
// Чтобы не тратить лимит записей KV (1000/день на бесплатном плане), события копятся в памяти и пишутся пачкой.
let EVB = { v: {}, c: {}, q: {}, n: 0 }, EVT = Date.now();
const day = (t = Date.now()) => new Date(t + 4 * 3600e3).toISOString().slice(0, 10);   // дата по Баку
function addEv(dst, src, lim, low) { for (const [k, v] of Object.entries(src || {}).slice(0, lim)) { const kk = low ? clean(k, 60).toLowerCase() : clean(k, 60); if (kk) dst[kk] = (dst[kk] || 0) + Math.max(0, Math.min(500, Math.round(+v || 0))); } }
async function flushEv(env, force) {
  if (!EVB.n || (!force && EVB.n < 25 && Date.now() - EVT < 300e3)) return;
  const buf = EVB; EVB = { v: {}, c: {}, q: {}, n: 0 }; EVT = Date.now();
  const key = 'st:' + day(), cur = JSON.parse((await env.ORDERS.get(key)) || '{"v":{},"c":{},"q":{},"n":0}');
  for (const t of ['v', 'c', 'q']) for (const [k, v] of Object.entries(buf[t])) cur[t][k] = (cur[t][k] || 0) + v;
  cur.n += buf.n;
  await env.ORDERS.put(key, JSON.stringify(cur), { expirationTtl: 86400 * 400 });
}
async function evApi(req, env) {
  let b = {}; try { b = JSON.parse(await req.text()); } catch {}
  addEv(EVB.v, b.v, 300); addEv(EVB.c, b.c, 300); addEv(EVB.q, b.q, 30, true); EVB.n++;
  await flushEv(env).catch(e => console.error(e.message));
  return new Response(null, { status: 204, headers: cors(req) });
}
async function stats(env, days) {
  await flushEv(env, true).catch(() => {});
  const out = { v: {}, c: {}, q: {}, n: 0, days: [] };
  for (let k = 0; k < days; k++) {
    const d = day(Date.now() - k * 86400e3), s = await env.ORDERS.get('st:' + d);
    if (!s) continue;
    const x = JSON.parse(s); out.days.push([d, x.n]); out.n += x.n;
    for (const t of ['v', 'c', 'q']) for (const [kk, v] of Object.entries(x[t])) out[t][kk] = (out[t][kk] || 0) + v;
  }
  const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n);
  return { sessions: out.n, days: out.days, views: top(out.v, 30), carts: top(out.c, 30), searches: top(out.q, 30) };
}

async function coIdx(env) { return JSON.parse((await env.ORDERS.get('coidx')) || '[]'); }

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
  if (b.action === 'version') {
    const to = clean(b.to, 20);
    if (!to || (await env.ORDERS.get('ver')) === to) return json(req, { ok: true, dup: true });
    await env.ORDERS.put('ver', to);
    const notes = (Array.isArray(b.notes) ? b.notes : []).slice(0, 30).map(x => '• ' + esc(clean(x, 200)));
    for (const a of admins(env)) await trySend(env, a, `🆕 <b>Магазин CYBERSPACE обновлён</b>\n${esc(clean(b.from, 20))} → <b>${esc(to)}</b>\n\n${notes.join('\n')}`);
    return json(req, { ok: true });
  }
  if (b.action === 'stats') return json(req, await stats(env, Math.max(1, Math.min(90, +b.days || 30))));
  if (b.action === 'companies') {
    const list = (await Promise.all((await coIdx(env)).map(id => getCo(env, id)))).filter(Boolean);
    return json(req, { companies: list });
  }
  if (b.action === 'company_save') {
    const old = b.company && b.company.id ? await getCo(env, b.company.id) : null;
    const co = cleanCo(b.company || {}, old);
    if (!co.name || !co.phones.length) return json(req, { error: 'bad_company' }, 400);
    for (const p of co.phones) { const other = await env.ORDERS.get('ph:' + p); if (other && other !== co.id) return json(req, { error: 'phone_taken', phone: p }, 409); }
    for (const p of (old ? old.phones : []).filter(p => !co.phones.includes(p))) await env.ORDERS.delete('ph:' + p);
    for (const p of co.phones) await env.ORDERS.put('ph:' + p, co.id);
    await env.ORDERS.put('co:' + co.id, JSON.stringify(co));
    if (!old) { const idx = await coIdx(env); idx.unshift(co.id); await env.ORDERS.put('coidx', JSON.stringify(idx)); }
    return json(req, { company: co });
  }
  if (b.action === 'company_delete') {
    const co = await getCo(env, clean(b.id, 20));
    if (!co) return json(req, { error: 'not_found' }, 404);
    for (const p of co.phones) await env.ORDERS.delete('ph:' + p);
    await env.ORDERS.delete('co:' + co.id);
    await env.ORDERS.put('coidx', JSON.stringify((await coIdx(env)).filter(x => x !== co.id)));
    return json(req, { ok: true });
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
    env = { ...env, SHOP_URL: envv(env, 'SHOP_URL') || 'https://luckysem13.github.io/cyberspace-shop/', BOT_TOKEN: envv(env, 'BOT_TOKEN'), CALLMEBOT_PHONE: envv(env, 'CALLMEBOT_PHONE'), CALLMEBOT_KEY: envv(env, 'CALLMEBOT_KEY'), ORDERS: env.ORDERS || Object.entries(env).find(([n]) => n.toUpperCase() === 'ORDERS')?.[1] };
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors(req) });
    try {
      if (url.pathname === '/setup') return await setup(req, env);
      if (url.pathname === '/webhook' && req.method === 'POST') return await webhook(req, env);
      if (url.pathname === '/api/order' && req.method === 'POST') return await createOrder(req, env);
      if (url.pathname === '/api/admin' && req.method === 'POST') return await adminApi(req, env);
      if (url.pathname === '/api/doc' && req.method === 'POST') return await docApi(req, env);
      if (url.pathname === '/api/ev' && req.method === 'POST') return await evApi(req, env);
      if (url.pathname === '/api/corp' && req.method === 'POST') return await corpApi(req, env);
      if (url.pathname === '/') return new Response('CYBERSPACE orders server: OK', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      return new Response('Not found', { status: 404 });
    } catch (e) {
      console.error(e);
      return json(req, { error: 'server' }, 500);
    }
  },
};
