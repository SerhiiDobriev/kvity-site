// Собирает site/en/index.html и site/ua/index.html из site/index.html + site/js/i18n.js,
// а в самой site/index.html (RO) дописывает готовый текст, студии, подвал и пометку для Google (JSON-LD).
// Зачем: у каждого языка свой адрес, свой <title>, описание и уже готовый текст в HTML —
// так Google (и превью ссылок в мессенджерах) видят английскую и украинскую версии.
// ЗАПУСКАТЬ после каждой правки index.html или i18n.js, до git commit:
//   node tools/build-lang-pages.js
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SITE = path.join(__dirname, "..", "site");
const ORIGIN = "https://kvity.ro";
let src = fs.readFileSync(path.join(SITE, "index.html"), "utf8");
const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(SITE, "js", "i18n.js"), "utf8"), ctx);
vm.runInNewContext(fs.readFileSync(path.join(SITE, "js", "config.js"), "utf8"), ctx);
const I18N = ctx.window.KVITY_I18N;
const CFG = ctx.window.KVITY_CONFIG;

const PAGES = { en: { html: "en", dir: "en", locale: "en_US" }, ua: { html: "uk", dir: "ua", locale: "uk_UA" } };

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const attr = (s) => esc(s).replace(/"/g, "&quot;");
const get = (dict, key) => key.split(".").reduce((o, k) => (o == null ? o : o[k]), dict);
const isRel = (u) => u !== "" && !/^(\/|#|[a-z][a-z0-9+.-]*:)/i.test(u);

// ---------- готовый текст и контакты прямо в HTML (для Google) ----------
// main.js при загрузке всё равно перерисовывает эти места — тут копия той же разметки.
const icon = (id) => `<svg aria-hidden="true"><use href="#i-${id}"/></svg>`;
const tel = (p) => "tel:" + p.replace(/[^\d+]/g, "");
const mapsDir = (s) => "https://www.google.com/maps/dir/?api=1&amp;destination=" + s.lat + "," + s.lng + "&amp;destination_place_id=" + s.placeId;
const mapsPlace = (s) => "https://www.google.com/maps/place/?q=place_id:" + s.placeId;
// содержимое блока <div|ul id="X">…</div|ul> между пометками <!--ssr-->…<!--/ssr--> (можно запускать много раз)
function fillBox(h, id, html) {
  const re = new RegExp(`(<(div|ul)\\b[^>]*\\sid="${id}"[^>]*>)(?:<!--ssr-->[\\s\\S]*?<!--/ssr-->)?(</\\2>)`);
  if (!re.test(h)) throw new Error("не найдено: #" + id);
  return h.replace(re, (m, open, tag, close) => open + "<!--ssr-->" + html + "<!--/ssr-->" + close);
}
function jsonLd(lang) {
  const d = I18N[lang], url = ORIGIN + (lang === "ro" ? "/" : "/" + PAGES[lang].dir + "/");
  const org = { "@type": "Organization", "@id": ORIGIN + "/#org", name: "KVITY flower studio", legalName: CFG.legal.company,
    url: ORIGIN + "/", logo: ORIGIN + "/img/logo-light-360.png", telephone: CFG.phone.replace(/\s/g, ""),
    sameAs: [CFG.instagram, CFG.telegram] };
  const shops = CFG.studios.map((st) => {
    const [opens, closes] = st.hours.split(/[–-]/).map((x) => x.trim());
    const m = /^(.*?),\s*(\d{6})\s+(.+)$/.exec(st.address) || [];
    return { "@type": "Florist", "@id": ORIGIN + "/#" + st.id, name: "KVITY " + st.name, url, image: ORIGIN + "/img/og.jpg",
      telephone: st.phone.replace(/\s/g, ""), priceRange: "120–1000+ lei", currenciesAccepted: "RON",
      address: { "@type": "PostalAddress", streetAddress: m[1] || st.address, postalCode: m[2], addressLocality: m[3], addressRegion: "Constanța", addressCountry: "RO" },
      geo: { "@type": "GeoCoordinates", latitude: st.lat, longitude: st.lng },
      hasMap: mapsPlace(st),
      openingHoursSpecification: [{ "@type": "OpeningHoursSpecification",
        dayOfWeek: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"], opens, closes }],
      areaServed: ["Constanța", "Mamaia", "Năvodari"], parentOrganization: { "@id": org["@id"] } };
  });
  const site = { "@type": "WebSite", "@id": ORIGIN + "/#site", url: ORIGIN + "/", name: "KVITY", inLanguage: ["ro", "en", "uk"],
    description: d.meta.description, publisher: { "@id": org["@id"] } };
  return JSON.stringify({ "@context": "https://schema.org", "@graph": [org, ...shops, site] }, null, 1).replace(/</g, "\\u003c");
}

function prerender(h, lang) {
  const d = I18N[lang];
  const t = (k) => get(d, k);
  // готовый текст на нужном языке (main.js потом всё равно перерисует)
  h = h.replace(/(<(\w+)\b[^>]*\sdata-i18n="([^"]+)"[^>]*>)([^<]*)(<\/\2>)/g, (m, open, tag, key, txt, close) => {
    const v = get(d, key); return v == null ? m : open + esc(v) + close;
  });
  h = h.replace(/(<(\w+)\b[^>]*\sdata-i18n-html="([^"]+)"[^>]*>)([\s\S]*?)(<\/\2>)/g, (m, open, tag, key, txt, close) => {
    const v = get(d, key); return v == null ? m : open + v + close;
  });
  for (const [a, target] of [["ph", "placeholder"], ["aria", "aria-label"], ["alt", "alt"]]) {
    h = h.replace(new RegExp(`<[^>]*\\sdata-i18n-${a}="([^"]+)"[^>]*>`, "g"), (tagStr, key) => {
      const v = get(d, key); if (v == null) return tagStr;
      const re = new RegExp(`\\s${target}="[^"]*"`);
      return re.test(tagStr) ? tagStr.replace(re, ` ${target}="${attr(v)}"`) : tagStr.replace(/\s*(\/?)>$/, ` ${target}="${attr(v)}"$1>`);
    });
  }


  // студии
  h = fillBox(h, "studiosGrid", CFG.studios.map((s, i) =>
    `<article class="studio reveal" style="--delay:${i * 0.12}s" data-id="${s.id}"><div class="studio__body"><h3>${esc(s.name)}</h3>` +
    `<p class="studio__line">${icon("pin")}<span>${esc(s.address)}</span></p>` +
    `<p class="studio__line">${icon("clock")}<span>${esc(t("studios.daily"))}, ${s.hours}</span></p>` +
    `<div class="studio__actions"><a class="btn btn--dark" target="_blank" rel="noopener" href="${mapsDir(s)}">${icon("route")}<span>${esc(t("studios.route"))}</span></a>` +
    `<a class="btn btn--line" href="${tel(s.phone)}">${icon("phone")}<span>${esc(t("studios.call"))}</span></a></div></div>` +
    `<div class="map" data-i="${i}">${icon("pin")}</div></article>`).join(""));
  // подвал: контакты, соцсети, юр. данные
  const wa = "https://wa.me/" + CFG.whatsapp;
  h = fillBox(h, "footerContacts",
    `<li><a href="${tel(CFG.phone)}">${icon("phone")}${esc(CFG.phone)}</a></li>` +
    `<li><a href="${wa}" target="_blank" rel="noopener">${icon("chat")}WhatsApp</a></li>` +
    `<li><a href="${CFG.telegram}" target="_blank" rel="noopener">${icon("send")}Telegram</a></li>` +
    CFG.studios.map((s) => `<li><a href="${mapsPlace(s)}" target="_blank" rel="noopener">${icon("pin")}${esc(s.name)}</a></li>`).join(""));
  h = fillBox(h, "socials",
    `<a href="${CFG.instagram}" target="_blank" rel="noopener" aria-label="Instagram">${icon("insta")}</a>` +
    `<a href="${CFG.telegram}" target="_blank" rel="noopener" aria-label="Telegram">${icon("send")}</a>` +
    `<a href="${wa}" target="_blank" rel="noopener" aria-label="WhatsApp">${icon("chat")}</a>`);
  const L = CFG.legal;
  h = fillBox(h, "legal", `<li>${esc(L.company)}</li><li>C.U.I.: ${esc(L.cui)}</li>` +
    (L.regCom ? `<li>Nr. Reg. Com.: ${esc(L.regCom)}</li>` : "") +
    (L.seat ? `<li>${esc(t("footer.seat"))}: ${esc(L.seat)}</li>` : "") +
    `<li><a href="/confidentialitate.html?lang=${lang}">${esc(t("footer.privacy"))}</a></li>` +
    `<li><a href="/termeni.html?lang=${lang}">${esc(t("footer.terms"))}</a></li>` +
    `<li><a href="https://anpc.ro/" target="_blank" rel="noopener">ANPC</a> · <a href="https://anpc.ro/ce-este-sal/" target="_blank" rel="noopener">${esc(t("footer.sal"))}</a></li>` +
    `<li class="footer__note">${esc(t("footer.cookies"))}</li>`);
  // пометка для Google: цветочный магазин, 2 студии, адреса, часы
  const ld = `<script type="application/ld+json" id="kvld">${jsonLd(lang)}</script>`;
  const KVLD = /<script type="application\/ld\+json" id="kvld">[\s\S]*?<\/script>/;
  if (KVLD.test(h)) h = h.replace(KVLD, () => ld);
  else h = h.replace(/(\s*)<\/head>/, (m, sp) => `\n  ${ld}${sp}</head>`);
  return h;
}

// Румынская (главная) страница: тот же готовый текст прямо в site/index.html
const ro = prerender(src, "ro");
if (ro !== src) fs.writeFileSync(path.join(SITE, "index.html"), ro);
console.log(`index.html (ro): ${Math.round(ro.length / 1024)} КБ${ro !== src ? ", обновлён" : ", без изменений"}`);

function build(lang) {
  const P = PAGES[lang], d = I18N[lang], url = ORIGIN + "/" + P.dir + "/";
  let h = src;
  const must = (re, to) => { if (!re.test(h)) throw new Error("не найдено: " + re); h = h.replace(re, to); };

  must(/<html lang="ro">/, `<html lang="${P.html}">`);
  must(/<title>[^<]*<\/title>/, `<title>${esc(d.meta.title)}</title>`);
  must(/(<meta name="description" content=")[^"]*"/, `$1${attr(d.meta.description)}"`);
  must(/(<link rel="canonical" href=")[^"]*"/, `$1${url}"`);
  must(/(<meta property="og:title" content=")[^"]*"/, `$1${attr(d.meta.title)}"`);
  must(/(<meta property="og:description" content=")[^"]*"/, `$1${attr(d.meta.description)}"`);
  must(/(<meta property="og:url" content=")[^"]*"/, `$1${url}"`);
  must(/(<meta property="og:type"[^>]*>)/, `$1\n  <meta property="og:locale" content="${P.locale}">`);

  // относительные пути (img/…, css/…, js/…) → от корня сайта, иначе из /en/ они не найдутся
  h = h.replace(/\b(src|href|poster)="([^"]*)"/g, (m, a, u) => (isRel(u) ? `${a}="/${u}"` : m));
  h = h.replace(/\bsrcset="([^"]*)"/g, (m, list) =>
    `srcset="${list.split(",").map((p) => { p = p.trim(); return isRel(p) ? "/" + p : p; }).join(", ")}"`);
  // фото галереи main.js берёт из KV_BASE + "img/…"
  must(/(\s*)(<script src="\/js\/config\.js)/, `$1<script>window.KV_BASE = "/";</script>$1$2`);

  h = prerender(h, lang);

  h = h.replace(/<!doctype html>\s*/i, "<!doctype html>\n<!-- СОБРАНО tools/build-lang-pages.js из ../index.html — не править вручную -->\n");
  const out = path.join(SITE, P.dir, "index.html");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, h);
  const left = (h.match(/Florărie|Comandă|Buchete/g) || []).length;
  console.log(`${P.dir}/index.html: ${Math.round(h.length / 1024)} КБ, румынских слов-маркеров осталось: ${left}`);
}

build("en");
build("ua");
