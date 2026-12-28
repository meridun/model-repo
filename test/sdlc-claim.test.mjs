import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  WIP_LABEL,
  runSdlc,
  planClaimVerify,
  liveClaimOwner,
  isValidRunId,
  formatOwner,
  lastLabeledAt,
  lastUnlabeledAt,
  mintRunId,
  formatRefusal,
  VOUCHED_LABEL,
} from '../sdlc/bindings/gh-issue/sdlc.mjs';
import {
  fakeExec,
  graphqlKey,
  graphqlPage,
  throwsSdlc,
  trusted,
  commentsKey,
  issueTrustKey,
  issueTrust,
} from './sdlc-helpers.mjs';

describe('planClaimVerify', () => {
  const t = (min) => new Date(Date.UTC(2026, 6, 9, 12, min)).toISOString();

  it('wins when mine is the only claim', () => {
    const r = planClaimVerify(
      trusted([{ body: 'sdlc:claim run-a build', createdAt: t(1) }]),
      'run-a',
    );
    assert.equal(r.won, true);
  });

  it('loses to an earlier claim', () => {
    const r = planClaimVerify(
      trusted([
        { body: 'sdlc:claim run-a build', createdAt: t(1) },
        { body: 'sdlc:claim run-b build', createdAt: t(2) },
      ]),
      'run-b',
    );
    assert.equal(r.won, false);
    assert.equal(r.winner, 'run-a');
  });

  it('breaks a timestamp tie to the lexicographically lower run-id', () => {
    const r = planClaimVerify(
      trusted([
        { body: 'sdlc:claim run-b build', createdAt: t(1) },
        { body: 'sdlc:claim run-a build', createdAt: t(1) },
      ]),
      'run-a',
    );
    assert.equal(r.won, true);
  });

  it('ignores claims settled by a prior legacy outcome comment', () => {
    const r = planClaimVerify(
      trusted([
        { body: 'sdlc:claim run-old build', createdAt: t(0) },
        { body: 'BOUNCE → stage:build — flaky test', createdAt: t(1) },
        { body: 'sdlc:claim run-a build', createdAt: t(2) },
      ]),
      'run-a',
    );
    assert.equal(r.won, true);
  });

  it('reports not-found when my claim comment is absent', () => {
    const r = planClaimVerify([], 'run-a');
    assert.equal(r.won, false);
    assert.equal(r.reason, 'own claim not found');
  });

  it('treats an sdlc:emit marker as settling prior claims', () => {
    const r = planClaimVerify(
      trusted([
        { body: 'sdlc:claim run-old intake', createdAt: t(0) },
        { body: 'sdlc:emit run-old ADVANCE → stage:queued\n\nIntake summary: …', createdAt: t(1) },
        { body: 'sdlc:claim run-a build', createdAt: t(2) },
      ]),
      'run-a',
    );
    assert.equal(r.won, true);
  });

  it('does NOT settle on a freeform prose outcome (the phantom-lock bug)', () => {
    // Regression: an "Intake summary: …" comment is not a completion signal;
    // only sdlc:emit / legacy outcome prefixes / a reap / the timeline
    // boundary settle claims.
    const r = planClaimVerify(
      trusted([
        { body: 'sdlc:claim run-old intake', createdAt: t(0) },
        { body: 'Intake summary: deterministic work-list generator …', createdAt: t(1) },
        { body: 'sdlc:claim run-a build', createdAt: t(2) },
      ]),
      'run-a',
    );
    assert.equal(r.won, false);
    assert.equal(r.winner, 'run-old');
  });

  it('the timeline boundary settles claims at/before the last sdlc:wip unlabel', () => {
    // A reaper strip removes the label with NO outcome comment — the unlabeled
    // event is the machine-visible boundary invalidating the dead worker's claim.
    const r = planClaimVerify(
      trusted([
        { body: 'sdlc:claim run-dead build', createdAt: t(0) },
        { body: 'sdlc:claim run-a build', createdAt: t(2) },
      ]),
      'run-a',
      t(1), // boundary: reaper stripped sdlc:wip between the two claims
    );
    assert.equal(r.won, true);
  });

  it('a null boundary degrades to outcome-marker settling only', () => {
    const r = planClaimVerify(
      trusted([
        { body: 'sdlc:claim run-dead build', createdAt: t(0) },
        { body: 'sdlc:claim run-a build', createdAt: t(2) },
      ]),
      'run-a',
      null,
    );
    assert.equal(r.won, false);
    assert.equal(r.winner, 'run-dead');
  });

  it('a boundary equal to my own claim time settles mine too (own claim not found)', () => {
    const r = planClaimVerify(
      trusted([{ body: 'sdlc:claim run-a build', createdAt: t(1) }]),
      'run-a',
      t(1),
    );
    assert.equal(r.won, false);
    assert.equal(r.reason, 'own claim not found');
  });

  describe('#17: only trusted authors\' markers count', () => {
    const mine = { body: 'sdlc:claim run-a build', createdAt: t(2), authorAssociation: 'OWNER' };

    it('a forged earlier sdlc:claim by an untrusted author cannot win the race', () => {
      for (const assoc of ['NONE', 'CONTRIBUTOR', 'FIRST_TIMER', null, undefined, 'owner']) {
        const forged = {
          body: 'sdlc:claim run-evil build', createdAt: t(0), authorAssociation: assoc,
        };
        const r = planClaimVerify([forged, mine], 'run-a');
        assert.equal(r.won, true, String(assoc));
      }
    });

    it('a forged sdlc:emit / legacy outcome by a stranger cannot settle a live claim', () => {
      const bodies = ['sdlc:emit run-a ADVANCE → stage:verify', 'PARK', 'sdlc-dispatch: reaped'];
      for (const body of bodies) {
        const forged = { body, createdAt: t(3), authorAssociation: 'NONE' };
        const r = planClaimVerify([mine, forged], 'run-a');
        assert.equal(r.won, true, body);
      }
    });

    it('fails closed: a claim with no authorAssociation is not a claim at all', () => {
      const r = planClaimVerify([{ body: 'sdlc:claim run-a build', createdAt: t(1) }], 'run-a');
      assert.equal(r.won, false);
      assert.equal(r.reason, 'own claim not found');
    });
  });
});

describe('lastLabeledAt', () => {
  it('returns the most recent matching labeled event', () => {
    const events = [
      { event: 'labeled', label: { name: WIP_LABEL }, created_at: '2026-07-08T01:00:00Z' },
      { event: 'labeled', label: { name: 'bug' }, created_at: '2026-07-08T05:00:00Z' },
      { event: 'labeled', label: { name: WIP_LABEL }, created_at: '2026-07-08T03:00:00Z' },
    ];
    assert.equal(lastLabeledAt(events, WIP_LABEL), '2026-07-08T03:00:00Z');
  });

  it('returns null when the label was never added', () => {
    assert.equal(lastLabeledAt([{ event: 'commented' }], WIP_LABEL), null);
  });
});

describe('lastUnlabeledAt', () => {
  it('returns the most recent matching unlabeled event (the claim boundary)', () => {
    const events = [
      { event: 'labeled', label: { name: WIP_LABEL }, created_at: '2026-07-08T01:00:00Z' },
      { event: 'unlabeled', label: { name: WIP_LABEL }, created_at: '2026-07-08T02:00:00Z' },
      { event: 'unlabeled', label: { name: 'bug' }, created_at: '2026-07-08T05:00:00Z' },
      { event: 'unlabeled', label: { name: WIP_LABEL }, created_at: '2026-07-08T04:00:00Z' },
    ];
    assert.equal(lastUnlabeledAt(events, WIP_LABEL), '2026-07-08T04:00:00Z');
  });

  it('returns null when the label was never removed', () => {
    assert.equal(
      lastUnlabeledAt(
        [{ event: 'labeled', label: { name: WIP_LABEL }, created_at: '2026-07-08T01:00:00Z' }],
        WIP_LABEL,
      ),
      null,
    );
  });
});

describe('runSdlc claim --next', () => {
  const LANES_KEY = 'issue list --state open --json number,labels,createdAt,title --limit 200';

  it('picks the highest-priority/oldest eligible issue and claims it', () => {
    const gh = fakeExec({
      [LANES_KEY]: JSON.stringify([
        { number: 10, labels: [{ name: 'stage:build' }, { name: 'priority:future' }], createdAt: '2026-07-01T00:00:00Z' },
        { number: 11, labels: [{ name: 'stage:build' }, { name: 'priority:critical' }], createdAt: '2026-07-05T00:00:00Z' },
        { number: 12, labels: [{ name: 'stage:build' }, { name: 'priority:critical' }], createdAt: '2026-07-02T00:00:00Z' },
      ]),
      [graphqlKey('OPEN')]: graphqlPage([{ number: 10 }, { number: 11 }, { number: 12 }]),
      [commentsKey(12)]: JSON.stringify(trusted([
        { body: 'sdlc:claim run-a build', createdAt: '2026-07-09T12:00:00Z' },
      ])),
    });
    const git = fakeExec({ 'rev-parse --abbrev-ref HEAD': 'feat/12\n' });
    const logs = [];
    runSdlc(['claim', '--next', 'build', 'run-a'], { gh, git, log: (m) => logs.push(m) });

    // #12 is critical and oldest of the two criticals → picked first.
    assert.ok(gh.calls.some((c) => JSON.stringify(c) === JSON.stringify(['issue', 'edit', '12', '--add-label', WIP_LABEL])));
    assert.ok(logs.join('\n').includes('claimed #12'));
    assert.notEqual(process.exitCode, 1);
  });

  it('retries the next eligible item after a lost race', () => {
    const gh = fakeExec({
      [LANES_KEY]: JSON.stringify([
        { number: 20, labels: [{ name: 'stage:build' }], createdAt: '2026-07-01T00:00:00Z' },
        { number: 21, labels: [{ name: 'stage:build' }], createdAt: '2026-07-02T00:00:00Z' },
      ]),
      [graphqlKey('OPEN')]: graphqlPage([{ number: 20 }, { number: 21 }]),
      // #20 was claimed earlier by run-b → run-a loses; #21 is uncontested.
      [commentsKey(20)]: JSON.stringify(trusted([
        { body: 'sdlc:claim run-b build', createdAt: '2026-07-09T11:00:00Z' },
        { body: 'sdlc:claim run-a build', createdAt: '2026-07-09T12:00:00Z' },
      ])),
      [commentsKey(21)]: JSON.stringify(trusted([
        { body: 'sdlc:claim run-a build', createdAt: '2026-07-09T12:00:00Z' },
      ])),
    });
    const git = fakeExec({ 'rev-parse --abbrev-ref HEAD': 'feat/21\n' });
    const logs = [];
    runSdlc(['claim', '--next', 'build', 'run-a'], { gh, git, log: (m) => logs.push(m) });

    assert.ok(logs.join('\n').includes('LOST race on #20'));
    assert.ok(logs.join('\n').includes('claimed #21'));
  });

  it('skips an issue with an OPEN native blocker even when it ranks first (#27)', () => {
    const gh = fakeExec({
      [LANES_KEY]: JSON.stringify([
        { number: 30, labels: [{ name: 'stage:build' }, { name: 'priority:critical' }], createdAt: '2026-07-01T00:00:00Z' },
        { number: 31, labels: [{ name: 'stage:build' }], createdAt: '2026-07-02T00:00:00Z' },
      ]),
      [graphqlKey('OPEN')]: graphqlPage([
        { number: 30, blockedBy: [{ number: 29, state: 'OPEN' }] },
        { number: 31 },
      ]),
      [commentsKey(31)]: JSON.stringify(trusted([
        { body: 'sdlc:claim run-a build', createdAt: '2026-07-09T12:00:00Z' },
      ])),
    });
    const git = fakeExec({ 'rev-parse --abbrev-ref HEAD': 'feat/31\n' });
    const logs = [];
    runSdlc(['claim', '--next', 'build', 'run-a'], { gh, git, log: (m) => logs.push(m) });
    assert.equal(gh.calls.some((c) => c[0] === 'issue' && c[1] === 'edit' && c[2] === '30'), false);
    assert.ok(logs.join('\n').includes('claimed #31'));
  });

  it('degrades to the label-only gate, loudly, when the edge query fails', () => {
    const gh = fakeExec({
      [LANES_KEY]: JSON.stringify([
        // #17: the same failed query loses author trust, which fails closed, so
        // only a vouched issue can still be claimed on the label-only gate.
        {
          number: 30, labels: [{ name: 'stage:build' }, { name: VOUCHED_LABEL }],
          createdAt: '2026-07-01T00:00:00Z',
        },
      ]),
      // no graphql response → JSON parse failure → degrade
      [commentsKey(30)]: JSON.stringify(trusted([
        { body: 'sdlc:claim run-a build', createdAt: '2026-07-09T12:00:00Z' },
      ])),
    });
    const git = fakeExec({ 'rev-parse --abbrev-ref HEAD': 'feat/30\n' });
    const logs = [];
    runSdlc(['claim', '--next', 'build', 'run-a'], { gh, git, log: (m) => logs.push(m) });
    assert.ok(logs.join('\n').includes('deps: edge query FAILED'));
    assert.ok(logs.join('\n').includes('claimed #30'));
  });

  it('exits 1 with idle on an empty lane', () => {
    const prev = process.exitCode;
    const gh = fakeExec({ [LANES_KEY]: JSON.stringify([]) });
    const logs = [];
    runSdlc(['claim', '--next', 'build', 'run-a'], { gh, git: fakeExec(), log: (m) => logs.push(m) });

    assert.ok(logs.join('\n').includes('idle'));
    assert.equal(process.exitCode, 1);
    process.exitCode = prev; // don't leak into the test runner's exit
  });

  it('rejects an unknown lane and requires a run-id', () => {
    throwsSdlc(
      () => runSdlc(['claim', '--next', 'nonsense', 'run-a'], { gh: fakeExec(), git: fakeExec(), log: () => {} }),
      /unknown lane/,
    );
    throwsSdlc(
      () => runSdlc(['claim', '--next', 'build'], { gh: fakeExec(), git: fakeExec(), log: () => {} }),
      /run-id/,
    );
  });

  it('#17: skips an untrusted, unvouched issue even when it ranks first', () => {
    const gh = fakeExec({
      [LANES_KEY]: JSON.stringify([
        {
          number: 40, labels: [{ name: 'stage:build' }, { name: 'priority:critical' }],
          createdAt: '2026-07-01T00:00:00Z',
        },
        { number: 41, labels: [{ name: 'stage:build' }], createdAt: '2026-07-02T00:00:00Z' },
      ]),
      [graphqlKey('OPEN')]: graphqlPage([
        { number: 40, authorAssociation: 'NONE' }, { number: 41 },
      ]),
      [commentsKey(41)]: JSON.stringify(trusted([
        { body: 'sdlc:claim run-a build', createdAt: '2026-07-09T12:00:00Z' },
      ])),
    });
    const git = fakeExec({ 'rev-parse --abbrev-ref HEAD': 'feat/41\n' });
    const logs = [];
    runSdlc(['claim', '--next', 'build', 'run-a'], { gh, git, log: (m) => logs.push(m) });
    assert.equal(gh.calls.some((c) => c[0] === 'issue' && c[2] === '40'), false);
    assert.ok(logs.join('\n').includes('claimed #41'));
  });
});

describe('runSdlc claim <issue> (explicit) — author-trust gate (#17)', () => {
  const git = () => fakeExec({ 'rev-parse --abbrev-ref HEAD': 'feat/50\n' });
  const writes = (gh) =>
    gh.calls.filter((c) => c[0] === 'issue' && (c[1] === 'edit' || c[1] === 'comment'));
  const claimArgs = ['claim', '50', 'run-a', 'build', '--verify'];

  it('refuses an untrusted, unvouched issue before any write', () => {
    for (const over of [
      { authorAssociation: 'NONE', author: 'stranger' },
      { authorAssociation: 'CONTRIBUTOR', author: 'stranger' },
      { authorAssociation: null, author: null },
      { authorAssociation: 'MANNEQUIN', author: 'ghost' },
    ]) {
      const gh = fakeExec({ [issueTrustKey(50)]: issueTrust(50, over) });
      throwsSdlc(
        () => runSdlc(claimArgs, { gh, git: git(), log: () => {} }),
        /^claim refused: #50 is by .*untrusted\) and is not sdlc:vouched/,
      );
      assert.deepEqual(writes(gh), [], JSON.stringify(over));
    }
  });

  it('refuses when author trust cannot be read (fails closed)', () => {
    const gh = fakeExec({}); // REST fetch returns '' → parse failure
    throwsSdlc(
      () => runSdlc(['claim', '50'], { gh, git: git(), log: () => {} }),
      /^claim refused: could not read author trust for #50/,
    );
    assert.deepEqual(writes(gh), []);
  });

  it('the refusal is tagged and its next line forbids self-vouching', () => {
    const gh = fakeExec({ [issueTrustKey(50)]: issueTrust(50, { authorAssociation: 'NONE' }) });
    let err;
    try {
      runSdlc(['claim', '50'], { gh, git: git(), log: () => {} });
    } catch (e) {
      err = e;
    }
    const lines = formatRefusal(err);
    assert.match(lines.at(-1), /never add it yourself/);
  });

  it('claims a trusted-author issue, and an untrusted one that carries sdlc:vouched', () => {
    for (const over of [{}, { authorAssociation: 'NONE', labels: [VOUCHED_LABEL] }]) {
      const gh = fakeExec({
        [issueTrustKey(50)]: issueTrust(50, over),
        [commentsKey(50)]: JSON.stringify(trusted([
          { body: 'sdlc:claim run-a build', createdAt: '2026-07-09T12:00:00Z' },
        ])),
      });
      const logs = [];
      runSdlc(claimArgs, { gh, git: git(), log: (m) => logs.push(m) });
      assert.ok(logs.join('\n').includes('claimed #50'), JSON.stringify(over));
      assert.deepEqual(writes(gh)[0], ['issue', 'edit', '50', '--add-label', WIP_LABEL]);
    }
  });
});

describe('liveClaimOwner (#62)', () => {
  const t = (min) => new Date(Date.UTC(2026, 6, 9, 12, min)).toISOString();
  const claim = (run, min, extra = {}) => ({
    body: `sdlc:claim ${run} build`, createdAt: t(min), ...extra,
  });

  it('no claim → null', () => {
    assert.equal(liveClaimOwner([]), null);
    assert.equal(liveClaimOwner(undefined), null);
    assert.equal(liveClaimOwner(trusted([{ body: 'just a remark', createdAt: t(0) }])), null);
  });

  it('one claim → its run-id', () => {
    assert.equal(liveClaimOwner(trusted([claim('run-a', 1)])), 'run-a');
  });

  it('two racing claims → the earliest; a tie → the lower run-id', () => {
    assert.equal(liveClaimOwner(trusted([claim('run-b', 1), claim('run-a', 2)])), 'run-b');
    assert.equal(liveClaimOwner(trusted([claim('run-b', 1), claim('run-a', 1)])), 'run-a');
  });

  it('a settled claim is not the owner (emit, legacy outcome, reap, release)', () => {
    const settles = [
      'sdlc:emit run-a CONTINUE', 'PARK', 'sdlc-dispatch: reaped stale sdlc:wip lock',
      'sdlc-dispatch: released sdlc:wip lock owned by run-a',
    ];
    for (const body of settles) {
      const comments = trusted([claim('run-a', 1), { body, createdAt: t(2) }]);
      assert.equal(liveClaimOwner(comments), null, body);
    }
  });

  it('reaped (or released) then re-claimed → the new claim owns it', () => {
    for (const body of ['sdlc-dispatch: reaped stale', 'sdlc-dispatch: released sdlc:wip']) {
      const comments = trusted([
        claim('run-dead', 0), { body, createdAt: t(1) }, claim('run-new', 2),
      ]);
      assert.equal(liveClaimOwner(comments), 'run-new', body);
    }
  });

  it('a superseded claim is never the owner, even when it is the earliest left', () => {
    const superseded = (run, min) => ({
      body: `sdlc:claim ${run} build (superseded)`, createdAt: t(min),
    });
    // The normal case: the winner's claim stands, the loser's is superseded.
    assert.equal(liveClaimOwner(trusted([claim('run-a', 1), superseded('run-b', 2)])), 'run-a');
    // The winner's claim is gone: the loser walked away, so nobody owns it.
    assert.equal(liveClaimOwner(trusted([superseded('run-b', 1)])), null);
    // A tie the loser lost on run-id order is still the loser's.
    assert.equal(liveClaimOwner(trusted([superseded('run-a', 1), claim('run-b', 1)])), 'run-b');
    // A later live claim is not blocked by an earlier superseded one.
    assert.equal(liveClaimOwner(trusted([superseded('run-b', 1), claim('run-c', 3)])), 'run-c');
    // …and the superseded run-id may not emit (planClaimVerify shares the rule).
    const r = planClaimVerify(trusted([superseded('run-b', 1)]), 'run-b');
    assert.equal(r.won, false);
    assert.equal(r.reason, 'own claim not found');
  });

  it('only the exact body markClaimSuperseded writes counts as superseded', () => {
    const one = (body) => liveClaimOwner(trusted([{ body, createdAt: t(1) }]));
    // Exactly `sdlc:claim <run-id> <lane> (superseded)`: excluded.
    assert.equal(one('sdlc:claim run-a build (superseded)'), null);
    // Anything else that merely mentions it is still a live claim.
    for (const body of [
      'sdlc:claim run-a build\n(superseded)',
      'sdlc:claim run-a build\n\nsdlc:claim run-a build (superseded)',
      'sdlc:claim run-a build (superseded) — note',
      'sdlc:claim run-a build (superseded)\nmore',
      'sdlc:claim run-a (superseded)',
      'sdlc:claim run-a  build (superseded)',
      'sdlc:claim run-a build (superseded) ',
    ]) {
      assert.equal(one(body), 'run-a', JSON.stringify(body));
    }
  });

  it('a claim at or before the boundary is not the owner', () => {
    const comments = trusted([claim('run-a', 1), claim('run-b', 3)]);
    assert.equal(liveClaimOwner(comments, t(1)), 'run-b');
    assert.equal(liveClaimOwner(comments, t(3)), null);
    assert.equal(liveClaimOwner(comments, t(0)), 'run-a');
  });

  it('an untrusted claim (or settle marker) is ignored', () => {
    for (const assoc of ['NONE', 'CONTRIBUTOR', null, undefined, 'owner']) {
      const forged = claim('run-evil', 0, { authorAssociation: assoc });
      assert.equal(liveClaimOwner([forged]), null, String(assoc));
      assert.equal(liveClaimOwner([forged, ...trusted([claim('run-a', 1)])]), 'run-a');
      const fakeRelease = {
        body: 'sdlc-dispatch: released sdlc:wip lock owned by run-a', createdAt: t(2),
        authorAssociation: assoc,
      };
      assert.equal(liveClaimOwner([...trusted([claim('run-a', 1)]), fakeRelease]), 'run-a');
    }
  });

  it('agrees with planClaimVerify: the owner is exactly the run-id whose emit wins', () => {
    const fixtures = [
      [trusted([claim('run-a', 1), claim('run-b', 2)]), null],
      [trusted([claim('run-b', 1), claim('run-a', 1)]), null],
      [trusted([claim('run-a', 1), { body: 'sdlc:emit run-a PARK', createdAt: t(2) }]), null],
      [trusted([claim('run-a', 1), claim('run-b', 3)]), t(2)],
      [trusted([{ body: 'sdlc:claim run-a build (superseded)', createdAt: t(1) }]), null],
      [[claim('run-x', 0, { authorAssociation: 'NONE' }), ...trusted([claim('run-a', 1)])], null],
    ];
    for (const [comments, boundary] of fixtures) {
      const owner = liveClaimOwner(comments, boundary);
      for (const id of ['run-a', 'run-b', 'run-x']) {
        assert.equal(planClaimVerify(comments, id, boundary).won, owner === id, `${id} ${owner}`);
      }
    }
  });
});

describe('isValidRunId / formatOwner (#62)', () => {
  it('accepts a minted worker run-id and plain ids', () => {
    for (const id of [`${mintRunId(new Date(0), 'ab12')}-build`, 'run-a', 'r.1_x', 'A']) {
      assert.equal(isValidRunId(id), true, id);
      assert.equal(formatOwner(id), id);
    }
  });

  it('rejects option-looking, whitespace, markup, reserved, empty and over-long ids', () => {
    const bad = [
      '', '-x', '--reap', 'a b', 'a\nb', 'a\tb', 'run-a\nsdlc:emit run-a PARK', '@user', 'a`b',
      'a(superseded)', 'unknown', 'x'.repeat(129), null, undefined, 7, '.hidden', '_x',
    ];
    for (const id of bad) {
      assert.equal(isValidRunId(id), false, JSON.stringify(id));
      assert.equal(formatOwner(id), 'unknown', JSON.stringify(id));
    }
    assert.equal(isValidRunId('x'.repeat(128)), true);
  });
});
