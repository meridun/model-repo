import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  runSdlc,
  findDependencyCycles,
  computeDeps,
  parseProseDependencies,
  planDependencyMigration,
  BLOCKED_LABEL,
  READY_LABEL,
  VOUCHED_LABEL,
} from '../sdlc/bindings/gh-issue/sdlc.mjs';
import {
  fakeExec,
  graphqlKey,
  graphqlPage,
} from './sdlc-helpers.mjs';

describe('findDependencyCycles', () => {
  it('finds each cycle once, from its lowest member, ignoring closed blockers', () => {
    const cycles = findDependencyCycles([
      { number: 3, blockedBy: [{ number: 9, state: 'OPEN' }] },
      { number: 5, blockedBy: [{ number: 3, state: 'OPEN' }] },
      { number: 9, blockedBy: [{ number: 5, state: 'OPEN' }, { number: 1, state: 'CLOSED' }] },
      { number: 11, blockedBy: [{ number: 11, state: 'OPEN' }] }, // self-loop
      { number: 12, blockedBy: [{ number: 3, state: 'OPEN' }] }, // hangs off the cycle, not in it
    ]);
    assert.deepEqual(cycles, [[3, 9, 5], [11]]);
  });

  it('is empty for a DAG and for blockers outside the snapshot', () => {
    assert.deepEqual(
      findDependencyCycles([
        { number: 1, blockedBy: [] },
        { number: 2, blockedBy: [{ number: 1, state: 'OPEN' }, { number: 99, state: 'OPEN' }] },
      ]),
      [],
    );
  });
});

describe('computeDeps (derived readiness labels + lint)', () => {
  it('derives blocked/ready from edge state and plans only the needed label edits', () => {
    const { edits, findings, blocked, ready } = computeDeps([
      { number: 1, labels: [], blockedBy: [{ number: 9, state: 'OPEN' }] },                  // +blocked
      { number: 2, labels: [READY_LABEL], blockedBy: [{ number: 9, state: 'OPEN' }] },       // +blocked -ready
      { number: 3, labels: [BLOCKED_LABEL], blockedBy: [{ number: 9, state: 'OPEN' }] },     // already right
      { number: 4, labels: [BLOCKED_LABEL], blockedBy: [{ number: 8, state: 'CLOSED' }] },   // +ready -blocked
      { number: 5, labels: [READY_LABEL], blockedBy: [{ number: 8, state: 'CLOSED' }] },     // already right
      { number: 6, labels: [], blockedBy: [] },                                              // no edges: nothing
    ]);
    assert.deepEqual(blocked, [1, 2, 3]);
    assert.deepEqual(ready, [4, 5]);
    assert.deepEqual(
      edits.map((e) => [e.number, e.add, e.remove]),
      [
        [1, [BLOCKED_LABEL], []],
        [2, [BLOCKED_LABEL], [READY_LABEL]],
        [4, [READY_LABEL], [BLOCKED_LABEL]],
      ],
    );
    assert.deepEqual(findings, []);
  });

  it('a blocked label with no edge is ambiguous — lint, never auto-repaired', () => {
    const { edits, findings } = computeDeps([{ number: 7, labels: [BLOCKED_LABEL], blockedBy: [] }]);
    assert.deepEqual(edits, []);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].kind, 'label-only-blocked');
    assert.equal(findings[0].number, 7);
  });

  it('reports dependency cycles', () => {
    const { findings } = computeDeps([
      { number: 1, labels: [], blockedBy: [{ number: 2, state: 'OPEN' }] },
      { number: 2, labels: [], blockedBy: [{ number: 1, state: 'OPEN' }] },
    ]);
    assert.deepEqual(findings.map((f) => f.kind), ['cycle']);
    assert.match(findings[0].detail, /#1 ← #2 ← #1/);
  });
});

describe('parseProseDependencies (migration parser)', () => {
  it('matches only line-leading declarations, with list/emphasis/colon decoration', () => {
    const body = [
      'Depends on #12',
      '- Blocked by: #13, #14 and #15',
      '* **Requires** #16',
      '1. after #17 lands',
      '> depends on #18', // blockquote — not a declaration
      'None depends on #1337',
      'This does not depend on #1161 at all.',
      'Requires #12 again (dup)',
      'Blocked by #99 — self',
      '**Dependencies:** Depends on K.3b #19', // roadmap-identifier form
      '**Dependencies:** ~~Depends on K.3a #20~~ ✅ K.3a complete', // struck through — still an edge (closed blocker)
    ].join('\n');
    assert.deepEqual(parseProseDependencies(body, 99), [12, 13, 14, 15, 16, 17, 19, 20]);
  });

  it('takes only the leading run of references on a line', () => {
    assert.deepEqual(parseProseDependencies('Depends on #3 and the API rework in #4'), [3]);
    assert.deepEqual(parseProseDependencies('Blocked by #3 / #4'), [3, 4]);
  });

  it('is empty for no body or no declarations', () => {
    assert.deepEqual(parseProseDependencies(null), []);
    assert.deepEqual(parseProseDependencies('see #5 for context'), []);
  });
});

describe('planDependencyMigration', () => {
  it('proposes edges for known blockers not already native; skips unknown numbers', () => {
    const { proposals, skipped } = planDependencyMigration(
      [
        { number: 20, body: 'Depends on #10, #11, #12', blockedBy: [{ number: 11, state: 'OPEN' }] },
        { number: 21, body: 'Blocked by #500', blockedBy: [] },
      ],
      { 10: { id: 1000, state: 'CLOSED' }, 11: { id: 1100, state: 'OPEN' }, 12: { id: 1200, state: 'OPEN' } },
    );
    assert.deepEqual(proposals, [
      { number: 20, blocker: 10, blockerState: 'CLOSED', blockerId: 1000 },
      { number: 20, blocker: 12, blockerState: 'OPEN', blockerId: 1200 },
    ]);
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].blocker, 500);
  });
});

describe('runSdlc deps', () => {
  const openGraph = () => graphqlPage([
    { number: 1, labels: ['stage:build'], blockedBy: [{ number: 9, state: 'OPEN' }] },
    { number: 4, labels: ['stage:queued', BLOCKED_LABEL], blockedBy: [{ number: 8, state: 'CLOSED' }] },
    { number: 7, labels: ['stage:queued', BLOCKED_LABEL], blockedBy: [] },
    { number: 9, labels: ['stage:build'] },
  ]);

  it('previews derived-label edits + lint without writing', () => {
    const gh = fakeExec({ [graphqlKey('OPEN')]: openGraph() });
    const logs = [];
    runSdlc(['deps'], { gh, git: fakeExec(), log: (m) => logs.push(m) });
    const out = logs.join('\n');
    assert.ok(out.includes('deps: 1 blocked (#1), 1 ready (#4)'));
    assert.ok(out.includes(`would relabel #1 +${BLOCKED_LABEL}`));
    assert.ok(out.includes(`would relabel #4 +${READY_LABEL} -${BLOCKED_LABEL}`));
    assert.ok(out.includes('LINT label-only-blocked #7'));
    assert.equal(gh.calls.some((c) => c[0] === 'issue' && c[1] === 'edit'), false);
  });

  it('--apply writes exactly the planned label edits', () => {
    const gh = fakeExec({ [graphqlKey('OPEN')]: openGraph() });
    runSdlc(['deps', '--apply'], { gh, git: fakeExec(), log: () => {} });
    const edits = gh.calls.filter((c) => c[0] === 'issue' && c[1] === 'edit').map((c) => c.join(' '));
    assert.deepEqual(edits, [
      `issue edit 1 --add-label ${BLOCKED_LABEL}`,
      `issue edit 4 --remove-label ${BLOCKED_LABEL} --add-label ${READY_LABEL}`,
    ]);
  });

  it('--migrate proposes edges from prose (dry run) and --apply POSTs them by databaseId', () => {
    const gh = fakeExec({
      [graphqlKey('OPEN')]: graphqlPage([
        { number: 20, id: 2000, body: 'Depends on #10 and #21\nBlocked by #1337\nNone depends on #4242', blockedBy: [] },
        { number: 21, id: 2100, body: '' },
      ]),
      // A closed blocker is resolved by one REST lookup, not by paging the closed backlog.
      'api repos/{owner}/{repo}/issues/10 --jq {id: .id, state: .state, pull_request: (.pull_request != null)}':
        JSON.stringify({ id: 1000, state: 'closed', pull_request: false }),
      // #1337 gets no canned response → parse failure → unknown → skipped.
    });
    const logs = [];
    runSdlc(['deps', '--migrate'], { gh, git: fakeExec(), log: (m) => logs.push(m) });
    const out = logs.join('\n');
    // Bodies are requested only by the migration; the OPEN query for it carries `body`.
    const graphqlCalls = gh.calls.filter((c) => c[0] === 'api' && c[1] === 'graphql');
    assert.ok(graphqlCalls.every((c) => c.some((a) => /^query=/.test(a) && a.includes(' body'))));
    assert.ok(!gh.calls.some((c) => c.includes('states=CLOSED')));
    assert.ok(out.includes('#20 blocked_by #10 (CLOSED)'));
    assert.ok(out.includes('#20 blocked_by #21 (OPEN)'));
    assert.ok(out.includes('skipped #20 → #1337'));
    assert.ok(!out.includes('4242')); // narrative mention — not a declaration, not even a skip
    assert.ok(out.includes('dry run'));
    assert.equal(gh.calls.some((c) => c.includes('POST')), false);

    runSdlc(['deps', '--migrate', '--apply'], { gh, git: fakeExec(), log: () => {} });
    const posts = gh.calls.filter((c) => c.includes('POST')).map((c) => c.join(' '));
    assert.deepEqual(posts, [
      'api -X POST repos/{owner}/{repo}/issues/20/dependencies/blocked_by -F issue_id=1000',
      'api -X POST repos/{owner}/{repo}/issues/20/dependencies/blocked_by -F issue_id=2100',
    ]);
  });

  it('#17: --migrate never converts prose from an untrusted, unvouched issue body', () => {
    const gh = fakeExec({
      [graphqlKey('OPEN')]: graphqlPage([
        { number: 20, id: 2000, body: 'Depends on #21', authorAssociation: 'NONE' },
        {
          number: 22, id: 2200, body: 'Depends on #21', authorAssociation: 'NONE',
          labels: [VOUCHED_LABEL],
        },
        { number: 21, id: 2100, body: '' },
      ]),
    });
    const logs = [];
    runSdlc(['deps', '--migrate', '--apply'], { gh, git: fakeExec(), log: (m) => logs.push(m) });
    assert.ok(logs.includes(
      'deps --migrate: skipped #20 — untrusted author, not sdlc:vouched; prose ignored',
    ));
    const posts = gh.calls.filter((c) => c.includes('POST')).map((c) => c.join(' '));
    assert.deepEqual(posts, [
      'api -X POST repos/{owner}/{repo}/issues/22/dependencies/blocked_by -F issue_id=2100',
    ]);
  });
});
