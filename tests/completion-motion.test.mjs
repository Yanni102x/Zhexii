import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fadeCompletedTask } from '../src/lib/completionMotion.ts';

test('completion fades and collapses a mounted task in 220ms and releases the animation', async () => {
  let cancelled = false;
  let options;
  let frames;
  await fadeCompletedTask({ isConnected: true, getBoundingClientRect: () => ({ height: 64 }), animate: (next, config) => {
    frames = next; options = config;
    return { finished: Promise.resolve(), cancel: () => { cancelled = true; } };
  } });
  assert.equal(options.duration, 220);
  assert.equal(frames[0].height, '64px');
  assert.equal(frames[1].opacity, 0);
  assert.equal(frames[1].height, '0px');
  assert.equal(cancelled, true);
});

test('reduced motion, detached rows and older animation APIs never delay completion', async () => {
  const old = globalThis.matchMedia;
  let calls = 0;
  globalThis.matchMedia = () => ({ matches: true });
  try { await fadeCompletedTask({ isConnected: true, animate: () => { calls++; } }); }
  finally { if (old) globalThis.matchMedia = old; else delete globalThis.matchMedia; }
  await fadeCompletedTask(null);
  await fadeCompletedTask({ isConnected: false });
  await fadeCompletedTask({ isConnected: true });
  assert.equal(calls, 0);
});
