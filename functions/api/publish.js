// Cloudflare Pages Function: /api/publish
// Публікує збірку (public-config.json + файли в assets/) у GitHub ОДНИМ комітом,
// щоб Cloudflare Pages перебудував сайт лише один раз.
//
// Секрети (Cloudflare Pages → Settings → Variables and Secrets):
//   OWNER_SECRET_KEY — мастер-пароль власника, 12–32 символи (літери + цифри + спецсимволи)
//   GITHUB_TOKEN     — fine-grained токен: тільки цей репозиторій, право Contents: Read and write
//   GITHUB_REPO      — наприклад Euromegas/euromegas
//   GITHUB_BRANCH    — необов’язково, за замовчуванням main
//
// Запити від браузера:
//   GET  /api/publish                      → { ok, configured }
//   POST (X-Action: asset,  X-Path: assets/<16hex>.<ext>, тіло = base64 файлу) → { ok, sha }
//   POST (X-Action: config, тіло = JSON { config, assets:[{path,sha}] })        → { ok, commit }
// Ключ власника передається заголовком X-Owner-Key.

const MAX_FAILS = 5;
const LOCK_SECONDS = 15 * 60;
const FAIL_DELAY_MS = 1500;
const MAX_ASSET_B64 = 34 * 1024 * 1024;     // ≈ 24 МБ файлу в base64
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const ASSET_RE = /^assets\/[a-f0-9]{16}\.(jpg|jpeg|png|webp|gif|mp4|webm|mov|mp3|m4a|ogg|wav)$/;
const memFails = new Map(); // резервний лічильник у межах одного isolate

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sha256(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return new Uint8Array(buf);
}
// Порівняння у сталий час (через SHA-256 однакової довжини)
async function safeEqual(a, b) {
  const [ha, hb] = await Promise.all([sha256(String(a)), sha256(String(b))]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha[i] ^ hb[i];
  return diff === 0 && String(a).length === String(b).length;
}

// Лічильник невдалих спроб: пам’ять isolate + Cache API (спільний для дата-центру)
async function getFails(ip) {
  let n = memFails.get(ip) || 0;
  try {
    const hit = await caches.default.match(new Request('https://lock.euromegas.invalid/' + encodeURIComponent(ip)));
    if (hit) n = Math.max(n, parseInt(await hit.text(), 10) || 0);
  } catch (e) { /* Cache API недоступний у локальному запуску */ }
  return n;
}
async function setFails(ip, n) {
  memFails.set(ip, n);
  try {
    await caches.default.put(
      new Request('https://lock.euromegas.invalid/' + encodeURIComponent(ip)),
      new Response(String(n), { headers: { 'Cache-Control': 'public, max-age=' + LOCK_SECONDS } })
    );
  } catch (e) { /* ignore */ }
}

function configured(env) {
  return !!(env.OWNER_SECRET_KEY && env.OWNER_SECRET_KEY.length >= 12 && env.GITHUB_TOKEN && env.GITHUB_REPO);
}

async function gh(env, path, init = {}) {
  const r = await fetch('https://api.github.com/repos/' + env.GITHUB_REPO + path, {
    ...init,
    headers: {
      Authorization: 'Bearer ' + env.GITHUB_TOKEN,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'euromegas-publish',
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error('GitHub ' + r.status + ' ' + t.slice(0, 160));
  }
  return r.json();
}

const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const okUrl = (v) => {
  const s = clip(v, 2000);
  if (/^https:\/\//i.test(s)) return s;
  if (/^\/(?!\/)[\w\-./%]*$/.test(s)) return s;
  return '';
};

const listingSource = (v) => {
  try {
    const u = new URL(clip(v, 500));
    const h = u.hostname.toLowerCase();
    return u.protocol === 'https:' && ['olx.ua', 'dom.ria.com'].some((d) => h === d || h.endsWith('.' + d)) ? u.toString() : '';
  } catch { return ''; }
};

// Серверна перевірка структури: жодних data:, javascript: та сторонніх схем
function sanitizeConfig(raw) {
  const out = { version: 1, publishedAt: new Date().toISOString() };
  if (!raw || typeof raw !== 'object') return out;
  out.heroPhotoUrl = okUrl(raw.heroPhotoUrl);
  out.carouselItems = (Array.isArray(raw.carouselItems) ? raw.carouselItems : []).slice(0, 100)
    .filter((x) => x && ['image', 'video', 'reel'].includes(x.kind))
    .map((x, i) => ({ id: clip(x.id, 60) || 'sl-' + i, kind: x.kind, title: clip(x.title, 160), desc: clip(x.desc, 600), src: okUrl(x.src) }));
  out.audioPlaylist = (Array.isArray(raw.audioPlaylist) ? raw.audioPlaylist : []).slice(0, 200)
    .filter(Boolean)
    .map((x, i) => {
      const t = { id: clip(x.id, 60) || 'trk-' + i, title: clip(x.title, 160) || 'Трек', src: okUrl(x.src), durationLabel: clip(x.durationLabel, 40) };
      if (x.synthPreset === 'ambient-violet') t.synthPreset = 'ambient-violet';
      return t;
    })
    .filter((t) => t.src || t.synthPreset);
  out.loopSingleTrack = raw.loopSingleTrack === true;
  { const v = Math.round(Number(raw.defaultPlayerVolume)); out.defaultPlayerVolume = isFinite(v) ? Math.max(0, Math.min(100, v)) : 15; }
  out.rePhotos = (Array.isArray(raw.rePhotos) ? raw.rePhotos : []).map(okUrl).filter(Boolean).slice(0, 40);
  const l = raw.reListing;
  if (l && typeof l === 'object') {
    const num = (v) => { const n = Number(v); return isFinite(n) && n > 0 && n < 1e10 ? n : 0; };
    out.reListing = {
      title: clip(l.title, 140), priceUsd: num(l.priceUsd), areaSotki: num(l.areaSotki),
      location: clip(l.location, 120), purpose: clip(l.purpose, 80), description: clip(l.description, 1500),
      rooms: clip(l.rooms, 20), floor: clip(l.floor, 20), sourceUrl: listingSource(l.sourceUrl),
      photos: (Array.isArray(l.photos) ? l.photos : []).map(okUrl).filter(Boolean).slice(0, 12),
    };
  }
  return out;
}

export async function onRequestGet({ env }) {
  return json({ ok: true, configured: configured(env) });
}

export async function onRequestPost({ request, env }) {
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) return json({ ok: false, error: 'forbidden' }, 403);

  // Без налаштованого OWNER_SECRET_KEY — одразу 403 і нічого не пишемо в GitHub
  if (!env.OWNER_SECRET_KEY || env.OWNER_SECRET_KEY.length < 12) return json({ ok: false, error: 'forbidden' }, 403);

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const fails = await getFails(ip);
  if (fails >= MAX_FAILS) {
    await sleep(FAIL_DELAY_MS);
    return json({ ok: false, error: 'Забагато невдалих спроб. Спробуйте пізніше.' }, 429);
  }

  const key = request.headers.get('X-Owner-Key') || '';
  if (!(await safeEqual(key, env.OWNER_SECRET_KEY))) {
    await setFails(ip, fails + 1);
    await sleep(FAIL_DELAY_MS);
    return json({ ok: false, error: 'forbidden' }, 403);
  }
  if (fails) await setFails(ip, 0);

  if (!configured(env)) return json({ ok: false, error: 'GitHub не налаштовано (GITHUB_TOKEN, GITHUB_REPO).' }, 503);
  const branch = env.GITHUB_BRANCH || 'main';
  const action = request.headers.get('X-Action');

  try {
    if (action === 'asset') {
      const path = request.headers.get('X-Path') || '';
      if (!ASSET_RE.test(path)) return json({ ok: false, error: 'bad_path' }, 400);
      const b64 = await request.text();
      if (!b64 || b64.length > MAX_ASSET_B64) return json({ ok: false, error: 'Файл завеликий (понад 24 МБ). Використайте зовнішнє посилання.' }, 413);
      const blob = await gh(env, '/git/blobs', { method: 'POST', body: JSON.stringify({ content: b64, encoding: 'base64' }) });
      return json({ ok: true, sha: blob.sha });
    }

    if (action === 'config') {
      const raw = await request.text();
      if (raw.length > MAX_CONFIG_BYTES) return json({ ok: false, error: 'too_large' }, 413);
      const body = JSON.parse(raw);
      const assets = (Array.isArray(body.assets) ? body.assets : []).slice(0, 200);
      for (const a of assets) {
        if (!a || !ASSET_RE.test(String(a.path)) || !/^[a-f0-9]{40}$/.test(String(a.sha))) return json({ ok: false, error: 'bad_asset' }, 400);
      }
      const config = sanitizeConfig(body.config);

      const ref = await gh(env, '/git/ref/heads/' + encodeURIComponent(branch));
      const parentSha = ref.object.sha;
      const parent = await gh(env, '/git/commits/' + parentSha);
      const tree = [
        ...assets.map((a) => ({ path: a.path, mode: '100644', type: 'blob', sha: a.sha })),
        { path: 'public-config.json', mode: '100644', type: 'blob', content: JSON.stringify(config, null, 2) },
      ];
      const newTree = await gh(env, '/git/trees', { method: 'POST', body: JSON.stringify({ base_tree: parent.tree.sha, tree }) });
      const commit = await gh(env, '/git/commits', {
        method: 'POST',
        body: JSON.stringify({ message: 'Публікація збірки сайту ' + new Date().toISOString(), tree: newTree.sha, parents: [parentSha] }),
      });
      await gh(env, '/git/refs/heads/' + encodeURIComponent(branch), { method: 'PATCH', body: JSON.stringify({ sha: commit.sha }) });
      return json({ ok: true, commit: commit.sha });
    }

    return json({ ok: false, error: 'bad_action' }, 400);
  } catch (err) {
    console.error('publish failed', String(err));
    return json({ ok: false, error: 'Не вдалося записати в GitHub: ' + String(err.message || err).slice(0, 200) }, 502);
  }
}

export function onRequest() {
  return json({ ok: false, error: 'method_not_allowed' }, 405);
}
