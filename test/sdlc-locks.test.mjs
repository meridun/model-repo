import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import fs from 'fs';

import {
  WIP_LABEL,
  WIP_STALE_MS,
  MAINT_STALE_MS,
  SdlcError,
  runSdlc,
  planGate,
  planMaintLock,
  planClaimVerify,
  liveClaimOwner,
  planHeal,
  planHealLane,
  formatRefusal,
} from '../sdlc/bindings/gh-issue/sdlc.mjs';
import {
  fakeExec,
  throwsSdlc,
  trusted,
  commentsKey,
  issueTrustKey,
  issueTrust,
  timelineKey,
  writesOf62,
  failingOn,
} from './sdlc-helpers.mjs';

describe('planGate', () => {
  it('treats a fresh lock as a live worker, never an abort', () => {
    const plan = planGate([{ number: 1, ageMs: WIP_STALE_MS + 1 }, { number: 2, ageMs: 5 }]);
    assert.equal(plan.decision, 'reap');
    assert.deepEqual(plan.live.map((i) => i.number), [2]);
    assert.deepEqual(plan.reap.map((i) => i.number), [1]);
  });

  it('reports live when only fresh locks exist', () => {
    const plan = planGate([{ number: 2, ageMs: 5 }]);
    assert.equal(plan.decision, 'live');
    assert.deepEqual(plan.reap, []);
  });

  it('reaps every lock at/over the threshold', () => {
    const plan = planGate([{ number: 3, ageMs: WIP_STALE_MS }, { number: 4, ageMs: WIP_STALE_MS * 2 }]);
    assert.equal(plan.decision, 'reap');
    assert.deepEqual(plan.reap.map((i) => i.number), [3, 4]);
  });

  it('is clear with no locks', () => {
    assert.equal(planGate([]).decision, 'clear');
  });
});

describe('planMaintLock', () => {
  it('acquires when no lock exists', () => {
    assert.equal(planMaintLock({ exists: false }).action, 'acquire');
    assert.equal(planMaintLock(null).action, 'acquire');
  });

  it('skips (never aborts) while a live run holds the lock', () => {
    assert.equal(planMaintLock({ exists: true, ageMs: MAINT_STALE_MS - 1 }).action, 'skip');
  });

  it('reaps a stale lock (holder presumed dead at the threshold)', () => {
    assert.equal(planMaintLock({ exists: true, ageMs: MAINT_STALE_MS }).action, 'reap');
    assert.equal(planMaintLock({ exists: true, ageMs: MAINT_STALE_MS * 4 }).action, 'reap');
  });
});

describe('planHeal', () => {
  it('reports still-locked when sdlc:wip remains', () => {
    assert.equal(planHeal(['stage:verify', WIP_LABEL]).stillLocked, true);
    assert.equal(planHeal(['stage:verify']).stillLocked, false);
  });
});

describe('planHealLane', () => {
  const issues = [
    { number: 10, labels: ['stage:build', WIP_LABEL] },
    { number: 11, labels: ['stage:build'] }, // healthy: emitted, wip gone
    { number: 12, labels: ['stage:verify', WIP_LABEL] }, // different lane
    { number: 13, labels: [{ name: 'stage:build' }, { name: WIP_LABEL }] }, // object labels
  ];

  it('finds only stage:<lane> issues that still carry sdlc:wip', () => {
    assert.deepEqual(planHealLane(issues, 'build'), [10, 13]);
  });

  it('is empty when no wip issue sits in the lane (the zero case)', () => {
    assert.deepEqual(planHealLane(issues, 'audit'), []);
    assert.deepEqual(planHealLane([], 'build'), []);
  });

  it('returns the single stalled issue (the one case)', () => {
    assert.deepEqual(planHealLane(issues, 'verify'), [12]);
  });
});

describe('runSdlc heal (lane auto-discovery arg parsing)', () => {
  it('heal <lane> with no issue auto-discovers every stalled wip issue', () => {
    const gh = fakeExec({
      'issue list --state open --json number,labels --limit 200': JSON.stringify([
        { number: 7, labels: [{ name: 'stage:build' }, { name: WIP_LABEL }] },
        { number: 8, labels: [{ name: 'stage:build' }] }, // healthy
        { number: 9, labels: [{ name: 'stage:build' }, { name: WIP_LABEL }] },
      ]),
    });
    const logs = [];
    runSdlc(['heal', 'build'], { gh, log: (m) => logs.push(m) });
    const out = logs.join('\n');
    assert.ok(out.includes('#7 (build) STALLED'));
    assert.ok(out.includes('#9 (build) STALLED'));
    assert.ok(!out.includes('#8'));
  });

  it('heal <lane> with no stalled issues reports the lane OK', () => {
    const gh = fakeExec({
      'issue list --state open --json number,labels --limit 200': JSON.stringify([
        { number: 8, labels: [{ name: 'stage:build' }] },
      ]),
    });
    const logs = [];
    runSdlc(['heal', 'build'], { gh, log: (m) => logs.push(m) });
    assert.ok(logs.join('\n').includes('build OK — no stalled'));
  });

  it('heal <lane> <issue> still checks the explicit issue', () => {
    const gh = fakeExec({
      'issue view 5 --json labels --jq .labels[].name': `stage:build\n${WIP_LABEL}\n`,
    });
    const logs = [];
    runSdlc(['heal', 'build', '5'], { gh, log: (m) => logs.push(m) });
    assert.ok(logs.join('\n').includes('STALLED'));
  });

  it('heal rejects an unknown lane-only argument', () => {
    throwsSdlc(() => runSdlc(['heal', 'bogus'], { gh: fakeExec(), log: () => {} }), /unknown lane/);
  });
});

describe('maint-lock / maint-release (filesystem machine lock)', () => {
  /** A throwaway repo root with a .git dir for the lock to live in. */
  const makeRoot = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-maint-test-'));
    fs.mkdirSync(path.join(root, '.git'));
    return root;
  };
  const lockDir = (root) => path.join(root, '.git', 'sdlc-maint.lock');

  it('acquires when free, then a second contender is HELD (exit 1)', () => {
    const root = makeRoot();
    try {
      const logs = [];
      runSdlc(['maint-lock', 'run-a'], { gh: fakeExec(), log: (m) => logs.push(m), root });
      assert.ok(logs.join('\n').includes('maint-lock: ACQUIRED run-a'));
      assert.equal(fs.existsSync(lockDir(root)), true);

      const prevExit = process.exitCode;
      const logs2 = [];
      runSdlc(['maint-lock', 'run-b'], { gh: fakeExec(), log: (m) => logs2.push(m), root });
      assert.ok(logs2.join('\n').includes('HELD by run-a'));
      assert.equal(process.exitCode, 1);
      process.exitCode = prevExit; // don't fail the test run itself
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reaps a stale lock (owner stamp past the threshold) and acquires', () => {
    const root = makeRoot();
    try {
      fs.mkdirSync(lockDir(root));
      const old = new Date(Date.now() - MAINT_STALE_MS - 60_000).toISOString();
      fs.writeFileSync(path.join(lockDir(root), 'owner.txt'), `run-dead ${old}\n`);

      const logs = [];
      runSdlc(['maint-lock', 'run-b'], { gh: fakeExec(), log: (m) => logs.push(m), root });
      const out = logs.join('\n');
      assert.ok(out.includes('REAPED stale lock from run-dead'), out);
      assert.ok(out.includes('ACQUIRED run-b'), out);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('release is idempotent and owner-checked', () => {
    const root = makeRoot();
    try {
      // Releasing a never-taken lock is a successful no-op.
      const logs0 = [];
      runSdlc(['maint-release', 'run-a'], { gh: fakeExec(), log: (m) => logs0.push(m), root });
      assert.ok(logs0.join('\n').includes('already clear'));

      runSdlc(['maint-lock', 'run-a'], { gh: fakeExec(), log: () => {}, root });

      // A different run-id must not release it.
      const prevExit = process.exitCode;
      const logs1 = [];
      runSdlc(['maint-release', 'run-b'], { gh: fakeExec(), log: (m) => logs1.push(m), root });
      assert.ok(logs1.join('\n').includes('NOT OWNER'));
      assert.equal(fs.existsSync(lockDir(root)), true);
      assert.equal(process.exitCode, 1);
      process.exitCode = prevExit;

      // The owner releases cleanly.
      const logs2 = [];
      runSdlc(['maint-release', 'run-a'], { gh: fakeExec(), log: (m) => logs2.push(m), root });
      assert.ok(logs2.join('\n').includes('RELEASED run-a'));
      assert.equal(fs.existsSync(lockDir(root)), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('runSdlc gate --reap verify-before-write', () => {
  it('re-verifies against the newest claim and skips a fresh one', () => {
    // Snapshot says #5 is wip and its labeled event is ancient (stale), but by
    // write time another run has reaped it and a NEW worker claimed it — the
    // fresh claim must suppress the reap.
    const oldIso = new Date(Date.now() - 5 * 3600000).toISOString();
    const freshIso = new Date(Date.now() - 5 * 60000).toISOString();
    const gh = fakeExec({
      'issue list --state open --json number,labels,updatedAt --limit 200': JSON.stringify([
        { number: 5, labels: [{ name: 'stage:build' }, { name: WIP_LABEL }], updatedAt: oldIso },
      ]),
      'api repos/{owner}/{repo}/issues/5/timeline --paginate': JSON.stringify([
        { event: 'labeled', label: { name: WIP_LABEL }, created_at: oldIso },
      ]),
      [commentsKey(5)]:
        JSON.stringify(trusted([{ body: 'sdlc:claim run-new build', createdAt: freshIso }])),
    });
    const logs = [];
    runSdlc(['gate', '--reap'], { gh, log: (m) => logs.push(m) });
    assert.ok(logs.join('\n').includes('reap skipped — fresh claim'));
    assert.equal(gh.calls.some((c) => c[0] === 'issue' && c[1] === 'edit'), false);
  });
});

describe('runSdlc heal / gate — owner output (#62)', () => {
  const OWNER = 'dispatch-20260709-1200-ab12-build';
  const STALLED = `STALLED — still carries ${WIP_LABEL}; worker did not emit an outcome.`;
  const LANE_KEY = 'issue list --state open --json number,labels --limit 200';
  const lockedLane = JSON.stringify([
    { number: 7, labels: [{ name: 'stage:build' }, { name: WIP_LABEL }] },
    { number: 8, labels: [{ name: 'stage:build' }] },
  ]);
  const ownClaim = JSON.stringify(trusted([
    { body: `sdlc:claim ${OWNER} build`, createdAt: '2026-07-09T12:00:00Z' },
  ]));

  const laneGh = (comments) => fakeExec({
    [LANE_KEY]: lockedLane, [timelineKey(7)]: '[]', [commentsKey(7)]: comments,
  });

  it('heal <lane> appends the live owner to each STALLED line; reads only wip issues', () => {
    const gh = laneGh(ownClaim);
    const logs = [];
    runSdlc(['heal', 'build'], { gh, log: (m) => logs.push(m) });
    assert.deepEqual(logs, [`heal: #7 (build) ${STALLED} owner ${OWNER}`]);
    const touched8 = gh.calls.some((c) => c.includes('8') || c.join(' ').includes('issues/8/'));
    assert.equal(touched8, false, 'no extra read for an unlocked issue');
  });

  it('heal <issue> and heal <lane> <issue> append the owner; OK reads no comments', () => {
    const responses = {
      'issue view 7 --json labels --jq .labels[].name': `stage:build\n${WIP_LABEL}\n`,
      [timelineKey(7)]: '[]',
      [commentsKey(7)]: ownClaim,
    };
    for (const [args, note] of [[['heal', '7'], ''], [['heal', 'build', '7'], ' (build)']]) {
      const logs = [];
      runSdlc(args, { gh: fakeExec(responses), log: (m) => logs.push(m) });
      assert.deepEqual(logs, [`heal: #7${note} ${STALLED} owner ${OWNER}`]);
    }
    const gh = fakeExec({ 'issue view 7 --json labels --jq .labels[].name': 'stage:verify\n' });
    const logs = [];
    runSdlc(['heal', '7'], { gh, log: (m) => logs.push(m) });
    assert.deepEqual(logs, ['heal: #7 OK — lock cleared; now stage:verify.']);
    assert.equal(gh.calls.length, 1, 'an unlocked issue costs no owner read');
  });

  it('heal prints owner unknown for an untrusted claim carrying the run-id', () => {
    const forged = JSON.stringify([{
      body: `sdlc:claim ${OWNER} build`, createdAt: '2026-07-09T12:00:00Z',
      authorAssociation: 'NONE',
    }]);
    const logs = [];
    runSdlc(['heal', 'build'], { gh: laneGh(forged), log: (m) => logs.push(m) });
    assert.deepEqual(logs, [`heal: #7 (build) ${STALLED} owner unknown`]);
  });

  it('heal prints owner unknown when the comments or the timeline cannot be read', () => {
    const base = { [LANE_KEY]: lockedLane, [timelineKey(7)]: '[]', [commentsKey(7)]: ownClaim };
    for (const gh of [
      failingOn(base, commentsKey(7)),
      failingOn(base, timelineKey(7)),
      fakeExec({ ...base, [timelineKey(7)]: '{"message":"Not Found"}' }),
    ]) {
      const logs = [];
      runSdlc(['heal', 'build'], { gh, log: (m) => logs.push(m) });
      assert.deepEqual(logs, [`heal: #7 (build) ${STALLED} owner unknown`]);
    }
  });

  const SNAP_KEY = 'issue list --state open --json number,labels,updatedAt --limit 200';
  const gateFixture = (ageMs, comments, extra = {}) => {
    const iso = new Date(Date.now() - ageMs).toISOString();
    return {
      [SNAP_KEY]: JSON.stringify([
        { number: 7, labels: [{ name: 'stage:build' }, { name: WIP_LABEL }], updatedAt: iso },
        { number: 8, labels: [{ name: 'stage:build' }], updatedAt: iso },
      ]),
      [timelineKey(7)]: JSON.stringify([
        { event: 'labeled', label: { name: WIP_LABEL }, created_at: iso },
      ]),
      [commentsKey(7)]: JSON.stringify(comments(iso)),
      ...extra,
    };
  };
  const claimAt = (run) => (iso) => trusted([{ body: `sdlc:claim ${run} build`, createdAt: iso }]);

  it('gate appends the owner to a LIVE line and reads nothing for unlocked issues', () => {
    const gh = fakeExec(gateFixture(5 * 60000, claimAt(OWNER)));
    const logs = [];
    runSdlc(['gate'], { gh, log: (m) => logs.push(m) });
    assert.deepEqual(logs, [
      `gate: LIVE #7 (5m) — worker running; ineligible this cycle. owner ${OWNER}`,
    ]);
    const touched8 = gh.calls.some((c) => c.includes('8') || c.join(' ').includes('issues/8/'));
    assert.equal(touched8, false);
  });

  it('gate appends the owner to a REAP line; owner unknown on a read failure', () => {
    const fixture = gateFixture(3 * 3600000, claimAt('run-dead'));
    let logs = [];
    runSdlc(['gate'], { gh: fakeExec(fixture), log: (m) => logs.push(m) });
    assert.equal(logs[0], 'gate: REAP #7 (stale 3h0m) owner run-dead');
    for (const gh of [failingOn(fixture, commentsKey(7)), failingOn(fixture, timelineKey(7))]) {
      logs = [];
      runSdlc(['gate'], { gh, log: (m) => logs.push(m) });
      assert.match(logs[0], /^gate: (REAP|LIVE) #7 .* owner unknown$/);
    }
  });

  it('gate prints owner unknown when the only claim is untrusted or superseded', () => {
    for (const comments of [
      (iso) => [{
        body: `sdlc:claim ${OWNER} build`, createdAt: iso, authorAssociation: 'NONE',
      }],
      (iso) => trusted([{ body: `sdlc:claim ${OWNER} build (superseded)`, createdAt: iso }]),
    ]) {
      const logs = [];
      runSdlc(['gate'], { gh: fakeExec(gateFixture(60000, comments)), log: (m) => logs.push(m) });
      assert.match(logs[0], /^gate: LIVE #7 \(1m\) .* owner unknown$/);
    }
  });

  it('gate --reap names the owner in the reap comment, or unknown when unreadable', () => {
    const body = (who) => `sdlc-dispatch: reaped stale sdlc:wip lock owned by ${who} `
      + '(no activity ≥2h — worker presumed dead). Item re-enters its lane. Its worktree is '
      + 'left in place for reuse.';
    const fixture = gateFixture(3 * 3600000, claimAt('run-dead'));
    let gh = fakeExec(fixture);
    runSdlc(['gate', '--reap'], { gh, log: () => {} });
    assert.deepEqual(writesOf62(gh.calls), [
      ['issue', 'edit', '7', '--remove-label', WIP_LABEL],
      ['issue', 'comment', '7', '--body', body('run-dead')],
    ]);
    // Fail-open reap is unchanged: an unreadable thread still reaps, owner unknown.
    gh = failingOn(fixture, commentsKey(7));
    runSdlc(['gate', '--reap'], { gh, log: () => {} });
    assert.deepEqual(writesOf62(gh.calls), [
      ['issue', 'edit', '7', '--remove-label', WIP_LABEL],
      ['issue', 'comment', '7', '--body', body('unknown')],
    ]);
  });

  it('gate --reap names the fresh claim\'s run-id on a reap-skipped line', () => {
    // Stale label, fresh trusted claim by another run: skipped, and the line says whose.
    const fixture = gateFixture(3 * 3600000, () => trusted([
      { body: 'sdlc:claim run-new build', createdAt: new Date(Date.now() - 60000).toISOString() },
    ]));
    const gh = fakeExec(fixture);
    const logs = [];
    runSdlc(['gate', '--reap'], { gh, log: (m) => logs.push(m) });
    assert.ok(logs.includes(
      '  reap skipped — fresh claim (1m); another run got here first. claim by run-new',
    ), logs.join('\n'));
    assert.deepEqual(writesOf62(gh.calls), []);
  });
});

describe('runSdlc release (#62)', () => {
  const OWNER = 'dispatch-20260709-1200-ab12-build';
  const N = '70';
  const LABELS = ['stage:build', WIP_LABEL];
  const claimed = trusted([
    { body: `sdlc:claim ${OWNER} build`, createdAt: '2026-07-09T12:00:00Z' },
  ]);
  const fixture = (over = {}) => ({
    [issueTrustKey(N)]: issueTrust(70, { labels: LABELS }),
    [timelineKey(N)]: JSON.stringify([
      { event: 'labeled', label: { name: WIP_LABEL }, created_at: '2026-07-09T11:59:59Z' },
    ]),
    [commentsKey(N)]: JSON.stringify(claimed),
    ...over,
  });
  const RELEASED_BODY = `sdlc-dispatch: released sdlc:wip lock owned by ${OWNER} (owner-scoped `
    + 'release; that claim is settled). Item re-enters its lane unless parked. Its worktree is '
    + 'left in place for reuse.';
  const refuses = (gh, args, re) => {
    let err = null;
    try {
      runSdlc(['release', ...args], { gh, log: () => {} });
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof SdlcError, String(err));
    if (re) assert.match(err.message, re);
    assert.deepEqual(writesOf62(gh.calls), [], 'a refusal writes nothing');
    return err;
  };

  it('releases its own lock: reads first, then the comment, then the label removal', () => {
    const gh = fakeExec(fixture());
    const logs = [];
    runSdlc(['release', N, OWNER], { gh, log: (m) => logs.push(m) });
    const writes = writesOf62(gh.calls);
    assert.deepEqual(writes, [
      ['issue', 'comment', N, '--body', RELEASED_BODY],
      ['issue', 'edit', N, '--remove-label', WIP_LABEL],
    ]);
    const firstWrite = gh.calls.indexOf(writes[0]);
    const reads = gh.calls.slice(0, firstWrite).map((c) => c.join(' '));
    assert.deepEqual(reads, [issueTrustKey(N), timelineKey(N), commentsKey(N)]);
    assert.equal(gh.calls.length, 5);
    assert.deepEqual(logs, [`released: removed ${WIP_LABEL} from #${N} (owner ${OWNER})`]);
    assert.equal(RELEASED_BODY.includes('\n'), false);
  });

  it('accepts #70 as the issue form other commands accept', () => {
    const gh = fakeExec(fixture());
    runSdlc(['release', `#${N}`, OWNER], { gh, log: () => {} });
    assert.equal(writesOf62(gh.calls).length, 2);
  });

  it('refuses when a different run-id owns the live claim, naming the owner', () => {
    const gh = fakeExec(fixture());
    const other = 'dispatch-20260709-1200-ffff-build';
    const err = refuses(gh, [N, other], new RegExp(`owned by ${OWNER}, not ${other}$`));
    assert.match(formatRefusal(err).at(-1), /another run owns this lock/);
  });

  it('names a malformed owner as unknown, the way heal and gate print it', () => {
    const odd = trusted([
      { body: 'sdlc:claim dispatch-1-build@x build', createdAt: '2026-07-09T12:00:00Z' },
    ]);
    const gh = fakeExec(fixture({ [commentsKey(N)]: JSON.stringify(odd) }));
    const err = refuses(gh, [N, 'dispatch-1-build'], /owned by unknown, not dispatch-1-build$/);
    assert.equal(err.message.includes('?'), false);
  });

  it('treats a non-issue payload from the issue read as a read failure', () => {
    for (const payload of ['{"a":1}', '{"message":"Not Found","status":"404"}',
      JSON.stringify({ number: '70', state: 'open', labels: LABELS }),
      JSON.stringify({ number: 70, state: '', labels: LABELS })]) {
      const gh = fakeExec(fixture({ [issueTrustKey(N)]: payload }));
      const re = /^release refused: could not read #70 \(.*\); nothing written$/;
      const err = refuses(gh, [N, OWNER], re);
      assert.equal(gh.calls.length, 1, payload);
      assert.doesNotMatch(err.message, /not open/);
    }
  });

  it('refuses a prefix, suffix or case variant of the owner', () => {
    for (const id of [
      'dispatch-20260709-1200-ab12', '20260709-1200-ab12-build', `${OWNER}x`, `${OWNER}-build`,
      OWNER.toUpperCase(), 'Dispatch-20260709-1200-ab12-build', OWNER.slice(0, -1),
    ]) {
      refuses(fakeExec(fixture()), [N, id], /owned by/);
    }
  });

  it('refuses when an untrusted comment forges a claim carrying the run-id', () => {
    const forged = {
      body: `sdlc:claim ${OWNER} build`, createdAt: '2026-07-09T11:00:00Z',
      authorAssociation: 'NONE',
    };
    // Forged alone: no trusted owner.
    const alone = fixture({ [commentsKey(N)]: JSON.stringify([forged]) });
    refuses(fakeExec(alone), [N, OWNER], /owner unknown/);
    // Forged earlier than a real claim by another run: the real one still owns it.
    const other = trusted([{ body: 'sdlc:claim run-b build', createdAt: '2026-07-09T12:00:00Z' }]);
    refuses(
      fakeExec(fixture({ [commentsKey(N)]: JSON.stringify([forged, ...other]) })),
      [N, OWNER],
      /owned by run-b, not/,
    );
    // A forged release marker does not settle the real owner's claim either.
    const fakeRelease = {
      body: 'sdlc-dispatch: released sdlc:wip lock owned by run-b',
      createdAt: '2026-07-09T12:30:00Z', authorAssociation: 'NONE',
    };
    refuses(
      fakeExec(fixture({ [commentsKey(N)]: JSON.stringify([...other, fakeRelease]) })),
      [N, OWNER],
      /owned by run-b/,
    );
  });

  it('refuses a superseded, settled or pre-boundary claim of the run-id', () => {
    const at = (body, createdAt) => ({ body, createdAt });
    const cases = [
      [trusted([at(`sdlc:claim ${OWNER} build (superseded)`, '2026-07-09T12:00:00Z')]), null],
      [trusted([
        at(`sdlc:claim ${OWNER} build`, '2026-07-09T12:00:00Z'),
        at(`sdlc:emit ${OWNER} CONTINUE`, '2026-07-09T12:10:00Z'),
      ]), null],
      [claimed, [
        { event: 'unlabeled', label: { name: WIP_LABEL }, created_at: '2026-07-09T12:05:00Z' },
      ]],
    ];
    for (const [comments, timeline] of cases) {
      const over = { [commentsKey(N)]: JSON.stringify(comments) };
      if (timeline) over[timelineKey(N)] = JSON.stringify(timeline);
      refuses(fakeExec(fixture(over)), [N, OWNER], /owner unknown/);
    }
  });

  it('fails closed on any read failure, writing nothing', () => {
    const base = fixture();
    for (const gh of [
      failingOn(base, issueTrustKey(N)),
      failingOn(base, timelineKey(N)),
      failingOn(base, commentsKey(N)),
      fakeExec({ ...base, [timelineKey(N)]: '' }),
      fakeExec({ ...base, [timelineKey(N)]: '{"message":"Not Found"}' }),
      fakeExec({ ...base, [commentsKey(N)]: '' }),
      fakeExec({ ...base, [commentsKey(N)]: '{}' }),
    ]) {
      const re = /^release refused: could not read #70 \(.*\); nothing written$/;
      const err = refuses(gh, [N, OWNER], re);
      assert.equal(err.message.includes('\n'), false);
    }
  });

  it('refuses with nothing written: no sdlc:wip, closed, pull request', () => {
    const cases = [
      [{ labels: ['stage:build'] }, /does not carry sdlc:wip/],
      [{ state: 'closed' }, /is not open/],
      [{ pullRequest: true }, /is a pull request/],
    ];
    for (const [over, re] of cases) {
      const trust = issueTrust(70, { labels: LABELS, ...over });
      const gh = fakeExec(fixture({ [issueTrustKey(N)]: trust }));
      refuses(gh, [N, OWNER], re);
      assert.equal(gh.calls.length, 1, 'no owner read once the issue itself refuses');
    }
  });

  it('refuses malformed arguments before any gh call', () => {
    const argSets = [
      [], [N], [N, OWNER, 'extra'], ['abc', OWNER], ['07', OWNER], ['0', OWNER], ['', OWNER],
      [N, ''], [N, '--force'], [N, '-x'], [N, 'run a'], [N, `${OWNER}\nsdlc:emit ${OWNER} PARK`],
      [N, 'unknown'], [N, 'x'.repeat(129)], [N, '@someone'], [N, '`x`'],
    ];
    for (const args of argSets) {
      const gh = fakeExec(fixture());
      refuses(gh, args);
      assert.equal(gh.calls.length, 0, JSON.stringify(args));
    }
  });

  it('a failed comment post stops before the label edit; a failed edit says it settled', () => {
    const commentKey = ['issue', 'comment', N, '--body', RELEASED_BODY].join(' ');
    let gh = failingOn(fixture(), commentKey);
    assert.throws(
      () => runSdlc(['release', N, OWNER], { gh, log: () => {} }),
      (e) => e instanceof SdlcError
        && /^release failed: could not post the comment on #70/.test(e.message),
    );
    assert.equal(gh.calls.some((c) => c[1] === 'edit'), false);
    gh = failingOn(fixture(), `issue edit ${N} --remove-label ${WIP_LABEL}`);
    assert.throws(
      () => runSdlc(['release', N, OWNER], { gh, log: () => {} }),
      (e) => e instanceof SdlcError
        && /^release incomplete: #70's claim by .* is settled/.test(e.message)
        && /do not retry/.test(e.next),
    );
  });

  describe('after a release', () => {
    const at = (body, createdAt) => ({ body, createdAt });
    const thread = trusted([
      at(`sdlc:claim ${OWNER} build`, '2026-07-09T12:00:00Z'),
      at(RELEASED_BODY, '2026-07-09T12:30:00Z'),
      at('sdlc:claim run-next build', '2026-07-09T12:40:00Z'),
    ]);
    const unlabeled = JSON.stringify([
      { event: 'unlabeled', label: { name: WIP_LABEL }, created_at: '2026-07-09T12:30:01Z' },
    ]);
    const LABELS_KEY = `issue view ${N} --json labels --jq .labels[].name`;

    it('a new claim wins and owns the lock', () => {
      assert.equal(planClaimVerify(thread, 'run-next', '2026-07-09T12:30:01Z').won, true);
      assert.equal(liveClaimOwner(thread, '2026-07-09T12:30:01Z'), 'run-next');
      // The comment alone settles the old claim even with no timeline.
      assert.equal(liveClaimOwner(thread, null), 'run-next');
    });

    it("the released worker's late emit is refused with nothing written", () => {
      for (const timeline of [unlabeled, '']) {
        const gh = fakeExec({
          [commentsKey(N)]: JSON.stringify(thread),
          [timelineKey(N)]: timeline,
          [LABELS_KEY]: `stage:build\n${WIP_LABEL}\n`,
        });
        assert.throws(
          () => runSdlc(['emit', N, OWNER, 'ADVANCE', '--to', 'verify'], { gh, log: () => {} }),
          (e) => e instanceof SdlcError && /no live sdlc:claim for dispatch-/.test(e.message),
        );
        assert.deepEqual(writesOf62(gh.calls), []);
      }
      // With no newer claim the old run-id has no live claim at all.
      const gh = fakeExec({
        [commentsKey(N)]: JSON.stringify(thread.slice(0, 2)),
        [timelineKey(N)]: unlabeled,
      });
      assert.throws(
        () => runSdlc(['emit', N, OWNER, 'PARK'], { gh, log: () => {} }),
        (e) => e instanceof SdlcError && /no live sdlc:claim/.test(e.message),
      );
      assert.deepEqual(writesOf62(gh.calls), []);
    });

    it('the new owner can emit', () => {
      const gh = fakeExec({
        [commentsKey(N)]: JSON.stringify(thread),
        [timelineKey(N)]: unlabeled,
        [LABELS_KEY]: `stage:build\n${WIP_LABEL}\n`,
      });
      runSdlc(['emit', N, 'run-next', 'CONTINUE'], { gh, log: () => {} });
      const lastWrite = writesOf62(gh.calls).at(-1);
      assert.deepEqual(lastWrite, ['issue', 'edit', N, '--remove-label', WIP_LABEL]);
    });
  });

  it('is listed in the usage text', () => {
    const logs = [];
    runSdlc(['--help'], { log: (m) => logs.push(m) });
    assert.match(logs.join('\n'), /sdlc release {2}<issue> <run-id>/);
  });
});
