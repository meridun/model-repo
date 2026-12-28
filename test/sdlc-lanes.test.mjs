import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  WIP_LABEL,
  SHIPPED_LABEL,
  runSdlc,
  computeLanes,
  focusLanes,
  formatFocusLine,
  laneIneligibilityBreakdown,
  normalizeEdges,
  openBlockers,
  BLOCKED_LABEL,
  READY_LABEL,
  TRUSTED_ASSOCIATIONS,
  VOUCHED_LABEL,
  isTrustedAssociation,
  isIssueTrusted,
  formatEnrolLine,
} from '../sdlc/bindings/gh-issue/sdlc.mjs';
import {
  fakeExec,
  graphqlKey,
  graphqlPage,
  throwsSdlc,
  trusted,
} from './sdlc-helpers.mjs';

describe('computeLanes', () => {
  const issues = trusted([
    { number: 10, createdAt: '2026-07-01T00:00:00Z', labels: ['stage:build', 'priority:future'] },
    { number: 11, createdAt: '2026-07-02T00:00:00Z', labels: ['stage:build', 'priority:critical'] },
    { number: 12, createdAt: '2026-07-03T00:00:00Z', labels: ['stage:build', WIP_LABEL] },
    { number: 13, createdAt: '2026-07-04T00:00:00Z', labels: ['stage:build', 'sdlc:hold'] },
    { number: 14, createdAt: '2026-07-05T00:00:00Z', labels: ['stage:build', 'stage:verify'] },
    { number: 15, createdAt: '2026-07-06T00:00:00Z', labels: ['bug'] },
    { number: 16, createdAt: '2026-07-07T00:00:00Z', labels: [WIP_LABEL] },
  ]);

  it('counts depth including locked and parked items', () => {
    const { lanes } = computeLanes(issues);
    assert.equal(lanes.build.depth, 5); // 10,11,12,13,14
  });

  it('excludes wip/hold/needs-human from eligible and orders by priority then FIFO', () => {
    const { lanes } = computeLanes(issues);
    // 11 (critical) before 10 (future); 12 (wip) and 13 (hold) excluded;
    // 14 is dual-stage but still eligible for build.
    assert.deepEqual(lanes.build.eligible, [11, 10, 14]);
  });

  it('flags multi-stage issues and stage-less issues carrying machine flags', () => {
    const { integrity } = computeLanes(issues);
    const byNum = Object.fromEntries(integrity.map((v) => [v.number, v.stages]));
    assert.deepEqual(byNum[14], ['build', 'verify']);
    // 15 has no stage label and no machine flag — a legitimate state.
    assert.equal(byNum[15], undefined);
    // 16 has no stage label but a stuck sdlc:wip — corrupt, flag it.
    assert.deepEqual(byNum[16], []);
    assert.equal(byNum[10], undefined);
  });

  it('buckets ineligible items by hold/needs-human/wip, summing to depth − eligible', () => {
    const { lanes } = computeLanes(issues);
    // build depth 5, eligible [11,10,14] → 2 ineligible: #12 wip, #13 hold.
    assert.deepEqual(lanes.build.ineligible, {
      hold: 1, 'needs-human': 0, retry: 0, wip: 1, untrusted: 0, blocked: 0,
    });
    const b = lanes.build;
    const inelig = b.ineligible.hold + b.ineligible['needs-human'] + b.ineligible.wip + b.ineligible.blocked;
    assert.equal(inelig, b.depth - b.eligible.length);
  });

  it('buckets each ineligible item once, hold › needs-human › wip › blocked precedence', () => {
    const { lanes } = computeLanes(trusted([
      { number: 20, createdAt: '2026-07-01T00:00:00Z', labels: ['stage:audit', 'sdlc:hold', WIP_LABEL] },
      { number: 21, createdAt: '2026-07-02T00:00:00Z', labels: ['stage:audit', 'sdlc:needs-human', WIP_LABEL] },
      { number: 22, createdAt: '2026-07-03T00:00:00Z', labels: ['stage:audit', WIP_LABEL], blockedBy: [{ number: 1, state: 'OPEN' }] },
    ]));
    assert.deepEqual(lanes.audit.ineligible, {
      hold: 1, 'needs-human': 1, retry: 0, wip: 1, untrusted: 0, blocked: 0,
    });
    assert.deepEqual(lanes.audit.blocked, []);
  });

  describe('native dependency gate (#27)', () => {
    const at = (d) => `2026-07-0${d}T00:00:00Z`;

    it('never returns an issue with an OPEN native blocker as eligible', () => {
      const { lanes } = computeLanes(trusted([
        { number: 30, createdAt: at(1), labels: ['stage:build', 'priority:critical'], blockedBy: [{ number: 29, state: 'OPEN' }] },
        { number: 31, createdAt: at(2), labels: ['stage:build'] },
      ]));
      assert.deepEqual(lanes.build.eligible, [31]);
      assert.equal(lanes.build.ineligible.blocked, 1);
      assert.deepEqual(lanes.build.blocked, [{ number: 30, blockers: [29] }]);
    });

    it('a CLOSED blocker is history — the dependent is eligible', () => {
      const { lanes } = computeLanes(trusted([
        { number: 30, createdAt: at(1), labels: ['stage:build'], blockedBy: [{ number: 29, state: 'CLOSED' }] },
      ]));
      assert.deepEqual(lanes.build.eligible, [30]);
      assert.equal(lanes.build.ineligible.blocked, 0);
    });

    it('mixed blockers: one still OPEN keeps the dependent blocked, listing only the open ones', () => {
      const { lanes } = computeLanes(trusted([
        {
          number: 30, createdAt: at(1), labels: ['stage:build'],
          blockedBy: [{ number: 28, state: 'CLOSED' }, { number: 29, state: 'OPEN' }, { number: 27, state: 'OPEN' }],
        },
      ]));
      assert.deepEqual(lanes.build.eligible, []);
      assert.deepEqual(lanes.build.blocked, [{ number: 30, blockers: [27, 29] }]);
    });

    it('the blocked/ready labels are NOT consulted — only edges gate', () => {
      const { lanes } = computeLanes(trusted([
        // `ready` label but an open edge → blocked (label drift can't unblock).
        { number: 40, createdAt: at(1), labels: ['stage:build', READY_LABEL], blockedBy: [{ number: 1, state: 'OPEN' }] },
        // `blocked` label but no edge → eligible (label drift can't block).
        { number: 41, createdAt: at(2), labels: ['stage:build', BLOCKED_LABEL] },
      ]));
      assert.deepEqual(lanes.build.eligible, [41]);
      assert.deepEqual(lanes.build.blocked, [{ number: 40, blockers: [1] }]);
    });

    it('accepts the raw GraphQL connection shape and a snapshot without edges', () => {
      const { lanes } = computeLanes(trusted([
        { number: 50, createdAt: at(1), labels: ['stage:verify'], blockedBy: { nodes: [{ number: 2, state: 'OPEN' }] } },
        { number: 51, createdAt: at(2), labels: ['stage:verify'] },
      ]));
      assert.deepEqual(lanes.verify.eligible, [51]);
      assert.equal(lanes.verify.ineligible.blocked, 1);
    });
  });

  describe('author-trust gate (#17)', () => {
    const at = (d) => `2026-07-0${d}T00:00:00Z`;
    const build = (number, authorAssociation, extra = []) =>
      ({ number, createdAt: at(number % 9), labels: ['stage:build', ...extra], authorAssociation });

    it('OWNER, MEMBER and COLLABORATOR authors are trusted and eligible', () => {
      const { lanes } = computeLanes([
        build(1, 'OWNER'), build(2, 'MEMBER'), build(3, 'COLLABORATOR'),
      ]);
      assert.deepEqual(lanes.build.eligible, [1, 2, 3]);
      assert.equal(lanes.build.ineligible.untrusted, 0);
      for (const a of TRUSTED_ASSOCIATIONS) assert.equal(isTrustedAssociation(a), true, a);
    });

    it('an untrusted author is never eligible and is counted in the untrusted bucket', () => {
      const untrusted = [
        'NONE', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'MANNEQUIN',
      ];
      const { lanes } = computeLanes([
        build(1, 'OWNER'), ...untrusted.map((a, i) => build(i + 2, a)),
      ]);
      assert.deepEqual(lanes.build.eligible, [1]);
      assert.equal(lanes.build.ineligible.untrusted, untrusted.length);
      assert.equal(laneIneligibilityBreakdown(lanes.build), `(untrusted ${untrusted.length})`);
    });

    it('sdlc:vouched restores eligibility for an untrusted author', () => {
      const { lanes } = computeLanes([build(1, 'NONE', [VOUCHED_LABEL]), build(2, 'NONE')]);
      assert.deepEqual(lanes.build.eligible, [1]);
      assert.equal(lanes.build.ineligible.untrusted, 1);
      const objLabels = { authorAssociation: 'NONE', labels: [{ name: VOUCHED_LABEL }] };
      assert.equal(isIssueTrusted(objLabels), true);
    });

    it('fails closed: a missing, null, unknown or mis-cased association is untrusted', () => {
      const { lanes } = computeLanes([
        { number: 1, createdAt: at(1), labels: ['stage:build'] },
        build(2, null),
        build(3, 'SUPERUSER'),
        build(4, 'owner'),
        build(5, ''),
        build(6, ['OWNER']),
      ]);
      assert.deepEqual(lanes.build.eligible, []);
      assert.equal(lanes.build.ineligible.untrusted, 6);
      assert.equal(isTrustedAssociation(undefined), false);
      assert.equal(isIssueTrusted(null), false);
    });

    it('precedence hold › needs-human › wip › untrusted › blocked, one bucket each', () => {
      const blockedBy = [{ number: 99, state: 'OPEN' }];
      const { lanes } = computeLanes([
        build(1, 'NONE', ['sdlc:hold']),
        build(2, 'NONE', [WIP_LABEL]),
        { ...build(3, 'NONE'), blockedBy },
        { ...build(4, 'OWNER'), blockedBy },
      ]);
      assert.deepEqual(lanes.build.ineligible, {
        hold: 1, 'needs-human': 0, retry: 0, wip: 1, untrusted: 1, blocked: 1,
      });
      assert.deepEqual(lanes.build.blocked, [{ number: 4, blockers: [99] }]);
      assert.equal(
        laneIneligibilityBreakdown(lanes.build),
        '(hold 1, wip 1, untrusted 1, blocked 1)',
      );
    });

    it('focus verdict names untrusted as a reason', () => {
      const snap = [build(1, 'NONE'), { ...build(2, 'NONE', [WIP_LABEL]) }];
      assert.equal(
        formatFocusLine(focusLanes(snap, 1).focus),
        'focus #1: ineligible in build (untrusted)',
      );
      assert.equal(
        formatFocusLine(focusLanes(snap, 2).focus),
        'focus #2: ineligible in build (wip, untrusted)',
      );
    });
  });

  describe('Step 0b enrolment work-list (#17)', () => {
    const zero = (number, authorAssociation, labels = []) =>
      ({ number, createdAt: '2026-07-01T00:00:00Z', labels, authorAssociation });

    it('lists trusted or vouched zero-stage issues; leaves held and untrusted ones alone', () => {
      const { enrol, enrolSkipped, integrity } = computeLanes([
        zero(5, 'OWNER', ['bug']),
        zero(3, 'NONE', [VOUCHED_LABEL]),
        zero(7, 'OWNER', ['sdlc:hold']),
        zero(8, 'NONE', ['sdlc:hold']),
        zero(9, 'NONE'),
        zero(10, undefined),
        { ...zero(11, 'OWNER'), labels: ['stage:build'] },
      ]);
      assert.deepEqual(enrol, [3, 5]);
      assert.deepEqual(enrolSkipped, { hold: 2, untrusted: 2, shipped: 0 });
      // An untrusted, unvouched, unlabelled issue is not an integrity fault.
      assert.deepEqual(integrity, []);
    });

    it('a machine-flagged zero-stage issue is an integrity fault and, trusted, a candidate', () => {
      const { enrol, integrity } = computeLanes([
        zero(4, 'OWNER', [WIP_LABEL]), zero(6, 'NONE', [WIP_LABEL]),
      ]);
      assert.deepEqual(enrol, [4]);
      assert.deepEqual(integrity.map((v) => v.number), [4, 6]);
    });

    it('formatEnrolLine renders the list and the left-alone counts', () => {
      assert.equal(
        formatEnrolLine({ enrol: [3, 5], enrolSkipped: { hold: 2, untrusted: 1 } }),
        'enrol (no stage label): #3, #5 (left alone: hold 2, untrusted 1)',
      );
      assert.equal(
        formatEnrolLine({ enrol: [], enrolSkipped: { hold: 0, untrusted: 0 } }),
        'enrol (no stage label): —',
      );
      assert.equal(
        formatEnrolLine({ enrol: [], enrolSkipped: { untrusted: 4 } }),
        'enrol (no stage label): — (left alone: untrusted 4)',
      );
    });

    it('leaves a shipped zero-stage issue alone and counts it (#61)', () => {
      const { enrol, enrolSkipped, integrity } = computeLanes([
        zero(5, 'OWNER', [SHIPPED_LABEL]),
        zero(6, 'OWNER'),
        zero(7, 'NONE', [VOUCHED_LABEL, SHIPPED_LABEL]),
      ]);
      assert.deepEqual(enrol, [6]);
      assert.deepEqual(enrolSkipped, { hold: 0, untrusted: 0, shipped: 2 });
      assert.deepEqual(integrity, []);
    });

    it('counts each skipped issue once: hold, then untrusted, then shipped (#61)', () => {
      const { enrol, enrolSkipped } = computeLanes([
        zero(1, 'OWNER', ['sdlc:hold', SHIPPED_LABEL]),
        zero(2, 'NONE', [SHIPPED_LABEL]),
        zero(3, 'NONE', ['sdlc:hold', SHIPPED_LABEL]),
        zero(4, 'OWNER', [SHIPPED_LABEL]),
      ]);
      assert.deepEqual(enrol, []);
      assert.deepEqual(enrolSkipped, { hold: 2, untrusted: 1, shipped: 1 });
    });

    it('a shipped issue that also has a stage label behaves by its stage (#61)', () => {
      const { lanes, enrol, enrolSkipped, integrity } = computeLanes([
        { ...zero(8, 'OWNER'), labels: ['stage:build', SHIPPED_LABEL] },
        // A failed terminal emit's leftover: still in ship, still eligible there.
        { ...zero(10, 'OWNER'), labels: ['stage:ship', SHIPPED_LABEL] },
      ]);
      assert.deepEqual(lanes.build.eligible, [8]);
      assert.equal(lanes.build.depth, 1);
      assert.deepEqual(lanes.ship.eligible, [10]);
      assert.deepEqual(enrol, []);
      assert.deepEqual(enrolSkipped, { hold: 0, untrusted: 0, shipped: 0 });
      assert.deepEqual(integrity, []);
    });

    it('a shipped zero-stage issue with sdlc:wip is still an integrity fault', () => {
      const { integrity } = computeLanes([zero(9, 'OWNER', [SHIPPED_LABEL, WIP_LABEL])]);
      assert.deepEqual(integrity.map((v) => v.number), [9]);
    });

    it('formatEnrolLine renders the shipped count (#61)', () => {
      assert.equal(
        formatEnrolLine({ enrol: [6], enrolSkipped: { hold: 1, untrusted: 2, shipped: 3 } }),
        'enrol (no stage label): #6 (left alone: hold 1, untrusted 2, shipped 3)',
      );
      assert.equal(
        formatEnrolLine({ enrol: [], enrolSkipped: { hold: 0, untrusted: 0, shipped: 2 } }),
        'enrol (no stage label): — (left alone: shipped 2)',
      );
    });
  });
});

describe('dependency edge helpers', () => {
  it('normalizeEdges accepts a connection, a node array, or nothing', () => {
    assert.deepEqual(normalizeEdges({ nodes: [{ number: 3, state: 'open' }] }), [{ number: 3, state: 'OPEN' }]);
    assert.deepEqual(normalizeEdges([{ number: '4' }]), [{ number: 4, state: 'OPEN' }]);
    assert.deepEqual(normalizeEdges(null), []);
    assert.deepEqual(normalizeEdges({ nodes: [null, {}] }), []);
  });

  it('openBlockers returns only OPEN blockers, ascending', () => {
    assert.deepEqual(
      openBlockers([{ number: 9, state: 'OPEN' }, { number: 4, state: 'CLOSED' }, { number: 2, state: 'OPEN' }]),
      [2, 9],
    );
    assert.deepEqual(openBlockers(undefined), []);
  });
});

describe('laneIneligibilityBreakdown', () => {
  it('renders only non-zero buckets in hold, needs-human, wip order', () => {
    assert.equal(
      laneIneligibilityBreakdown({ ineligible: { hold: 12, 'needs-human': 4, wip: 0 } }),
      '(hold 12, needs-human 4)',
    );
    assert.equal(laneIneligibilityBreakdown({ ineligible: { hold: 0, 'needs-human': 0, wip: 1 } }), '(wip 1)');
    assert.equal(
      laneIneligibilityBreakdown({ ineligible: { hold: 0, 'needs-human': 0, wip: 1, blocked: 2 } }),
      '(wip 1, blocked 2)',
    );
  });

  it('returns empty string for a fully-eligible lane (all buckets zero)', () => {
    assert.equal(laneIneligibilityBreakdown({ ineligible: { hold: 0, 'needs-human': 0, wip: 0 } }), '');
    assert.equal(laneIneligibilityBreakdown({}), '');
  });
});

describe('focusLanes / formatFocusLine (focused cycle --issue)', () => {
  const at = (d) => `2026-07-0${d}T00:00:00Z`;
  const snapshot = trusted([
    { number: 1, createdAt: at(1), labels: ['stage:build', 'priority:critical'] },
    { number: 2, createdAt: at(2), labels: ['stage:build'] },
    { number: 3, createdAt: at(3), labels: ['stage:verify', 'sdlc:needs-human'] },
    { number: 4, createdAt: at(4), labels: ['stage:build', WIP_LABEL], blockedBy: [{ number: 9, state: 'OPEN' }] },
    { number: 5, createdAt: at(5), labels: ['stage:audit'], blockedBy: [{ number: 8, state: 'OPEN' }, { number: 7, state: 'OPEN' }] },
    { number: 6, createdAt: at(6), labels: ['stage:queued'] },
    { number: 7, createdAt: at(7), labels: ['bug'] },
    { number: 8, createdAt: at(8), labels: ['stage:build', 'stage:verify'] },
    { number: 10, createdAt: at(9), labels: ['stage:build', 'sdlc:hold', 'sdlc:needs-human'] },
    { number: 11, createdAt: at(9), labels: ['stage:shipping'] },
  ]);
  const line = (n) => formatFocusLine(focusLanes(snapshot, n).focus);

  it('filters eligible/blocked to the focus issue while depths, breakdowns and integrity stay global', () => {
    const full = computeLanes(snapshot);
    const { lanes, integrity, focus } = focusLanes(snapshot, 2);
    assert.deepEqual(full.lanes.build.eligible, [1, 2, 8]);
    assert.deepEqual(lanes.build.eligible, [2]);
    assert.deepEqual(lanes.verify.eligible, []);
    assert.deepEqual(lanes.audit.blocked, []);
    for (const lane of Object.keys(full.lanes)) {
      assert.equal(lanes[lane].depth, full.lanes[lane].depth);
      assert.deepEqual(lanes[lane].ineligible, full.lanes[lane].ineligible);
    }
    assert.deepEqual(integrity, full.integrity);
    assert.deepEqual(focus, { number: 2, verdict: 'eligible', lane: 'build' });
  });

  it('keeps the focus issue in its lane blocked list', () => {
    assert.deepEqual(focusLanes(snapshot, 5).lanes.audit.blocked, [{ number: 5, blockers: [7, 8] }]);
  });

  it('accepts a string issue number (as requireIssue returns)', () => {
    assert.deepEqual(focusLanes(snapshot, '2').lanes.build.eligible, [2]);
  });

  it('verdict: eligible', () => {
    assert.equal(line(1), 'focus #1: eligible in build');
  });

  it('verdict: ineligible (needs-human)', () => {
    assert.equal(line(3), 'focus #3: ineligible in verify (needs-human)');
  });

  it('verdict: ineligible lists every reason in hold › needs-human › wip › blocked order', () => {
    assert.equal(line(4), 'focus #4: ineligible in build (wip, blocked by #9)');
    assert.equal(line(10), 'focus #10: ineligible in build (hold, needs-human)');
    assert.deepEqual(focusLanes(snapshot, 4).focus, {
      number: 4, verdict: 'ineligible', lane: 'build', reasons: ['wip', 'blocked'], blockers: [9],
    });
  });

  it('verdict: ineligible (blocked by several open blockers, ascending)', () => {
    assert.equal(line(5), 'focus #5: ineligible in audit (blocked by #7, #8)');
  });

  it('verdict: queued is a human gate even when unflagged', () => {
    assert.equal(line(6), 'focus #6: queued (human gate)');
  });

  it('verdict: no stage label', () => {
    assert.equal(line(7), 'focus #7: no stage label');
  });

  it('verdict: multiple stage labels', () => {
    assert.equal(line(8), 'focus #8: multiple stage labels (build, verify)');
  });

  it('verdict: unknown stage label', () => {
    assert.equal(line(11), 'focus #11: unknown stage label (shipping)');
  });

  it('verdict: not open (absent from the open snapshot)', () => {
    const { lanes, focus } = focusLanes(snapshot, 999);
    assert.equal(formatFocusLine(focus), 'focus #999: not open (closed or nonexistent)');
    assert.equal(Object.values(lanes).every((l) => l.eligible.length === 0), true);
  });
});

describe('runSdlc lanes --issue (focused cycle)', () => {
  const snapshotKey = 'issue list --state open --json number,labels,createdAt,title --limit 200';
  const makeGh = () => fakeExec({
    [snapshotKey]: JSON.stringify([
      { number: 1, createdAt: '2026-07-01T00:00:00Z', labels: [{ name: 'stage:build' }] },
      { number: 2, createdAt: '2026-07-02T00:00:00Z', labels: [{ name: 'stage:build' }] },
      { number: 3, createdAt: '2026-07-03T00:00:00Z', labels: [{ name: 'bug' }, { name: WIP_LABEL }] },
    ]),
    [graphqlKey('OPEN')]: graphqlPage([
      { number: 1 }, { number: 2, blockedBy: [{ number: 3, state: 'OPEN' }] }, { number: 3 },
    ]),
  });
  const run = (argv) => {
    const logs = [];
    runSdlc(argv, { gh: makeGh(), log: (m) => logs.push(m) });
    return logs;
  };

  it('without --issue the output is unchanged (no focus line, global eligibility)', () => {
    assert.deepEqual(run(['lanes']), [
      'intake: depth 0, eligible —',
      'design: depth 0, eligible —',
      'build: depth 2, eligible #1 (blocked 1)',
      'verify: depth 0, eligible —',
      'audit: depth 0, eligible —',
      'ship: depth 0, eligible —',
      'queued: depth 0, eligible —',
      'blocked (open native blockers): #2 ← #3',
      'enrol (no stage label): #3',
      'integrity (corrupt stage-label state — needs human):',
      '  #3: no stage label (but wip/needs-human)',
    ]);
  });

  it('filters eligible/blocked to the focus issue, keeps depth + integrity global, prints the verdict', () => {
    assert.deepEqual(run(['lanes', '--issue', '2']), [
      'intake: depth 0, eligible —',
      'design: depth 0, eligible —',
      'build: depth 2, eligible — (blocked 1)',
      'verify: depth 0, eligible —',
      'audit: depth 0, eligible —',
      'ship: depth 0, eligible —',
      'queued: depth 0, eligible —',
      'blocked (open native blockers): #2 ← #3',
      'focus #2: ineligible in build (blocked by #3)',
      'enrol (no stage label): #3',
      'integrity (corrupt stage-label state — needs human):',
      '  #3: no stage label (but wip/needs-human)',
    ]);
    const other = run(['lanes', '--issue', '#1']);
    assert.ok(other.includes('build: depth 2, eligible #1 (blocked 1)'));
    assert.equal(other.some((l) => l.startsWith('blocked (open native blockers)')), false);
    assert.ok(other.includes('focus #1: eligible in build'));
  });

  it('rejects an invalid or missing --issue value before fetching anything', () => {
    const gh = makeGh();
    throwsSdlc(() => runSdlc(['lanes', '--issue', 'abc'], { gh, log: () => {} }), /expected an issue number/);
    throwsSdlc(() => runSdlc(['lanes', '--issue'], { gh, log: () => {} }), /expected an issue number/);
    assert.deepEqual(gh.calls, []);
  });

  it('#17: counts untrusted issues per lane; leaves untrusted/held zero-stage issues alone', () => {
    const gh = fakeExec({
      [snapshotKey]: JSON.stringify([
        { number: 1, createdAt: '2026-07-01T00:00:00Z', labels: [{ name: 'stage:build' }] },
        { number: 2, createdAt: '2026-07-02T00:00:00Z', labels: [{ name: 'stage:build' }] },
        { number: 4, createdAt: '2026-07-03T00:00:00Z', labels: [{ name: 'stage:build' }] },
        { number: 5, createdAt: '2026-07-04T00:00:00Z', labels: [] },
        { number: 6, createdAt: '2026-07-05T00:00:00Z', labels: [{ name: 'sdlc:hold' }] },
        { number: 7, createdAt: '2026-07-06T00:00:00Z', labels: [] },
        { number: 8, createdAt: '2026-07-07T00:00:00Z', labels: [{ name: VOUCHED_LABEL }] },
      ]),
      [graphqlKey('OPEN')]: graphqlPage([
        { number: 1 },
        { number: 2, authorAssociation: 'NONE' },
        { number: 4, authorAssociation: null },
        { number: 5, authorAssociation: 'FIRST_TIME_CONTRIBUTOR' },
        { number: 6 },
        { number: 7 },
        { number: 8, authorAssociation: 'NONE' },
      ]),
    });
    const logs = [];
    runSdlc(['lanes'], { gh, log: (m) => logs.push(m) });
    assert.ok(logs.includes('build: depth 3, eligible #1 (untrusted 2)'), logs.join('\n'));
    assert.ok(logs.includes('enrol (no stage label): #7, #8 (left alone: hold 1, untrusted 1)'));
    assert.ok(logs.includes('integrity: clean'));
  });

  it('#17: an edge-query failure fails trust closed: nothing unvouched is eligible, loudly', () => {
    const gh = fakeExec({
      [snapshotKey]: JSON.stringify([
        { number: 1, createdAt: '2026-07-01T00:00:00Z', labels: [{ name: 'stage:build' }] },
        {
          number: 2, createdAt: '2026-07-02T00:00:00Z',
          labels: [{ name: 'stage:build' }, { name: VOUCHED_LABEL }],
        },
      ]),
      // no graphql response → JSON parse failure → no author associations
    });
    const logs = [];
    runSdlc(['lanes'], { gh, log: (m) => logs.push(m) });
    assert.ok(logs.includes('build: depth 2, eligible #2 (untrusted 1)'), logs.join('\n'));
    assert.ok(logs.some((l) => l.startsWith('trust: author associations unavailable')));
  });
});
