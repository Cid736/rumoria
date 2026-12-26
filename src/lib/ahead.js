// A song you may be about to play (a search's first result, the one the mouse
// rests on): its address is looked up a moment before, so it starts sooner.
// Never on "Recursos mínimos"; the server leaves it out when it's busy.
import { api, urls } from '../api.js';
import { PROFILES, usePerf } from '../store/perf.js';

const REST_MS = 300;
const AGAIN_MS = 10 * 60_000;
const asked = new Map(); // id -> when

/** Looks `id` up after `ms`, unless the function it returns is called first. */
export function prepareSoon(id, ms = REST_MS, post = api.post) {
  if (!id) return undefined;
  const timer = setTimeout(() => {
    if (!(PROFILES[usePerf.getState().profile] || PROFILES.mid).prefetch) return;
    if (Date.now() - (asked.get(id) || 0) < AGAIN_MS) return;
    if (asked.size > 500) asked.clear();
    asked.set(id, Date.now());
    post(urls.prepare(id, true)).then((r) => { if (!r || !r.ok) asked.delete(id); }).catch(() => asked.delete(id));
  }, ms);
  return () => clearTimeout(timer);
}
