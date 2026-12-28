import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_BRANCH,
  WIP_LABEL,
  runSdlc,
  planConflictScan,
  conflictCommentBody,
  conflictPrRefusal,
  safeRef,
  CONFLICT_BOUNCE_STAGES,
} from '../sdlc/bindings/gh-issue/sdlc.mjs';
import {
  fakeExec,
  trusted,
  conflictListKey,
} from './sdlc-helpers.mjs';

/** The fakeExec key for a PR's REST author-trust fetch (conflict-scan, #17). */
const prTrustKey = (n) =>
  `api repos/{owner}/{repo}/pulls/${n} --jq {author: .user.login, `
  + 'authorAssociation: .author_association}';

describe('planConflictScan', () => {
  const BASE_TS = '2026-07-05T00:00:00Z';
  const info = (over = {}) => ({ state: 'OPEN', labels: [], comments: [], ...over });
  /** Same-repo PRs by a trusted author: the pre-#17 fixtures' implicit assumption. */
  const samePr = (prs) => prs.map((p) => ({
    isCrossRepository: false, author: 'owner', authorAssociation: 'OWNER', ...p,
  }));

  it('plans a comment (no advance) for a build-stage issue', () => {
    const prs = [
      { number: 90, headRefName: 'feat/1-x', baseRefName: DEFAULT_BRANCH, mergeable: 'CONFLICTING', linkedIssues: [1] },
    ];
    const issueInfo = { 1: info({ labels: ['stage:build'] }) };
    const { actions, skipped } = planConflictScan(samePr(prs), issueInfo, BASE_TS);
    assert.deepEqual(skipped, []);
    assert.equal(actions.length, 1);
    assert.equal(actions[0].pr, 90);
    assert.equal(actions[0].issue, 1);
    assert.equal(actions[0].advanceTo, null);
    assert.equal(actions[0].comment, `sdlc-dispatch: branch feat/1-x conflicts with ${DEFAULT_BRANCH} — needs a merge`);
  });

  it('plans a bounce back to build for verify/audit/ship issues', () => {
    for (const stage of CONFLICT_BOUNCE_STAGES) {
      const prs = [
        { number: 9, headRefName: 'feat/9', baseRefName: DEFAULT_BRANCH, mergeable: 'CONFLICTING', linkedIssues: [9] },
      ];
      const issueInfo = { 9: info({ labels: [`stage:${stage}`] }) };
      const { actions } = planConflictScan(samePr(prs), issueInfo, BASE_TS);
      assert.equal(actions[0].advanceTo, 'build', stage);
      assert.equal(actions[0].stage, stage);
    }
  });

  it('ignores non-conflicting PRs and PRs not targeting the base branch', () => {
    const prs = [
      { number: 1, headRefName: 'a', baseRefName: DEFAULT_BRANCH, mergeable: 'MERGEABLE', linkedIssues: [1] },
      { number: 2, headRefName: 'b', baseRefName: 'some-other-branch', mergeable: 'CONFLICTING', linkedIssues: [2] },
    ];
    const out = planConflictScan(samePr(prs), { 1: info(), 2: info() }, BASE_TS);
    assert.deepEqual(out.actions, []);
    assert.deepEqual(out.skipped, []);
  });

  it('excludes wip / needs-human / hold and closed/missing issues', () => {
    const prs = [
      { number: 1, headRefName: 'a', baseRefName: DEFAULT_BRANCH, mergeable: 'CONFLICTING', linkedIssues: [10] },
      { number: 2, headRefName: 'b', baseRefName: DEFAULT_BRANCH, mergeable: 'CONFLICTING', linkedIssues: [11] },
      { number: 3, headRefName: 'c', baseRefName: DEFAULT_BRANCH, mergeable: 'CONFLICTING', linkedIssues: [12] },
      { number: 4, headRefName: 'd', baseRefName: DEFAULT_BRANCH, mergeable: 'CONFLICTING', linkedIssues: [13] },
    ];
    const issueInfo = {
      10: info({ labels: ['stage:build', WIP_LABEL] }),
      11: info({ labels: ['stage:build', 'sdlc:needs-human'] }),
      12: info({ state: 'CLOSED', labels: ['stage:build'] }),
      // 13 intentionally absent (not found)
    };
    const { actions, skipped } = planConflictScan(samePr(prs), issueInfo, BASE_TS);
    assert.deepEqual(actions, []);
    assert.deepEqual(skipped.map((s) => s.issue), [10, 11, 12, 13]);
  });

  it('skips a PR with no linked issue', () => {
    const prs = [
      { number: 7, headRefName: 'z', baseRefName: DEFAULT_BRANCH, mergeable: 'CONFLICTING', linkedIssues: [] },
    ];
    const { actions, skipped } = planConflictScan(samePr(prs), {}, BASE_TS);
    assert.deepEqual(actions, []);
    assert.deepEqual(skipped, [{ pr: 7, reason: 'no linked issue' }]);
  });

  it('is idempotent: suppresses a comment already posted at/after the base watermark', () => {
    const prs = [
      { number: 1, headRefName: 'feat/1-x', baseRefName: DEFAULT_BRANCH, mergeable: 'CONFLICTING', linkedIssues: [1] },
    ];
    const body = conflictCommentBody('feat/1-x');
    const issueInfo = {
      1: info({
        labels: ['stage:build'],
        comments: trusted([{ body, createdAt: '2026-07-06T00:00:00Z' }]),
      }),
    };
    const { actions, skipped } = planConflictScan(samePr(prs), issueInfo, BASE_TS);
    assert.deepEqual(actions, []);
    assert.ok(skipped[0].reason.includes('already posted'));
  });

  it('re-nudges when the prior comment predates the last base-branch update', () => {
    const prs = [
      { number: 1, headRefName: 'feat/1-x', baseRefName: DEFAULT_BRANCH, mergeable: 'CONFLICTING', linkedIssues: [1] },
    ];
    const body = conflictCommentBody('feat/1-x');
    const issueInfo = {
      1: info({
        labels: ['stage:build'],
        comments: trusted([{ body, createdAt: '2026-07-04T00:00:00Z' }]),
      }),
    };
    // watermark compares timestamps, not strings (Z vs +00:00 offsets differ lexically).
    const { actions } = planConflictScan(samePr(prs), issueInfo, '2026-07-05T00:00:00+00:00');
    assert.equal(actions.length, 1);
  });

  it('#17: an untrusted author\'s copy of the nudge does not suppress the real one', () => {
    const prs = [{
      number: 1, headRefName: 'feat/1-x', baseRefName: DEFAULT_BRANCH,
      mergeable: 'CONFLICTING', linkedIssues: [1],
    }];
    const body = conflictCommentBody('feat/1-x');
    const forged = { body, createdAt: '2026-07-06T00:00:00Z', authorAssociation: 'NONE' };
    const issueInfo = { 1: info({ labels: ['stage:build'], comments: [forged] }) };
    const { actions } = planConflictScan(samePr(prs), issueInfo, BASE_TS);
    assert.equal(actions.length, 1);
  });

  describe('#17: only a trusted same-repo PR drives writes', () => {
    const base = {
      number: 99, headRefName: 'feat/5-x', baseRefName: DEFAULT_BRANCH,
      mergeable: 'CONFLICTING', linkedIssues: [5],
    };
    const ship = { 5: info({ labels: ['stage:ship'] }) };

    it('skips a PR by an untrusted author', () => {
      for (const authorAssociation of ['NONE', 'CONTRIBUTOR', 'FIRST_TIMER', 'owner']) {
        const pr = { ...base, isCrossRepository: false, author: 'stranger', authorAssociation };
        const { actions, skipped } = planConflictScan([pr], ship, BASE_TS);
        assert.deepEqual(actions, [], authorAssociation);
        assert.equal(skipped.length, 1);
        assert.match(skipped[0].reason, /^PR author stranger \(.+, untrusted\); ignored$/);
      }
    });

    it('skips a fork PR even when the association looks trusted', () => {
      const pr = { ...base, isCrossRepository: true, author: 'owner', authorAssociation: 'OWNER' };
      const { actions, skipped } = planConflictScan([pr], ship, BASE_TS);
      assert.deepEqual(actions, []);
      const reason = 'PR is from a fork (cross-repository); ignored';
      assert.deepEqual(skipped, [{ pr: 99, reason }]);
    });

    it('fails closed on a missing association, cross-repo flag or trust read', () => {
      const cases = [
        { ...base, isCrossRepository: false },
        { ...base, authorAssociation: 'OWNER' },
        { ...base, isCrossRepository: false, authorAssociation: 'OWNER', trustError: true },
      ];
      for (const pr of cases) {
        const { actions, skipped } = planConflictScan([pr], ship, BASE_TS);
        assert.deepEqual(actions, []);
        assert.equal(skipped.length, 1);
      }
      const why = 'PR author (unknown) (UNKNOWN, untrusted); ignored';
      assert.equal(conflictPrRefusal(cases[0]), why);
    });

    it('masks a hostile branch name in the planned comment', () => {
      const rlo = String.fromCharCode(0x202e);
      const pr = {
        ...base, headRefName: `stranger/\`@victim\`-pwn ${rlo}x`,
        isCrossRepository: false, authorAssociation: 'MEMBER',
      };
      const { actions } = planConflictScan([pr], ship, BASE_TS);
      assert.equal(actions[0].branch, 'stranger/??victim?-pwn??x');
      assert.equal(
        actions[0].comment,
        `sdlc-dispatch: branch stranger/??victim?-pwn??x conflicts with ${DEFAULT_BRANCH} `
          + '— needs a merge',
      );
      assert.equal(safeRef('feat/17-trusted-author-gate'), 'feat/17-trusted-author-gate');
      assert.equal(safeRef(''), '(unknown)');
    });
  });
});

describe('conflict-scan command (#17 author gate)', () => {
  const issueKey = 'issue view 5 --json state,labels,comments';
  const issue5 = JSON.stringify({ state: 'OPEN', labels: [{ name: 'stage:ship' }], comments: [] });
  const pr99 = (over = {}) => JSON.stringify([{
    number: 99, headRefName: 'stranger/`@victim`-pwn', baseRefName: DEFAULT_BRANCH,
    mergeable: 'CONFLICTING', closingIssuesReferences: [{ number: 5 }],
    isCrossRepository: false, ...over,
  }]);
  const writes = (gh) => gh.calls.filter((c) => c[0] === 'issue' && c[1] !== 'view');
  const run = (gh) => {
    const logs = [];
    runSdlc(['conflict-scan', '--apply'], { gh, git: fakeExec(), log: (m) => logs.push(m) });
    return logs.join('\n');
  };

  it('an untrusted PR is skipped with a logged line and zero writes', () => {
    const gh = fakeExec({
      [conflictListKey]: pr99(),
      [prTrustKey(99)]: JSON.stringify({ author: 'stranger', authorAssociation: 'NONE' }),
      [issueKey]: issue5,
    });
    const out = run(gh);
    assert.deepEqual(writes(gh), []);
    assert.ok(!gh.calls.some((c) => c.join(' ') === issueKey), 'linked issue not even read');
    assert.ok(out.includes('conflict-scan: skipped (PR #99) — PR author stranger '
      + '(NONE, untrusted); ignored'));
  });

  it('a fork PR is skipped without a trust read, even if it would look trusted', () => {
    const gh = fakeExec({
      [conflictListKey]: pr99({ isCrossRepository: true }),
      [prTrustKey(99)]: JSON.stringify({ author: 'owner', authorAssociation: 'OWNER' }),
      [issueKey]: issue5,
    });
    const out = run(gh);
    assert.deepEqual(writes(gh), []);
    assert.ok(!gh.calls.some((c) => c.join(' ') === prTrustKey(99)));
    assert.ok(out.includes('PR is from a fork (cross-repository); ignored'));
  });

  it('a missing association or a failed trust read is skipped (fail closed)', () => {
    for (const trust of [JSON.stringify({ author: 'x', authorAssociation: null }), '']) {
      const gh = fakeExec({
        [conflictListKey]: pr99(), [prTrustKey(99)]: trust, [issueKey]: issue5,
      });
      const out = run(gh);
      assert.deepEqual(writes(gh), []);
      assert.ok(out.includes('conflict-scan: skipped (PR #99)'));
    }
    // A list row without isCrossRepository is treated as a fork.
    const gh = fakeExec({
      [conflictListKey]: pr99({ isCrossRepository: undefined }),
      [prTrustKey(99)]: JSON.stringify({ author: 'owner', authorAssociation: 'OWNER' }),
      [issueKey]: issue5,
    });
    run(gh);
    assert.deepEqual(writes(gh), []);
  });

  it('a trusted same-repo PR still comments and bounces ship to build, branch masked', () => {
    const gh = fakeExec({
      [conflictListKey]: pr99(),
      [prTrustKey(99)]: JSON.stringify({ author: 'owner', authorAssociation: 'COLLABORATOR' }),
      [issueKey]: issue5,
    });
    const out = run(gh);
    const body = `sdlc-dispatch: branch stranger/??victim?-pwn conflicts with ${DEFAULT_BRANCH} `
      + '— needs a merge';
    const w = writes(gh);
    assert.equal(w.length, 2);
    assert.deepEqual(w[0], ['issue', 'comment', '5', '--body', body]);
    assert.deepEqual(w[1].slice(0, 3), ['issue', 'edit', '5']);
    assert.ok(w[1].join(' ').includes('--remove-label stage:ship'));
    assert.ok(w[1].join(' ').includes('--add-label stage:build'));
    assert.ok(out.includes('conflict-scan: PR #99 (stranger/??victim?-pwn) → comment #5'));
    assert.ok(!out.includes('`') && !out.includes('@'));
  });
});
