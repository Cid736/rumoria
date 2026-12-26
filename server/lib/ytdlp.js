// yt-dlp, only for what a music app needs: searching YouTube, reading a
// playlist or a channel's newest uploads (flat: titles and ids, nothing is
// downloaded). Every run gets its target after `--`, so nothing typed can
// ever be read as an option, and the generic extractor is off, so a link can
// never make yt-dlp fetch an arbitrary host.
const { execFile } = require('child_process');
const { warm, runWarm, scriptOf } = require('./ytwarm');

const YT_HOSTS = ['youtube.com', 'youtu.be', 'music.youtube.com'];
const ID_RE = /^[A-Za-z0-9_-]{11}$/;
const UTF8 = ['--encoding', 'utf-8'];

// v1.6.3: a video YouTube keeps in a playlist but no longer serves (private,
// deleted, members only…): no title, or "[Private video]" / "[Deleted video]",
// and the grey "no picture" cover. Never shown, never played.
const GONE_TITLE = /^\s*\[(private|deleted|unavailable)( video)?\]\s*$|^\s*\[v[ií]deo (privado|eliminado|no disponible)\]\s*$/i;
const GONE_AVAILABILITY = new Set(['private', 'needs_auth', 'premium_only', 'subscriber_only']);
/** A video entry that can't be played any more (playlists and channels in a search are never this). */
function isUnavailable(e) {
  if (!e || !ID_RE.test(String(e.id || ''))) return false;
  const title = String(e.title || '').trim();
  return !title || GONE_TITLE.test(title) || GONE_AVAILABILITY.has(e.availability);
}

/** A YouTube link, cleaned (https, no user/port), or null for anything else. */
function youTubeUrl(raw) {
  let value = String(raw || '').trim();
  if (!value || value.length > 2048) return null;
  if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!YT_HOSTS.some((d) => host === d || host.endsWith(`.${d}`))) return null;
  url.protocol = 'https:';
  return url.toString();
}

// v1.13.1: YouTube in Spanish. Without it, YouTube gives the English titles a
// channel added (The Wild Project's "His photo with…" for "Su foto con…").
const SPANISH = ['--extractor-args', 'youtube:lang=es'];
// A channel's picture comes as "//yt3.ggpht.com/…".
const https = (u) => (typeof u === 'string' && u.startsWith('//') ? `https:${u}` : u);

const httpsThumb = (e) => {
  const list = (Array.isArray(e.thumbnails) ? e.thumbnails : []).map((t) => (t && typeof t.url === 'string' ? { ...t, url: https(t.url) } : t));
  const pick = list.filter((t) => t && typeof t.url === 'string' && t.url.startsWith('https://'))
    .sort((a, b) => (a.width || 0) - (b.width || 0));
  const mid = pick.find((t) => (t.width || 0) >= 300) || pick[pick.length - 1];
  if (mid) return mid.url;
  return typeof e.thumbnail === 'string' && e.thumbnail.startsWith('https://') ? e.thumbnail : null;
};

/**
 * One yt-dlp run on `target` (always after `--`). `env.ytDlpPath` is the program;
 * on Android it's Python, with the yt-dlp script in `env.ytDlpPrefix` and
 * `env.ytDlpEnv` added to the environment. YouTube's challenges need a
 * JavaScript runtime: `env.jsRuntimes` as yt-dlp takes it (Android: QuickJS),
 * or the Node at `env.jsRuntime` (the desktop app). `env.cacheDir`: where
 * yt-dlp keeps what it worked out (a phone is slow to work it out each time).
 * `env.codeDir` (Android): one yt-dlp is kept loaded and waiting, for a `song` (ytwarm.js).
 */
function run(env, args, target, { song = false, ...opts }, done) {
  const all = [...args];
  if (env.jsRuntimes) all.push('--js-runtimes', env.jsRuntimes);
  else if (env.jsRuntime) all.push('--js-runtimes', `node:${env.jsRuntime}`);
  if (env.cacheDir) all.push('--cache-dir', env.cacheDir);
  if (env.cookiesPath) all.push('--cookies', env.cookiesPath);
  all.push('--', target);
  const o = { windowsHide: true, ...opts };
  if (env.ytDlpEnv) o.env = { ...process.env, ...env.ytDlpEnv };
  const cold = () => execFile(env.ytDlpPath, [...scriptOf(env), ...all], o, done);
  if (!song || !runWarm(env, all, opts, done, cold)) cold();
}

/** yt-dlp -J --flat-playlist on `target` → { title, entries } or null. */
function flatList(target, env, limit) {
  return new Promise((resolve) => {
    const args = ['--ignore-config', ...UTF8, ...SPANISH, '--flat-playlist', '-J', '--ies', 'default,-generic', '--playlist-end', String(limit), '--no-warnings'];
    run(env, args, target, { timeout: 90_000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      let data;
      try { data = JSON.parse(stdout); } catch { return resolve(null); }
      if (data._type !== 'playlist' || !Array.isArray(data.entries)) return resolve(null);
      const entries = data.entries
        .filter((e) => e && typeof e === 'object' && !isUnavailable(e))
        .map((e) => ({
          id: String(e.id || '').slice(0, 100),
          url: typeof e.url === 'string' ? e.url.slice(0, 300) : '',
          title: String(e.title || '').slice(0, 300),
          duration: Number.isFinite(e.duration) ? e.duration : null,
          channel: String(e.channel || e.uploader || '').slice(0, 120) || null,
          channelUrl: typeof e.channel_url === 'string' && /^https:\/\/www\.youtube\.com\/channel\/UC[\w-]{22}$/.test(e.channel_url) ? e.channel_url : null,
          thumbnail: httpsThumb(e),
          followers: Number.isFinite(e.channel_follower_count) && e.channel_follower_count >= 0 ? e.channel_follower_count : null,
        }))
        .slice(0, limit);
      resolve({ title: String(data.title || 'Playlist').slice(0, 300), entries });
    });
  });
}

/** v1.13: one video's description (a podcast episode's notes), or null when yt-dlp failed. */
function description(id, env) {
  return new Promise((resolve) => {
    if (!ID_RE.test(String(id || ''))) { resolve(null); return; }
    const args = ['--ignore-config', ...UTF8, ...SPANISH, '--skip-download', '--no-playlist', '--ies', 'default,-generic', '--no-warnings', '-O', 'description'];
    run(env, args, `https://www.youtube.com/watch?v=${id}`, { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => resolve(err ? null : String(stdout)));
  });
}

/** Free text → up to `n` YouTube results (null when yt-dlp failed). */
async function search(query, env, n = 15) {
  const q = String(query || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200);
  if (!q) return [];
  const result = await flatList(`ytsearch${Math.max(1, Math.min(30, n))}:${q}`, env, n);
  return result ? result.entries : null;
}

// v1.13.1: YouTube's search filters ("Canales", "Listas de reproducción") and the ids each gives.
const SHOW_SEARCH = {
  channel: { sp: 'EgIQAg==', id: /^UC[\w-]{22}$/ },
  // A mix (RD…) or your own lists (UL, LL, WL) are not shows.
  playlist: { sp: 'EgIQAw==', id: /^(?!RD|UL|LL|WL)[\w-]{10,64}$/ },
};

/**
 * v1.13.1: shows on YouTube for some words: its channels (`kind` 'channel') or its
 * playlists ('playlist', where a show often keeps its whole episodes apart from the
 * clips) → up to `n` { id, title, channel, thumbnail, followers }, or null when
 * yt-dlp failed. A search of videos gave 20 of the same show, so a single result.
 */
async function searchShows(query, env, kind = 'channel', n = 12) {
  const how = SHOW_SEARCH[kind];
  if (!how) throw new Error('Tipo de búsqueda no válido.');
  const q = String(query || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200);
  if (!q) return [];
  const u = new URL('https://www.youtube.com/results');
  u.searchParams.set('search_query', q);
  u.searchParams.set('sp', how.sp);
  const result = await flatList(u.toString(), env, Math.max(1, Math.min(20, n)));
  // A playlist search puts the channel first too: only what was asked for.
  return result ? result.entries.filter((e) => how.id.test(e.id) && (kind !== 'playlist' || !SHOW_SEARCH.channel.id.test(e.id))) : null;
}

/** Newest uploads of a channel (its videos tab, not its home page). */
function latestEntries(channelUrl, env, n = 15) {
  const u = new URL(channelUrl);
  if (/^\/(@[^/]+|channel\/[^/]+)\/?$/.test(u.pathname)) u.pathname = `${u.pathname.replace(/\/$/, '')}/videos`;
  return flatList(u.toString(), env, n);
}

module.exports = { run, warm, youTubeUrl, flatList, search, searchShows, latestEntries, description, isUnavailable, GONE_TITLE, isId: (id) => ID_RE.test(String(id || '')) };
