// Rumoria's local server: the page's only way to YouTube, your lists and
// your history. It listens on 127.0.0.1 only and answers nobody but the app:
//  - the Host must be this computer and this port (no DNS rebinding);
//  - every request carries this launch's secret (a cookie the desktop app
//    sets, httpOnly, or a header in development), compared in constant time;
//  - anything that changes something also needs the X-Rumoria header, which
//    a page from elsewhere can't send without a CORS preflight we never allow.
// Inputs are checked here; the modules in lib/ clean every field again.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const ytdlp = require('./lib/ytdlp');
const streamLib = require('./lib/stream');
const { quickSearch, quickList } = require('./lib/ytsearch');
const { StreamLists, pickVideo, ID_RE: LIST_ID_RE, AUTO_EVERY } = require('./lib/streamlists');
const { ListenLog } = require('./lib/listenlog');
const { Likes } = require('./lib/likes');
const { News } = require('./lib/news');
const { Podcasts, showOf, showName, cleanEpisode, cleanNotes, SHOW_RE } = require('./lib/podcasts');
const { LocalMusic } = require('./lib/localmusic');
const { Browse, findSongs, CATEGORIES } = require('./lib/browse');
const { Curator, EVERY_DAYS, artistsByCategory, scoreGenres } = require('./lib/curator');
const { Prefs } = require('./lib/prefs');
const { Hidden, artistKey } = require('./lib/hidden');
const importlist = require('./lib/importlist');
const { findLyrics } = require('./lib/lyrics');
const { parseLrc } = require('./lib/lrc');
const { RuleLists, evaluate: evaluateRules, ID_RE: RULE_ID_RE } = require('./lib/rulelists');
const { translateLines, TranslationCache } = require('./lib/translate');
const stats = require('./lib/stats');
const { writeFileAtomic } = require('./lib/atomic');
const { CloudSync, createCloud } = require('./lib/cloudsync');
const syncConfig = require('./lib/sync-config');

const TOKEN_RE = /^[a-f0-9]{64}$/;
const COOKIE = 'rum_t';
const BUSY = { error: 'Hay mucho en marcha; inténtalo en unos segundos.' };

// What you ask for yourself (a search, a list you open, a song) waits this long for
// its turn behind what Rumoria does by itself, instead of "busy" (a phone is slower).
const WAIT_MS = 25_000;

/** A few things at once at most (yt-dlp runs are heavy). */
function slots(max) {
  let used = 0;
  const take = () => (used < max ? (used += 1, true) : false);
  // What you asked for yourself (a search) waits its turn a while instead of "busy".
  const takeWithin = async (ms) => {
    for (const end = Date.now() + ms; !take();) {
      if (Date.now() > end) return false;
      await new Promise((r) => { setTimeout(r, 150); });
    }
    return true;
  };
  return { take, takeWithin, release: () => { used = Math.max(0, used - 1); } };
}

const sameSecret = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function tokenFrom(req) {
  const h = req.get('x-rumoria-token');
  if (h) return h;
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{64})(?:;|$)`).exec(String(req.headers.cookie || ''));
  return m ? m[1] : null;
}

/** Only this app, on this computer, with this launch's secret. */
function guard(token) {
  return (req, res, next) => {
    const port = req.socket.localPort;
    const host = String(req.headers.host || '').toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return res.status(421).json({ error: 'Host no permitido.' });
    const given = tokenFrom(req);
    if (!given || !sameSecret(given, token)) return res.status(401).json({ error: 'No autorizado.' });
    if (!['GET', 'HEAD'].includes(req.method) && req.get('x-rumoria') !== '1') return res.status(403).json({ error: 'Petición no permitida.' });
    return next();
  };
}

const text = (v, max) => (typeof v === 'string' && v.trim() && v.length <= max ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : null);
const shortError = (err, fallback) => (err && err.message && err.message.length < 200 ? err.message : fallback);

/**
 * The app. `dataDir`: where lists, history, favourites and news live.
 * `ytEnv()`: { ytDlpPath, jsRuntime, cookiesPath } for each run.
 * `deps` replaces the YouTube side in tests (search, flatList, latestEntries, stream).
 */
function createApp({ token, dataDir, ytEnv, musicDir = null, staticDir = null, background = true, deps = {} }) {
  if (!TOKEN_RE.test(String(token || ''))) throw new Error('Se necesita un secreto de 64 caracteres hexadecimales.');
  const yt = { search: ytdlp.search, searchShows: ytdlp.searchShows, flatList: ytdlp.flatList, latestEntries: ytdlp.latestEntries, description: ytdlp.description, quickSearch: deps.search ? async () => null : quickSearch, quickList: deps.flatList ? async () => null : quickList, ...deps };
  // A list read straight from YouTube, or with yt-dlp when that fails (one at a time for each reader).
  const listReader = () => {
    let last = Promise.resolve();
    return async (target, limit) => {
      const quick = await yt.quickList(target, limit);
      if (quick) return quick;
      const mine = last.then(() => yt.flatList(target, ytEnv(), limit));
      last = mine.catch(() => {});
      return mine;
    };
  };
  const radioOf = (id) => { const read = listReader(); return stream.radio(id, ytEnv(), (target, env, limit) => read(target, limit)); };
  const stream = deps.stream || streamLib;
  const lyricsFinder = deps.findLyrics || findLyrics;
  const readImport = deps.readImport || importlist.readImport;
  const readProfile = deps.readProfile || importlist.readProfile;
  const translator = deps.translateLines || translateLines;

  const lists = new StreamLists(path.join(dataDir, 'stream-lists.json'));
  const history = new ListenLog(path.join(dataDir, 'listen-history.json'));
  const likes = new Likes(path.join(dataDir, 'likes.json'));
  const news = new News(path.join(dataDir, 'news.json'));
  const local = new LocalMusic(musicDir);
  if (musicDir) local.scan();
  const browse = new Browse(path.join(dataDir, 'browse-cache.json'));
  const curator = new Curator(path.join(dataDir, 'curator.json'));
  const prefs = new Prefs(path.join(dataDir, 'prefs.json'));
  // v1.13: the YouTube addresses (never the sound) survive a restart, until they expire.
  if (typeof stream.persist === 'function') stream.persist(path.join(dataDir, 'stream-cache.json'));
  const hidden = new Hidden(path.join(dataDir, 'hidden.json'));
  const podcasts = new Podcasts(path.join(dataDir, 'podcasts.json'));
  const ruleLists = new RuleLists(path.join(dataDir, 'rule-lists.json'));
  const translations = new TranslationCache(path.join(dataDir, 'translations.json'));
  // v1.10, Sincronizar: what goes to the cloud (encrypted) and comes back merged. "Para ti" stays per device.
  const mine = (l) => !(l.auto && l.auto.by === 'rumoria');
  const syncStores = {
    files: [lists.file, likes.file, ruleLists.file],
    // What write() would keep: through the same cleaning as files read from disk (in a scratch folder
    // of our own: on Android the system's temp folder can't be written).
    clean(m) {
      fs.mkdirSync(path.join(dataDir, 'tmp'), { recursive: true });
      const dir = fs.mkdtempSync(path.join(dataDir, 'tmp', 'sync-'));
      try {
        const f = (n, v) => { const p = path.join(dir, n); fs.writeFileSync(p, JSON.stringify(v)); return p; };
        return {
          lists: new StreamLists(f('l.json', Array.isArray(m.lists) ? m.lists : [])).lists.filter(mine),
          likes: new Likes(f('f.json', { songs: Array.isArray(m.likes) ? m.likes : [] })).songs,
          rules: new RuleLists(f('r.json', { v: 1, lists: Array.isArray(m.rules) ? m.rules : [] })).lists,
        };
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    },
    read: () => ({ lists: lists.lists.filter(mine), likes: likes.songs, rules: ruleLists.lists }),
    write(m) {
      // Through the files and back, so everything is cleaned as when it's read from disk.
      writeFileAtomic(lists.file, JSON.stringify([...m.lists, ...lists.lists.filter((l) => !mine(l))]));
      lists.lists = new StreamLists(lists.file).lists;
      writeFileAtomic(likes.file, JSON.stringify({ songs: m.likes }));
      likes.songs = new Likes(likes.file).songs;
      writeFileAtomic(ruleLists.file, JSON.stringify({ v: 1, lists: m.rules }));
      ruleLists.lists = new RuleLists(ruleLists.file).lists;
    },
  };
  const cloudSync = new CloudSync({ file: path.join(dataDir, 'sync.json'), stores: syncStores, cloud: deps.cloud || createCloud(syncConfig), background });
  cloudSync.start();
  // Your listening summary without the artists you asked not to be suggested (their mixes, news, radios).
  const smartNow = () => { const sm = history.smart(); return { ...sm, artists: sm.artists.filter((a) => !hidden.artistKeys.has(artistKey(a.name))) }; };

  const ytSlots = slots(3);
  const listSlots = slots(2);
  const found = new Map(); // "query|seconds" -> video (so a song is looked up once)

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:', 'https://*.ytimg.com', 'https://yt3.ggpht.com', 'https://yt3.googleusercontent.com'],
        mediaSrc: ["'self'"],
        connectSrc: ["'self'"],
        fontSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: 'no-referrer' },
  }));
  app.use(guard(token));
  app.use(express.json({ limit: '256kb' }));
  const limiter = (max) => rateLimit({ windowMs: 60_000, limit: max, standardHeaders: 'draft-7', legacyHeaders: false, message: BUSY });
  const ytLimiter = limiter(240);
  const writeLimiter = limiter(600);
  // Your own songs: plenty (playing asks for many byte ranges), never unlimited.
  const fileLimiter = limiter(3000);

  const needId = (req, res, next) => (stream.isId(req.query.id) ? next() : res.status(400).json({ error: 'Vídeo no válido.' }));

  // ---- playing from YouTube (nothing is saved) ----
  app.get('/api/stream/info', ytLimiter, needId, async (req, res) => {
    if (!await ytSlots.takeWithin(WAIT_MS)) return res.status(429).json(BUSY);
    try { res.json(stream.publicInfo(req.query.id, await stream.resolve(req.query.id, ytEnv(), { urgent: true }))); } catch (err) { res.status(502).json({ error: shortError(err, 'YouTube no respondió.') }); } finally { ytSlots.release(); }
  });
  // The sound (and, for the mini player, a light video without sound): relayed
  // in pieces from YouTube's media servers only. `fresh=1`: the player is
  // trying again after a failure, so the address is looked up anew.
  // A fresh look-up runs yt-dlp: at most once per song every 10 s, however often it's asked.
  const freshAt = new Map();
  const allowFresh = (id) => {
    const now = Date.now();
    if (now - (freshAt.get(id) || 0) < 10_000) return false;
    freshAt.set(id, now);
    if (freshAt.size > 500) freshAt.delete(freshAt.keys().next().value);
    return true;
  };
  const relay = (kind) => async (req, res) => {
    const fresh = req.query.fresh === '1' && allowFresh(`${kind}:${req.query.id}`);
    // `q=lite`: a phone on mobile data asks for the light audio (v1.13).
    const quality = kind === 'audio' && req.query.q === 'lite' ? 'lite' : 'normal';
    try { await stream.pipe(req.query.id, ytEnv(), req, res, { kind, fresh, quality }); } catch (err) { if (!res.headersSent) res.status(502).json({ error: shortError(err, 'YouTube no respondió.') }); else res.destroy(); }
  };
  app.get('/api/stream/audio', fileLimiter, needId, relay('audio'));
  app.get('/api/stream/video', fileLimiter, needId, relay('video'));
  // The next song, looked up ahead so it starts at once (answers straight away).
  app.post('/api/stream/prepare', ytLimiter, needId, (req, res) => {
    if (prefs.get().perf === 'min') return res.json({ ok: false });
    // `maybe=1`: a song you may be about to play, only if little else is being looked up.
    res.json({ ok: stream.prepare(req.query.id, ytEnv(), { maybe: req.query.maybe === '1' }) });
  });
  // A song that kept failing: its addresses forgotten.
  app.post('/api/stream/forget', writeLimiter, needId, (req, res) => res.json({ ok: stream.forget(req.query.id) }));
  app.get('/api/stream/radio', ytLimiter, needId, async (req, res) => {
    if (!await listSlots.takeWithin(WAIT_MS)) return res.status(429).json(BUSY);
    try { res.json({ entries: hidden.filter(await radioOf(req.query.id)) }); } catch { res.json({ entries: [] }); } finally { listSlots.release(); }
  });
  // A song's lyrics, kept an hour (the Letra panel, the mini player and a
  // translation ask for the same ones).
  const lyricsKept = new Map(); // "id|artist|title" -> { at, value }
  async function lyricsFor(req) {
    const key = `${req.query.id}|${text(req.query.a, 200) || ''}|${text(req.query.t, 200) || ''}`;
    const kept = lyricsKept.get(key);
    if (kept && Date.now() - kept.at < 3600_000) return kept.value;
    const info = await stream.resolve(req.query.id, ytEnv());
    const artist = text(req.query.a, 200) || info.artist;
    const title = text(req.query.t, 200) || info.track;
    const d = Number(req.query.d) > 0 && Number(req.query.d) < 7200 ? Number(req.query.d) : info.duration;
    const hit = await lyricsFinder({ artist, title, duration: d }) || await lyricsFinder({ artist, title });
    const synced = hit && hit.synced ? parseLrc(hit.synced) : null;
    const value = hit ? { synced: synced && synced.length ? synced : null, plain: hit.plain || null } : { synced: null, plain: null };
    lyricsKept.delete(key);
    lyricsKept.set(key, { at: Date.now(), value });
    if (lyricsKept.size > 60) lyricsKept.delete(lyricsKept.keys().next().value);
    return value;
  }
  app.get('/api/stream/lyrics', ytLimiter, needId, async (req, res) => {
    try { return res.json(await lyricsFor(req)); } catch { return res.json({ synced: null, plain: null }); }
  });
  // v1.7: the lyrics in Spanish, one line under each (only once you allowed
  // sending them to the translator: Ajustes or the Letra panel).
  app.get('/api/stream/translation', ytLimiter, needId, async (req, res) => {
    if (!prefs.get().translate) return res.status(403).json({ error: 'La traducción de letras está apagada.' });
    try {
      const l = await lyricsFor(req);
      const lines = l.synced ? l.synced.map((x) => x.text || '') : l.plain ? l.plain.split('\n') : null;
      if (!lines) return res.json({ lines: null });
      const key = TranslationCache.key(lines, 'es');
      let hit = translations.get(key);
      if (!hit) {
        hit = await translator(lines, { to: 'es' });
        translations.put(key, hit);
      }
      return res.json(hit.same ? { same: true, from: hit.from } : { lines: hit.lines, from: hit.from, synced: Boolean(l.synced) });
    } catch (err) {
      return res.status(502).json({ error: shortError(err, 'El traductor no respondió.') });
    }
  });

  // ---- search, and a song known by name → its video ----
  app.get('/api/search', ytLimiter, async (req, res) => {
    const q = text(req.query.q, 200);
    if (!q) return res.status(400).json({ error: 'Falta qué buscar.' });
    const send = (r) => res.json({ results: r.filter((e) => stream.isId(e.id)).map(({ id, title, channel, channelUrl, duration, thumbnail }) => ({ id, title, channel, channelUrl, duration, thumbnail })) });
    // Straight to YouTube, waiting for nobody; with yt-dlp (and its turn) only if that fails.
    ytdlp.warm(ytEnv()); // a song comes next (Android)
    const quick = await yt.quickSearch(q, 20);
    if (quick) return send(quick);
    if (!await ytSlots.takeWithin(WAIT_MS)) return res.status(429).json(BUSY);
    try {
      const r = await yt.search(q, ytEnv(), 20);
      if (!r) return res.status(502).json({ error: 'YouTube no respondió.' });
      return send(r);
    } finally { ytSlots.release(); }
  });
  app.get('/api/find', ytLimiter, async (req, res) => {
    const q = text(req.query.q, 200);
    if (!q) return res.status(400).json({ error: 'Falta qué buscar.' });
    const d = Number(req.query.d) > 0 && Number(req.query.d) < 7200 ? Math.round(Number(req.query.d)) : null;
    const key = `${q}|${d || ''}`;
    let hit = found.get(key);
    if (!hit) {
      hit = pickVideo(await yt.quickSearch(q, 6), d);
      if (!hit) {
        if (!await ytSlots.takeWithin(WAIT_MS)) return res.status(429).json(BUSY);
        try { hit = pickVideo(await yt.search(q, ytEnv(), 6), d); } finally { ytSlots.release(); }
      }
      if (!hit) return res.status(404).json({ error: 'No se encontró esta canción en YouTube.' });
      found.set(key, hit);
      if (found.size > 2000) found.delete(found.keys().next().value);
    }
    // Its address straight away: the player asks for the sound a moment later (v1.13).
    if (typeof stream.prepare === 'function') stream.prepare(hit.id, ytEnv());
    const n = Number(req.query.n);
    if (LIST_ID_RE.test(String(req.query.list || '')) && Number.isInteger(n)) lists.remember(String(req.query.list), n, hit, q);
    return res.json({ id: hit.id, title: hit.title, channel: hit.channel, duration: hit.duration, thumbnail: hit.thumbnail });
  });

  // ---- your lists (from Spotify, Apple Music, YouTube, or your own) ----
  async function readListLink(raw) {
    const url = String(raw || '').trim();
    if (importlist.isImportUrl(url)) {
      const full = url.startsWith('http') ? url : `https://${url}`;
      const r = await readImport(full);
      return { name: r.title, source: r.service === 'spotify' ? 'spotify' : 'apple', url: full, tracks: r.tracks.map((t) => ({ title: t.title, artist: t.artist, duration: t.duration, query: t.query })) };
    }
    const ytUrl = ytdlp.youTubeUrl(url);
    if (ytUrl && /[?&]list=/.test(ytUrl)) {
      if (!await listSlots.takeWithin(WAIT_MS)) throw new Error(BUSY.error);
      try {
        const list = await yt.flatList(ytUrl, ytEnv(), 500);
        if (!list || !list.entries.length) throw new Error('Esa playlist está vacía o no se puede leer.');
        return { name: list.title, source: 'youtube', url: ytUrl, tracks: list.entries.filter((e) => stream.isId(e.id)).map((e) => ({ title: e.title, artist: e.channel || '', duration: e.duration, yt: e.id, thumbnail: e.thumbnail })) };
      } finally { listSlots.release(); }
    }
    throw new Error('Pega el enlace de una playlist de Spotify, Apple Music o YouTube.');
  }
  const listFor = (req, res) => {
    const l = LIST_ID_RE.test(String(req.params.id)) ? lists.get(String(req.params.id)) : null;
    if (!l) res.status(404).json({ error: 'No se encuentra esa lista.' });
    return l;
  };
  app.get('/api/lists', (req, res) => res.json({ lists: lists.summary() }));
  app.get('/api/lists/:id', (req, res) => { const l = listFor(req, res); if (l) res.json(l); });
  app.post('/api/lists', writeLimiter, (req, res) => {
    const b = req.body || {};
    try { res.json(lists.create({ name: b.name, tracks: Array.isArray(b.tracks) ? b.tracks : [] })); } catch (err) { res.status(400).json({ error: shortError(err, 'No se pudo crear la lista.') }); }
  });
  app.post('/api/lists/import', ytLimiter, async (req, res) => {
    const link = String((req.body || {}).url || '').trim().slice(0, 2048);
    try {
      // A Spotify profile: each of its public playlists, in a folder of its own.
      if (importlist.isProfileUrl(link)) {
        const p = await readProfile(link);
        const have = new Set(lists.summary().map((l) => l.url).filter(Boolean));
        const folder = `Spotify · ${p.name}`.slice(0, 60);
        const created = [];
        let skipped = 0;
        let failed = 0;
        for (const pl of p.playlists) {
          if (have.has(pl.url)) { skipped++; continue; }
          try { const l = lists.create(await readListLink(pl.url)); lists.update(l.id, { folder }); created.push({ id: l.id, name: l.name, count: l.tracks.length }); } catch { failed++; }
        }
        return res.json({ profile: { name: p.name, folder }, created, skipped, failed });
      }
      return res.json(lists.create(await readListLink(link)));
    } catch (err) {
      return res.status(400).json({ error: shortError(err, 'No se pudo leer esa lista.') });
    }
  });
  // A list that fills itself from a topic ("Rock de los 80", "Bad Bunny"):
  // songs found on YouTube now and every few hours. Titles and ids only —
  // nothing is downloaded. The topic is plain text, searched after `--`.
  const topicOf = (v) => String(v || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
  const songsFor = async (q) => (await findSongs(q, listReader())).map((s) => {
    const { artist, track } = streamLib.splitTitle(s.title, s.channel);
    return { title: track || s.title, artist, yt: s.id, duration: s.duration, thumbnail: s.thumbnail };
  }).filter((t) => !hidden.hides(t));
  app.post('/api/lists/auto', ytLimiter, async (req, res) => {
    const b = req.body || {};
    const q = topicOf(b.q || b.name);
    if (!q) return res.status(400).json({ error: 'Escribe de qué quieres la lista.' });
    const every = AUTO_EVERY.includes(b.every) ? b.every : 24;
    if (!await ytSlots.takeWithin(WAIT_MS)) return res.status(429).json(BUSY);
    try {
      const tracks = await songsFor(q);
      if (!tracks.length) return res.status(404).json({ error: `No se encontraron canciones de «${q}».` });
      return res.json(lists.create({ name: topicOf(b.name) || q, tracks, auto: { q, every }, folder: typeof b.folder === 'string' ? b.folder : null }));
    } catch (err) {
      return res.status(400).json({ error: shortError(err, 'No se pudo crear la lista.') });
    } finally { ytSlots.release(); }
  });
  app.patch('/api/lists/:id', writeLimiter, (req, res) => {
    if (!listFor(req, res)) return;
    const b = req.body || {};
    const pair = (v) => (v && typeof v === 'object' ? { from: v.from, to: v.to } : undefined);
    res.json(lists.update(String(req.params.id), {
      name: typeof b.name === 'string' ? b.name : undefined,
      folder: typeof b.folder === 'string' ? b.folder : undefined,
      sync: typeof b.sync === 'boolean' ? b.sync : undefined,
      auto: b.auto === null ? null : b.auto && typeof b.auto === 'object' ? { every: b.auto.every } : undefined,
      add: Array.isArray(b.add) ? b.add : undefined,
      insert: Array.isArray(b.insert) ? b.insert : undefined,
      move: pair(b.move),
      moveMany: pair(b.moveMany),
    }));
  });
  app.post('/api/lists/:id/remove', writeLimiter, (req, res) => {
    if (!listFor(req, res)) return;
    const r = lists.removeTracks(String(req.params.id), (req.body || {}).ns);
    if (!r) return res.status(400).json({ error: 'No se encuentran esas canciones.' });
    return res.json(r);
  });
  // v1.5: the same song twice in a list: the later ones go ("Deshacer" puts them back with insert).
  app.post('/api/lists/:id/dedupe', writeLimiter, (req, res) => {
    if (!listFor(req, res)) return;
    return res.json(lists.dedupe(String(req.params.id)));
  });
  app.post('/api/lists/:id/restore', writeLimiter, (req, res) => {
    const l = LIST_ID_RE.test(String(req.params.id)) ? lists.restore(String(req.params.id)) : null;
    if (!l) return res.status(404).json({ error: 'Ya no se puede recuperar esa lista.' });
    return res.json(l);
  });
  // "Actualizar" inside a list: one read at a time per list (a second click
  // waits for the same answer), and an empty read never empties the list.
  const refreshing = new Map();
  async function refreshList(l) {
    if (l.auto) {
      if (!ytSlots.take()) throw Object.assign(new Error(BUSY.error), { status: 429 });
      try { const r = lists.autoFill(l.id, await songsFor(l.auto.q)); return { ...r.list, added: r.added, removed: 0 }; } finally { ytSlots.release(); }
    }
    if (!l.url) throw new Error('Esta lista es tuya: no viene de un enlace ni se llena sola.');
    const r = lists.reread(l.id, (await readListLink(l.url)).tracks);
    return { ...r.list, added: r.added, removed: r.removed };
  }
  app.post('/api/lists/:id/refresh', ytLimiter, async (req, res) => {
    const l = listFor(req, res);
    if (!l) return;
    if (!refreshing.has(l.id)) refreshing.set(l.id, refreshList(l).finally(() => refreshing.delete(l.id)));
    try { res.json(await refreshing.get(l.id)); } catch (err) { res.status(err.status || 400).json({ error: shortError(err, 'No se pudo actualizar esa lista.') }); }
  });
  app.delete('/api/lists/:id', writeLimiter, (req, res) => {
    const l = listFor(req, res);
    if (!l) return;
    // One of Rumoria's lists: you didn't want it, so its genre stays away for a while.
    if (l.auto && l.auto.by === 'rumoria') curator.dismiss(l.auto.cat);
    res.json({ ok: lists.remove(String(req.params.id)) });
  });

  // ---- what you listen to (only on this computer) ----
  app.post('/api/history', writeLimiter, (req, res) => {
    const b = req.body || {};
    res.json({ ok: history.add(b.song, b.secs) !== null });
  });
  app.get('/api/history/smart', (req, res) => res.json(smartNow()));
  // v1.5: what you heard lately (Historial) and every song's plays (sorting a list by them).
  app.get('/api/history/recent', (req, res) => {
    const days = Number.isInteger(Number(req.query.days)) ? Number(req.query.days) : 30;
    res.json({ items: history.recent({ days, limit: 500 }) });
  });
  app.get('/api/history/counts', (req, res) => res.json({ counts: history.counts() }));
  app.get('/api/history/summary', (req, res) => {
    const year = /^\d{4}$/.test(String(req.query.year || '')) ? Number(req.query.year) : null;
    const tz = Number.isInteger(Number(req.query.tz)) && Math.abs(Number(req.query.tz)) <= 840 ? Number(req.query.tz) : 0;
    res.json(history.summary(year, tz));
  });
  // v1.7: the whole year: minutes per week, when you listen, your genres month by month, your streak.
  const tzOf = (req) => (Number.isInteger(Number(req.query.tz)) && Math.abs(Number(req.query.tz)) <= 840 ? Number(req.query.tz) : 0);
  app.get('/api/history/stats', (req, res) => {
    const tz = tzOf(req);
    const byCat = artistsByCategory(browse.cache, CATEGORIES, streamLib.splitTitle);
    const g = stats.genresByMonth(history, { tz, score: (artists) => scoreGenres(artists, byCat) });
    const names = new Map(CATEGORIES.map((c) => [c.id, c.name]));
    res.json({
      weeks: stats.weekly(history, { tz }),
      heatmap: stats.heatmap(history, { tz }),
      streak: stats.streaks(history, { tz }),
      genres: { ...g, names: Object.fromEntries(g.genres.map((id) => [id, names.get(id) || id])) },
      count: history.events.length, paused: history.paused,
    });
  });
  // v1.7, "Tal día como hoy": what you heard on this date 1, 2 and 3 years ago.
  app.get('/api/history/onthisday', (req, res) => res.json({ years: stats.onThisDay(history, { tz: tzOf(req) }) }));
  app.patch('/api/history/settings', writeLimiter, (req, res) => {
    const b = req.body || {};
    res.json(history.settings({ paused: typeof b.paused === 'boolean' ? b.paused : undefined }));
  });
  app.delete('/api/history', writeLimiter, (req, res) => { history.clear(); res.json({ ok: true }); });

  // ---- favourites ----
  app.get('/api/likes', (req, res) => res.json({ songs: likes.list() }));
  app.post('/api/likes', writeLimiter, (req, res) => {
    const n = likes.add((req.body || {}).song);
    if (n === null) return res.status(400).json({ error: 'Esa canción no se puede guardar.' });
    return res.json({ ok: true, count: n });
  });
  app.post('/api/likes/remove', writeLimiter, (req, res) => {
    const key = String((req.body || {}).key || '');
    if (!key || key.length > 520) return res.status(400).json({ error: 'Esa canción no se puede quitar.' });
    return res.json({ ok: true, count: likes.remove(key) });
  });

  // ---- v1.7, smart lists: rules over your favourites and history (worked out each time) ----
  const ruleSongs = (rules) => evaluateRules(rules, { likes: likes.list(), heard: history.perSong() });
  const ruleFor = (req, res) => {
    const l = RULE_ID_RE.test(String(req.params.id)) ? ruleLists.get(String(req.params.id)) : null;
    if (!l) res.status(404).json({ error: 'No se encuentra esa lista inteligente.' });
    return l;
  };
  app.get('/api/rulelists', (req, res) => res.json({ lists: ruleLists.list() }));
  app.post('/api/rulelists', writeLimiter, (req, res) => {
    const b = req.body || {};
    try { res.json(ruleLists.create({ name: b.name, rules: b.rules })); } catch (err) { res.status(400).json({ error: shortError(err, 'No se pudo crear la lista.') }); }
  });
  // How many songs some rules give now (while you write them), and the first few.
  app.post('/api/rulelists/preview', writeLimiter, (req, res) => {
    const b = req.body || {};
    const songs = ruleSongs({ ...(b.rules && typeof b.rules === 'object' ? b.rules : {}), limit: 500 });
    res.json({ count: songs.length, songs: songs.slice(0, 5) });
  });
  app.get('/api/rulelists/:id', (req, res) => { const l = ruleFor(req, res); if (l) res.json({ ...l, songs: ruleSongs(l.rules) }); });
  app.patch('/api/rulelists/:id', writeLimiter, (req, res) => {
    if (!ruleFor(req, res)) return;
    const b = req.body || {};
    res.json(ruleLists.update(String(req.params.id), { name: typeof b.name === 'string' ? b.name : undefined, rules: b.rules && typeof b.rules === 'object' ? b.rules : undefined }));
  });
  app.delete('/api/rulelists/:id', writeLimiter, (req, res) => { if (ruleFor(req, res)) res.json({ ok: ruleLists.remove(String(req.params.id)) }); });

  // ---- "Explorar": ready-made lists (fixed searches, never text from the page) ----
  // `taste`: your genres (category ids), so Inicio can lean its rotating shelves on them.
  app.get('/api/browse', (req, res) => {
    let taste = [];
    try { taste = curator.taste({ smart: history.paused ? null : history.smart(), browse, categories: CATEGORIES, splitTitle: streamLib.splitTitle }); } catch { /* none yet */ }
    res.json({ lists: browse.list(), taste });
  });
  app.get('/api/browse/:id', ytLimiter, async (req, res) => {
    if (!browse.has(req.params.id)) return res.status(404).json({ error: 'No existe esa lista.' });
    if (!await ytSlots.takeWithin(WAIT_MS)) return res.status(429).json(BUSY);
    try {
      const l = await browse.get(req.params.id, listReader());
      return res.json({ ...l, tracks: hidden.filter(l.tracks) });
    } catch {
      return res.status(502).json({ error: 'YouTube no respondió.' });
    } finally { ytSlots.release(); }
  });

  // ---- "Para ti": lists Rumoria makes and rotates for you ----
  app.get('/api/curator', (req, res) => res.json(curator.view(CATEGORIES)));
  app.patch('/api/curator', writeLimiter, (req, res) => {
    const b = req.body || {};
    curator.set({ enabled: typeof b.enabled === 'boolean' ? b.enabled : undefined, every: EVERY_DAYS.includes(b.every) ? b.every : undefined });
    res.json(curator.view(CATEGORIES));
  });
  // Work "Para ti" out again now (your genres, one to discover).
  app.post('/api/curator/run', ytLimiter, async (req, res) => {
    const r = await curate({ force: true }).catch(() => null);
    if (!r) return res.status(429).json(BUSY);
    return res.json({ ...curator.view(CATEGORIES), made: r.made.length, removed: r.removed.length });
  });

  // ---- your settings the server needs: the performance profile ----
  app.get('/api/prefs', (req, res) => res.json(prefs.get()));
  app.patch('/api/prefs', writeLimiter, (req, res) => res.json(prefs.set(req.body || {})));

  // ---- v1.5, «No me recomiendes esto»: songs and artists left out of suggestions ----
  app.get('/api/hidden', (req, res) => res.json(hidden.list()));
  app.post('/api/hidden', writeLimiter, (req, res) => {
    const b = req.body || {};
    const r = hidden.add({ song: b.song && typeof b.song === 'object' ? b.song : undefined, artist: typeof b.artist === 'string' ? b.artist : undefined });
    return r ? res.json(r) : res.status(400).json({ error: 'No se puede ocultar eso.' });
  });
  app.post('/api/hidden/remove', writeLimiter, (req, res) => {
    const b = req.body || {};
    const r = hidden.remove({ key: typeof b.key === 'string' ? b.key : undefined, artist: typeof b.artist === 'string' ? b.artist : undefined });
    return r ? res.json(r) : res.status(400).json({ error: 'No se encuentra.' });
  });

  // ---- news of your artists ----
  app.get('/api/news', (req, res) => res.json({ news: hidden.filter(news.list()) }));

  // ---- v1.13, Podcasts: channels and playlists you follow, and where you left each episode ----
  const EPISODES_MS = 20 * 60_000;
  const episodesCache = new Map(); // show id -> { at, episodes }
  const readShow = async (show) => {
    const data = show.id.startsWith('pl:') ? await yt.flatList(show.url, ytEnv(), 30) : await yt.latestEntries(show.url, ytEnv(), 30);
    if (!data || !Array.isArray(data.entries)) return null;
    const episodes = data.entries.map(cleanEpisode).filter(Boolean);
    const firstChannel = (data.entries.find((e) => e && e.channel) || {}).channel;
    return { name: showName(data.title) || showName(firstChannel) || 'Podcast', thumb: episodes[0] ? episodes[0].thumbnail : null, episodes };
  };
  app.get('/api/podcasts', (req, res) => res.json(podcasts.list()));
  // v1.13.1: shows to follow, from YouTube's channel and playlist searches (in Spanish),
  // one of each in turn: a show's channel, then the list where it keeps its whole episodes.
  const CHANNEL_PIC_RE = /^https:\/\/yt3\.(ggpht|googleusercontent)\.com\/[\w\-./=]+$/;
  const VIDEO_PIC_RE = /^https:\/\/i\d?\.ytimg\.com\/[\w\-./]+(\?[\w=&%-]*)?$/;
  const pic = (v, re) => (typeof v === 'string' && v.length <= 500 && re.test(v) ? v : null);
  app.get('/api/podcasts/find', ytLimiter, async (req, res) => {
    const q = text(req.query.q, 200);
    if (!q) return res.json({ shows: [] });
    if (!await ytSlots.takeWithin(WAIT_MS)) return res.status(429).json(BUSY);
    let channels;
    let lists;
    const both = (words) => Promise.all([yt.searchShows(words, ytEnv(), 'channel', 8), yt.searchShows(words, ytEnv(), 'playlist', 8)]);
    try {
      [channels, lists] = await both(q);
      // v1.13.2: a show's exact name ("la pija y la quinqui") gets YouTube's page with its big
      // card, which yt-dlp reads as nothing at all; with "podcast" after it, the usual results.
      if (channels && lists && !channels.length && !lists.length && !/podcast/i.test(q)) [channels, lists] = await both(`${q} podcast`);
    } finally { ytSlots.release(); }
    if (!channels && !lists) return res.status(502).json({ error: 'YouTube no respondió.' });
    const a = (channels || []).map((c) => ({
      kind: 'channel', id: `ch:${c.id}`, url: `https://www.youtube.com/channel/${c.id}`, name: showName(c.title) || 'Canal',
      thumb: pic(c.thumbnail, CHANNEL_PIC_RE), followers: Number.isFinite(c.followers) ? c.followers : null,
    }));
    const b = (lists || []).map((l) => ({
      kind: 'playlist', id: `pl:${l.id}`, url: `https://www.youtube.com/playlist?list=${l.id}`, name: showName(l.title) || 'Lista',
      thumb: pic(l.thumbnail, VIDEO_PIC_RE), by: showName(l.channel) || null,
    }));
    const shows = [];
    for (let i = 0; i < Math.max(a.length, b.length); i++) shows.push(...[a[i], b[i]].filter(Boolean));
    return res.json({ shows });
  });
  // v1.13.2: a show's page before following it (a search result opens it): its
  // episodes, kept a while so that "Seguir" right after needs no new yt-dlp run.
  const previews = new Map(); // show id -> { at, got }
  const LINK_ERROR = 'Pega el enlace de un canal o de una lista de YouTube.';
  const readShowKept = async (show) => {
    const hit = previews.get(show.id);
    if (hit && Date.now() - hit.at < EPISODES_MS) return hit.got;
    if (!await ytSlots.takeWithin(WAIT_MS)) return BUSY;
    let got;
    try { got = await readShow(show); } finally { ytSlots.release(); }
    if (got) {
      previews.set(show.id, { at: Date.now(), got });
      if (previews.size > 50) previews.delete(previews.keys().next().value);
    }
    return got;
  };
  app.get('/api/podcasts/preview', ytLimiter, async (req, res) => {
    const link = ytdlp.youTubeUrl(text(req.query.url, 2048));
    const show = link && showOf(link);
    if (!show) return res.status(400).json({ error: LINK_ERROR });
    const got = await readShowKept(show);
    if (got === BUSY) return res.status(429).json(BUSY);
    if (!got) return res.status(502).json({ error: 'YouTube no respondió.' });
    return res.json({ show: { id: show.id, url: show.url, name: got.name, thumb: got.thumb }, episodes: got.episodes });
  });
  app.post('/api/podcasts', ytLimiter, async (req, res) => {
    const link = ytdlp.youTubeUrl(text((req.body || {}).url, 2048));
    const show = link && showOf(link);
    if (!show) return res.status(400).json({ error: LINK_ERROR });
    const got = await readShowKept(show);
    if (got === BUSY) return res.status(429).json(BUSY);
    if (!got) return res.status(502).json({ error: 'YouTube no respondió.' });
    if (!got.episodes.length) return res.status(400).json({ error: 'Ahí no hay episodios.' });
    const saved = podcasts.follow({ ...show, name: got.name, thumb: got.thumb });
    if (!saved) return res.status(400).json({ error: 'No se pudo seguir.' });
    episodesCache.set(saved.id, { at: Date.now(), episodes: got.episodes });
    return res.json({ show: saved, episodes: got.episodes });
  });
  const showFor = (req, res) => {
    const id = String(req.params.id || '');
    const show = SHOW_RE.test(id) ? podcasts.get(id) : null;
    if (!show) res.status(404).json({ error: 'No sigues ese podcast.' });
    return show;
  };
  app.get('/api/podcasts/:id/episodes', ytLimiter, async (req, res) => {
    const show = showFor(req, res);
    if (!show) return;
    const hit = episodesCache.get(show.id);
    if (hit && Date.now() - hit.at < EPISODES_MS) { res.json({ episodes: hit.episodes }); return; }
    if (!await ytSlots.takeWithin(WAIT_MS)) { res.status(429).json(BUSY); return; }
    let got;
    try { got = await readShow(show); } finally { ytSlots.release(); }
    if (!got) { if (hit) res.json({ episodes: hit.episodes }); else res.status(502).json({ error: 'YouTube no respondió.' }); return; }
    episodesCache.set(show.id, { at: Date.now(), episodes: got.episodes });
    // Its cover follows its newest episode.
    if (got.thumb && got.thumb !== show.thumb) podcasts.follow({ ...show, thumb: got.thumb });
    res.json({ episodes: got.episodes });
  });
  app.delete('/api/podcasts/:id', writeLimiter, (req, res) => {
    const show = showFor(req, res);
    if (!show) return;
    episodesCache.delete(show.id);
    res.json({ ok: podcasts.unfollow(show.id) });
  });
  app.post('/api/podcasts/progress', writeLimiter, (req, res) => {
    const b = req.body || {};
    const kept = podcasts.setProgress(String(b.yt || ''), { t: b.t, d: b.d, done: b.done === true, title: b.title, show: b.show, thumb: b.thumb });
    return kept ? res.json(kept) : res.status(400).json({ error: 'Eso no es un episodio.' });
  });
  // v1.13: an episode's notes (its description), asked for when Notas opens; the last 200 kept here.
  const notesCache = new Map();
  app.get('/api/podcasts/notes/:yt', ytLimiter, async (req, res) => {
    const id = String(req.params.yt || '');
    if (!ytdlp.isId(id)) return res.status(400).json({ error: 'Eso no es un episodio.' });
    if (notesCache.has(id)) return res.json({ notes: notesCache.get(id) });
    if (!await ytSlots.takeWithin(WAIT_MS)) return res.status(429).json(BUSY);
    let raw;
    try { raw = await yt.description(id, ytEnv()); } finally { ytSlots.release(); }
    if (raw === null) return res.status(502).json({ error: 'YouTube no respondió.' });
    const notes = cleanNotes(raw);
    notesCache.set(id, notes);
    if (notesCache.size > 200) notesCache.delete(notesCache.keys().next().value);
    return res.json({ notes });
  });
  app.post('/api/podcasts/progress/remove', writeLimiter, (req, res) => res.json({ ok: podcasts.forgetProgress(String((req.body || {}).yt || '')) }));

  // ---- your own music folder ----
  app.get('/api/local', (req, res) => res.json({ folder: Boolean(local.root), songs: local.list() }));
  app.post('/api/local/rescan', writeLimiter, (req, res) => res.json({ folder: Boolean(local.root), songs: local.scan() }));
  app.get('/api/local/file', fileLimiter, (req, res) => {
    const hit = local.resolve(String(req.query.id || ''));
    if (!hit) return res.status(404).json({ error: 'No se encuentra esa canción.' });
    return res.sendFile(hit.file, { dotfiles: 'deny', headers: { 'Content-Type': hit.mime, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  });

  // ---- Sincronizar: the code stays here; only the encrypted library goes to the cloud ----
  const syncLimiter = limiter(60);
  const syncReply = (res, p) => p.then((s) => res.json(s), (err) => res.status(400).json({ error: shortError(err, 'No se pudo sincronizar.') }));
  app.get('/api/sync', (req, res) => res.json(cloudSync.status()));
  app.post('/api/sync/create', syncLimiter, (req, res) => syncReply(res, cloudSync.status().enabled ? Promise.reject(new Error('Ya está sincronizando.')) : cloudSync.create()));
  app.post('/api/sync/join', syncLimiter, (req, res) => {
    const code = text((req.body || {}).code, 300);
    if (!code) return res.status(400).json({ error: 'Escribe el código.' });
    return syncReply(res, cloudSync.join(code));
  });
  app.post('/api/sync/now', syncLimiter, (req, res) => syncReply(res, cloudSync.syncNow()));
  app.post('/api/sync/leave', syncLimiter, (req, res) => syncReply(res, cloudSync.leave({ wipe: (req.body || {}).wipe === true })));

  if (staticDir) app.use(express.static(staticDir, {
    index: 'index.html', dotfiles: 'deny', fallthrough: true,
    // The build's files carry their contents' hash in the name: kept (and kept compiled) between starts.
    setHeaders: (res, file) => { if (path.basename(path.dirname(file)) === 'assets') res.setHeader('Cache-Control', 'private, max-age=31536000, immutable'); },
  }));
  app.use('/api', (req, res) => res.status(404).json({ error: 'No existe.' }));
  // Broken JSON, too big, anything unexpected: a short answer, never a stack.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err && (err.status || err.statusCode);
    res.status(status >= 400 && status < 500 ? status : 500).json({ error: status >= 400 && status < 500 ? 'Petición no válida.' : 'Error interno.' });
  });

  // ---- now and then, by itself ----
  // v1.12, Modo juego: while a game fills the screen none of this starts (what
  // you're listening to still plays); it goes on at its next turn after.
  let gaming = false;
  async function syncLists() {
    if (gaming) return;
    for (const id of lists.dueForSync()) {
      const l = lists.get(id);
      if (!l) continue;
      if (refreshing.has(id)) continue;
      if (gaming) return;
      try { const fresh = await readListLink(l.url); lists.reread(id, fresh.tracks); } catch { /* next round (the list stays as it was) */ }
    }
  }
  // Lists that fill themselves, whose time has come: one at a time, and only
  // with a free slot (what you're listening to always comes first).
  async function fillAutoLists() {
    if (gaming) return;
    for (const id of lists.dueForAuto()) {
      const l = lists.get(id);
      if (!l || !l.auto) continue;
      if (gaming || !ytSlots.take()) return;
      try { lists.autoFill(id, await songsFor(l.auto.q)); } catch { /* next round */ } finally { ytSlots.release(); }
      await new Promise((r) => { const t = setTimeout(r, 4000); t.unref(); });
    }
  }
  // "Para ti": ready-made lists for everyone, then your genres and one to
  // discover, worked out again every few days (see lib/curator.js).
  let curating = false;
  async function curate({ force = false } = {}) {
    if (gaming && !force) return null;
    if (curating || !ytSlots.take()) return null;
    curating = true;
    try {
      return await curator.run({
        lists, smart: history.paused ? null : history.smart(), browse, categories: CATEGORIES,
        splitTitle: streamLib.splitTitle, fill: (q) => songsFor(q).catch(() => []), force,
        // Who else plays with an artist no category knows: the mix of one of
        // their songs and the public playlists they are in (the artist's name, after "--").
        similar: async (id, name) => {
          const radio = await radioOf(id).catch(() => []);
          const inLists = await findSongs(topicOf(name), listReader()).catch(() => []);
          return [...radio, ...inLists].map((e) => streamLib.splitTitle(e.title, e.channel).artist).filter(Boolean);
        },
      });
    } finally { curating = false; ytSlots.release(); }
  }
  async function lookForNews() {
    if (history.paused || gaming) return;
    const artists = (smartNow().artists || []).map((a) => a.name).filter(Boolean).slice(0, 8);
    if (!artists.length || !ytSlots.take()) return;
    try {
      await news.check(artists, {
        findChannel: async (a) => News.channelOf(a, await yt.search(a, ytEnv(), 12)),
        newest: async (url) => { const r = await yt.latestEntries(url, ytEnv(), 12); return r ? r.entries : []; },
      });
    } finally { ytSlots.release(); }
  }
  // Every "Explorar" list and radio read ahead, one at a time, so they open
  // at once for everyone and "Para ti" can tell your genres: the featured ones
  // when older than 6 h (their covers are on the home page), the rest once a
  // day. A list being listened to always comes first (this waits or skips).
  async function warmBrowse() {
    // The performance profile decides how much: nothing ahead on a modest PC
    // (each list is read when opened), the featured ones on a middling one, all on a strong one.
    const perf = prefs.get().perf;
    if (perf === 'min' || gaming) return;
    const all = browse.list();
    const due = [...all.filter((x) => x.featured && !browse.isFresh(x.id)), ...(perf === 'high' ? all.filter((x) => !x.featured && !browse.isFresh(x.id, 24 * 3600_000)) : [])];
    for (const b of due) {
      if (gaming || !ytSlots.take()) return;
      try { await browse.get(b.id, listReader()); } catch { /* next time */ } finally { ytSlots.release(); }
      await new Promise((r) => { const t = setTimeout(r, 4000); t.unref(); });
    }
  }
  const timers = [];
  if (background) {
    timers.push(setTimeout(() => { warmBrowse().catch(() => {}); }, 90_000));
    timers.push(setInterval(() => { warmBrowse().catch(() => {}); }, 6 * 3600_000));
    // Soon after starting (a new install gets its lists right away), then a look every 30 min.
    timers.push(setTimeout(() => { curate().catch(() => {}); }, 20_000));
    timers.push(setInterval(() => { curate().catch(() => {}); }, 30 * 60_000));
    timers.push(setTimeout(() => { fillAutoLists().catch(() => {}); }, 2 * 60_000));
    timers.push(setInterval(() => { fillAutoLists().catch(() => {}); }, 3600_000));
    timers.push(setTimeout(() => { syncLists().catch(() => {}); }, 3 * 60_000));
    timers.push(setInterval(() => { syncLists().catch(() => {}); }, 3 * 3600_000));
    timers.push(setTimeout(() => { lookForNews().catch(() => {}); }, 5 * 60_000));
    timers.push(setInterval(() => { lookForNews().catch(() => {}); }, 12 * 3600_000));
    timers.forEach((t) => t.unref());
  }

  return {
    app,
    setMusicDir(dir) { local.setRoot(dir); local.scan(); },
    setGame(on) { gaming = on === true; cloudSync.pause(gaming); },
    gaming: () => gaming,
    stop() { timers.forEach((t) => clearTimeout(t)); cloudSync.stop(); },
    _state: { lists, history, likes, news, podcasts, local, browse, curator, hidden, ruleLists, prefs, cloudSync },
    _run: { fillAutoLists, curate, warmBrowse },
  };
}

module.exports = { createApp, guard, tokenFrom, COOKIE, TOKEN_RE };
