import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  WIP_STALE_MS,
  runSdlc,
  mintRunId,
} from '../sdlc/bindings/gh-issue/sdlc.mjs';
import {
  throwsSdlc,
} from './sdlc-helpers.mjs';

describe('mintRunId', () => {
  it('formats dispatch-<yyyymmdd>-<hhmm>-<hex4> from a fixed clock + hex', () => {
    const now = new Date(Date.UTC(2026, 6, 10, 1, 22));
    assert.equal(mintRunId(now, '46d3'), 'dispatch-20260710-0122-46d3');
  });

  it('zero-pads month, day, hour, and minute', () => {
    const now = new Date(Date.UTC(2026, 0, 3, 4, 5));
    assert.equal(mintRunId(now, 'abcd'), 'dispatch-20260103-0405-abcd');
  });

  it('mints a 4-hex-char suffix by default', () => {
    assert.match(mintRunId(new Date(Date.UTC(2026, 6, 10, 1, 22))), /^dispatch-20260710-0122-[0-9a-f]{4}$/);
  });
});

describe('usage', () => {
  it('prints usage with no command', () => {
    const logs = [];
    runSdlc([], { log: (m) => logs.push(m) });
    assert.ok(logs.join('\n').includes('deterministic SDLC pipeline'));
  });

  it('rejects an unknown command', () => {
    throwsSdlc(() => runSdlc(['frobnicate'], { log: () => {} }), /unknown command/);
  });

  it('WIP_STALE_MS is two hourly cycles', () => {
    assert.equal(WIP_STALE_MS, 2 * 60 * 60 * 1000);
  });
});
