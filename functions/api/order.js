// Cloudflare Pages Function: POST /api/order
// Приймає заявку з сайту та відправляє її в Telegram-бота і (за наявності ключа) на пошту.
// Секрети задаються в Cloudflare Pages → Settings → Variables and Secrets:
//   TELEGRAM_BOT_TOKEN  — токен бота від @BotFather
//   TELEGRAM_CHAT_ID    — ID чату (кілька через кому)
//   RESEND_API_KEY      — (необов’язково) ключ Resend для листа на пошту
//   EMAIL_TO            — (необов’язково) куди слати лист, за замовчуванням euromegastaff@gmail.com
//   EMAIL_FROM          — (необов’язково) відправник, за замовчуванням onboarding@resend.dev

const TIMEOUT_MS = 8000;
const MAX_BODY_BYTES = 20000;
const LIMITS = { name: 120, contact: 160, industry: 200, note: 2000, module: 140, modules: 30 };

const clip = (v, n) => String(v ?? '').trim().slice(0, n);
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });

async function sendTelegram(env, html) {
  const ids = String(env.TELEGRAM_CHAT_ID).split(',').map((s) => s.trim()).filter(Boolean);
  // Збій одного отримувача не повинен скасовувати доставку іншим
  const results = await Promise.all(
    ids.map(async (chat_id) => {
      try {
        const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(TIMEOUT_MS),
          body: JSON.stringify({
            chat_id,
            text: html.slice(0, 4000),
            parse_mode: 'HTML',
            disable_web_page_preview: true,
          }),
        });
        if (!r.ok) console.error('Telegram error', r.status);
        return r.ok;
      } catch (err) {
        console.error('Telegram request failed', String(err));
        return false;
      }
    })
  );
  return results.some(Boolean);
}

async function sendEmail(env, subject, text, replyTo) {
  const body = {
    from: env.EMAIL_FROM || 'AI Production Lab <onboarding@resend.dev>',
    to: [env.EMAIL_TO || 'euromegastaff@gmail.com'],
    subject,
    text,
  };
  if (replyTo) body.reply_to = replyTo;
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      body: JSON.stringify(body),
    });
    if (!r.ok) console.error('Resend error', r.status);
    return r.ok;
  } catch (err) {
    console.error('Resend request failed', String(err));
    return false;
  }
}

export async function onRequestPost({ request, env }) {
  // Приймаємо запити лише з того ж сайту
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) return json({ ok: false, error: 'forbidden' }, 403);

  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_BODY_BYTES) return json({ ok: false, error: 'too_large' }, 413);

  let data;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return json({ ok: false, error: 'too_large' }, 413);
    data = JSON.parse(raw);
  } catch {
    return json({ ok: false, error: 'bad_json' }, 400);
  }

  if (data.website) return json({ ok: true }); // приманка для ботів: людина це поле не заповнює

  const name = clip(data.name, LIMITS.name);
  const contact = clip(data.contact, LIMITS.contact);
  const industry = clip(data.industry || data.topic, LIMITS.industry);
  const note = clip(data.note || data.details, LIMITS.note);
  const lang = ['uk', 'ru', 'en'].includes(data.lang) ? data.lang : 'uk';
  const modules = (Array.isArray(data.modules) ? data.modules : [])
    .slice(0, LIMITS.modules)
    .map((m) => clip(m, LIMITS.module))
    .filter(Boolean);

  if (!name || !contact || data.consent !== true) return json({ ok: false, error: 'invalid' }, 400);

  const tgConfigured = env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID;
  const mailConfigured = !!env.RESEND_API_KEY;
  if (!tgConfigured && !mailConfigured) return json({ ok: false, error: 'not_configured' }, 503);

  const tgText =
    `🆕 <b>Нова заявка · AI Production Lab</b>\n\n` +
    `👤 <b>Клієнт:</b> ${esc(name)}\n` +
    `📞 <b>Контакт:</b> ${esc(contact)}\n` +
    `🏢 <b>Напрям:</b> ${esc(industry || '—')}\n` +
    `🌐 <b>Мова сайту:</b> ${lang.toUpperCase()}\n` +
    (modules.length ? `🧩 <b>Модулі (${modules.length}):</b>\n${modules.map((m) => '• ' + esc(m)).join('\n')}\n\n` : '\n') +
    `💬 <b>Коментар:</b> ${esc(note || '—')}`;

  const mailText =
    `Нова заявка з сайту AI Production Lab\n\nКлієнт: ${name}\nКонтакт: ${contact}\nНапрям: ${industry || '—'}\nМова сайту: ${lang.toUpperCase()}\n\n` +
    (modules.length ? `Модулі (${modules.length}):\n${modules.map((m) => '- ' + m).join('\n')}\n\n` : '') + `Коментар: ${note || '—'}\n`;

  const replyTo = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact) ? contact : undefined;

  const jobs = [];
  if (tgConfigured) jobs.push(sendTelegram(env, tgText));
  if (mailConfigured) jobs.push(sendEmail(env, `Нова заявка: ${name}`, mailText, replyTo));

  const results = await Promise.all(jobs);
  return results.some(Boolean) ? json({ ok: true }) : json({ ok: false, error: 'delivery_failed' }, 502);
}

export function onRequest() {
  return json({ ok: false, error: 'method_not_allowed' }, 405);
}
