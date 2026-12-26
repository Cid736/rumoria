// A search on YouTube asked straight to YouTube, without yt-dlp: starting that
// program for each search cost more than the search itself (about 0.6 s instead
// of 2 s on a fast PC, and more on a slow one or a phone), and it had to wait its turn
// behind what Rumoria reads by itself. Same videos, same fields as
// ytdlp.search(). If YouTube refuses, is slow, or answers something this can't
// read, the result is null and the caller searches with yt-dlp, as always.
const zlib = require('zlib');
const netfetch = require('./netfetch');

const ENDPOINT = 'https://youtubei.googleapis.com/youtubei/v1/search?prettyPrint=false';
const CLIENT = { clientName: 'WEB', clientVersion: '2.20260114.08.00', hl: 'es' };
const ONLY_VIDEOS = 'EgIQAfABAQ=='; // the filter yt-dlp's ytsearch uses
const TIMEOUT_MS = 3000;
const REST_MS = 2 * 60_000;  // refused, or failing twice in a row: yt-dlp alone for a while
const KEEP_MS = 10 * 60_000;
const MAX_KEPT = 200;
const MAX_NODES = 200_000;
const ID_RE = /^[A-Za-z0-9_-]{11}$/;
const CHANNEL_RE = /^UC[\w-]{22}$/;

const kept = new Map(); // query -> { until, entries }
const pending = new Map(); // query -> Promise
let restUntil = 0;
let failed = 0;

const words = (t) => {
  if (!t || typeof t !== 'object') return '';
  if (typeof t.simpleText === 'string') return t.simpleText;
  return Array.isArray(t.runs) ? t.runs.map((r) => (r && typeof r.text === 'string' ? r.text : '')).join('') : '';
};

/** "1:02:26" → 3746 (null for a live one, which has none). */
function seconds(s) {
  if (!/^\d{1,3}(:\d{2}){1,2}$/.test(s)) return null;
  return s.split(':').reduce((n, p) => n * 60 + Number(p), 0);
}

/** One of YouTube's results → the fields ytdlp.search() gives, or null. */
function entry(v) {
  if (!v || typeof v !== 'object' || !ID_RE.test(String(v.videoId || ''))) return null;
  const title = words(v.title).slice(0, 300);
  if (!title) return null;
  const by = v.ownerText || v.longBylineText || v.shortBylineText;
  const run = by && Array.isArray(by.runs) ? by.runs[0] : null;
  const channelId = run?.navigationEndpoint?.browseEndpoint?.browseId;
  const thumbs = (Array.isArray(v.thumbnail?.thumbnails) ? v.thumbnail.thumbnails : [])
    .filter((t) => t && typeof t.url === 'string' && t.url.startsWith('https://')).sort((a, b) => (a.width || 0) - (b.width || 0));
  const thumb = thumbs.find((t) => (t.width || 0) >= 300) || thumbs[thumbs.length - 1];
  return {
    id: v.videoId,
    url: `https://www.youtube.com/watch?v=${v.videoId}`,
    title,
    duration: seconds(words(v.lengthText)),
    channel: words(by).slice(0, 120) || null,
    channelUrl: CHANNEL_RE.test(String(channelId || '')) ? `https://www.youtube.com/channel/${channelId}` : null,
    thumbnail: thumb ? thumb.url : null,
    followers: null,
  };
}

/** YouTube's answer → its videos in order, or null when it isn't a page of results. */
function parse(data) {
  const root = data && data.contents;
  if (!root || typeof root !== 'object') return null;
  const out = [];
  const seen = new Set();
  // In document order, without recursion: wherever YouTube puts its videoRenderer.
  const stack = [root];
  for (let n = 0; stack.length && n < MAX_NODES; n++) {
    const o = stack.pop();
    if (!Array.isArray(o) && o.videoRenderer) {
      const e = entry(o.videoRenderer);
      if (e && !seen.has(e.id)) { seen.add(e.id); out.push(e); }
      continue;
    }
    const inside = Object.values(o).filter((x) => x && typeof x === 'object');
    for (let i = inside.length - 1; i >= 0; i--) stack.push(inside[i]);
  }
  return out;
}

async function ask(q, get) {
  let up = null;
  let timer = null;
  const body = JSON.stringify({ context: { client: CLIENT }, query: q, params: ONLY_VIDEOS });
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Tiempo de espera agotado.')), TIMEOUT_MS); });
  const answer = (async () => {
    up = await get(ENDPOINT, { method: 'POST', body, headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Accept-Encoding': 'gzip' }, timeoutMs: TIMEOUT_MS, redirects: 0 });
    if (up.status !== 200) throw Object.assign(new Error(`YouTube respondió ${up.status}.`), { refused: up.status === 403 || up.status === 429 });
    // Compressed it's about a tenth: what a phone on mobile data has to wait for.
    const zipped = up.headers['content-encoding'] === 'gzip';
    const stream = zipped ? up.stream.pipe(zlib.createGunzip()) : up.stream;
    if (zipped) { up.stream.on('error', (e) => stream.destroy(e)); up.stream.on('close', () => { if (!up.stream.readableEnded) stream.destroy(new Error('La respuesta se cortó.')); }); }
    const chunks = [];
    let size = 0;
    for await (const c of stream) {
      size += c.length;
      if (size > 8 * 1024 * 1024) throw new Error('La respuesta es demasiado grande.');
      chunks.push(c);
    }
    return parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  })();
  answer.catch(() => {}); // it may fail after the time is up
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
    // Late or refused: nothing left open, even if the answer starts after this.
    const close = () => { if (up) up.stream.destroy(); };
    close();
    answer.then(close, close);
  }
}

/** Free text → up to `n` videos, or null (search with yt-dlp then). Kept for ten minutes. */
async function quickSearch(query, n = 15, { get = netfetch.get, now = Date.now } = {}) {
  const q = String(query || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200);
  if (!q) return [];
  const hit = kept.get(q);
  if (hit && now() < hit.until) return hit.entries.slice(0, n);
  if (now() < restUntil) return null;
  let p = pending.get(q);
  if (!p) {
    p = ask(q, get).then((entries) => {
      failed = 0;
      // Nothing found, or a page this can't read: yt-dlp has the last word.
      if (!entries || !entries.length) return null;
      kept.delete(q);
      kept.set(q, { until: now() + KEEP_MS, entries });
      while (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value);
      return entries;
    }).catch((err) => {
      failed += 1;
      if (err.refused || failed >= 2) { restUntil = now() + REST_MS; failed = 0; }
      return null;
    }).finally(() => pending.delete(q));
    pending.set(q, p);
  }
  const entries = await p;
  return entries && entries.slice(0, n);
}

module.exports = { quickSearch, _parse: parse, _reset: () => { kept.clear(); pending.clear(); restUntil = 0; failed = 0; } };
