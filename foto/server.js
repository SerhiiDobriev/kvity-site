/*
 * KVITY — конструктор фото для Алины (kvity.tutormate.site/foto/, вход по паролю).
 * Пароль — FOTO_PASSWORD в окружении или в foto/.env (в git не идёт). После входа — cookie на год.
 * Node 24 без пакетов. Хранит её фото и раскладку в DATA_DIR:
 *   photos/<id>.jpg (большое, до 2000 px), photos/<id>-s.jpg (превью, 640 px)
 *   state.json — список фото, раскладка по местам сайта, отметка «Готово»
 *   done/<время>.json — копия раскладки при каждом «Готово» и каждой публикации
 *   pub/ — то, что видит живой сайт (nginx отдаёт как kvity.ro/live/):
 *     site.js — её галерея, подписи на 3 языках, обложки и фото разделов (сайт грузит перед main.js)
 *     img/<id>-<slug>(-s).jpg — жёсткие ссылки на её фото (удаление фото в конструкторе сайт не ломает)
 *     history/<время>.json — каждая публикация, для «Повернути попередню версію»
 * «Опублікувати» (три подтверждения) меняет живой сайт без Сергея. Черновик живёт в state.json отдельно.
 *
 * Запуск локально: node foto/server.js --dev  → http://localhost:5600/foto/
 * (в --dev отдаёт и сам сайт из ../site, чтобы работал предпросмотр)
 */
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

// foto/.env (KEY=значение) — для запуска на компьютере; на сервере те же переменные даёт docker compose
try {
  for (const line of fs.readFileSync(path.join(__dirname, ".env"), "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
  }
} catch { /* нет файла */ }

const DEV = process.argv.includes("--dev");
const PORT = Number(process.env.PORT || (DEV ? 5600 : 4100));
const HOST = process.env.HOST || "127.0.0.1";
const PASSWORD = process.env.FOTO_PASSWORD || "";
const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, "data"));
const PUB = path.join(__dirname, "public");
const SITE = path.resolve(__dirname, "..", "site");
const MAX_PHOTO = 15 * 1024 * 1024;
const MAX_PHOTOS = 400;

if (PASSWORD.length < 6) { console.error("FOTO_PASSWORD не задан или короче 6 знаков"); process.exit(1); }
fs.mkdirSync(path.join(DATA, "photos"), { recursive: true });
fs.mkdirSync(path.join(DATA, "done"), { recursive: true });
const PUBDIR = path.join(DATA, "pub"), PUB_IMG = path.join(PUBDIR, "img"), PUB_HIST = path.join(PUBDIR, "history");
fs.mkdirSync(PUB_IMG, { recursive: true });
fs.mkdirSync(PUB_HIST, { recursive: true });
const NOOP_JS = "/* KVITY: из конструктора пока ничего не опубликовано — сайт показывает фото из js/config.js */\n";
if (!fs.existsSync(path.join(PUBDIR, "site.js"))) fs.writeFileSync(path.join(PUBDIR, "site.js"), NOOP_JS);

// Секрет для cookie живёт в папке данных. Смена пароля = все старые входы перестают действовать.
const SECRET_FILE = path.join(DATA, "secret.txt");
let SECRET;
try { SECRET = fs.readFileSync(SECRET_FILE, "utf8").trim(); } catch { /* нет */ }
if (!SECRET) { SECRET = crypto.randomBytes(32).toString("hex"); fs.writeFileSync(SECRET_FILE, SECRET, { mode: 0o600 }); }
const TOKEN = crypto.createHmac("sha256", SECRET).update("kvity-foto:" + PASSWORD).digest("hex");

const STATE_FILE = path.join(DATA, "state.json");
// lv — номер версии раскладки (меняется только при правке раскладки, не при загрузке фото): защита от перезаписи старой вкладкой.
// siteFiles — { её фото: "k036-slug" } — то же фото уже лежит на сайте в img/ (webp), его и берём при публикации.
// siteSingle — какие её фото уже стоят на постоянных местах сайта (файлами в img/), их не подменяем.
// baseLayout — раскладка, равная сайту без публикаций (js/config.js); pubLayout — раскладка последней публикации.
const emptyState = () => ({ version: 0, lv: 0, photos: [], layout: { single: {}, gallery: [] }, done: null, savedAt: null,
  published: null, siteFiles: {}, siteSingle: {}, baseLayout: null, pubLayout: null });
let state;
try { state = Object.assign(emptyState(), JSON.parse(fs.readFileSync(STATE_FILE, "utf8"))); } catch { state = emptyState(); }

let writing = Promise.resolve();
function persist() {
  const data = JSON.stringify(state, null, 1);
  writing = writing.then(async () => {
    const tmp = STATE_FILE + ".tmp";
    await fsp.writeFile(tmp, data);
    await fsp.rename(tmp, STATE_FILE);
  }).catch((e) => console.error("save failed", e));
  return writing;
}

const ID_RE = /^[a-z0-9]{6,16}$/;
const SLOT_RE = /^[a-z0-9_-]{1,32}$/;
const SITE_RE = /^k\d{3}-[a-z0-9-]{1,80}$/;
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp",
  ".woff2": "font/woff2", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8" };

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function cookieKey(req) {
  const m = /(?:^|;\s*)fk=([^;]+)/.exec(req.headers.cookie || "");
  return m ? decodeURIComponent(m[1]) : "";
}
function authed(req) { return safeEqual(cookieKey(req), TOKEN); }
// Не больше 8 неверных паролей за 10 минут с одного адреса
const fails = new Map();
function clientIp(req) { return String(req.headers["x-real-ip"] || req.socket.remoteAddress || ""); }
function tooManyFails(ip) {
  const now = Date.now(), list = (fails.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  fails.set(ip, list);
  return list.length >= 8;
}
function send(res, code, body, type, extra) {
  res.writeHead(code, Object.assign({ "Content-Type": type || "application/json; charset=utf-8", "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow" }, extra || {}));
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on("data", (c) => { size += c.length; if (size > limit) { reject(new Error("too big")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
function isJpeg(b) { return b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff; }

function publicState() {
  return { version: state.version, lv: state.lv, photos: state.photos, layout: state.layout, done: state.done, savedAt: state.savedAt,
    published: state.published, history: historyList().slice(-2).map((f) => f.replace(/\.json$/, "")) };
}
function historyList() {
  try { return fs.readdirSync(PUB_HIST).filter((f) => /^\d{4}-.*\.json$/.test(f)).sort(); } catch { return []; }
}
// Раскладка: single = { слот: id }, gallery = [{ p: id, cat, cap: подпись }] в порядке сайта.
// Чистим от мусора и несуществующих фото.
const CATS = new Set(["bouquets", "mono", "xl", "baskets", "wedding", "balloons", "christmas"]);
function cleanLayout(l) {
  const have = new Set(state.photos.map((p) => p.id));
  const out = { single: {}, gallery: [] };
  if (l && l.single && typeof l.single === "object") for (const [k, v] of Object.entries(l.single)) if (SLOT_RE.test(k) && have.has(v)) out.single[k] = v;
  if (l && Array.isArray(l.gallery)) for (const g of l.gallery.slice(0, 300)) {
    if (!g || typeof g !== "object") continue;
    out.gallery.push({ p: have.has(g.p) ? g.p : "", cat: CATS.has(g.cat) ? g.cat : "bouquets", cap: txt(g.cap), ro: txt(g.ro), en: txt(g.en), ...(g.na ? { na: 1 } : {}),
      // s/sp — у этой карточки на сайте свой файл img/<s>.webp, пока на ней то же фото sp
      ...(SITE_RE.test(g.s) && ID_RE.test(g.sp) ? { s: g.s, sp: g.sp } : {}) });
  }
  return out;
}

function txt(v) { return String(v || "").replace(/\s+/g, " ").trim().slice(0, 300); }

/* ================= Публикация на живой сайт ================= */
// Постоянные фото сайта: место → [селектор на странице, размер]
const FIXED = { about: [".about__media img", ""], order: [".order__visual img", ""], cta: [".cta__bg img", ""],
  balloonsMain: [".balloons__img--main img", "-s"], balloonsSide: [".balloons__img--side img", "-s"] };
function slugify(s) {
  return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 60).replace(/-+$/, "");
}
async function pubFile(pid, slug, small) {
  const name = pid + (slug ? "-" + slug : "") + (small ? "-s" : "") + ".jpg", dst = path.join(PUB_IMG, name);
  if (!fs.existsSync(dst)) {
    const src = path.join(DATA, "photos", pid + (small ? "-s" : "") + ".jpg");
    try { await fsp.link(src, dst); } catch { await fsp.copyFile(src, dst); }
  }
  return "/live/img/" + name;
}
// Что увидит сайт: то же, что в черновике; фото, уже лежащие на сайте, — его же файлами
async function buildPublished(L) {
  const P = { at: new Date().toISOString(), gallery: [], caps: { ua: {}, ro: {}, en: {} }, covers: {}, fixed: {}, sel: {} };
  const used = new Set();
  for (let i = 0; i < L.gallery.length; i++) {
    const g = L.gallery[i];
    if (!g.p) continue;
    const site = g.s && g.sp === g.p ? g.s : state.siteFiles[g.p];
    let id = site ? site.split("-")[0] : g.p;
    if (used.has(id)) id = g.p;
    if (used.has(id)) id = g.p + "x" + i;
    used.add(id);
    const item = { id, cat: g.cat };
    if (g.na) item.na = 1;
    if (site) { item.img = "/img/" + site + ".webp"; item.thumb = "/img/" + site + "-s.webp"; }
    else {
      const slug = slugify(g.ro || g.en) || "kvity";
      item.img = await pubFile(g.p, slug, false); item.thumb = await pubFile(g.p, slug, true);
    }
    P.gallery.push(item);
    P.caps.ua[id] = g.cap || ""; P.caps.ro[id] = g.ro || ""; P.caps.en[id] = g.en || "";
  }
  const slotUrl = async (pid, small) => state.siteFiles[pid] ? "/img/" + state.siteFiles[pid] + (small ? "-s" : "") + ".webp" : pubFile(pid, "", small);
  for (const c of CATS) {
    const pid = L.single["cover-" + c];
    if (pid && pid !== state.siteSingle["cover-" + c]) P.covers[c] = await slotUrl(pid, true);
  }
  for (const [k, [sel, size]] of Object.entries(FIXED)) {
    const pid = L.single[k];
    if (pid && pid !== state.siteSingle[k]) { P.fixed[k] = await slotUrl(pid, size === "-s"); P.sel[k] = sel; }
  }
  return P;
}
function siteJs(P) {
  if (!P) return NOOP_JS;
  const data = { gallery: P.gallery, caps: P.caps, covers: P.covers, fixed: P.fixed, sel: P.sel };
  return "/* KVITY — фото и подписи, опубликованные Алиной в конструкторе (kvity.ro/foto/), " + P.at + " */\n" +
    "(function(P){var c=window.KVITY_CONFIG,I=window.KVITY_I18N;if(!c||!I||window.KV_NO_LIVE)return;\n" +
    "if(P.gallery.length){c.gallery=P.gallery;Object.keys(P.caps).forEach(function(l){if(I[l]){I[l].gallery=I[l].gallery||{};I[l].gallery.captions=P.caps[l];}});}\n" +
    "c.coverUrls=P.covers;\n" +
    "Object.keys(P.fixed).forEach(function(k){var el=document.querySelector(P.sel[k]);if(el){el.removeAttribute('srcset');el.src=P.fixed[k];}});\n" +
    "})(" + JSON.stringify(data) + ");\n";
}
async function writeSiteJs(P) {
  const f = path.join(PUBDIR, "site.js");
  await fsp.writeFile(f + ".tmp", siteJs(P));
  await fsp.rename(f + ".tmp", f);
}
// Старые публикации: храним 15, файлы фото — пока на них ссылается хоть одна из них
async function cleanupPub() {
  const list = historyList();
  for (const f of list.slice(0, -15)) await fsp.unlink(path.join(PUB_HIST, f)).catch(() => {});
  const keep = new Set();
  for (const f of historyList()) {
    try { for (const m of fs.readFileSync(path.join(PUB_HIST, f), "utf8").matchAll(/\/live\/img\/([^"]+)/g)) keep.add(m[1]); } catch { /* нет */ }
  }
  for (const f of await fsp.readdir(PUB_IMG)) if (!keep.has(f)) await fsp.unlink(path.join(PUB_IMG, f)).catch(() => {});
}
// Что изменится на сайте — для первого подтверждения
function summary(L, old) {
  const cards = L.gallery.filter((g) => g.p), oldCards = old ? old.gallery.filter((g) => g.p) : [];
  const pids = new Set(cards.map((g) => g.p)), oldPids = new Set(oldCards.map((g) => g.p));
  const sig = (g) => [g.p, g.cat, g.cap, g.ro, g.en, g.na ? 1 : 0].join("\u0001");
  const oldSig = new Set(oldCards.map(sig));
  const slots = [...CATS].map((c) => "cover-" + c).concat(Object.keys(FIXED))
    .filter((k) => (L.single[k] || "") !== ((old && old.single[k]) || ""));
  return {
    works: cards.length, oldWorks: oldCards.length,
    added: [...pids].filter((p) => !oldPids.has(p)).length,
    removed: [...oldPids].filter((p) => !pids.has(p)).length,
    changed: cards.filter((g) => oldPids.has(g.p) && !oldSig.has(sig(g))).length,
    // порядок — только среди фото, которые есть и там и там (замена фото — это не «порядок»)
    order: cards.map((g) => g.p).filter((p) => oldPids.has(p)).join() !== oldCards.map((g) => g.p).filter((p) => pids.has(p)).join(),
    slots,
    missing: { ua: cards.filter((g) => !g.cap).length, ro: cards.filter((g) => !g.ro).length, en: cards.filter((g) => !g.en).length }
  };
}

async function serveFile(res, file, cacheable) {
  try {
    const data = await fsp.readFile(file);
    res.writeHead(200, { "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
      "Cache-Control": cacheable ? "private, max-age=31536000, immutable" : "no-cache", "X-Robots-Tag": "noindex, nofollow" });
    res.end(data);
  } catch { send(res, 404, "Not found", "text/plain; charset=utf-8"); }
}

async function handle(req, res) {
  const url = new URL(req.url, "http://x");
  const p = decodeURIComponent(url.pathname);

  if (p === "/foto") return send(res, 301, "", "text/plain", { Location: "/foto/" + url.search });
  if (p === "/foto/" || p === "/foto/index.html") return serveFile(res, path.join(PUB, "index.html"));
  if (/^\/foto\/(app\.js|app\.css)$/.test(p)) return serveFile(res, path.join(PUB, p.slice(6)));

  // Фото. Имя как у сайта (<id>.webp / <id>-s.webp), чтобы предпросмотр шёл через настоящий main.js; внутри — JPEG.
  // c<N>- — номер карточки галереи в предпросмотре (чтобы у каждой была своя подпись)
  let m = /^\/foto\/img\/(?:c\d{1,3}-)?([a-z0-9]{6,16})(-s)?\.(webp|jpg)$/.exec(p);
  if (m) {
    if (!authed(req)) return send(res, 403, "Forbidden", "text/plain");
    return serveFile(res, path.join(DATA, "photos", m[1] + (m[2] || "") + ".jpg"), true);
  }

  if (p === "/foto/api/login" && req.method === "POST") {
    const ip = clientIp(req);
    if (tooManyFails(ip)) return send(res, 429, { error: "wait" });
    let pw = "";
    try { pw = String(JSON.parse((await readBody(req, 4096)).toString("utf8")).password || ""); } catch { /* пусто */ }
    if (!safeEqual(pw.trim(), PASSWORD)) { fails.get(ip).push(Date.now()); return send(res, 403, { error: "password" }); }
    fails.delete(ip);
    return send(res, 200, { ok: true }, null, { "Set-Cookie": "fk=" + TOKEN +
      "; Path=/foto; HttpOnly; SameSite=Lax; Max-Age=31536000" + (DEV ? "" : "; Secure") });
  }

  if (p.startsWith("/foto/api/")) {
    if (!authed(req)) return send(res, 403, { error: "login" });
    const route = p.slice(10);

    if (route === "state" && req.method === "GET") return send(res, 200, publicState());
    if (route === "state" && req.method === "PUT") {
      const body = JSON.parse((await readBody(req, 512 * 1024)).toString("utf8") || "{}");
      // Старая вкладка (на другом устройстве) не должна затереть более новые правки
      if (body.base !== state.lv) return send(res, 409, { error: "stale", lv: state.lv });
      state.layout = cleanLayout(body.layout);
      state.lv += 1; state.version += 1; state.savedAt = new Date().toISOString();
      await persist();
      return send(res, 200, { version: state.version, lv: state.lv, savedAt: state.savedAt });
    }
    m = /^photos\/([a-z0-9]{6,16})$/.exec(route);
    if (m && req.method === "POST") {
      const id = m[1], small = url.searchParams.get("size") === "s";
      if (!small && state.photos.length >= MAX_PHOTOS) return send(res, 400, { error: "limit" });
      const buf = await readBody(req, MAX_PHOTO);
      if (!isJpeg(buf)) return send(res, 400, { error: "format" });
      await fsp.writeFile(path.join(DATA, "photos", id + (small ? "-s" : "") + ".jpg"), buf);
      if (!small && !state.photos.some((x) => x.id === id)) {
        const name = String(url.searchParams.get("name") || "").slice(0, 120);
        const w = Math.min(10000, parseInt(url.searchParams.get("w"), 10) || 0), h = Math.min(10000, parseInt(url.searchParams.get("h"), 10) || 0);
        state.photos.push({ id, name, w, h, added: new Date().toISOString() });
        state.version += 1;
        await persist();
      }
      return send(res, 200, { ok: true, version: state.version });
    }
    if (m && req.method === "DELETE") {
      const id = m[1];
      state.photos = state.photos.filter((x) => x.id !== id);
      state.layout = cleanLayout(state.layout);
      state.version += 1; state.lv += 1;
      await persist();
      for (const f of [id + ".jpg", id + "-s.jpg"]) fsp.unlink(path.join(DATA, "photos", f)).catch(() => {});
      return send(res, 200, publicState());
    }
    if (route === "done" && req.method === "POST") {
      const body = JSON.parse((await readBody(req, 512 * 1024)).toString("utf8") || "{}");
      if (body.base !== state.lv) return send(res, 409, { error: "stale", lv: state.lv });
      state.layout = cleanLayout(body.layout || state.layout);
      state.version += 1; state.lv += 1;
      const at = new Date().toISOString();
      state.done = { at, version: state.version };
      await persist();
      await fsp.writeFile(path.join(DATA, "done", at.replace(/[:.]/g, "-") + ".json"), JSON.stringify(state, null, 1));
      console.log("DONE pressed at", at, "photos:", state.photos.length);
      return send(res, 200, publicState());
    }
    // Опублікувати: dry — только посчитать, что изменится (первое подтверждение)
    if (route === "publish" && req.method === "POST") {
      const body = JSON.parse((await readBody(req, 512 * 1024)).toString("utf8") || "{}");
      if (body.base !== state.lv) return send(res, 409, { error: "stale", lv: state.lv });
      const L = cleanLayout(body.layout || state.layout);
      if (body.dry) return send(res, 200, { summary: summary(L, state.pubLayout || state.baseLayout), published: state.published });
      if (body.confirm !== 3) return send(res, 400, { error: "confirm" });
      if (!L.gallery.some((g) => g.p)) return send(res, 400, { error: "empty" });
      state.layout = L; state.version += 1; state.lv += 1; state.savedAt = new Date().toISOString();
      const P = await buildPublished(L);
      const name = P.at.replace(/[:.]/g, "-");
      await fsp.writeFile(path.join(PUB_HIST, name + ".json"), JSON.stringify(Object.assign({ layout: L }, P)));
      await writeSiteJs(P);
      state.published = { at: P.at, lv: state.lv };
      state.pubLayout = L;
      await persist();
      await fsp.writeFile(path.join(DATA, "done", name + "-publish.json"), JSON.stringify(state, null, 1));
      cleanupPub().catch((e) => console.error("cleanup", e));
      console.log("PUBLISHED at", P.at, "works:", P.gallery.length);
      return send(res, 200, publicState());
    }
    // Повернути попередню версію сайту (черновик не трогаем)
    if (route === "unpublish" && req.method === "POST") {
      const list = historyList();
      if (!list.length) return send(res, 400, { error: "nothing" });
      const last = list[list.length - 1];
      await fsp.rename(path.join(PUB_HIST, last), path.join(PUB_HIST, "undone-" + last));
      const prevName = list[list.length - 2];
      const prev = prevName ? JSON.parse(await fsp.readFile(path.join(PUB_HIST, prevName), "utf8")) : null;
      await writeSiteJs(prev);
      state.published = prev ? { at: prev.at, lv: -1 } : null;
      state.pubLayout = prev ? prev.layout : null;
      state.version += 1;
      await persist();
      console.log("UNPUBLISHED", last, "→", prevName || "config.js");
      return send(res, 200, publicState());
    }
    return send(res, 404, { error: "not found" });
  }

  // Только локально: сам сайт для предпросмотра (на сервере его отдаёт nginx)
  if (DEV) {
    if (p.startsWith("/live/")) {
      const file = path.resolve(PUBDIR, p.slice(6));
      if (file.startsWith(PUBDIR + path.sep)) return serveFile(res, file);
    }
    const rel = p === "/" ? "index.html" : p.slice(1);
    const file = path.resolve(SITE, rel);
    if (file.startsWith(SITE)) return serveFile(res, file);
  }
  send(res, 404, "Not found", "text/plain");
}

http.createServer((req, res) => {
  handle(req, res).catch((e) => { console.error(e); if (!res.headersSent) send(res, e.message === "too big" ? 413 : 500, { error: "server" }); });
}).listen(PORT, HOST, () => console.log("KVITY foto on http://" + HOST + ":" + PORT + "/foto/"));
