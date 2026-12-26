// On the phone, one yt-dlp already loaded and waiting (ytworker.py), so a song
// doesn't wait for Python to start and load it. Each one does a single run and
// ends; another is made ready after it. It leaves after five minutes unused.
// It's kept for songs: the rest runs apart, from the unpacked (compiled) copy.
// Only where yt-dlp is a Python script (`env.ytDlpPrefix`: Android).
const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');

const WORKER = path.join(__dirname, 'ytworker.py');
const NOT_READY = 97;
const IDLE_MS = 5 * 60_000;
const NEXT_MS = 800;       // the one just used gets the processor first
const MAX_FAILS = 3;
const MAX_BUFFER = 32 * 1024 * 1024;

let spare = null;          // { child, stamp, done, idle }
let nextTimer = null;
let fails = 0;

const usable = (env) => Boolean(env && Array.isArray(env.ytDlpPrefix) && env.ytDlpPrefix.length === 1 && env.codeDir && fails < MAX_FAILS);

/** Which yt-dlp it is: it's replaced when it's brought up to date. */
function stampOf(file) {
  try { const s = fs.statSync(file); return `v${s.size}-${Math.round(s.mtimeMs)}`; } catch { return null; }
}

/** What to run without a waiting one: the unpacked copy if it's there, else the zip. */
function scriptOf(env) {
  const prefix = (env && env.ytDlpPrefix) || [];
  if (!usable(env)) return prefix;
  const file = path.join(env.codeDir, String(stampOf(prefix[0])), '__main__.py');
  return fs.existsSync(file) ? [file] : prefix;
}

function drop(s) {
  clearTimeout(s.idle);
  if (spare === s) spare = null;
}

/** One made ready, if there isn't. */
function warm(env) {
  if (!usable(env)) return;
  const stamp = stampOf(env.ytDlpPrefix[0]);
  if (!stamp) return;
  if (spare) {
    if (spare.stamp === stamp) { spare.idle.refresh(); return; }
    const old = spare; drop(old); old.child.kill();
  }
  const s = { child: null, stamp, done: null, idle: null };
  s.child = childProcess.execFile(env.ytDlpPath, [WORKER, env.ytDlpPrefix[0], env.codeDir, stamp],
    { windowsHide: true, maxBuffer: MAX_BUFFER, env: { ...process.env, ...env.ytDlpEnv } }, (err, stdout, stderr) => {
      drop(s);
      if (err && err.code === NOT_READY) fails += 1; else if (s.done) fails = 0;
      if (s.done) s.done(err, stdout, stderr);
    });
  if (s.child.stdin) s.child.stdin.on('error', () => { /* it ended: its callback says so */ });
  s.idle = setTimeout(() => { drop(s); s.child.kill(); }, IDLE_MS);
  s.idle.unref();
  spare = s;
}

/**
 * Runs yt-dlp with `args` in the one that's waiting. False when there's none
 * (the caller runs it as always); `again` is called if it turned out not to work.
 */
function runWarm(env, args, { timeout = 0 } = {}, done, again) {
  if (!usable(env)) return false;
  const s = spare;
  const ok = s && s.child.stdin && s.stamp === stampOf(env.ytDlpPrefix[0]);
  if (ok) {
    drop(s);
    const timer = timeout ? setTimeout(() => s.child.kill(), timeout) : null;
    s.done = (err, stdout, stderr) => {
      clearTimeout(timer);
      if (err && err.code === NOT_READY) again(); else done(err, stdout, stderr);
    };
    s.child.stdin.end(`${JSON.stringify(args)}\n`);
  }
  if (!nextTimer) {
    nextTimer = setTimeout(() => { nextTimer = null; warm(env); }, NEXT_MS);
    nextTimer.unref();
  }
  return Boolean(ok);
}

module.exports = { warm, runWarm, scriptOf, _stop: () => { clearTimeout(nextTimer); nextTimer = null; fails = 0; if (spare) { const s = spare; drop(s); s.child.kill(); } }, _waiting: () => Boolean(spare) };
