// Searching and starting sooner: the search asked straight to YouTube (yt-dlp
// only when that fails), and the song you're waiting for before those looked up ahead.
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');
const { startApp, fakeYouTube } = require('../helpers');
const { quickSearch, _parse, _reset } = require('../../server/lib/ytsearch');

const CHANNEL = 'UCiMhD4jzUqG-IgPzUmmytRQ';
const video = (id, title, extra = {}) => ({ videoRenderer: {
  videoId: id, title: { runs: [{ text: title }] }, lengthText: { simpleText: '1:02:26' },
  ownerText: { runs: [{ text: 'Queen Official', navigationEndpoint: { browseEndpoint: { browseId: CHANNEL } } }] },
  thumbnail: { thumbnails: [{ url: `https://i.ytimg.com/vi/${id}/hq720.jpg`, width: 720 }, { url: `https://i.ytimg.com/vi/${id}/hq.jpg`, width: 360 }] }, ...extra } });
const page = (...items) => ({ contents: { twoColumnSearchResultsRenderer: { primaryContents: { sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: items } }] } } } } });
const answers = (status, body, headers = {}) => { const get = async (url, opts) => { get.calls.push([url, opts]); return { status, headers, url, stream: Readable.from([Buffer.from(body)]) }; }; get.calls = []; return get; };

test('YouTube\'s results: same fields as yt-dlp, in order; anything else left out', () => {
  const r = _parse(page(video('fJ9rUzIMcZQ', 'Bohemian Rhapsody'), { adSlotRenderer: {} }, video('../../../etc', 'bad id'), video('rFZHOHl-L8A', 'En directo', { lengthText: undefined }), video('fJ9rUzIMcZQ', 'repeated')));
  assert.deepEqual(r.map((e) => e.id), ['fJ9rUzIMcZQ', 'rFZHOHl-L8A']);
  assert.deepEqual(r[0], { id: 'fJ9rUzIMcZQ', url: 'https://www.youtube.com/watch?v=fJ9rUzIMcZQ', title: 'Bohemian Rhapsody', duration: 3746, channel: 'Queen Official', channelUrl: `https://www.youtube.com/channel/${CHANNEL}`, thumbnail: 'https://i.ytimg.com/vi/fJ9rUzIMcZQ/hq.jpg', followers: null });
  assert.equal(r[1].duration, null);
  assert.equal(_parse({ error: {} }), null);
});

test('the search: compressed, the words only in the body, kept for a while', async () => {
  _reset();
  const get = answers(200, zlib.gzipSync(JSON.stringify(page(video('fJ9rUzIMcZQ', 'A'), video('rFZHOHl-L8A', 'B')))), { 'content-encoding': 'gzip' });
  assert.equal((await quickSearch('queen & "x"\n', 1, { get })).length, 1);
  assert.equal((await quickSearch('queen & "x"', 20, { get })).length, 2);
  assert.equal(get.calls.length, 1, 'asked once');
  assert.equal(new URL(get.calls[0][0]).hostname, 'youtubei.googleapis.com');
  assert.equal(JSON.parse(get.calls[0][1].body).query, 'queen & "x"');
});

test('failing: null (yt-dlp then); refused, or twice in a row, it rests two minutes', async () => {
  let t = 1_000_000;
  const now = () => t;
  _reset();
  const bad = answers(200, '<html>');
  assert.equal(await quickSearch('a', 5, { get: bad, now }), null);
  assert.equal(await quickSearch('b', 5, { get: bad, now }), null);
  assert.equal(await quickSearch('c', 5, { get: bad, now }), null);
  assert.equal(bad.calls.length, 2, 'the third one not even asked');
  _reset();
  const no = answers(403, 'Sorry');
  await quickSearch('a', 5, { get: no, now });
  await quickSearch('b', 5, { get: no, now });
  assert.equal(no.calls.length, 1);
  t += 2 * 60_000;
  assert.equal((await quickSearch('b', 5, { get: answers(200, JSON.stringify(page(video('fJ9rUzIMcZQ', 'A')))), now })).length, 1, 'back again');
  _reset();
});

test('routes: straight to YouTube first, yt-dlp when it says nothing', async () => {
  let quick = [{ id: 'fJ9rUzIMcZQ', title: 'Rápida', channel: 'Q', duration: 200 }];
  const yt = fakeYouTube({ quickSearch: async () => quick });
  const app = await startApp({ yt });
  try {
    assert.equal((await app.call('GET', '/api/search?q=hola')).data.results[0].title, 'Rápida');
    assert.equal((await app.call('GET', '/api/find?q=hola&d=200')).data.id, 'fJ9rUzIMcZQ');
    assert.equal(yt.calls.filter((c) => c[0] === 'search').length, 0);
    quick = null;
    assert.match((await app.call('GET', '/api/search?q=hola')).data.results[0].title, /Official Audio/);
    assert.equal((await app.call('GET', '/api/find?q=otra')).status, 200);
    assert.equal(yt.calls.filter((c) => c[0] === 'search').length, 2);
  } finally { await app.close(); }
});

test('the song you play goes before those looked up ahead', async () => {
  const childProcess = require('child_process');
  const real = childProcess.execFile;
  const runs = [];
  childProcess.execFile = (bin, args, opts, cb) => { runs.push({ id: args.at(-1).slice(-11), cb }); };
  const paths = ['../../server/lib/ytdlp', '../../server/lib/stream'].map((p) => require.resolve(p));
  const kept = paths.map((p) => require.cache[p]);
  paths.forEach((p) => delete require.cache[p]);
  const tick = () => new Promise((r) => { setImmediate(r); });
  try {
    const stream = require('../../server/lib/stream');
    const env = { ytDlpPath: 'yt-dlp' };
    const [A, B, C, D, E] = ['A', 'B', 'C', 'D', 'E'].map((x) => x.repeat(11));
    for (const id of [A, B, C, D]) stream.prepare(id, env);
    await tick();
    assert.deepEqual(runs.map((r) => r.id), [A, B], 'ahead: never the last place');
    assert.equal(stream.prepare(E, env, { maybe: true }), false, 'a maybe is left out when busy');
    const played = stream.resolve(D, env, { urgent: true });
    await tick();
    assert.deepEqual(runs.map((r) => r.id), [A, B, D], 'the one played, at once');
    const done = (r) => r.cb(null, JSON.stringify({ title: r.id, url: 'https://a.googlevideo.com/x', ext: 'm4a' }), '');
    done(runs[2]);
    assert.equal((await played).title, D);
    await tick();
    assert.equal(runs.length, 3);
    done(runs[0]);
    await tick(); await tick();
    assert.equal(runs[3].id, C, 'then the rest');
    done(runs[1]); done(runs[3]);
  } finally {
    childProcess.execFile = real;
    paths.forEach((p, i) => { if (kept[i]) require.cache[p] = kept[i]; else delete require.cache[p]; });
  }
});

const { quickList } = require('../../server/lib/ytsearch');
const lockup = (contentId, title, kind = 'VIDEO', time = '3:20') => ({ lockupViewModel: {
  contentId, contentType: `LOCKUP_CONTENT_TYPE_${kind}`,
  contentImage: { thumbnailViewModel: { image: { sources: [{ url: `https://i.ytimg.com/vi/${contentId}/a.jpg`, width: 336 }] }, overlays: [{ thumbnailBottomOverlayViewModel: { badges: [{ thumbnailBadgeViewModel: { text: time } }] } }] } },
  metadata: { lockupMetadataViewModel: { title: { content: title }, metadata: { contentMetadataViewModel: { metadataRows: [{ metadataParts: [{ text: { content: 'DJ ' } }] }] } } } } } });
const PL = 'PLzuFY9Ixj9Z6nf7z6t5YmPDTLBgksk8Ts';
const vid = (n) => `v${String(n).padStart(10, '0')}`;

test('lists straight from YouTube: a playlist, a search of playlists, a mix by pages', async () => {
  _reset();
  const pl = answers(200, JSON.stringify(page(lockup('kJQP7kiw5Fk', 'Uno'), lockup(PL, 'a list', 'PLAYLIST'), lockup('rFZHOHl-L8A', '[Private video]'))));
  const a = await quickList(`https://www.youtube.com/playlist?list=${PL}`, 80, { get: pl });
  assert.deepEqual(a.entries, [{ id: 'kJQP7kiw5Fk', url: 'https://www.youtube.com/watch?v=kJQP7kiw5Fk', title: 'Uno', duration: 200, channel: 'DJ', channelUrl: null, thumbnail: 'https://i.ytimg.com/vi/kJQP7kiw5Fk/a.jpg', followers: null }]);
  assert.equal(JSON.parse(pl.calls[0][1].body).browseId, `VL${PL}`);
  const b = await quickList('https://www.youtube.com/results?search_query=rock%20%26%20roll&sp=EgIQAw%3D%3D', 10, { get: pl });
  assert.deepEqual(b.entries.map((e) => e.id), [PL]);

  const asked = [];
  const get = async (url, opts) => {
    const q = JSON.parse(opts.body); asked.push(q);
    const from = asked.length === 1 ? 0 : 24;
    const items = Array.from({ length: 25 }, (_, i) => ({ playlistPanelVideoRenderer: video(vid(from + i), `S${from + i}`).videoRenderer }));
    return { status: 200, headers: {}, stream: Readable.from([Buffer.from(JSON.stringify({ contents: { twoColumnWatchNextResults: { playlist: { playlist: { contents: items } }, results: page(lockup('kJQP7kiw5Fk', 'beside it')) } } }))]) };
  };
  const m = await quickList(`https://www.youtube.com/watch?v=${vid(0)}&list=RD${vid(0)}`, 40, { get });
  assert.deepEqual(m.entries.map((e) => e.id), Array.from({ length: 40 }, (_, i) => vid(i)));
  assert.deepEqual(asked.map((q) => [q.videoId, q.playlistId]), [[vid(0), `RD${vid(0)}`], [vid(24), `RD${vid(0)}`]]);
});

test('lists it leaves to yt-dlp: long ones, other targets, when refused', async () => {
  _reset();
  const get = answers(200, '{}');
  for (const [t, n] of [[`https://www.youtube.com/playlist?list=${PL}`, 500], ['https://www.youtube.com/@canal/videos', 30], ['https://evil.example/playlist?list=PLaaaaaaaaaaaa', 10], ['https://www.youtube.com/playlist?list=LL', 10], ['x', 5]]) assert.equal(await quickList(t, n, { get }), null);
  assert.equal(get.calls.length, 0);
  const no = answers(429, '');
  assert.equal(await quickList(`https://www.youtube.com/playlist?list=${PL}`, 50, { get: no }), null);
  assert.equal(await quickSearch('x', 5, { get: no }), null);
  assert.equal(no.calls.length, 1, 'the rest is shared');
  _reset();
});

test('routes: Explorar reads its lists quickly, and one by one with yt-dlp if it must', async () => {
  let running = 0;
  let most = 0;
  const yt = fakeYouTube({
    quickList: async (target) => (target.includes('/results') ? { entries: ['a', 'b', 'c'].map((x) => ({ id: `PL${x.repeat(20)}` })) } : null),
    flatList: async (target) => { running += 1; most = Math.max(most, running); await new Promise((r) => { setTimeout(r, 20); }); running -= 1; return { entries: Array.from({ length: 12 }, (_, i) => ({ id: vid(target.charCodeAt(target.length - 1) * 100 + i), title: `Song ${i}`, duration: 200 })) }; },
  });
  const app = await startApp({ yt });
  try {
    const { lists } = (await app.call('GET', '/api/browse')).data;
    const one = (await app.call('GET', `/api/browse/${lists.find((l) => l.group !== 'radio').id}`)).data;
    assert.equal(one.tracks.length, 36);
    assert.equal(most, 1);
  } finally { await app.close(); }
});

test('a kept connection is used again; one the server closed meanwhile is replaced', async () => {
  const https = require('node:https');
  const { EventEmitter } = require('node:events');
  const netfetch = require('../../server/lib/netfetch');
  const real = https.request;
  let n = 0;
  https.request = (u, opts, cb) => {
    assert.equal(opts.agent, netfetch._agents.https);
    assert.equal(opts.lookup, netfetch.publicLookup, 'public addresses only, as always');
    const req = new EventEmitter();
    const turn = ++n;
    req.reusedSocket = turn === 1;
    req.end = () => setImmediate(() => {
      if (turn === 1) { req.emit('error', Object.assign(new Error('x'), { code: 'ECONNRESET' })); return; }
      const res = Readable.from([Buffer.from('ok')]); res.statusCode = 200; res.headers = {}; res.socket = new EventEmitter(); res.setTimeout = () => {};
      cb(res);
    });
    return req;
  };
  try { assert.equal(await netfetch.text('https://example.com/'), 'ok'); assert.equal(n, 2); } finally { https.request = real; }
});
