import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import fs from 'fs';

import {
  runSdlc,
  computeSweep,
  computeSweepAck,
  BLOCKED_LABEL,
} from '../sdlc/bindings/gh-issue/sdlc.mjs';
import {
  fakeExec,
  graphqlKey,
  graphqlPage,
} from './sdlc-helpers.mjs';

describe('computeSweep (edge-based, #27)', () => {
  // The issue's demo graph: B←A, C←A, C←B. Prose in bodies is deliberately
  // misleading and must be ignored.
  const A = 10;
  const B = 30;
  const C = 31;
  const openAfterA = [
    { number: B, title: 'B', labels: [BLOCKED_LABEL], blockedBy: [{ number: A, state: 'CLOSED' }] },
    { number: C, title: 'C', labels: [BLOCKED_LABEL], blockedBy: [{ number: A, state: 'CLOSED' }, { number: B, state: 'OPEN' }] },
    { number: 32, title: 'unrelated', labels: [], body: 'None depends on #10' },
  ];
  const closedA = [
    { number: A, closedAt: '2026-07-10T00:00:00Z', title: 'A', blocking: [{ number: B, state: 'OPEN' }, { number: C, state: 'OPEN' }] },
  ];

  it('closed issue → its OPEN blocking targets; flips only those with no remaining open blocker', () => {
    const { items, closedIssues, empty } = computeSweep(closedA, openAfterA);
    assert.equal(empty, false);
    assert.deepEqual(closedIssues, [A]);
    assert.equal(items.length, 1);
    assert.equal(items[0].number, A);
    assert.deepEqual(
      items[0].dependents.map((d) => ({ number: d.number, blocked: d.blocked, flip: d.flip, remaining: d.remainingBlockers })),
      [
        { number: B, blocked: true, flip: true, remaining: [] },
        { number: C, blocked: true, flip: false, remaining: [B] },
      ],
    );
    // #32 mentions #10 in prose — no edge, so it is not a dependent.
    assert.ok(!items[0].dependents.some((d) => d.number === 32));
  });

  it('cascades: closing B then flips C', () => {
    const closedB = [{ number: B, closedAt: '2026-07-11T00:00:00Z', title: 'B', blocking: [{ number: C, state: 'OPEN' }] }];
    const openAfterB = [
      { number: C, title: 'C', labels: [BLOCKED_LABEL], blockedBy: [{ number: A, state: 'CLOSED' }, { number: B, state: 'CLOSED' }] },
    ];
    const { items } = computeSweep(closedB, openAfterB);
    assert.deepEqual(items[0].dependents.map((d) => [d.number, d.flip]), [[C, true]]);
  });

  it('a hand-closed issue cascades the same as a PR-closed one (no PR involved)', () => {
    const { items } = computeSweep(
      [{ number: 5, closedAt: '2026-07-10T00:00:00Z', blocking: [{ number: 6, state: 'OPEN' }] }],
      [{ number: 6, blockedBy: [{ number: 5, state: 'CLOSED' }] }],
    );
    assert.deepEqual(items[0].dependents.map((d) => [d.number, d.flip]), [[6, true]]);
  });

  it('is clear when the closed issues blocked nothing open', () => {
    const r = computeSweep(
      [{ number: 7, closedAt: '2026-07-10T00:00:00Z', blocking: [{ number: 8, state: 'CLOSED' }] }],
      [],
    );
    assert.equal(r.empty, true);
    assert.deepEqual(r.items, []);
  });

  it('ignores a blocking target missing from the open snapshot (closed since)', () => {
    const r = computeSweep(closedA, [openAfterA[1]]); // only C in the snapshot
    assert.deepEqual(r.items[0].dependents.map((d) => d.number), [C]);
  });

  it('skips issues already in sweptIssues (idempotent)', () => {
    assert.equal(computeSweep(closedA, openAfterA, { sweptIssues: [A] }).empty, true);
  });

  it('skips issues closed at/before the sinceMs cutoff (bounded window)', () => {
    const cutoff = new Date('2026-07-10T12:00:00Z').getTime();
    assert.equal(computeSweep(closedA, openAfterA, { sinceMs: cutoff }).empty, true);
    const earlier = new Date('2026-07-09T00:00:00Z').getTime();
    assert.equal(computeSweep(closedA, openAfterA, { sinceMs: earlier }).empty, false);
  });

  it('accepts object-form labels and raw GraphQL connections', () => {
    const { items } = computeSweep(
      [{ number: A, closedAt: '2026-07-10T00:00:00Z', blocking: { nodes: [{ number: 40, state: 'OPEN' }] } }],
      [{ number: 40, title: 'x', labels: [{ name: BLOCKED_LABEL }], blockedBy: { nodes: [{ number: A, state: 'CLOSED' }] } }],
    );
    assert.deepEqual(items[0].dependents, [{ number: 40, title: 'x', blocked: true, remainingBlockers: [], flip: true }]);
  });
});

describe('computeSweepAck', () => {
  const closed = [
    { number: 500, closedAt: '2026-07-10T00:00:00Z' },
    { number: 501, closedAt: '2026-07-08T00:00:00Z' },
  ];

  it('marks all in-window closes and reports the newly-acked ones', () => {
    const { nextSwept, newlyAcked } = computeSweepAck(closed, { sweptIssues: [500] });
    assert.deepEqual([...nextSwept].sort(), [500, 501]);
    assert.deepEqual(newlyAcked, [501]);
  });

  it('excludes closes at/before the sinceMs cutoff from the marker', () => {
    const cutoff = new Date('2026-07-09T00:00:00Z').getTime();
    const { nextSwept, newlyAcked } = computeSweepAck(closed, { sinceMs: cutoff });
    assert.deepEqual(nextSwept, [500]);
    assert.deepEqual(newlyAcked, [500]);
  });

  it('drops prior swept issues no longer in the fetched list (bounded marker)', () => {
    const { nextSwept } = computeSweepAck(closed, { sweptIssues: [400, 500] });
    assert.ok(!nextSwept.includes(400));
    assert.deepEqual([...nextSwept].sort(), [500, 501]);
  });

  it('is a no-op ack when everything in the window is already swept', () => {
    const { nextSwept, newlyAcked } = computeSweepAck(closed, { sweptIssues: [500, 501] });
    assert.deepEqual([...nextSwept].sort(), [500, 501]);
    assert.deepEqual(newlyAcked, []);
  });
});

describe('runSdlc sweep (edge-based)', () => {
  const closedGraph = graphqlPage([
    { number: 10, title: 'A', state: 'CLOSED', closedAt: '2026-07-10T00:00:00Z', blocking: [{ number: 30, state: 'OPEN' }, { number: 31, state: 'OPEN' }] },
  ]);
  const openGraph = graphqlPage([
    { number: 30, title: 'B', labels: [BLOCKED_LABEL], blockedBy: [{ number: 10, state: 'CLOSED' }] },
    { number: 31, title: 'C', labels: [BLOCKED_LABEL], blockedBy: [{ number: 10, state: 'CLOSED' }, { number: 30, state: 'OPEN' }] },
  ]);

  it('lists closed issues → dependents with flip/still-blocked verdicts; --ack persists by issue number', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-sweep-test-'));
    const statePath = path.join(dir, 'last-sweep.json');
    try {
      const gh = fakeExec({ [graphqlKey('CLOSED')]: closedGraph, [graphqlKey('OPEN')]: openGraph });
      const logs = [];
      // No window: the canned close is in the past.
      runSdlc(['sweep', '--state', statePath, '--window', 'x'], { gh, git: fakeExec(), log: (m) => logs.push(m) });
      const out = logs.join('\n');
      assert.ok(out.includes('closed #10 (2026-07-10T00:00:00Z) A'));
      assert.ok(out.includes('dependent #30 [unblocked — blocked → ready] B'));
      assert.ok(out.includes('dependent #31 [still blocked by #30] C'));
      // Read-only: no issue writes; and no bodies requested (a closed backlog's bodies run to MBs).
      assert.equal(gh.calls.some((c) => c[0] === 'issue'), false);
      assert.ok(!gh.calls.some((c) => c.some((a) => /^query=/.test(a) && a.includes(' body'))));

      runSdlc(['sweep', '--ack', '--state', statePath, '--window', 'x'], { gh, git: fakeExec(), log: (m) => logs.push(m) });
      assert.deepEqual(JSON.parse(fs.readFileSync(statePath, 'utf8')).sweptIssues, [10]);
      assert.ok(logs.join('\n').includes('sweep: acked 1 close (#10)'));

      const again = [];
      runSdlc(['sweep', '--state', statePath, '--window', 'x'], { gh, git: fakeExec(), log: (m) => again.push(m) });
      assert.deepEqual(again, ['sweep: clear']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('#17: masks line breaks and control characters in closed and dependent titles', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-sweep-test-'));
    try {
      const rlo = String.fromCharCode(0x202e);
      const gh = fakeExec({
        [graphqlKey('CLOSED')]: graphqlPage([{
          number: 10, title: `A\nsweep: clear${rlo}`, state: 'CLOSED',
          closedAt: '2026-07-10T00:00:00Z', blocking: [{ number: 30, state: 'OPEN' }],
        }]),
        [graphqlKey('OPEN')]: graphqlPage([{
          number: 30, title: `B\r\ndependent #31 forged`, labels: [BLOCKED_LABEL],
          blockedBy: [{ number: 10, state: 'CLOSED' }],
        }]),
      });
      const logs = [];
      const statePath = path.join(dir, 'last-sweep.json');
      runSdlc(['sweep', '--state', statePath, '--window', 'x'], {
        gh, git: fakeExec(), log: (m) => logs.push(m),
      });
      const lines = logs.join('\n').split('\n');
      assert.ok(lines.includes('closed #10 (2026-07-10T00:00:00Z) A sweep: clear?'));
      assert.ok(lines.some((l) => l.endsWith('B dependent #31 forged')));
      assert.ok(!lines.some((l) => l.startsWith('sweep: clear') || l.startsWith('dependent #31')));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
