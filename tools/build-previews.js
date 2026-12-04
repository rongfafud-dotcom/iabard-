#!/usr/bin/env node
/**
 * Generates one small HTML page per creative entry under /p/.
 *
 * Why this exists: a URL fragment (#anchor) is never sent to the server, and
 * link-preview crawlers do not run JavaScript. So a shared "#poem" link can
 * only ever show the homepage's meta tags. These per-entry pages carry the
 * entry's own og:title / og:description / og:image and bounce real visitors
 * to the site anchor. No meta-refresh: some crawlers follow it and would
 * then read the homepage's tags instead of these.
 *
 * Slug + panel-code logic must stay identical to slugify()/_panelCode() in
 * index.html; verify-previews.js checks that against a real browser.
 */
const fs = require('fs');
const https = require('https');
const {execFileSync} = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'p');
const SITE = 'https://iabard.com';

const TR = {'а':'a','б':'b','в':'v','г':'g','д':'d','е':'e','ё':'e','ж':'zh','з':'z','и':'i','й':'y','к':'k','л':'l','м':'m','н':'n','о':'o','п':'p','р':'r','с':'s','т':'t','у':'u','ф':'f','х':'h','ц':'c','ч':'ch','ш':'sh','щ':'sch','ъ':'','ы':'y','ь':'','э':'e','ю':'yu','я':'ya'};

function slugify(s, max) {
  max = max || 28;
  let out = String(s || '').toLowerCase().split('')
    .map(c => (TR[c] !== undefined ? TR[c] : c)).join('')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (out.length > max) {
    out = out.slice(0, max);
    const i = out.lastIndexOf('-');
    if (i >= 10) out = out.slice(0, i);
    out = out.replace(/-+$/, '');
    out = out.replace(/-[a-z0-9]{1,2}$/, '');
  }
  return out || 'item';
}

const PANEL_CODE = {poems: 'poems', tales: 'tales', 'poetry-en': 'en', novosti: 'zodiac', author: 'author', shop: 'shop'};

function ytId(url) {
  const m = String(url || '').match(/(?:youtu\.be\/|youtube\.com\/(?:shorts\/|watch\?v=|embed\/))([A-Za-z0-9_-]{11})/);
  return m ? m[1] : null;
}


/**
 * Read a JPEG's real pixel size from its SOF marker, so og:image:width/height
 * never has to be guessed per variant.
 */
function jpegSize(buf) {
  if (buf.length < 4 || buf[0] !== 0xFF || buf[1] !== 0xD8) return null;
  let i = 2;
  while (i < buf.length - 9) {
    if (buf[i] !== 0xFF) { i++; continue; }
    const m = buf[i + 1];
    if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { i += 2; continue; }
    const len = buf.readUInt16BE(i + 2);
    if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
      return {h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7)};
    }
    i += 2 + len;
  }
  return null;
}

/** Fetch just enough of an image to read its header. */
function probeImage(url) {
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    try {
      const req = https.get(url, {timeout: 8000}, res => {
        if (res.statusCode !== 200) { res.resume(); return finish(null); }
        const chunks = []; let got = 0;
        res.on('data', d => {
          chunks.push(d); got += d.length;
          if (got >= 65536) { res.destroy(); }
        });
        const done_ = () => finish(jpegSize(Buffer.concat(chunks)));
        res.on('end', done_);
        res.on('close', done_);
        res.on('error', () => finish(null));
      });
      req.on('error', () => finish(null));
      req.on('timeout', () => { req.destroy(); finish(null); });
    } catch (e) { finish(null); }
  });
}

/**
 * Choose a thumbnail. For a vertical Short, maxresdefault is a 16:9 frame with
 * the clip letterboxed between blurred copies of itself; oardefault keeps the
 * original aspect, so try that first. hqdefault always exists and ends the
 * chain, and any network trouble lands there too.
 */
async function bestThumb(id, isShort) {
  const names = isShort
    ? ['oardefault', 'maxresdefault', 'sddefault']
    : ['maxresdefault', 'sddefault'];
  for (const n of names) {
    const url = 'https://i.ytimg.com/vi/' + id + '/' + n + '.jpg';
    const size = await probeImage(url);
    if (size && size.w > 0 && size.h > 0) return {image: url, imgW: size.w, imgH: size.h};
  }
  return {image: 'https://i.ytimg.com/vi/' + id + '/hqdefault.jpg', imgW: 480, imgH: 360};
}


/**
 * When was this entry added? Uses git history: -G with an anchored pattern
 * finds the commit that touched the title LINE. (A bare -S substring also
 * fires when another entry's body merely contains this title as a word —
 * e.g. the old poem "Время" was re-stamped as new when a new poem's text
 * contained the line "Время трактором учиться управлять".)
 * Returns 0 when history is unavailable (a shallow clone, or no git at
 * all), so callers can degrade quietly.
 */
function addedAt(file, titleLine) {
  if (!titleLine) return 0;
  try {
    const re = '^' + String(titleLine).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$';
    const out = execFileSync('git',
      ['log', '-1', '--format=%ct', '-G', re, '--', file],
      {cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim();
    return out ? parseInt(out, 10) || 0 : 0;
  } catch (e) { return 0; }
}

// Pinned entry dates: "file|title" -> unix timestamp. Computed once from
// full git history (tools/feed-dates.json); cosmetic edits such as title
// rewording must not resurface old entries in the "newest first" feed.
// Entries missing here (added later) fall back to addedAt() below.
let FEED_DATES = {};
try {
  FEED_DATES = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'tools', 'feed-dates.json'), 'utf8'));
} catch (e) { /* no dates file — fall back to git history */ }

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Split a content file into raw entries, newest first (the site reverses). */
function readEntries(file) {
  const full = path.join(ROOT, file);
  if (!fs.existsSync(full)) return [];
  return fs.readFileSync(full, 'utf8')
    .split(/^===$/m).map(e => e.trim()).filter(Boolean).reverse();
}

/**
 * Pull title / description / media out of one raw entry.
 * `style` mirrors the two title conventions the site renderers use.
 */
function parseEntry(raw, style) {
  const audio = [];
  let m;
  const aRe = /^[ \t]*#\s*audio:\s*(.+)$/gm;
  while ((m = aRe.exec(raw)) !== null) audio.push(m[1].trim());

  const images = [];
  const iRe = /^[ \t]*#\s*image:\s*(.+)$/gm;
  while ((m = iRe.exec(raw)) !== null) images.push(m[1].trim());

  let yt = null;
  const ytTag = raw.match(/^[ \t]*#\s*youtube:\s*(.+)$/mi);
  if (ytTag) yt = ytTag[1].trim();

  // local mp4 clip: "# video:" tag or a bare "<path>.mp4" line (same as the renderer)
  let localVid = null;
  const vidTag = raw.match(/^[ \t]*#\s*video:\s*(.+)$/mi);
  if (vidTag) localVid = vidTag[1].trim();

  // Download link: "# download: <url>" — shown as a «Скачать» button on the
  // entry's share page (p/<anchor>.html) and on the main-site card.
  let download = null;
  const dlTag = raw.match(/^[ \t]*#\s*download:\s*(.+)$/mi);
  if (dlTag) download = dlTag[1].trim();

  let body = raw.replace(/^[ \t]*#[^\n]*$/gm, '').trim();
  if (!yt) {
    const bare = body.match(/^(https?:\/\/(?:www\.)?(?:youtube\.com|youtu\.be)\S*)$/m);
    if (bare) { yt = bare[1].trim(); }
  }
  body = body.replace(/^https?:\/\/\S*$/gm, '').trim();
  if (!localVid) {
    const bareMp4 = body.match(/^(\S+\.mp4(\?\S*)?)$/m);
    if (bareMp4) localVid = bareMp4[1].trim();
  }

  const stanzas = body.split(/\n\n+/).map(s => s.trim()).filter(Boolean);
  if (!stanzas.length) return null;

  let title, rest;
  if (style === 'hlines') {
    // poetry-en / zodiac: title is the first non-URL line of the first stanza
    const hl = stanzas[0].split('\n').map(l => l.trim()).filter(Boolean);
    title = hl.find(l => !/^https?:\/\//.test(l)) || '';
    rest = stanzas.slice(1);
  } else {
    // poems / tales / custom: first line of the first stanza
    title = (stanzas[0].split('\n')[0] || '').trim();
    rest = stanzas.slice(1);
  }
  const titleHashM = title.match(/((?:\s+#\S+)+)$/);
  const titleHashTag = titleHashM ? titleHashM[1].trim() : null;
  title = title.replace(/((?:\s+#\S+)+)$/, '').trim();
  if (!title) return null;

  // Текст для кнопки «Копировать» — то же, что копирует Copy на сайте
  // (copyCardLink в index.html): название (+ подзаголовок в скобках или
  // хэштег, как первый .poem-subtitle) и полный текст стихотворения.
  // Подзаголовок — только когда вторая строка заголовка начинается с '('.
  const firstLines = stanzas[0].split('\n').map(l => l.trim()).filter(Boolean);
  let subT = null;
  if (style === 'hlines') {
    const ti = firstLines.findIndex(l => !/^https?:\/\//.test(l));
    const after = ti === -1 ? [] : firstLines.slice(ti + 1);
    if (after.length && after[0].charAt(0) === '(') subT = after.join(' ');
  } else if (firstLines.length >= 2 && firstLines[1].charAt(0) === '(') {
    subT = firstLines.slice(1).reduce((a, b) => a.endsWith('-') ? a + b : a + ' ' + b);
  }
  const titlePart = title + (subT ? ' ' + subT : (titleHashTag ? ' ' + titleHashTag : ''));
  const bodyPart = rest.join('\n\n');
  const copyText = bodyPart ? titlePart + '\n\n' + bodyPart : titlePart;

  // Skip part markers ("1.", "Часть 2", "Присказка") when picking the blurb
  const isMarker = t => {
    const flat = t.replace(/\s+/g, ' ').trim();
    return flat.length < 22 && !/[,;:!?]/.test(flat);
  };
  const descSrc = rest.find(t => !isMarker(t)) || rest[0] || stanzas[0];
  const srcLines = descSrc.split('\n').map(l => l.trim()).filter(Boolean);
  let desc = srcLines.join(' ');
  if (desc.length > 180) desc = desc.slice(0, 177).replace(/\s+\S*$/, '') + '…';
  // the card shows real lines, so keep them unjoined
  const cardLines = srcLines.slice(0, 6);

  return {title, desc, lines: cardLines, yt: ytId(yt), isShort: /youtube\.com\/shorts\//.test(yt || ''),
          image: images[0] || null, hasAudio: audio.length > 0, audio, localVid, download, copyText,
          text: body};
}

function page(a) {
  const target = SITE + '/#' + a.anchor;   // absolute: for og:url / canonical
  // Видео-записи (её решение 04.10.2026; уточнено после бота-стены YouTube):
  // страница-ссылка — это обложка с большой кнопкой play, которая ВЕДЁТ на
  // YouTube обычной ссылкой. Только тап живого человека по ссылке открывает
  // приложение YouTube (universal links); JS-редирект вместо этого упирается
  // в мобильную веб-версию с проверкой «Sign in to confirm you\'re not a bot».
  const ytUrl = a.yt ? (a.isShort ? 'https://www.youtube.com/shorts/' + a.yt
                                  : 'https://www.youtube.com/watch?v=' + a.yt) : null;
  const go = '/#' + a.anchor;
  // Кнопки под заголовком — ТОЧНО как на карточке сайта (её решение
  // 04.12.2026; пять кнопок двумя рядами, как у карточки): ряд видео
  // .yt-btn-row (.yt-btn-row--duo, когда обе кнопки) — «Смотреть на
  // YouTube» (только когда есть видео) и «Скачать» (видео, только когда
  // есть # download:); ряд действий .poem-actions--trio — «Скачать MP3»
  // (только когда есть # audio:), «Поделиться» (всегда) и «Копировать»
  // (всегда; текст с названием, как Copy на сайте, иначе ссылка).
  const DL_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg>';
  const SHARE_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 16.08c-.76 0-1.44.3-1.96.77L8.91 12.7c.05-.23.09-.46.09-.7s-.04-.47-.09-.7l7.05-4.11c.54.5 1.25.81 2.04.81 1.66 0 3-1.34 3-3s-1.34-3-3-3-3 1.34-3 3c0 .24.04.47.09.7L8.04 9.81C7.5 9.31 6.79 9 6 9c-1.66 0-3 1.34-3 3s1.34 3 3 3c.79 0 1.5-.31 2.04-.81l7.12 4.16c-.05.21-.08.43-.08.65 0 1.61 1.31 2.92 2.92 2.92s2.92-1.31 2.92-2.92-1.31-2.92-2.92-2.92z"/></svg>';
  const WATCH_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"/></svg>';
  const COPY_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg>';
  const ytRow = (ytUrl || a.download)
    ? `<div class="yt-btn-row poem-yt-row${ytUrl && a.download ? ' yt-btn-row--duo' : ''}">` +
      (ytUrl ? `<a class="yt-watch-btn" href="${esc(ytUrl)}" target="_blank" rel="noopener noreferrer">${WATCH_SVG}Смотреть на YouTube</a>` : '') +
      (a.download ? `<a class="yt-dl-btn" href="${esc(a.download)}">${DL_SVG}Скачать</a>` : '') + `</div>` : '';
  const actRow = `<div class="poem-actions poem-actions--trio">` +
    (a.audio || []).map(f => `<a class="poem-dl-btn" href="${SITE}/audio/${encodeURIComponent(f)}" download="${esc(f)}">${DL_SVG}Скачать MP3</a>`).join('') +
    `<button class="yt-share-btn" type="button" onclick="sharePage(this)">${SHARE_SVG}Поделиться</button>` +
    `<button class="yt-share-btn" type="button" onclick="copyPage(this)">${COPY_SVG}Копировать</button></div>`;
  const btns = `<div class="pbtns">${ytRow}${actRow}</div>`;
  const body = ytUrl ? `
<div class="vland">
<a class="vcover" href="${esc(ytUrl)}" aria-label="Смотреть видео">
<img src="${esc(a.image)}" alt="${esc(a.title)} — Ипатия Бард">
<span class="vplay">▶</span>
</a>
<p class="vtitle">${esc(a.title)}</p>
${btns}
<p><a class="vsite" href="${esc(go)}">Открыть на iabard.com →</a></p>
</div>` : `
<div>
<p>${esc(a.title)}</p>
${btns}
<p><a href="${esc(go)}">Открыть на iabard.com →</a></p>
</div>
<script>location.replace(${JSON.stringify(go)});</script>`;
  return `<!DOCTYPE html>
<html lang="${a.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,300;0,400;0,600;1,300;1,400&family=Great+Vibes&family=Raleway:wght@300;400;500;700;800&display=swap" rel="stylesheet">
<title>${esc(a.title)} — Ипатия Бард</title>
<link rel="canonical" href="${esc(target)}">
<meta name="description" content="${esc(a.desc)}">
<meta property="og:site_name" content="Ипатия Бард — iabard.com">
<meta property="og:type" content="article">
<meta property="og:title" content="${esc(a.title)} — Ипатия Бард">
<meta property="og:description" content="${esc(a.desc)}">
<meta property="og:url" content="${esc(target)}">
<meta property="og:image" content="${esc(a.image)}">
<meta property="og:image:width" content="${a.imgW}">
<meta property="og:image:height" content="${a.imgH}">
<meta property="og:image:alt" content="${esc(a.title)} — Ипатия Бард">
<meta property="og:locale" content="${a.locale}">
${a.yt ? `<meta property="og:video" content="https://www.youtube-nocookie.com/embed/${a.yt}">
<meta property="og:video:secure_url" content="https://www.youtube-nocookie.com/embed/${a.yt}">
<meta property="og:video:type" content="text/html">
<meta property="og:video:width" content="1280">
<meta property="og:video:height" content="720">
<meta property="og:video:tag" content="Ипатия Бард">
<meta name="twitter:player" content="https://www.youtube-nocookie.com/embed/${a.yt}">
<meta name="twitter:player:width" content="1280">
<meta name="twitter:player:height" content="720">` : ''}
<meta name="twitter:card" content="${a.yt ? 'player' : 'summary_large_image'}">
<meta name="twitter:site" content="@ia_bard">
<meta name="twitter:creator" content="@ia_bard">
<meta name="twitter:title" content="${esc(a.title)} — Ипатия Бард">
<meta name="twitter:description" content="${esc(a.desc)}">
<meta name="twitter:image" content="${esc(a.image)}">
<style>
html{--gold:#c9a96e}
html,body{height:100%}
body{margin:0;display:flex;align-items:center;justify-content:center;
background:#1e1220;color:#e8ddd0;font-family:Georgia,'Times New Roman',serif;text-align:center;padding:24px}
a{color:#c9a96e}
.vland{min-height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px}
.vcover{position:relative;display:block;max-width:min(92vw,480px);-webkit-tap-highlight-color:transparent}
.vcover img{width:100%;height:auto;max-height:62vh;object-fit:contain;display:block;border-radius:12px}
.vplay{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:88px;height:88px;border-radius:50%;background:rgba(204,0,0,.93);color:#fff;font-size:2rem;line-height:1;display:flex;align-items:center;justify-content:center;box-shadow:0 4px 24px rgba(0,0,0,.55);pointer-events:none}
.vtitle{font-size:1.4rem;color:#e8ddd0;margin:0}
.vsite{font-size:1rem}
/* Кнопки — те же правила, что у карточки на главной (index.html):
   маленькие «пилюли» Raleway 0.58rem uppercase, скругление 16px. */
.poem-actions{display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin:16px 0 20px}
.poem-dl-btn{display:inline-flex;align-items:center;gap:5px;padding:6px 16px;border-radius:16px;
  background:rgba(18,6,24,0.55);border:1px solid rgba(201,169,110,0.30);
  color:rgba(253,246,238,0.70);text-decoration:none;
  font-family:'Raleway',sans-serif;font-size:0.58rem;letter-spacing:1px;text-transform:uppercase;transition:all 0.2s}
.poem-dl-btn:hover{background:rgba(201,169,110,0.12);border-color:rgba(201,169,110,0.7);color:rgba(253,246,238,0.95)}
.poem-dl-btn svg{width:12px;height:12px;fill:currentColor;flex-shrink:0}
.yt-share-btn{display:flex;width:fit-content;align-items:center;gap:5px;
  padding:6px 16px;border-radius:16px;background:rgba(18,6,24,0.55);
  border:1px solid rgba(201,169,110,0.30);color:rgba(253,246,238,0.70);
  font-family:'Raleway',sans-serif;font-size:0.58rem;letter-spacing:1px;
  text-transform:uppercase;cursor:pointer;transition:all 0.2s}
.yt-share-btn:hover{background:rgba(201,169,110,0.12);border-color:rgba(201,169,110,0.7);color:rgba(253,246,238,0.95)}
.yt-share-btn svg{width:12px;height:12px;fill:currentColor;flex-shrink:0}
.yt-dl-btn{display:flex;width:fit-content;
  align-items:center;gap:5px;padding:6px 16px;border-radius:16px;
  background:rgba(201,169,110,0.15);border:1px solid rgba(201,169,110,0.50);
  color:rgba(253,246,238,0.85);text-decoration:none;
  font-family:'Raleway',sans-serif;font-size:0.58rem;
  letter-spacing:1px;text-transform:uppercase;transition:all 0.2s}
.yt-dl-btn:hover{background:rgba(201,169,110,0.30);border-color:var(--gold);color:#fff}
.yt-dl-btn svg{width:12px;height:12px;fill:currentColor;flex-shrink:0}
.pbtns{width:min(92vw,480px);max-width:100%}
.yt-btn-row{display:flex;flex-direction:column;align-items:center;gap:10px;margin:16px 0 24px}
.yt-watch-btn{display:flex;width:fit-content;
  align-items:center;gap:5px;padding:6px 16px;border-radius:16px;
  background:rgba(18,6,24,0.55);border:1px solid rgba(204,0,0,0.35);
  color:rgba(253,246,238,0.70);text-decoration:none;
  font-family:'Raleway',sans-serif;font-size:0.58rem;
  letter-spacing:1px;text-transform:uppercase;transition:all 0.2s}
.yt-watch-btn:hover{background:rgba(204,0,0,0.12);border-color:rgba(204,0,0,0.7);color:rgba(253,246,238,0.95)}
.yt-watch-btn svg{width:13px;height:13px;fill:#cc0000;flex-shrink:0}
.yt-btn-row--duo{flex-direction:row;justify-content:center}
.poem-actions--trio .poem-dl-btn,.poem-actions--trio .yt-share-btn{flex:1 1 0;min-width:0;justify-content:center;text-align:center}
.yt-btn-row--duo .yt-watch-btn,.yt-btn-row--duo .yt-dl-btn{flex:1 1 0;min-width:0;justify-content:center;text-align:center;white-space:normal;line-height:1.5;padding:6px 8px}
@media(max-width:460px){
  .poem-actions{gap:5px}
  .poem-actions .poem-dl-btn,.poem-actions .yt-share-btn{padding:6px 8px;letter-spacing:0.4px}
}
@media(max-width:379px){
  .poem-actions{gap:3px}
  .poem-actions .poem-dl-btn,.poem-actions .yt-share-btn{
    padding:6px 4px;font-size:0.52rem;letter-spacing:0;gap:3px}
  .poem-actions .poem-dl-btn svg,.poem-actions .yt-share-btn svg{width:11px;height:11px}
}
</style>
</head>
<body>${body}
<script>
var POEM_TEXT=${JSON.stringify(a.copyText||'').replace(/</g,'\\u003c')};
function sharePage(btn){
  var u = location.href;
  if (navigator.share) { navigator.share({url: u}); return; }
  var done = function(){ btn.textContent = 'Скопировано ✓'; };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(u).then(done, function(){ fallbackCopy(u); done(); });
  } else { fallbackCopy(u); done(); }
}
function copyPage(btn){
  // Как Copy на сайте (copyCardLink): текст произведения с названием;
  // если текста нет — ссылка на страницу.
  var t = POEM_TEXT || location.href;
  var label = btn.innerHTML;
  function done(ok){ btn.innerHTML = ok ? '✓ Скопировано' : 'Не удалось'; setTimeout(function(){ btn.innerHTML = label; }, 1600); }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(t).then(function(){ done(true); }, function(){ done(fallbackCopy(t)); });
  } else { done(fallbackCopy(t)); }
}
function fallbackCopy(t){
  var ta = document.createElement('textarea');
  ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  var ok = false;
  try { ok = document.execCommand('copy'); } catch (e) {}
  document.body.removeChild(ta);
  return ok;
}
</script>
</body>
</html>
`;
}

// Книги (вкладка «Книги» в index.html): у каждой своя страница-превью
// p/book-<slug>.html с обложкой, чтобы при пересылке ссылки на книгу
// в превью показывалась обложка, а не главная страница сайта.
// Обложки — BookBaby CDN, все 478x718 (замерено 28.11.2026).
// Книги НЕ попадают в feed.json (это не лента стихов), только в manifest
// (index.json) и sitemap. Страницы переживают пересборку, потому что
// генерируются здесь же, а не кладутся вручную в p/.
const BOOKS = [
  {anchor: 'book-soavtor', title: 'Соавтор жизни',
   desc: '«Соавтор жизни» — книга про тебя. Если ты веришь в Бога и Творца и готов познать себя сполна — стихи читай и слушай сам себя!',
   image: 'https://store.bookbaby.com/images/OnePageBookCoverImage.jpg?BookID=BK90112795&abOnly=False'},
  {anchor: 'book-dom', title: 'Дом',
   desc: '«Дом» — книга о Боге-Творце и о планете нашей — Земле. Книга о людях, сынах тех двоих…',
   image: 'https://store.bookbaby.com/images/OnePageBookCoverImage.jpg?BookID=BK90101973&abOnly=False'},
  {anchor: 'book-schastie', title: 'Женское счастье',
   desc: 'Где скрывается женское счастье и в каких обитает местах? В этой книге есть к жизни лайфхаки — всё написано кратко в стихах.',
   image: 'https://store.bookbaby.com/images/OnePageBookCoverImage.jpg?BookID=BK90098468&abOnly=False'},
  {anchor: 'book-zapiski2', title: 'Записки из палаты № 6',
   desc: '«Записки из палаты № 6» — духовная поэзия, безумной эзотерики полна!',
   image: 'https://store.bookbaby.com/images/OnePageBookCoverImage.jpg?BookID=BK90095238&abOnly=False'},
  {anchor: 'book-zapiski1', title: 'Записки из палаты № 6',
   desc: '«Записки из палаты № 6» — духовная поэзия, безумной эзотерики полна!',
   image: 'https://store.bookbaby.com/images/OnePageBookCoverImage.jpg?BookID=BK90095237&abOnly=False'},
  {anchor: 'book-citadel3', title: 'Моя Цитадель',
   desc: '«Моя цитадель» — сборник поэзии для тех, кто в духовный отправился путь.',
   image: 'https://store.bookbaby.com/images/OnePageBookCoverImage.jpg?BookID=BK90091443&abOnly=False'},
  {anchor: 'book-citadel2', title: 'Моя Цитадель',
   desc: '«Моя цитадель» — сборник поэзии для тех, кто в духовный отправился путь.',
   image: 'https://store.bookbaby.com/images/OnePageBookCoverImage.jpg?BookID=BK90091439&abOnly=False'},
  {anchor: 'book-citadel1', title: 'Моя Цитадель',
   desc: '«Моя цитадель» — сборник поэзии для тех, кто в духовный отправился путь.',
   image: 'https://store.bookbaby.com/images/OnePageBookCoverImage.jpg?BookID=BK90091438&abOnly=False'},
  {anchor: 'book-lila', title: 'Лила',
   desc: '«Лила» — беседа с Высшим Я! Энергия и жизнь она! Мудрость Востока!',
   image: 'https://store.bookbaby.com/images/OnePageBookCoverImage.jpg?BookID=BK90084106&abOnly=False'},
];

async function main() {
  const sources = [
    {file: 'poems.txt', panel: 'poems', sectionLabel: 'Поэзия', style: 'first', lang: 'ru', locale: 'ru_RU'},
    {file: 'tales.txt', panel: 'tales', sectionLabel: 'Сказки', style: 'first', lang: 'ru', locale: 'ru_RU'},
    {file: 'poems-en.txt', panel: 'poetry-en', sectionLabel: 'Songs EN', style: 'hlines', lang: 'en', locale: 'en_US'},
    {file: 'astrology.txt', panel: 'novosti', sectionLabel: 'Зодиак', style: 'hlines', lang: 'ru', locale: 'ru_RU'},
  ];

  const secFile = path.join(ROOT, 'sections.json');
  if (fs.existsSync(secFile)) {
    let data = JSON.parse(fs.readFileSync(secFile, 'utf8'));
    const secs = Array.isArray(data) ? data : (data && data.sections) || [];
    secs.forEach(s => {
      if (!s.file) return;
      sources.push({file: s.file, panel: s.id, code: slugify(s.label, 20),
                    sectionLabel: s.label, style: 'first', lang: 'ru', locale: 'ru_RU'});
    });
  }

  fs.rmSync(OUT, {recursive: true, force: true});
  fs.mkdirSync(OUT, {recursive: true});

  const used = Object.create(null);
  const manifest = [];
  let latest = null;
  const variants = Object.create(null);
  const feed = [];
  const cards = [];
  const searchIndex = [];

  for (const src of sources) {
    const code = src.code || PANEL_CODE[src.panel] || slugify(src.panel, 20);
    // readEntries() is newest-first, so index 0 is this section's newest entry
    let isSectionNewest = true;
    let idx = -1;
    for (const raw of readEntries(src.file)) {
      idx++;
      const e = parseEntry(raw, src.style);
      if (!e) continue;
      const base = code + '--' + slugify(e.title);
      let anchor = base, n = 2;
      while (used[anchor]) anchor = base + '-' + (n++);
      used[anchor] = 1;

      let image = SITE + '/background.jpg', imgW = 864, imgH = 1536;
      if (e.yt) {
        const t = await bestThumb(e.yt, e.isShort);
        image = t.image; imgW = t.imgW; imgH = t.imgH;
        const vn = (image.match(/\/([a-z0-9]+)\.jpg$/) || [, '?'])[1];
        const key = vn + ' ' + imgW + 'x' + imgH;
        variants[key] = (variants[key] || 0) + 1;
      } else if (e.localVid) {
        // a clip uploaded as a file: its cover goes into the link preview,
        // the rendered text card is only for text-only entries
        const poster = e.localVid.replace(/\.mp4(\?\S*)?$/i, '-poster.jpg');
        if (fs.existsSync(path.join(ROOT, poster))) {
          const sz = jpegSize(fs.readFileSync(path.join(ROOT, poster)));
          image = SITE + '/' + poster; imgW = sz ? sz.w : 1200; imgH = sz ? sz.h : 630;
        } else if (fs.existsSync(path.join(ROOT, 'cards', anchor + '.jpg'))) {
          image = SITE + '/cards/' + anchor + '.jpg'; imgW = 1200; imgH = 630;
        } else if (e.image) {
          image = SITE + '/images/' + encodeURIComponent(e.image);
          imgW = 1200; imgH = 1200;
        }
      } else if (fs.existsSync(path.join(ROOT, 'cards', anchor + '.jpg'))) {
        // rendered by make-cards.js; existence is checked rather than assumed,
        // so a build without a browser falls through to the picture below
        image = SITE + '/cards/' + anchor + '.jpg'; imgW = 1200; imgH = 630;
      } else if (e.image) {
        image = SITE + '/images/' + encodeURIComponent(e.image);
        imgW = 1200; imgH = 1200;
      }

      fs.writeFileSync(path.join(OUT, anchor + '.html'),
        page({anchor, title: e.title, desc: e.desc || 'Ипатия Бард — стихи и духовная поэзия',
              image, imgW, imgH, yt: e.yt || null, isShort: !!e.isShort,
              lang: src.lang, locale: src.locale, download: e.download || null,
              audio: e.audio || [], copyText: e.copyText || ''}), 'utf8');
      manifest.push({anchor, title: e.title, yt: e.yt || null, image});

      // A clip keeps its YouTube frame; the card is for entries without one.
      if (!e.yt && e.lines && e.lines.length) cards.push({anchor, title: e.title, lines: e.lines});
      const when = FEED_DATES[src.file + '|' + e.title]
        || addedAt(src.file, e.title);
      // idx is the position in the newest-first list, so it breaks ties
      // within one commit: a lower idx was appended later, i.e. is newer.
      feed.push({a: anchor, f: src.file, i: idx, t: e.title, w: when,
                 p: src.panel, s: src.sectionLabel || src.panel});
      // Полнотекстовый индекс для поиска (p/search-index.json): тот же
      // набор работ, что и в ленте, плюс полный текст для поиска по строкам.
      searchIndex.push({a: anchor, t: e.title, p: src.panel,
                        s: src.sectionLabel || src.panel, x: e.text});
      if (isSectionNewest) {
        isSectionNewest = false;
        if (when && (!latest || when > latest.when)) {
          latest = {when, anchor, panel: src.panel, title: e.title, section: src.sectionLabel || src.panel};
        }
      }
    }
  }

  // Книги: страница-превью p/book-<slug>.html с обложкой. Без yt —
  // page() даёт JS-редирект на /#book-<slug>, а краулер превью читает
  // og-теги с обложкой. В feed не добавляем (книги — не лента стихов).
  for (const b of BOOKS) {
    fs.writeFileSync(path.join(OUT, b.anchor + '.html'),
      page({anchor: b.anchor, title: b.title, desc: b.desc,
            image: b.image, imgW: 478, imgH: 718, yt: null, isShort: false,
            lang: 'ru', locale: 'ru_RU'}), 'utf8');
    manifest.push({anchor: b.anchor, title: b.title, yt: null, image: b.image});
  }

  fs.writeFileSync(path.join(OUT, 'index.json'), JSON.stringify(manifest, null, 1), 'utf8');
  // Sitemap: the site itself is one URL, so without these the 400+ works are
  // invisible to search engines.
  const today = new Date().toISOString().slice(0, 10);
  const urls = ['  <url>\n    <loc>' + SITE + '/</loc>\n    <lastmod>' + today +
                '</lastmod>\n    <changefreq>daily</changefreq>\n    <priority>1.0</priority>\n  </url>']
    .concat(manifest.map(e =>
      '  <url>\n    <loc>' + SITE + '/p/' + e.anchor + '.html</loc>\n    <lastmod>' + today +
      '</lastmod>\n    <changefreq>monthly</changefreq>\n    <priority>0.7</priority>\n  </url>'));
  fs.writeFileSync(path.join(ROOT, 'sitemap.xml'),
    '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.join('\n') + '\n</urlset>\n', 'utf8');
  console.log('Sitemap: ' + urls.length + ' URLs');

  fs.writeFileSync(path.join(OUT, 'cards-input.json'), JSON.stringify(cards), 'utf8');

  feed.sort((x, y) => (y.w - x.w) || (x.i - y.i));
  fs.writeFileSync(path.join(OUT, 'feed.json'), JSON.stringify(feed), 'utf8');
  console.log('Feed: ' + feed.length + ' entries, newest first');
  fs.writeFileSync(path.join(OUT, 'search-index.json'), JSON.stringify(searchIndex), 'utf8');
  console.log('Search index: ' + searchIndex.length + ' entries');

  if (latest) {
    console.log('Newest entry: ' + latest.title + '  (' + latest.section + ')');
  } else {
    console.log('Newest entry: unknown (no git history) — nav falls back to Поэзия');
  }
  console.log('Generated ' + manifest.length + ' preview pages in /p');
  const withImg = manifest.filter(x => x.yt).length;
  console.log('  with video thumbnail: ' + withImg);
  console.log('  fallback image:       ' + (manifest.length - withImg));
  Object.keys(variants).sort().forEach(k => console.log('    ' + k + ': ' + variants[k]));
  const withCard = manifest.filter(x => x.image && x.image.indexOf('/cards/') !== -1).length;
  console.log('  with poem card:       ' + withCard);
  fs.writeFileSync(path.join(OUT, 'build-info.json'), JSON.stringify({
    generated: new Date().toISOString(),
    entries: manifest.length,
    withVideo: withImg,
    thumbnails: variants,
    newest: latest ? {title: latest.title, section: latest.section, anchor: latest.anchor} : null
  }, null, 1), 'utf8');
}

main().catch(err => { console.error(err); process.exit(1); });
