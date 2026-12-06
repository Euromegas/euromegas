// Cloudflare Pages Function: POST /api/broadcast
// Точкова Email-розсилка (до 50 адрес за запуск) через Resend + звіт власнику в Telegram.
//
// Потрібні секрети: OWNER_SECRET_KEY (резервне ім’я OWNER_KEY), RESEND_API_KEY, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID.
// Необов’язково: EMAIL_FROM (відправник з ПІДТВЕРДЖЕНОГО домену у Resend), EMAIL_TO (адреса для відповідей).
//
// ВАЖЛИВО:
//  • Без підтвердженого домену Resend дозволяє слати лише на адресу власника акаунта (onboarding@resend.dev).
//    Для розсилки іншим людям підтвердіть домен у Resend і вкажіть EMAIL_FROM.
//  • Розсилайте лише тим, хто погодився отримувати листи. У кожному листі є позначка про відписку
//    та заголовок List-Unsubscribe; запити на відписку обробляйте вручну і не пишіть цим людям знову.
//
// Запит: { recipients:[{email,name}], subject, lang:'uk'|'ru'|'en', text, siteUrl, consent:true }
// Заголовок: X-Owner-Key (звіряється з OWNER_SECRET_KEY; захист від перебору як у /api/publish).

const MAX_RECIPIENTS = 50;
const MAX_FAILS = 5;
const LOCK_SECONDS = 15 * 60;
const FAIL_DELAY_MS = 1500;
const CHUNK = 2;              // Resend: ліміт запитів за секунду
const CHUNK_PAUSE_MS = 1000;
const TIME_BUDGET_MS = 26000;
const memFails = new Map();

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

async function digest(s) { return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s)))); }
async function safeEqual(a, b) {
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
async function getFails(ip) {
  let n = memFails.get(ip) || 0;
  try {
    const hit = await caches.default.match(new Request('https://lock.euromegas.invalid/' + encodeURIComponent(ip)));
    if (hit) n = Math.max(n, parseInt(await hit.text(), 10) || 0);
  } catch (e) { /* ignore */ }
  return n;
}
async function setFails(ip, n) {
  memFails.set(ip, n);
  try {
    await caches.default.put(new Request('https://lock.euromegas.invalid/' + encodeURIComponent(ip)),
      new Response(String(n), { headers: { 'Cache-Control': 'public, max-age=' + LOCK_SECONDS } }));
  } catch (e) { /* ignore */ }
}

const COPY = {
  uk: { subject: 'Запрошення переглянути інтерактивну демоверсію AI Production Lab', hello: (n) => (n ? 'Вітаю, ' + n + '!' : 'Вітаю!'), button: 'Відкрити сайт', unsub: 'Це персональне запрошення від студії AI Production Lab. Якщо ви не хочете отримувати такі листи, дайте відповідь на цей лист зі словом «Відписатися» — ми більше не будемо вам писати.', unsubLink: 'Відписатися', unsubSubject: 'Відписатися' },
  ru: { subject: 'Приглашение посмотреть интерактивную демоверсию AI Production Lab', hello: (n) => (n ? 'Здравствуйте, ' + n + '!' : 'Здравствуйте!'), button: 'Открыть сайт', unsub: 'Это персональное приглашение от студии AI Production Lab. Если вы не хотите получать такие письма, ответьте на это письмо словом «Отписаться» — мы больше не будем вам писать.', unsubLink: 'Отписаться', unsubSubject: 'Отписаться' },
  en: { subject: 'An invitation to see the AI Production Lab interactive demo', hello: (n) => (n ? 'Hello, ' + n + '!' : 'Hello!'), button: 'Open the site', unsub: 'This is a personal invitation from the AI Production Lab studio. If you do not want to receive such emails, reply with the word “Unsubscribe” and we will not write to you again.', unsubLink: 'Unsubscribe', unsubSubject: 'Unsubscribe' },
};

export function buildLink(siteUrl) {
  const u = new URL(siteUrl);
  u.searchParams.set('utm_source', 'email');
  u.searchParams.set('utm_medium', 'direct');
  return u.toString();
}

export function personalize(text, name, link) {
  let t = String(text || '').replace(/\{name\}/g, name || '').replace(/\{link\}/g, link);
  t = t.replace(/,\s*([!.?])/g, '$1').replace(/[ \t]{2,}/g, ' ');
  if (!String(text).includes('{link}')) t += '\n' + link;
  return t.trim();
}

export function renderEmail({ lang, name, text, link, replyTo }) {
  const c = COPY[lang] || COPY.uk;
  const body = esc(personalize(text, name, link)).split(/\n{2,}/).map((p) => '<p style="margin:0 0 14px;font-size:16px;line-height:1.55;color:#1F1A26;">' + p.replace(/\n/g, '<br>') + '</p>').join('');
  const unsubHref = 'mailto:' + replyTo + '?subject=' + encodeURIComponent(c.unsubSubject);
  const html = '<!DOCTYPE html><html lang="' + lang + '"><body style="margin:0;padding:24px;background:#EFEAF9;font-family:Arial,Helvetica,sans-serif;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">' +
    '<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#FFFFFF;border-radius:16px;padding:28px;">' +
    '<tr><td><div style="font-size:22px;font-weight:800;letter-spacing:1px;color:#10B981;margin-bottom:18px;">AI Production Lab</div>' +
    body +
    '<p style="margin:22px 0;"><a href="' + esc(link) + '" style="display:inline-block;background:#6E41E2;color:#FFFFFF;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:10px;">' + esc(c.button) + '</a></p>' +
    '<hr style="border:none;border-top:1px solid #E5E0F2;margin:22px 0 12px;">' +
    '<p style="margin:0;font-size:12.5px;line-height:1.5;color:#5A5468;">' + esc(c.unsub) + ' <a href="' + esc(unsubHref) + '" style="color:#5A5468;">' + esc(c.unsubLink) + '</a></p>' +
    '</td></tr></table></td></tr></table></body></html>';
  const plain = personalize(text, name, link) + '\n\n— ' + c.unsub + ' ' + unsubHref;
  return { html, plain, unsubHref };
}

async function sendOne(env, from, replyTo, subject, r, lang, text, link) {
  const { html, plain, unsubHref } = renderEmail({ lang, name: r.name, text, link, replyTo });
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        from, to: [r.email], subject, html, text: plain, reply_to: replyTo,
        headers: { 'List-Unsubscribe': '<' + unsubHref + '>' },
      }),
    });
    if (res.ok) return { email: r.email, ok: true };
    let msg = 'HTTP ' + res.status;
    try { const j = await res.json(); if (j && j.message) msg += ': ' + String(j.message).slice(0, 140); } catch (e) { /* ignore */ }
    return { email: r.email, ok: false, error: msg };
  } catch (e) {
    return { email: r.email, ok: false, error: 'network' };
  }
}

async function sendTelegram(env, html) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  const ids = String(env.TELEGRAM_CHAT_ID).split(',').map((s) => s.trim()).filter(Boolean);
  await Promise.all(ids.map((chat_id) => fetch('https://api.telegram.org/bot' + env.TELEGRAM_BOT_TOKEN + '/sendMessage', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ chat_id, text: html.slice(0, 4000), parse_mode: 'HTML', disable_web_page_preview: true }),
  }).catch(() => null)));
}

const EMAIL_RE = /^[^\s@<>()"]+@[^\s@<>()"]+\.[^\s@<>()"]{2,}$/;

export async function onRequestPost(context) {
  const { request, env } = context;
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) return json({ ok: false, error: 'forbidden' }, 403);

  const secret = String(env.OWNER_SECRET_KEY || env.OWNER_KEY || '');
  if (secret.length < 12) return json({ ok: false, error: 'forbidden' }, 403);

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const fails = await getFails(ip);
  if (fails >= MAX_FAILS) { await sleep(FAIL_DELAY_MS); return json({ ok: false, error: 'Забагато невдалих спроб. Спробуйте пізніше.' }, 429); }
  const key = request.headers.get('X-Owner-Key');
  if (!key) return json({ ok: false, error: 'missing_key', message: 'Не передан заголовок X-Owner-Key.' }, 401);
  if (!(await safeEqual(key, secret))) {
    await setFails(ip, fails + 1);
    await sleep(FAIL_DELAY_MS);
    return json({ ok: false, error: 'forbidden' }, 403);
  }
  if (fails) await setFails(ip, 0);

  if (!env.RESEND_API_KEY) return json({ ok: false, error: 'resend_not_configured' }, 503);

  let data;
  try {
    const raw = await request.text();
    if (raw.length > 60000) return json({ ok: false, error: 'too_large' }, 413);
    data = JSON.parse(raw);
  } catch { return json({ ok: false, error: 'bad_json' }, 400); }

  if (data.consent !== true) return json({ ok: false, error: 'consent_required' }, 400);

  const lang = ['uk', 'ru', 'en'].includes(data.lang) ? data.lang : 'uk';
  const subject = clip(data.subject, 150) || COPY[lang].subject;
  const text = clip(data.text, 2000);
  if (!text) return json({ ok: false, error: 'empty_text' }, 400);

  let siteUrl;
  try {
    const u = new URL(String(data.siteUrl || ''));
    if (u.origin !== new URL(request.url).origin) throw new Error('foreign');
    siteUrl = u.toString();
  } catch { return json({ ok: false, error: 'bad_site_url' }, 400); }
  const link = buildLink(siteUrl);

  const seen = new Set();
  const recipients = [];
  for (const r of Array.isArray(data.recipients) ? data.recipients : []) {
    const email = clip(r && r.email, 160).toLowerCase();
    if (!EMAIL_RE.test(email) || seen.has(email)) continue;
    seen.add(email);
    recipients.push({ email, name: clip(r.name, 60) });
  }
  if (!recipients.length) return json({ ok: false, error: 'no_recipients' }, 400);
  if (recipients.length > MAX_RECIPIENTS) return json({ ok: false, error: 'too_many_recipients', max: MAX_RECIPIENTS }, 400);

  const from = env.EMAIL_FROM || 'AI Production Lab <onboarding@resend.dev>';
  const replyTo = env.EMAIL_TO || 'euromegastaff@gmail.com';
  const started = Date.now();
  const results = [];
  for (let i = 0; i < recipients.length; i += CHUNK) {
    if (Date.now() - started > TIME_BUDGET_MS) {
      recipients.slice(i).forEach((r) => results.push({ email: r.email, ok: false, error: 'not_sent_timeout' }));
      break;
    }
    const part = recipients.slice(i, i + CHUNK);
    results.push(...(await Promise.all(part.map((r) => sendOne(env, from, replyTo, subject, r, lang, text, link)))));
    if (i + CHUNK < recipients.length) await sleep(CHUNK_PAUSE_MS);
  }

  const sent = results.filter((r) => r.ok).length;
  const failed = results.length - sent;
  const failList = results.filter((r) => !r.ok).slice(0, 8).map((r) => '• ' + esc(r.email) + ' — ' + esc(r.error || '')).join('\n');
  const report = '📨 <b>Розсилка</b> [' + lang.toUpperCase() + ']\nНадіслано: ' + sent + ' з ' + results.length + (failed ? '\nПомилок: ' + failed + '\n' + failList : '') + '\nТема: ' + esc(subject);
  const p = sendTelegram(env, report);
  if (typeof context.waitUntil === 'function') context.waitUntil(p); else await p;

  return json({ ok: true, sent, failed, results });
}

export function onRequest() {
  return json({ ok: false, error: 'method_not_allowed' }, 405);
}
