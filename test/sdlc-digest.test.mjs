import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  computeDigest,
} from '../sdlc/bindings/gh-issue/sdlc.mjs';

describe('computeDigest', () => {
  const issues = [
    { number: 20, labels: ['stage:queued'] },
    { number: 21, labels: ['stage:build'] },
    { number: 22, labels: ['stage:build', 'sdlc:needs-human'] },
    { number: 23, labels: ['stage:design', 'sdlc:hold'] },
  ];

  it('tallies depths and parked/hold lists', () => {
    const d = computeDigest(issues);
    assert.equal(d.depths.build, 2);
    assert.equal(d.depths.queued, 1);
    assert.deepEqual(d.parked, [22]);
    assert.deepEqual(d.hold, [23]);
  });

  it('diffs arrivals and departures against a prior snapshot', () => {
    const d = computeDigest(issues, [20, 21, 99]);
    assert.deepEqual(d.arrivals, [22, 23]);
    assert.deepEqual(d.departures, [99]);
  });

  it('reports no diff when no prior snapshot given', () => {
    assert.equal(computeDigest(issues).arrivals, null);
  });

  it('reports parked/hold deltas as unchanged when the prior lists match', () => {
    const d = computeDigest(issues, { current: [20, 21, 22, 23], parked: [22], hold: [23] });
    assert.deepEqual(d.parkedDelta, { added: [], removed: [], changed: false });
    assert.deepEqual(d.holdDelta, { added: [], removed: [], changed: false });
  });

  it('reports parked/hold additions and removals against the prior lists', () => {
    const d = computeDigest(issues, { current: [21, 22, 99], parked: [99], hold: [] });
    assert.deepEqual(d.parkedDelta, { added: [22], removed: [99], changed: true });
    assert.deepEqual(d.holdDelta, { added: [23], removed: [], changed: true });
  });

  it('treats a legacy array prev as current-numbers-only (no parked/hold delta)', () => {
    const d = computeDigest(issues, [20, 21, 99]);
    assert.equal(d.parkedDelta, null);
    assert.equal(d.holdDelta, null);
    assert.deepEqual(d.arrivals, [22, 23]);
  });
});
