// Cloudflare Pages Function: /api/publish
//
// Что умеет (всё одним коммитом в GitHub, с повтором при конфликте 409):
//   X-Action: asset     — загрузка файла в assets/ (тело = base64, заголовок X-Path)           → { ok, sha }
//   X-Action: config    — публикация public-config.json + загруженных assets/                  → { ok, commit, attempts }
//   X-Action: html      — релиз полного index.html: index_vN.html + versions.json (+ index.html) → { ok, version, file, commit }
//   X-Action: snapshot  — версия текущего index.html из репозитория (index_vN.html + versions.json)
//   X-Action: rollback  — вернуть index.html к версии N (тело { version })
//   GET /api/publish    — { ok, configured }
//
// Переменные окружения (Cloudflare Pages → Settings → Variables and Secrets):
//   OWNER_SECRET_KEY (резервное имя OWNER_KEY) — мастер-ключ, минимум 12 символов
//   GITHUB_TOKEN                                — fine-grained токен: только этот репозиторий, Contents: Read and write
//   GITHUB_REPO                                 — "владелец/репозиторий" (например Euromegas/euromegas)
//                                                 либо GITHUB_OWNER + GITHUB_REPO (только имя) / GITHUB_REPO_NAME
//   GITHUB_BRANCH                               — ветка деплоя, по умолчанию main
//   RELEASE_MARKERS                             — необязательно: обязательные подстроки в html через запятую
//
// Ответы: всегда JSON (Content-Type: application/json), коды:
//   200 успех · 400 неверный запрос · 401 нет ключа · 403 неверный ключ/не настроено · 404 версия не найдена
//   409 конфликт GitHub после повторов · 413 слишком большой · 422 html не прошёл проверку · 429 блокировка
//   502 ошибка GitHub · 503 GitHub не настроен

const MAX_FAILS = 5;
const LOCK_SECONDS = 15 * 60;
const FAIL_DELAY_MS = 1500;
const MAX_ASSET_B64 = 34 * 1024 * 1024;
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const MIN_HTML = 20000;
const MAX_HTML = 2500000;
const MAX_ATTEMPTS = 4;
const ASSET_RE = /^assets\/[a-f0-9]{16}\.(jpg|jpeg|png|webp|gif|mp4|webm|mov|mp3|m4a|ogg|wav)$/;
const memFails = new Map();

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);

// ---------- конфигурация окружения ----------
export function ownerSecret(env) {
  const k = env.OWNER_SECRET_KEY || env.OWNER_KEY || '';
  return String(k).length >= 12 ? String(k) : '';
}
export function repoSlug(env) {
  const r = String(env.GITHUB_REPO || '').trim();
  let s = '';
  if (r.includes('/')) s = r;
  else {
    const owner = String(env.GITHUB_OWNER || '').trim();
    const name = r || String(env.GITHUB_REPO_NAME || '').trim();
    if (owner && name) s = owner + '/' + name;
  }
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s) ? s : '';
}
export function branchName(env) {
  const b = String(env.GITHUB_BRANCH || 'main').trim();
  return /^[A-Za-z0-9_./-]{1,100}$/.test(b) && !b.includes('..') ? b : 'main';
}
const githubReady = (env) => !!(env.GITHUB_TOKEN && repoSlug(env));

// ---------- защита от перебора ----------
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
  } catch (e) { /* Cache API недоступен локально */ }
  return n;
}
async function setFails(ip, n) {
  memFails.set(ip, n);
  try {
    await caches.default.put(new Request('https://lock.euromegas.invalid/' + encodeURIComponent(ip)),
      new Response(String(n), { headers: { 'Cache-Control': 'public, max-age=' + LOCK_SECONDS } }));
  } catch (e) { /* ignore */ }
}

// ---------- GitHub API ----------
export class GhError extends Error {
  constructor(status, message, body) { super(message); this.status = status; this.body = body; }
}
async function gh(env, path, init = {}) {
  const r = await fetch('https://api.github.com/repos/' + repoSlug(env) + path, {
    ...init,
    headers: {
      Authorization: 'Bearer ' + env.GITHUB_TOKEN,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'ai-production-lab-publish',
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(20000),
  });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!r.ok) throw new GhError(r.status, (data && data.message) || 'HTTP ' + r.status, data);
  return data;
}
const enc = encodeURIComponent;

function utf8FromBase64(b64) {
  const bin = atob(String(b64).replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8').decode(bytes);
}

// Читает файл из корня репозитория на конкретном дереве (надёжно и для файлов > 1 МБ)
async function readRootFile(env, treeSha, path) {
  const tree = await gh(env, '/git/trees/' + treeSha);
  const e = (tree.tree || []).find((t) => t.path === path && t.type === 'blob');
  if (!e) return null;
  const blob = await gh(env, '/git/blobs/' + e.sha);
  return { sha: e.sha, text: utf8FromBase64(blob.content), exists: true, names: (tree.tree || []).map((t) => t.path) };
}
async function rootNames(env, treeSha) {
  const tree = await gh(env, '/git/trees/' + treeSha);
  return (tree.tree || []).map((t) => t.path);
}

// Коммит нескольких файлов с повтором при 409 / "не fast-forward": каждый раз перечитываем актуальный sha ветки
export async function commitWithRetry(env, build, message, maxAttempts = MAX_ATTEMPTS) {
  const branch = branchName(env);
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const ref = await gh(env, '/git/ref/heads/' + enc(branch));
      const parentSha = ref.object.sha;
      const parent = await gh(env, '/git/commits/' + parentSha);
      const built = await build({ treeSha: parent.tree.sha, parentSha, attempt });
      const tree = await gh(env, '/git/trees', { method: 'POST', body: JSON.stringify({ base_tree: parent.tree.sha, tree: built.entries }) });
      const commit = await gh(env, '/git/commits', { method: 'POST', body: JSON.stringify({ message, tree: tree.sha, parents: [parentSha] }) });
      await gh(env, '/git/refs/heads/' + enc(branch), { method: 'PATCH', body: JSON.stringify({ sha: commit.sha, force: false }) });
      return { commit: commit.sha, attempts: attempt, result: built.result || {} };
    } catch (e) {
      lastErr = e;
      const retryable = e instanceof GhError && (e.status === 409 || (e.status === 422 && /fast[- ]?forward|reference update failed|not a fast/i.test(e.message)));
      if (retryable && attempt < maxAttempts) { await sleep(250 * attempt); continue; }
      throw e;
    }
  }
  throw lastErr;
}

function ghFailure(e) {
  if (!(e instanceof GhError)) return json({ ok: false, error: 'internal', message: String(e && e.message || e).slice(0, 200) }, 502);
  if (e.status === 409 || (e.status === 422 && /fast[- ]?forward|reference update failed/i.test(e.message))) {
    return json({ ok: false, error: 'conflict', message: 'Репозиторий изменился во время публикации. Повторите через несколько секунд.' }, 409);
  }
  if (e.status === 401 || e.status === 403) return json({ ok: false, error: 'github_auth_failed', message: 'GitHub отклонил GITHUB_TOKEN (проверьте срок и права Contents: Read and write).' }, 502);
  if (e.status === 404) return json({ ok: false, error: 'github_not_found', message: 'Репозиторий или ветка не найдены (проверьте GITHUB_REPO и GITHUB_BRANCH).' }, 502);
  return json({ ok: false, error: 'github_error', message: String(e.message).slice(0, 200) }, 502);
}

// ---------- проверка HTML ----------
export function validateHtmlRelease(html, env = {}) {
  const problems = [];
  if (typeof html !== 'string') return { ok: false, problems: ['html_not_string'] };
  const t = html.trim();
  if (!t) problems.push('empty');
  if (t.length < MIN_HTML) problems.push('too_short');
  if (t.length > MAX_HTML) problems.push('too_large');
  if (html.includes('\u0000')) problems.push('nul_bytes');
  if (!/^<!doctype html/i.test(t)) problems.push('no_doctype');
  if (!/<\/html>\s*$/i.test(t)) problems.push('not_closed_html');
  const one = (re) => (t.match(re) || []).length;
  if (one(/<html[\s>]/gi) !== 1) problems.push('html_tag_count');
  if (one(/<head[\s>]/gi) !== 1 || !/<\/head>/i.test(t)) problems.push('head_broken');
  if (one(/<body[\s>]/gi) !== 1 || !/<\/body>/i.test(t)) problems.push('body_broken');
  if (one(/<script[\s>]/gi) !== one(/<\/script>/gi)) problems.push('script_unbalanced');
  if (one(/<style[\s>]/gi) !== one(/<\/style>/gi)) problems.push('style_unbalanced');
  if (t.length >= 200 && t.replace(/\s/g, '').length < t.length * 0.3) problems.push('mostly_whitespace');
  const markers = String(env.RELEASE_MARKERS || '<title,<script').split(',').map((s) => s.trim()).filter(Boolean);
  for (const m of markers) if (!t.includes(m)) problems.push('missing_marker:' + m);
  return { ok: problems.length === 0, problems };
}

// ---------- versions.json ----------
export function parseVersions(text) {
  if (text == null) return { schema: 1, current: 0, versions: [] };
  let j;
  try { j = JSON.parse(text); } catch { return null; }
  if (!j || typeof j !== 'object' || !Array.isArray(j.versions)) return null;
  const versions = j.versions.filter((v) => v && Number.isInteger(v.version) && v.version > 0 && /^index_v\d+\.html$/.test(String(v.file)));
  if (versions.length !== j.versions.length) return null;
  return { schema: 1, current: Number.isInteger(j.current) ? j.current : 0, versions };
}
async function sha256Hex(s) {
  return Array.from(await digest(s)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function planRelease(env, ctx, html, { note, source, makeCurrent }) {
  const vf = await readRootFile(env, ctx.treeSha, 'versions.json');
  const meta = parseVersions(vf ? vf.text : null);
  if (!meta) throw Object.assign(new Error('versions.json повреждён — релиз остановлен, чтобы не потерять историю'), { code: 'versions_corrupt' });
  const names = new Set(await rootNames(env, ctx.treeSha));
  let n = meta.versions.reduce((m, v) => Math.max(m, v.version), 0) + 1;
  while (names.has('index_v' + n + '.html')) n++;
  const file = 'index_v' + n + '.html';
  meta.versions.push({ version: n, file, bytes: new TextEncoder().encode(html).length, sha256: await sha256Hex(html), createdAt: new Date().toISOString(), note: clip(note, 200), source });
  if (makeCurrent) meta.current = n;
  const blob = await gh(env, '/git/blobs', { method: 'POST', body: JSON.stringify({ content: html, encoding: 'utf-8' }) });
  const entries = [
    { path: file, mode: '100644', type: 'blob', sha: blob.sha },
    { path: 'versions.json', mode: '100644', type: 'blob', content: JSON.stringify(meta, null, 2) + '\n' },
  ];
  if (makeCurrent) entries.push({ path: 'index.html', mode: '100644', type: 'blob', sha: blob.sha });
  return { entries, result: { version: n, file, current: meta.current } };
}

// ---------- config (public-config.json) ----------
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

export function sanitizeConfig(raw) {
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
  out.rePhotos = (Array.isArray(raw.rePhotos) ? raw.rePhotos : []).map(okUrl).filter(Boolean).slice(0, 40);
  out.loopSingleTrack = raw.loopSingleTrack === true;
  { const v = Math.round(Number(raw.defaultPlayerVolume)); out.defaultPlayerVolume = isFinite(v) ? Math.max(0, Math.min(100, v)) : 15; }
  const l = raw.reListing;
  if (l && typeof l === 'object') {
    const num = (v) => { const n = Number(v); return isFinite(n) && n > 0 && n < 1e10 ? n : 0; };
    out.reListing = {
      title: clip(l.title, 140), priceUsd: num(l.priceUsd), landUnitUsd: num(l.landUnitUsd), buildingUsd: num(l.buildingUsd), areaSotki: num(l.areaSotki),
      location: clip(l.location, 120), purpose: clip(l.purpose, 80), description: clip(l.description, 1500),
      rooms: clip(l.rooms, 20), floor: clip(l.floor, 20), sourceUrl: listingSource(l.sourceUrl),
      photos: (Array.isArray(l.photos) ? l.photos : []).map(okUrl).filter(Boolean).slice(0, 12),
    };
  }
  return out;
}

// ---------- обработчики ----------
export async function onRequestGet({ env }) {
  return json({ ok: true, configured: !!(ownerSecret(env) && githubReady(env)) });
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) return json({ ok: false, error: 'forbidden' }, 403);

  const secret = ownerSecret(env);
  if (!secret) return json({ ok: false, error: 'forbidden' }, 403); // ключ на сервере не задан: ничего не пишем

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const fails = await getFails(ip);
  if (fails >= MAX_FAILS) { await sleep(FAIL_DELAY_MS); return json({ ok: false, error: 'locked', message: 'Слишком много неверных попыток. Попробуйте позже.' }, 429); }

  const key = request.headers.get('X-Owner-Key');
  if (!key) return json({ ok: false, error: 'missing_key', message: 'Не передан заголовок X-Owner-Key.' }, 401);
  if (!(await safeEqual(key, secret))) {
    await setFails(ip, fails + 1);
    await sleep(FAIL_DELAY_MS);
    return json({ ok: false, error: 'forbidden' }, 403);
  }
  if (fails) await setFails(ip, 0);

  if (!githubReady(env)) return json({ ok: false, error: 'github_not_configured', message: 'Не заданы GITHUB_TOKEN и/или GITHUB_REPO (владелец/репозиторий).' }, 503);

  const ctype = request.headers.get('Content-Type') || '';
  let action = request.headers.get('X-Action') || '';

  try {
    // ---- загрузка файла (тело = base64) ----
    if (action === 'asset') {
      const path = request.headers.get('X-Path') || '';
      if (!ASSET_RE.test(path)) return json({ ok: false, error: 'bad_path' }, 400);
      const b64 = await request.text();
      if (!b64) return json({ ok: false, error: 'empty_body' }, 400);
      if (b64.length > MAX_ASSET_B64) return json({ ok: false, error: 'too_large', message: 'Файл больше 24 МБ. Используйте внешнюю ссылку.' }, 413);
      const blob = await gh(env, '/git/blobs', { method: 'POST', body: JSON.stringify({ content: b64, encoding: 'base64' }) });
      return json({ ok: true, sha: blob.sha });
    }

    // ---- остальные действия: JSON ----
    const raw = await request.text();
    if (raw.length > MAX_HTML * 1.4 + 100000) return json({ ok: false, error: 'too_large' }, 413);
    let body;
    try { body = raw ? JSON.parse(raw) : {}; } catch { return json({ ok: false, error: 'bad_json' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ ok: false, error: 'bad_json' }, 400);
    if (!action) action = clip(body.action, 20);
    if (!ctype.includes('json') && !request.headers.get('X-Action')) return json({ ok: false, error: 'bad_content_type' }, 400);

    if (action === 'config') {
      if (raw.length > MAX_CONFIG_BYTES) return json({ ok: false, error: 'too_large' }, 413);
      const assets = (Array.isArray(body.assets) ? body.assets : []).slice(0, 200);
      for (const a of assets) {
        if (!a || !ASSET_RE.test(String(a.path)) || !/^[a-f0-9]{40}$/.test(String(a.sha))) return json({ ok: false, error: 'bad_asset' }, 400);
      }
      const config = sanitizeConfig(body.config);
      const r = await commitWithRetry(env, async () => ({
        entries: [
          ...assets.map((a) => ({ path: a.path, mode: '100644', type: 'blob', sha: a.sha })),
          { path: 'public-config.json', mode: '100644', type: 'blob', content: JSON.stringify(config, null, 2) },
        ],
      }), 'Публикация сборки сайта ' + new Date().toISOString());
      return json({ ok: true, commit: r.commit, attempts: r.attempts });
    }

    if (action === 'html') {
      const html = body.html;
      const check = validateHtmlRelease(html, env);
      if (!check.ok) return json({ ok: false, error: 'invalid_html', message: 'HTML не прошёл проверку: файл не записан.', problems: check.problems }, 422);
      const makeCurrent = body.makeCurrent !== false;
      const r = await commitWithRetry(env, (ctx) => planRelease(env, ctx, html, { note: body.note, source: 'html', makeCurrent }),
        'Релиз index.html ' + new Date().toISOString());
      return json({ ok: true, version: r.result.version, file: r.result.file, current: r.result.current, commit: r.commit, attempts: r.attempts });
    }

    if (action === 'snapshot') {
      const r = await commitWithRetry(env, async (ctx) => {
        const cur = await readRootFile(env, ctx.treeSha, 'index.html');
        if (!cur) throw Object.assign(new Error('index.html не найден в репозитории'), { code: 'no_index' });
        const check = validateHtmlRelease(cur.text, env);
        if (!check.ok) throw Object.assign(new Error('Текущий index.html не прошёл проверку: ' + check.problems.join(', ')), { code: 'invalid_html', problems: check.problems });
        return planRelease(env, ctx, cur.text, { note: body.note, source: 'snapshot', makeCurrent: false });
      }, 'Снимок index.html ' + new Date().toISOString());
      return json({ ok: true, version: r.result.version, file: r.result.file, commit: r.commit, attempts: r.attempts });
    }

    if (action === 'rollback') {
      const version = Number(body.version);
      if (!Number.isInteger(version) || version < 1) return json({ ok: false, error: 'bad_version' }, 400);
      const r = await commitWithRetry(env, async (ctx) => {
        const vf = await readRootFile(env, ctx.treeSha, 'versions.json');
        const meta = parseVersions(vf ? vf.text : null);
        if (!meta) throw Object.assign(new Error('versions.json отсутствует или повреждён'), { code: 'versions_corrupt' });
        const v = meta.versions.find((x) => x.version === version);
        if (!v) throw Object.assign(new Error('Версия не найдена'), { code: 'version_not_found' });
        const f = await readRootFile(env, ctx.treeSha, v.file);
        if (!f) throw Object.assign(new Error('Файл версии не найден: ' + v.file), { code: 'version_not_found' });
        const check = validateHtmlRelease(f.text, env);
        if (!check.ok) throw Object.assign(new Error('Файл версии повреждён: ' + check.problems.join(', ')), { code: 'invalid_html', problems: check.problems });
        meta.current = version;
        return {
          entries: [
            { path: 'index.html', mode: '100644', type: 'blob', sha: f.sha },
            { path: 'versions.json', mode: '100644', type: 'blob', content: JSON.stringify(meta, null, 2) + '\n' },
          ],
          result: { version, file: v.file },
        };
      }, 'Откат index.html к версии ' + version);
      return json({ ok: true, version: r.result.version, file: r.result.file, commit: r.commit, attempts: r.attempts });
    }

    return json({ ok: false, error: 'bad_action' }, 400);
  } catch (err) {
    if (err && err.code === 'versions_corrupt') return json({ ok: false, error: 'versions_corrupt', message: err.message }, 409);
    if (err && err.code === 'version_not_found') return json({ ok: false, error: 'version_not_found', message: err.message }, 404);
    if (err && (err.code === 'invalid_html' || err.code === 'no_index')) return json({ ok: false, error: err.code, message: err.message, problems: err.problems || [] }, err.code === 'no_index' ? 404 : 422);
    console.error('publish failed', String(err && err.message || err));
    return ghFailure(err);
  }
}

export function onRequest() {
  return json({ ok: false, error: 'method_not_allowed' }, 405);
}
