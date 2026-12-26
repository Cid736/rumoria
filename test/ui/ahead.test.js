// A song you may be about to play is looked up a moment before.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareSoon } from '../../src/lib/ahead.js';
import { usePerf } from '../../src/store/perf.js';

describe('prepareSoon', () => {
  beforeEach(() => { vi.useFakeTimers(); usePerf.setState({ profile: 'mid' }); });
  afterEach(() => { vi.useRealTimers(); });
  const ok = () => vi.fn(async () => ({ ok: true }));

  it('asks once, after the pause', async () => {
    const post = ok();
    prepareSoon('aaaaaaaaaaa', 300, post);
    expect(post).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    prepareSoon('aaaaaaaaaaa', 300, post);
    await vi.advanceTimersByTimeAsync(300);
    expect(post.mock.calls).toEqual([['/api/stream/prepare?id=aaaaaaaaaaa&maybe=1']]);
  });
  it('not if the mouse left first, nor on Recursos mínimos', async () => {
    const post = ok();
    prepareSoon('bbbbbbbbbbb', 300, post)();
    usePerf.setState({ profile: 'min' });
    prepareSoon('ccccccccccc', 300, post);
    await vi.advanceTimersByTimeAsync(1000);
    expect(post).not.toHaveBeenCalled();
  });
  it('asks again if the server was busy', async () => {
    const post = vi.fn(async () => ({ ok: false }));
    for (let i = 0; i < 2; i++) { prepareSoon('ddddddddddd', 300, post); await vi.advanceTimersByTimeAsync(300); }
    expect(post).toHaveBeenCalledTimes(2);
  });
});
