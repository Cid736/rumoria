// The phone's yt-dlp: one loaded and waiting (ytwarm.js, ytworker.py), and the
// address asked first the way that needs no JavaScript.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { zip } = require('../../scripts/android-prepare');
const ytwarm = require('../../server/lib/ytwarm');
const { run } = require('../../server/lib/ytdlp');

const PY = ['python3', 'python'].find((p) => { const r = spawnSync(p, ['--version'], { encoding: 'utf8' }); return r.status === 0 && /Python 3/.test(r.stdout); });
const go = (env, args, opts = {}) => new Promise((resolve) => { run(env, args, 'target', { timeout: 20_000, song: true, ...opts }, (err, out, errOut) => resolve({ err, out: String(out), errOut: String(errOut) })); });

test('a waiting yt-dlp: same arguments, output and exit code; a new version is noticed; broken, the old way', { skip: !PY && 'no Python' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rum-warm-'));
  const script = path.join(dir, 'yt-dlp');
  // Says how it was run: loaded by the worker (from the unpacked folder) or as a script.
  const fake = (version) => zip([
    { name: '__main__.py', data: Buffer.from('import yt_dlp\nyt_dlp.main()\n') },
    { name: 'yt_dlp/__init__.py', data: Buffer.from(`import sys, json, time\ndef main(argv=None):\n    a = argv if argv is not None else sys.argv[1:]\n    if '--sleep' in a: time.sleep(30)\n    print(json.dumps({'v': ${version}, 'warm': 'code' in __file__, 'args': a}))\n    sys.stderr.write('aviso')\n    sys.exit(3 if '--fail' in a else 0)\n`) },
  ]);
  const env = { ytDlpPath: PY, ytDlpPrefix: [script], codeDir: path.join(dir, 'code') };
  try {
    fs.writeFileSync(script, fake(1));
    assert.deepEqual(JSON.parse((await go(env, ['-J'])).out), { v: 1, warm: false, args: ['-J', '--', 'target'] }, 'none waiting: as always');
    ytwarm.warm(env);
    const a = await go(env, ['-J', 'ñ "x"\n']);
    assert.deepEqual(JSON.parse(a.out), { v: 1, warm: true, args: ['-J', 'ñ "x"\n', '--', 'target'] });
    assert.equal(a.err, null);
    const other = JSON.parse((await go(env, [], { song: false })).out);
    assert.deepEqual([other.v, other.warm], [1, true], 'not a song: apart, from the unpacked copy');
    ytwarm.warm(env);
    const b = await go(env, ['--fail']);
    assert.equal(b.err.code, 3);
    assert.equal(b.errOut, 'aviso');
    ytwarm.warm(env);
    assert.ok((await go(env, ['--sleep'], { timeout: 1500 })).err, 'the time limit holds');

    ytwarm.warm(env);
    fs.writeFileSync(script, fake(22));
    assert.equal(JSON.parse((await go(env, [])).out).v, 22, 'brought up to date: never the old one');
    ytwarm._stop();
    ytwarm.warm(env);
    assert.deepEqual([JSON.parse((await go(env, [])).out)].map((r) => [r.v, r.warm]), [[22, true]]);

    // The worker can't unpack it (its folder is a file): run as always.
    ytwarm._stop();
    fs.writeFileSync(path.join(dir, 'nofolder'), '');
    const broken = { ...env, codeDir: path.join(dir, 'nofolder') };
    ytwarm.warm(broken);
    assert.equal(JSON.parse((await go(broken, [])).out).warm, false);
  } finally {
    ytwarm._stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('on the PC nothing waits', () => {
  ytwarm.warm({ ytDlpPath: 'yt-dlp' });
  assert.equal(ytwarm._waiting(), false);
});

test('on a phone: first without JavaScript, then the full way; after three failures only the full way', async () => {
  const childProcess = require('child_process');
  const real = childProcess.execFile;
  const js = [];
  let works = true;
  childProcess.execFile = (bin, args, opts, cb) => {
    const full = args.includes('--js-runtimes');
    js.push(full);
    setImmediate(() => (full || works ? cb(null, JSON.stringify({ title: 'T', url: 'https://a.googlevideo.com/x', ext: 'm4a' }), '') : cb(new Error('no'), '', 'ERROR')));
  };
  const paths = ['../../server/lib/ytdlp', '../../server/lib/stream'].map((p) => require.resolve(p));
  const kept = paths.map((p) => require.cache[p]);
  paths.forEach((p) => delete require.cache[p]);
  const id = (c) => c.repeat(11);
  try {
    const stream = require('../../server/lib/stream');
    const phone = { ytDlpPath: 'python', ytDlpPrefix: ['/x/yt-dlp'], jsRuntimes: 'quickjs:/x/qjs' };
    const did = async (...a) => { js.length = 0; await stream.resolve(...a); return [...js]; };
    assert.deepEqual(await did(id('A'), phone), [false]);
    assert.deepEqual(await did(id('A'), phone, { fresh: true }), [true], 'trying again: the full way');
    assert.deepEqual(await did(id('B'), { ...phone, cookiesPath: '/c' }), [true]);
    assert.deepEqual(await did(id('C'), { ytDlpPath: 'yt-dlp', jsRuntime: '/node' }), [true], 'the PC, as it was');
    works = false;
    for (const c of ['D', 'E', 'F']) assert.deepEqual(await did(id(c), phone), [false, true]);
    assert.deepEqual(await did(id('G'), phone), [true]);
  } finally {
    childProcess.execFile = real;
    paths.forEach((p, i) => { if (kept[i]) require.cache[p] = kept[i]; else delete require.cache[p]; });
  }
});
