#!/usr/bin/env node
// Completa noticias.json: datos que faltan y capturas. Con enlaces, primero los agrega.
//
//   npm run agregar -- https://medio.com/nota https://youtu.be/abc
//   npm run preparar            (solo completa y revisa lo que ya está en la lista)
//
// Nunca cambia un dato que ya esté escrito, y una página que no responde no detiene a las demás.
import {existsSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const file = resolve(root, 'noticias.json');
const warn = (...t) => console.warn('⚠', ...t);
const reason = err => String(err?.message ?? err).split('\n')[0];

const before = readFileSync(file, 'utf8');
let data;
try { data = JSON.parse(before); } catch (err) { console.error(`noticias.json tiene un error de escritura (suele ser una coma o una comilla): ${err.message}`); process.exit(2); }
if (!Array.isArray(data?.noticias)) { console.error('noticias.json debe tener una lista «noticias»'); process.exit(2); }

// Dirección limpia: sin rastreadores ni ancla, y los videos y publicaciones siempre con la misma forma
export function clean(link) {
  const u = new URL(String(link).trim());
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('el enlace debe empezar con https://');
  u.protocol = 'https:';
  const yt = youtube(u.href);
  if (yt) return `https://www.youtube.com/watch?v=${yt}`;
  const ig = instagram(u.href);
  if (ig) return `https://www.instagram.com/${ig}/`;
  for (const key of [...u.searchParams.keys()]) if (/^(utm_|fbclid$|gclid$|igsh|mc_)/i.test(key)) u.searchParams.delete(key);
  u.hash = '';
  return u.href;
}
function youtube(link) {
  const u = new URL(link), host = u.hostname.replace(/^(www|m|music)\./, '');
  const id = host === 'youtu.be' ? u.pathname.split('/')[1] : host === 'youtube.com' ? u.searchParams.get('v') ?? /^\/(?:shorts|live|embed)\/([^/]+)/.exec(u.pathname)?.[1] : null;
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}
function instagram(link) {
  const u = new URL(link);
  if (!/^(www\.)?instagram\.com$/.test(u.hostname)) return null;
  const m = /\/(p|reels?|tv)\/([\w-]+)/.exec(u.pathname);
  return m && `${m[1] === 'reels' ? 'reel' : m[1]}/${m[2]}`;
}

// Lo que salió antes de este repo vive en el propio sitio: no se agrega dos veces ni se repiten sus ids
const onSite = JSON.parse(readFileSync(resolve(root, 'ya-en-el-sitio.json'), 'utf8'));
const urls = item => [item.enlace, ...(item.versiones ?? []).map(v => v.enlace)];
for (const arg of process.argv.slice(2)) {
  let link;
  try { link = clean(arg); } catch (err) { warn(`${arg}: ${reason(err)}`); process.exitCode = 1; continue; }
  if (data.noticias.some(n => urls(n).includes(link))) { console.log(`Ya estaba: ${link}`); continue; }
  if (onSite.some(n => n.enlaces.includes(link))) { console.log(`Ya está en el sitio: ${link}`); continue; }
  data.noticias.unshift({enlace: link});
}

const slug = text => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40).replace(/_+$/, '') || 'nota';
const newId = name => { const ids = new Set([...onSite, ...data.noticias].map(n => n.id)); let id = slug(name), i = 2; while (ids.has(id)) id = `${slug(name)}_${i++}`; return id; };
const text = v => typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() || undefined : undefined;
const date = v => text(v) && !Number.isNaN(Date.parse(v)) && /^\d{4}-\d\d-\d\d/.test(v) ? v.trim() : undefined;
const fill = (item, found) => { for (const [key, value] of Object.entries(found)) if (item[key] === undefined && value !== undefined) item[key] = value; };

let browser;
const open = async link => {
  browser ??= chromium.launch({channel: 'chrome'});
  const page = await (await browser).newPage({viewport: {width: 1024, height: 576}, locale: 'es-GT'});
  const res = await page.goto(link, {waitUntil: 'load', timeout: 45000}).catch(async err => { await page.close(); throw err; });
  if (res && res.status() >= 400) { await page.close(); throw new Error(`la página respondió ${res.status()}`); }
  return page;
};
const download = async link => {
  const res = await fetch(link, {signal: AbortSignal.timeout(20000)});
  if (!res.ok || !res.headers.get('content-type')?.startsWith('image/')) throw new Error('sin imagen');
  return Buffer.from(await res.arrayBuffer());
};

// La miniatura que verá la gente: 448 × 252 en WebP, de 10 a 20 KB. `from` dice qué parte se conserva al recortar (0 arriba, 0.5 al centro)
const shrink = async (image, from) => {
  browser ??= chromium.launch({channel: 'chrome'});
  const page = await (await browser).newPage();
  try {
    const out = await page.evaluate(async ([data, from]) => {
      const photo = await createImageBitmap(await (await fetch(`data:application/octet-stream;base64,${data}`)).blob());
      const scale = Math.max(448 / photo.width, 252 / photo.height), w = 448 / scale, h = 252 / scale;
      const canvas = Object.assign(document.createElement('canvas'), {width: 448, height: 252}), ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(photo, (photo.width - w) / 2, (photo.height - h) * from, w, h, 0, 0, 448, 252);
      return canvas.toDataURL('image/webp', 0.78).split(',')[1];
    }, [image.toString('base64'), from]);
    return Buffer.from(out, 'base64');
  } finally { await page.close(); }
};

async function fromYoutube(item, id) {
  const info = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(item.enlace)}`, {signal: AbortSignal.timeout(15000)}).then(r => r.ok ? r.json() : {}).catch(() => ({}));
  const html = item.fecha && item.duracion ? '' : await fetch(item.enlace, {signal: AbortSignal.timeout(15000)}).then(r => r.text()).catch(() => '');
  const meta = name => new RegExp(`itemprop="${name}" content="([^"]+)"`).exec(html)?.[1];
  fill(item, {titulo: text(info.title), medio: /^Entrevista en (.+?)(?: completa)?:/i.exec(text(info.title) ?? '')?.[1] ?? text(info.author_name), fecha: date(meta('uploadDate')), duracion: meta('duration'), idioma: 'es'});
  return () => download(`https://i.ytimg.com/vi/${id}/maxresdefault.jpg`).catch(() => download(`https://i.ytimg.com/vi/${id}/hqdefault.jpg`));
}

async function fromInstagram(item) {
  const page = await open(`${item.enlace}embed/captioned/`);
  try {
    const found = await page.evaluate(() => ({
      user: document.querySelector('.UsernameText, .CaptionUsername')?.textContent,
      photo: document.querySelector('img.EmbeddedMediaImage')?.src,
    }));
    const user = text(found.user);
    fill(item, {medio: user, perfil: user && `https://www.instagram.com/${user}/`});
    return () => found.photo ? download(found.photo) : Promise.reject(new Error('Instagram no mostró la foto'));
  } finally { await page.close(); }
}

const location = link => new URL(link).hostname.replace(/^www\./, '');
async function fromPage(item) {
  const page = await open(item.enlace);
  try {
    const found = await page.evaluate(() => {
      const meta = (...names) => { for (const n of names) { const v = document.querySelector(`meta[property="${n}"],meta[name="${n}"],meta[itemprop="${n}"]`)?.content; if (v) return v; } };
      const nodes = [...document.querySelectorAll('script[type="application/ld+json"]')].flatMap(s => { try { const d = JSON.parse(s.textContent); return [d].flat().flatMap(x => x?.['@graph'] ?? x); } catch { return []; } });
      const article = nodes.find(n => /Article|BlogPosting/.test(String(n?.['@type']))) ?? {};
      return {
        titulo: article.headline ?? document.querySelector('article h1, main h1, h1')?.textContent ?? meta('og:title') ?? document.title,
        medio: meta('og:site_name') ?? article.publisher?.name ?? location.hostname.replace(/^www\./, ''),
        fecha: [article.datePublished, meta('article:published_time', 'datePublished', 'date'), document.querySelector('time[datetime]')?.getAttribute('datetime')],
        idioma: document.documentElement.lang,
        tipo: [article['@type']].flat().find(t => ['NewsArticle', 'BlogPosting', 'Article'].includes(t)),
      };
    });
    // Los titulares de los datos estructurados pueden venir con entidades (&#8220;)
    const plain = await page.evaluate(t => new DOMParser().parseFromString(t ?? '', 'text/html').body.textContent, found.titulo);
    // «Titular — Nombre del medio»: el nombre no es parte del titular
    const letters = t => t.normalize('NFD').toLowerCase().replace(/[^a-z0-9]/g, '');
    const [, head, tail] = /^(.+)\s[-–—|]\s([^-–—|]+)$/.exec(text(plain) ?? '') ?? [];
    const named = tail && letters(location(item.enlace)).includes(letters(tail)) ? tail : undefined;
    const outlet = text(found.medio);
    fill(item, {titulo: named || (tail && outlet && letters(tail) === letters(outlet)) ? head : text(plain), medio: named && outlet === location(item.enlace) ? named : outlet, fecha: found.fecha.map(date).find(Boolean), idioma: /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(found.idioma) ? found.idioma : undefined, tipo: found.tipo});
    // Avisos de cookies, ventanas y anuncios fuera de la foto. No se acepta nada: solo se esconden
    await page.addStyleTag({content: `[id*="cookie" i],[class*="cookie" i],[id*="consent" i],[class*="consent" i],[id*="gdpr" i],[class*="gdpr" i],[id*="onetrust" i],[class*="popup" i],[class*="newsletter-modal" i],[role="dialog"],ins.adsbygoogle{display:none!important}html,body{overflow:visible!important}::-webkit-scrollbar{display:none}`}).catch(() => {});
    await page.waitForTimeout(2500);
    const shot = await page.screenshot({type: 'jpeg', quality: 82, timeout: 30000});
    return async () => shot;
  } finally { await page.close(); }
}

const problems = [];
const complete = async item => {
  try { item.enlace = clean(item.enlace); } catch { problems.push(`${item.titulo ?? JSON.stringify(item)}: el enlace no es válido`); return; }
  const hasShot = item.captura && existsSync(resolve(root, item.captura));
  if (item.captura && !hasShot) problems.push(`${item.enlace}: no existe el archivo ${item.captura}`);
  const yt = youtube(item.enlace), ig = instagram(item.enlace);
  const from = yt ? 0.5 : ig ? 0.3 : 0;
  // Una imagen puesta a mano se deja con el mismo tamaño y formato que las demás, y no se publica el original
  if (hasShot && !item.captura.endsWith('.webp')) {
    const old = resolve(root, item.captura), name = item.captura.replace(/\.\w+$/, '.webp');
    try { writeFileSync(resolve(root, name), await shrink(readFileSync(old), from)); unlinkSync(old); item.captura = name; }
    catch (err) { problems.push(`${item.captura}: no se pudo leer la imagen (${reason(err)})`); }
  }
  const ready = item.id && item.medio && item.fecha && item.idioma && (item.titulo || ig);
  if (ready && item.captura) return;
  let shoot;
  try { shoot = await (yt ? fromYoutube(item, yt) : ig ? fromInstagram(item) : fromPage(item)); } catch (err) { warn(`${item.enlace}: no se pudo leer (${reason(err)})`); }
  item.id ??= newId(item.medio ?? new URL(item.enlace).hostname.replace(/^www\./, ''));
  if (!item.captura && shoot) {
    try {
      const name = `capturas/${item.id}.webp`;
      writeFileSync(resolve(root, name), await shrink(await shoot(), from));
      item.captura = name;
    } catch (err) { warn(`${item.enlace}: sin captura (${reason(err)})`); }
  }
  for (const key of ['titulo', 'medio', 'fecha', 'idioma', 'captura', ...(yt || ig ? ['alt'] : []), ...(yt ? ['resumen'] : [])]) if (!item[key] && !(key === 'titulo' && ig)) warn(`${item.id}: falta «${key}»`);
  console.log(`\n${item.id}\n  ${item.titulo ?? '(publicación)'}\n  ${[item.medio, item.fecha, item.idioma, item.captura].filter(Boolean).join(' | ')}`);
};
// Tres páginas a la vez: rápido sin saturar la computadora
const queue = [...data.noticias];
await Promise.all([1, 2, 3].map(async () => { while (queue.length) await complete(queue.shift()); }));
await (await browser?.catch(() => null))?.close();

// La fecha de la última actualización viaja al mapa del sitio: solo cambia si cambió algo
const same = JSON.stringify(data, null, 2) + '\n';
if (same !== before) {
  data = {actualizado: new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Guatemala'}).format(new Date()), noticias: data.noticias};
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}
if (problems.length) { console.error('\nPor corregir:\n- ' + problems.join('\n- ')); process.exitCode = 1; }
else console.log(`\n${data.noticias.length} noticias en la lista.`);
