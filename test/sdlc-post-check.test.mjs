import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';

import {
  DEFAULT_BRANCH,
  WIP_LABEL,
  SHIPPED_LABEL,
  SdlcError,
  runSdlc,
  computeLanes,
  detectProgressStalls,
  STATUS_CAPTURE_DIR,
  HELD_FINDING_DIR,
  POST_CHECKS,
  diffStatusLines,
  findRunOutcome,
  checkClaimBeforeOutcome,
  matchRemoteHead,
  soleIssueBranch,
  checkIntakeHeadings,
  matchDocPath,
  classifyShipCommits,
  auditedHeadFrom,
  checkAuditedHead,
  newerOutcomeRunId,
  planPostCheckPark,
  formatPostCheckLine,
  statusCapturePath,
  heldFindingPath,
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

describe('post-pass checks and held findings (#89)', () => {
  const SHA1 = 'a'.repeat(40);
  const SHA2 = 'b'.repeat(40);
  const SHA3 = 'c'.repeat(40);
  const RUN = 'dispatch-20261206-0000-b622-build';
  const at = (min) => new Date(Date.UTC(2026, 11, 6, 0, min)).toISOString();
  const claimC = (run, min, lane = 'build') => ({ body: `sdlc:claim ${run} ${lane}`, createdAt: at(min) });
  const emitC = (run, min, rest = 'ADVANCE → stage:verify', attrs = []) => ({
    body: [`sdlc:emit ${run} ${rest}`, ...attrs, '', 'body'].join('\n'), createdAt: at(min),
  });

  describe('diffStatusLines', () => {
    it('equal sets give no change, order-insensitive', () => {
      assert.deepEqual(diffStatusLines(' M a\n?? b\n', '?? b\r\n M a\n'), { added: [], removed: [] });
    });
    it('reports added and removed lines', () => {
      assert.deepEqual(diffStatusLines(' M a\n', ' M a\n?? new\n'), { added: ['?? new'], removed: [] });
      assert.deepEqual(diffStatusLines(' M a\n?? x\n', ''), { added: [], removed: [' M a', '?? x'] });
    });
  });

  describe('checkClaimBeforeOutcome / findRunOutcome', () => {
    it('passes with a trusted claim then the emit', () => {
      const c = trusted([claimC(RUN, 0), emitC(RUN, 5)]);
      assert.equal(checkClaimBeforeOutcome(c, RUN).result, 'pass');
      assert.deepEqual(findRunOutcome(c, RUN), { outcome: 'ADVANCE', to: 'verify', createdAt: at(5), index: 1 });
    });
    it('fails with no claim, a claim after the emit, or a same-second claim', () => {
      assert.equal(checkClaimBeforeOutcome(trusted([emitC(RUN, 5)]), RUN).result, 'fail');
      assert.equal(checkClaimBeforeOutcome(trusted([emitC(RUN, 5), claimC(RUN, 6)]), RUN).result, 'fail');
      assert.equal(checkClaimBeforeOutcome(trusted([claimC(RUN, 5), emitC(RUN, 5)]), RUN).result, 'fail');
    });
    it('fails when the only claim is untrusted, superseded or before a settle marker', () => {
      const untrusted = [{ ...claimC(RUN, 0), authorAssociation: 'NONE' }, ...trusted([emitC(RUN, 5)])];
      assert.equal(checkClaimBeforeOutcome(untrusted, RUN).result, 'fail');
      const sup = trusted([{ body: `sdlc:claim ${RUN} build (superseded)`, createdAt: at(0) }, emitC(RUN, 5)]);
      assert.equal(checkClaimBeforeOutcome(sup, RUN).result, 'fail');
      const settled = trusted([claimC(RUN, 0), emitC('other-run', 2), emitC(RUN, 5)]);
      assert.equal(checkClaimBeforeOutcome(settled, RUN).result, 'fail');
      assert.match(checkClaimBeforeOutcome(settled, RUN).detail, /no trusted claim by/);
    });
    it('skips with no outcome record by the run-id', () => {
      assert.equal(checkClaimBeforeOutcome(trusted([claimC(RUN, 0)]), RUN).result, 'skip');
      assert.equal(findRunOutcome(trusted([emitC('other', 1)]), RUN), null);
    });
    it("reads ship's terminal ADVANCE as to null", () => {
      assert.deepEqual(
        findRunOutcome(trusted([claimC(RUN, 0), emitC(RUN, 1, 'ADVANCE')]), RUN),
        { outcome: 'ADVANCE', to: null, createdAt: at(1), index: 1 },
      );
    });
  });

  describe('matchRemoteHead', () => {
    const ls = `${SHA2}\trefs/heads/dev\n${SHA1}\trefs/heads/feat/83-x\n${SHA3}\trefs/heads/feat/830-x\n`;
    it('passes on a full SHA and a 7-char prefix', () => {
      assert.equal(matchRemoteHead(ls, 83, SHA1).result, 'pass');
      assert.equal(matchRemoteHead(ls, 83, SHA1.slice(0, 7)).result, 'pass');
    });
    it('fails on a mismatch with a branch present, naming it', () => {
      const r = matchRemoteHead(ls, 83, SHA3);
      assert.equal(r.result, 'fail');
      assert.equal(r.detail, 'reported head ccccccc is not the remote head of feat/83-x');
    });
    it('is unavailable with no issue branch; feat/830-x is not #83', () => {
      assert.equal(matchRemoteHead(`${SHA3}\trefs/heads/feat/830-x\n`, 83, SHA3).result, 'unavailable');
    });
    it('fails on two conforming branches even when the head matches one of them (#100)', () => {
      const two = `${SHA1}\trefs/heads/feat/83-a\n${SHA2}\trefs/heads/fix/83-b\n`;
      assert.deepEqual(matchRemoteHead(two, 83, SHA1), { result: 'fail', detail: '2 issue branches on origin' });
    });
    it('excludes the design branch: its head fails naming only the issue branch; alone it is unavailable (#100)', () => {
      const withDesign = `${SHA3}\trefs/heads/docs/83-design\n${SHA1}\trefs/heads/feat/83-x\n`;
      assert.deepEqual(matchRemoteHead(withDesign, 83, SHA3), {
        result: 'fail', detail: 'reported head ccccccc is not the remote head of feat/83-x',
      });
      assert.equal(matchRemoteHead(withDesign, 83, SHA1).result, 'pass');
      assert.deepEqual(matchRemoteHead(`${SHA3}\trefs/heads/docs/83-design\n`, 83, SHA3),
        { result: 'unavailable', detail: 'no issue branch on origin' });
    });
    it('adopted off-pattern branch: alone unavailable; beside its recut, the recut is read (#100)', () => {
      const adopted = `${SHA2}\trefs/heads/feature/legacy-export\n`;
      assert.equal(matchRemoteHead(adopted, 83, SHA2).result, 'unavailable');
      const recut = `${adopted}${SHA2}\trefs/heads/feat/83-x\n`;
      assert.deepEqual(matchRemoteHead(recut, 83, SHA2), { result: 'pass', detail: 'remote head of feat/83-x' });
    });
  });

  describe('soleIssueBranch (#100)', () => {
    const ref = (sha, name) => `${sha}\trefs/heads/${name}\n`;
    it('zero gives count 0, one gives the branch, two conforming give count 2', () => {
      assert.deepEqual(soleIssueBranch(ref(SHA2, 'dev'), 83), { count: 0 });
      assert.deepEqual(soleIssueBranch(ref(SHA1, 'feat/83-x'), 83), { branch: 'feat/83-x', sha: SHA1 });
      assert.deepEqual(soleIssueBranch(ref(SHA1, 'feat/83-a') + ref(SHA2, 'fix/83-b'), 83), { count: 2 });
    });
    it('excludes docs/<N>-design', () => {
      assert.deepEqual(soleIssueBranch(ref(SHA3, 'docs/83-design'), 83), { count: 0 });
      assert.deepEqual(soleIssueBranch(ref(SHA3, 'docs/83-design') + ref(SHA1, 'feat/83-x'), 83),
        { branch: 'feat/83-x', sha: SHA1 });
    });
    it('feat/830-x is not #83; a test/<N>-host branch is accepted as the sole branch', () => {
      assert.deepEqual(soleIssueBranch(ref(SHA1, 'feat/830-x'), 83), { count: 0 });
      assert.deepEqual(soleIssueBranch(ref(SHA1, 'test/83-host'), 83), { branch: 'test/83-host', sha: SHA1 });
    });
    it('adopted off-pattern branch: alone count 0; beside its recut, the recut', () => {
      assert.deepEqual(soleIssueBranch(ref(SHA2, 'feature/legacy-export'), 83), { count: 0 });
      assert.deepEqual(soleIssueBranch(ref(SHA2, 'feature/legacy-export') + ref(SHA2, 'feat/83-x'), 83),
        { branch: 'feat/83-x', sha: SHA2 });
    });
    it('empty or missing input gives count 0', () => {
      assert.deepEqual(soleIssueBranch('', 83), { count: 0 });
      assert.deepEqual(soleIssueBranch(undefined, 83), { count: 0 });
    });
  });

  describe('checkIntakeHeadings', () => {
    it('passes with both headings at column 0', () => {
      assert.deepEqual(checkIntakeHeadings('text\n## Requirements\nr\n## Acceptance criteria  \n- [ ] a\n'),
        { result: 'pass', missing: [] });
    });
    it('fails with one missing, indented, only inside a fence, or setext', () => {
      assert.deepEqual(checkIntakeHeadings('## Requirements\n').missing, ['## Acceptance criteria']);
      assert.equal(checkIntakeHeadings(' ## Requirements\n## Acceptance criteria\n').result, 'fail');
      assert.equal(checkIntakeHeadings('```\n## Requirements\n```\n## Acceptance criteria\n').result, 'fail');
      assert.equal(checkIntakeHeadings('Requirements\n---\n## Acceptance criteria\n').result, 'fail');
    });
  });

  describe('matchDocPath / classifyShipCommits', () => {
    const DOCS = ['README.md', 'docs/', 'sdlc/README.md', '.github/skills/*/SKILL.md', 'docs/lessons'];
    it('matches equal paths, directory prefixes and one-segment globs only', () => {
      assert.equal(matchDocPath('README.md', DOCS), true);
      assert.equal(matchDocPath('docs/x/y.md', DOCS), true);
      assert.equal(matchDocPath('.github/skills/a/SKILL.md', DOCS), true);
      assert.equal(matchDocPath('.github/skills/a/b/SKILL.md', DOCS), false);
      assert.equal(matchDocPath('sdlc/README.md.bak', DOCS), false);
      assert.equal(matchDocPath('sdlc/bindings/gh-issue/sdlc.mjs', DOCS), false);
      assert.equal(matchDocPath('docs/lessons/9.md', ['docs/lessons']), true);
      assert.equal(matchDocPath('docs/lessonsX.md', ['docs/lessons']), false);
    });
    it('docs-only commits and a clean merge pass', () => {
      const commits = [
        { sha: SHA1, parents: [SHA2], files: ['docs/a.md'] },
        { sha: SHA3, parents: [SHA1, SHA2], files: [] },
      ];
      assert.deepEqual(classifyShipCommits(commits, { [SHA3]: [] }, DOCS), { result: 'pass', offending: [] });
    });
    it('a non-doc commit fails naming its SHA', () => {
      const commits = [{ sha: SHA1, parents: [SHA2], files: ['docs/a.md', 'test/x.mjs'] }];
      assert.deepEqual(classifyShipCommits(commits, {}, DOCS), { result: 'fail', offending: [SHA1] });
    });
    it('a merge with a hand-resolved non-doc path fails', () => {
      const commits = [{ sha: SHA3, parents: [SHA1, SHA2], files: [] }];
      assert.equal(classifyShipCommits(commits, { [SHA3]: ['code.js'] }, DOCS).result, 'fail');
    });
    it('remerge unsupported: a merge touching a non-doc path fails, a docs-only one passes', () => {
      const bad = [{ sha: SHA3, parents: [SHA1, SHA2], files: ['code.js'] }];
      assert.equal(classifyShipCommits(bad, { [SHA3]: null }, DOCS).result, 'fail');
      const ok = [{ sha: SHA3, parents: [SHA1, SHA2], files: ['docs/a.md'] }];
      assert.equal(classifyShipCommits(ok, { [SHA3]: null }, DOCS).result, 'pass');
    });
  });

  describe('auditedHeadFrom', () => {
    const audit = (run, min, head) => emitC(run, min, 'ADVANCE → stage:ship', [`sdlc:head ${head}`]);
    it('the newest trusted audit ADVANCE head wins', () => {
      assert.equal(auditedHeadFrom(trusted([audit('r1-audit', 1, SHA1), audit('r2-audit', 2, SHA2)])), SHA2);
    });
    it('an untrusted record is ignored; unknown or no head gives null', () => {
      const forged = [...trusted([audit('r1-audit', 1, SHA1)]), { ...audit('x', 2, SHA3), authorAssociation: 'NONE' }];
      assert.equal(auditedHeadFrom(forged), SHA1);
      assert.equal(auditedHeadFrom(trusted([audit('r1', 1, SHA1), audit('r2', 2, 'unknown')])), null);
      assert.equal(auditedHeadFrom(trusted([emitC('r', 1, 'ADVANCE → stage:ship')])), null);
      assert.equal(auditedHeadFrom(trusted([emitC('r', 1, 'ADVANCE → stage:audit', [`sdlc:head ${SHA1}`])])), null);
    });
  });

  describe('planPostCheckPark', () => {
    it('writes when open and unlocked, or locked by this run-id; a stage-less shipped issue is not skipped', () => {
      assert.equal(planPostCheckPark({ state: 'OPEN', labels: ['stage:verify'], owner: null }, RUN).write, true);
      assert.equal(planPostCheckPark({ state: 'OPEN', labels: [WIP_LABEL], owner: RUN }, RUN).write, true);
      assert.equal(planPostCheckPark({ state: 'OPEN', labels: [SHIPPED_LABEL], owner: null }, RUN).write, true);
    });
    it('skips closed, already parked, locked by another or by an unknown owner', () => {
      assert.equal(planPostCheckPark({ state: 'CLOSED', labels: [], owner: null }, RUN).write, false);
      assert.equal(planPostCheckPark({ state: 'OPEN', labels: ['sdlc:needs-human'] }, RUN).write, false);
      assert.equal(planPostCheckPark({ state: 'OPEN', labels: [WIP_LABEL], owner: 'other' }, RUN).write, false);
      assert.equal(planPostCheckPark({ state: 'OPEN', labels: [WIP_LABEL], owner: null }, RUN).write, false);
    });
    it('skips when a newer outcome by another run-id was recorded since (#91)', () => {
      assert.deepEqual(
        planPostCheckPark({ state: 'OPEN', labels: ['stage:audit'], owner: null, newerOutcome: 'other-run' }, RUN),
        { write: false, reason: 'newer outcome by other-run since' },
      );
    });
    it('writes when the newer-outcome field is absent, null or the judged run-id (#91)', () => {
      assert.equal(planPostCheckPark({ state: 'OPEN', labels: [], owner: null, newerOutcome: null }, RUN).write, true);
      assert.equal(planPostCheckPark({ state: 'OPEN', labels: [], owner: null, newerOutcome: RUN }, RUN).write, true);
      assert.equal(planPostCheckPark({ state: 'OPEN', labels: [], owner: null }, RUN).write, true);
    });
  });

  describe('newerOutcomeRunId (#91)', () => {
    it('a different run-id\'s outcome after the judged run\'s own outcome is newer', () => {
      const c = trusted([claimC(RUN, 0), emitC(RUN, 5), claimC('later-run', 6, 'verify'), emitC('later-run', 7)]);
      assert.equal(newerOutcomeRunId(c, RUN), 'later-run');
    });
    it('the judged run\'s own outcome being newest gives null', () => {
      const c = trusted([emitC('earlier-run', 0), claimC(RUN, 1), emitC(RUN, 5)]);
      assert.equal(newerOutcomeRunId(c, RUN), null);
    });
    it('judged run claimed, emitted nothing, newest outcome is an earlier run\'s: null, so the park is written', () => {
      const c = trusted([claimC('earlier-run', 0, 'design'), emitC('earlier-run', 1), claimC(RUN, 2)]);
      assert.equal(newerOutcomeRunId(c, RUN), null);
      assert.equal(planPostCheckPark({
        state: 'OPEN', labels: ['stage:build'], owner: null, newerOutcome: newerOutcomeRunId(c, RUN),
      }, RUN).write, true);
    });
    it('judged run claimed and emitted nothing, then another run emitted: that run is newer', () => {
      const c = trusted([claimC(RUN, 0), claimC('other-run', 3), emitC('other-run', 4)]);
      assert.equal(newerOutcomeRunId(c, RUN), 'other-run');
    });
    it('untrusted outcomes are ignored; no claim and no outcome by the run gives null', () => {
      const forged = [...trusted([claimC(RUN, 0), emitC(RUN, 5)]), { ...emitC('forger', 6), authorAssociation: 'NONE' }];
      assert.equal(newerOutcomeRunId(forged, RUN), null);
      assert.equal(newerOutcomeRunId(trusted([emitC('other-run', 1)]), RUN), null);
      assert.equal(newerOutcomeRunId(undefined, RUN), null);
    });
    it('a superseded own claim is not a reference point', () => {
      const c = trusted([{ body: `sdlc:claim ${RUN} build (superseded)`, createdAt: at(0) }, emitC('other-run', 1)]);
      assert.equal(newerOutcomeRunId(c, RUN), null);
    });
  });

  describe('checkAuditedHead (#91)', () => {
    it('match is ok; a different remote head is a mismatch; no remote head is unreadable', () => {
      assert.deepEqual(checkAuditedHead(SHA1, SHA1), { ok: true });
      assert.deepEqual(checkAuditedHead(SHA1, SHA2), { ok: false, reason: 'mismatch' });
      assert.deepEqual(checkAuditedHead(SHA1, null), { ok: false, reason: 'unreadable' });
    });
  });

  describe('capture and held-finding paths', () => {
    it('build the paths under .git/ and refuse a bad run-id or issue', () => {
      const root = path.join(os.tmpdir(), 'repo');
      assert.equal(statusCapturePath(root, RUN), path.join(root, '.git', STATUS_CAPTURE_DIR, `${RUN}.txt`));
      assert.equal(heldFindingPath(root, '89', RUN, Date.UTC(2026, 11, 6, 1, 2, 3, 456)),
        path.join(root, '.git', HELD_FINDING_DIR, `20261206T010203Z-89-${RUN}.md`));
      throwsSdlc(() => statusCapturePath(root, '../x'));
      throwsSdlc(() => heldFindingPath(root, '089', RUN, 0));
      assert.equal(formatPostCheckLine(89, 'build', 'remote-head', { result: 'skip', detail: 'no head reported' }),
        'post-check: #89 (build) remote-head skip — no head reported');
    });
  });

  describe('computeLanes ship-check park exemption', () => {
    const z = (n, labels) => ({ number: n, labels, createdAt: at(n), authorAssociation: 'OWNER' });
    it('zero-stage shipped + needs-human is not an integrity fault, not enrolled, counted as shipped', () => {
      const { integrity, enrol, enrolSkipped } = computeLanes([z(1, [SHIPPED_LABEL, 'sdlc:needs-human'])]);
      assert.deepEqual(integrity, []);
      assert.deepEqual(enrol, []);
      assert.equal(enrolSkipped.shipped, 1);
    });
    it('zero-stage shipped + wip, or needs-human without shipped, is still a fault', () => {
      const { integrity } = computeLanes([
        z(2, [SHIPPED_LABEL, WIP_LABEL]),
        z(3, [SHIPPED_LABEL, 'sdlc:needs-human', WIP_LABEL]),
        z(4, ['sdlc:needs-human']),
      ]);
      assert.deepEqual(integrity.map((v) => v.number), [2, 3, 4]);
    });
  });

  describe('runSdlc emit records the audited head', () => {
    const N = '89';
    const LABELS = 'issue view 89 --json labels --jq .labels[].name';
    const BRANCHES = 'api repos/{owner}/{repo}/branches --paginate --jq .[] | [.name, .commit.sha] | @tsv';
    const base = {
      [commentsKey(89)]: JSON.stringify(trusted([claimC('run-a', 0, 'audit')])),
      [BRANCHES]: `dev\t${SHA2}\nfeat/89-x\t${SHA1}\n`,
    };
    const posted = (gh) => gh.calls.find((c) => c[1] === 'comment')[4];
    it('an audit → ship ADVANCE writes sdlc:head <sha> under the marker', () => {
      const gh = fakeExec({ ...base, [LABELS]: 'stage:audit\nsdlc:wip\n' });
      runSdlc(['emit', N, 'run-a', 'ADVANCE', '--to', 'ship', '--audited-sha', SHA1, '--body', 'ok'], { gh, log: () => {} });
      assert.equal(posted(gh), `sdlc:emit run-a ADVANCE → stage:ship\nsdlc:head ${SHA1}\n\nok`);
    });
    describe('--audited-sha (#91)', () => {
      const auditGh = (over = {}) => fakeExec({ ...base, [LABELS]: 'stage:audit\nsdlc:wip\n', ...over });
      const emitArgs = (extra = []) => ['emit', N, 'run-a', 'ADVANCE', '--to', 'ship', ...extra, '--body', 'ok'];
      const writes = (gh) => writesOf62(gh.calls);
      it('records the passed SHA when it equals the remote head', () => {
        const gh = auditGh();
        runSdlc(emitArgs(['--audited-sha', SHA1]), { gh, log: () => {} });
        assert.equal(posted(gh), `sdlc:emit run-a ADVANCE → stage:ship\nsdlc:head ${SHA1}\n\nok`);
      });
      it('refuses with nothing written when the remote head differs', () => {
        const gh = auditGh();
        throwsSdlc(() => runSdlc(emitArgs(['--audited-sha', SHA2]), { gh, log: () => {} }),
          /remote head aaaaaaa differs from audited bbbbbbb/);
        assert.deepEqual(writes(gh), []);
        // The next: hint carries lanes/audit.md's rule, not an unconditional re-review (#134).
        let err = null;
        try {
          runSdlc(emitArgs(['--audited-sha', SHA2]), { gh: auditGh(), log: () => {} });
        } catch (e) {
          err = e;
        }
        assert.ok(err instanceof SdlcError, String(err));
        assert.match(err.next, /doc-only/);
        assert.match(err.next, /BOUNCE to build/);
        assert.match(err.next, /unreviewed-commits/);
        assert.match(err.next, /second mismatch is a PARK/);
        assert.ok(!err.next.includes('\n'), 'next: stays one line');
      });
      it('refuses with nothing written when the remote head is unreadable', () => {
        for (const gh of [
          auditGh({ [BRANCHES]: `dev\t${SHA2}\n` }),
          auditGh({ [BRANCHES]: `feat/89-a\t${SHA1}\nfix/89-b\t${SHA2}\n` }),
          failingOn({ ...base, [LABELS]: 'stage:audit\nsdlc:wip\n' }, BRANCHES),
        ]) {
          throwsSdlc(() => runSdlc(emitArgs(['--audited-sha', SHA1]), { gh, log: () => {} }),
            /could not read the remote head/);
          assert.deepEqual(writes(gh), []);
        }
      });
      it('passes against a sole test/<N>-host branch (#100 no-branch fallback)', () => {
        const gh = auditGh({ [BRANCHES]: `dev\t${SHA2}\ntest/89-host\t${SHA1}\n` });
        runSdlc(emitArgs(['--audited-sha', SHA1]), { gh, log: () => {} });
        assert.equal(posted(gh), `sdlc:emit run-a ADVANCE → stage:ship\nsdlc:head ${SHA1}\n\nok`);
      });
      it('refuses an audit ADVANCE without the flag, with nothing written', () => {
        const gh = auditGh();
        throwsSdlc(() => runSdlc(emitArgs(), { gh, log: () => {} }), /needs --audited-sha/);
        assert.deepEqual(writes(gh), []);
      });
      it('refuses the flag on a build ADVANCE, with nothing written', () => {
        const gh = fakeExec({ ...base, [LABELS]: 'stage:build\nsdlc:wip\n' });
        throwsSdlc(() => runSdlc(['emit', N, 'run-a', 'ADVANCE', '--to', 'verify', '--audited-sha', SHA1], {
          gh, log: () => {},
        }), /--audited-sha/);
        assert.deepEqual(writes(gh), []);
      });
      it('refuses the flag on a BOUNCE, or a short or uppercase SHA, before any gh call', () => {
        for (const extra of [
          ['BOUNCE', '--to', 'build', '--audited-sha', SHA1],
          ['ADVANCE', '--to', 'ship', '--audited-sha', SHA1.slice(0, 7)],
          ['ADVANCE', '--to', 'ship', '--audited-sha', SHA1.toUpperCase()],
          ['ADVANCE', '--to', 'ship', '--audited-sha'],
        ]) {
          const gh = auditGh();
          throwsSdlc(() => runSdlc(['emit', N, 'run-a', ...extra], { gh, log: () => {} }), /--audited-sha/);
          assert.deepEqual(gh.calls, [], extra.join(' '));
        }
      });
      it('usage lists --audited-sha on emit and --idle on post-check', () => {
        const logs = [];
        runSdlc(['--help'], { log: (m) => logs.push(m) });
        assert.match(logs.join('\n'), /sdlc emit .*--audited-sha <sha>/);
        assert.match(logs.join('\n'), /sdlc post-check --idle <run-id>/);
      });
    });
    it('a build → verify ADVANCE comment is unchanged', () => {
      const gh = fakeExec({ ...base, [LABELS]: 'stage:build\nsdlc:wip\n' });
      runSdlc(['emit', N, 'run-a', 'ADVANCE', '--to', 'verify', '--body', 'ok'], { gh, log: () => {} });
      assert.equal(posted(gh), 'sdlc:emit run-a ADVANCE → stage:verify\n\nok');
    });
    it('an audit ADVANCE head does not change progress-stall results', () => {
      const cont = (min) => emitC('b', min, 'CONTINUE', [`sdlc:head ${SHA1}`]);
      const three = trusted([cont(1), cont(2), cont(3)]);
      const broken = trusted([cont(1), cont(2), emitC('a', 3, 'ADVANCE → stage:ship', [`sdlc:head ${SHA1}`])]);
      assert.deepEqual(detectProgressStalls(three).map((s) => s.signal), ['no-progress-continue']);
      assert.deepEqual(detectProgressStalls(broken), []);
    });
  });

  // --- command-level tests with fake gh / git / fs -----------------------------
  const ROOT = path.join(os.tmpdir(), 'sdlc89-main');
  const GITDIR = path.join(ROOT, '.git');
  function fakeFiles(initial = {}) {
    const store = new Map(Object.entries(initial));
    const ops = [];
    return {
      store,
      ops,
      mkdirSync: (p, opts) => ops.push(['mkdir', p, opts]),
      writeFileSync: (p, data, opts) => {
        ops.push(['write', p, opts]);
        if (opts?.flag === 'wx' && store.has(p)) {
          const e = new Error('exists');
          e.code = 'EEXIST';
          throw e;
        }
        store.set(p, String(data));
      },
      readFileSync: (p) => {
        if (!store.has(p)) {
          const e = new Error('ENOENT');
          e.code = 'ENOENT';
          throw e;
        }
        return store.get(p);
      },
      rmSync: (p) => {
        ops.push(['rm', p]);
        store.delete(p);
      },
    };
  }
  function fakeGit({ status = '', ls = '', log = '', remerge = {} } = {}) {
    const calls = [];
    const fn = (args) => {
      calls.push(args);
      const a = args[0] === '-C' ? args.slice(2) : args;
      if (a[0] === 'rev-parse' && a.includes('--git-common-dir')) return `${GITDIR}\n`;
      if (a[0] === 'rev-parse') return `${GITDIR}\n${ROOT}\n`;
      if (a[0] === 'status') return status;
      if (a[0] === 'ls-remote') return ls;
      if (a[0] === 'log') return log;
      if (a[0] === 'show') {
        const sha = a.at(-1);
        if (remerge[sha] === null) throw new Error('unknown option');
        return (remerge[sha] ?? []).join('\n');
      }
      if (a[0] === 'diff') return 'code.js\n';
      return '';
    };
    fn.calls = calls;
    return fn;
  }
  const N = '89';
  const CAP = statusCapturePath(ROOT, RUN);
  const PR_KEY = (b) => `pr view ${b} --json state --jq .state`;
  const ghFor = ({ labels = ['stage:verify'], comments, body = '', state = 'open', timeline = [], pr = 'OPEN\n' } = {}) => fakeExec({
    [issueTrustKey(N)]: issueTrust(89, { labels, body, state }),
    [commentsKey(N)]: JSON.stringify(trusted(comments ?? [claimC(RUN, 0), emitC(RUN, 5)])),
    [timelineKey(N)]: JSON.stringify(timeline),
    [PR_KEY('feat/89-x')]: pr,
  });
  const run = (argv, { gh = ghFor(), git = fakeGit(), files = fakeFiles({ [CAP]: '' }) } = {}) => {
    const logs = [];
    runSdlc(['post-check', ...argv], { gh, git, files, log: (m) => logs.push(m) });
    return { logs, gh, git, files };
  };
  const line = (logs, check) => logs.find((l) => /^post-check: #89 \(\w+\) /.test(l) && l.includes(`) ${check} `));
  const ghWrites = (gh) => writesOf62(gh.calls);

  describe('runSdlc post-check', () => {
    it('--capture writes the main checkout status under the injected main root', () => {
      const files = fakeFiles();
      const logs = [];
      runSdlc(['post-check', '--capture', RUN], {
        git: fakeGit({ status: ' M a\n?? b\n' }), files, log: (m) => logs.push(m),
      });
      assert.equal(files.store.get(CAP), ' M a\n?? b\n');
      assert.deepEqual(logs, [`post-check: captured main-checkout status for ${RUN} (2 entries)`]);
    });

    it('all checks pass or skip on a clean build ADVANCE; --apply writes nothing and deletes the capture', () => {
      const { logs, gh, files } = run(['build', N, RUN, '--apply']);
      assert.match(line(logs, 'main-checkout'), / pass$/);
      assert.match(line(logs, 'claim-before-outcome'), / pass$/);
      assert.match(line(logs, 'remote-head'), / skip — no head reported$/);
      assert.match(line(logs, 'intake-sections'), / skip/);
      assert.match(line(logs, 'ship-evidence'), / skip/);
      assert.ok(logs.includes('post-check: #89 (build) OK'), logs.join('\n'));
      assert.deepEqual(ghWrites(gh), []);
      assert.ok(!files.store.has(CAP));
      assert.deepEqual(files.ops.filter((o) => o[0] === 'rm'), [['rm', CAP]]);
    });

    it('main-checkout change is a warn with one changed line per entry and no park, even with --apply', () => {
      const { logs, gh } = run(['build', N, RUN, '--apply'], {
        git: fakeGit({ status: '?? stray\n' }), files: fakeFiles({ [CAP]: ' M gone\n' }),
      });
      assert.match(line(logs, 'main-checkout'), /warn — main checkout changed \(1 entries added, 1 removed\)/);
      assert.ok(logs.includes('post-check: #89 (build) main-checkout changed ?? stray'));
      assert.ok(logs.includes('post-check: #89 (build) main-checkout changed  M gone'));
      assert.ok(logs.includes('post-check: #89 (build) OK'));
      assert.ok(logs.some((l) => l.startsWith('post-check: #89 (build) notes main-checkout: warn')));
      assert.deepEqual(ghWrites(gh), []);
    });

    it('main-checkout is unavailable without a capture', () => {
      const { logs } = run(['build', N, RUN], { files: fakeFiles() });
      assert.match(line(logs, 'main-checkout'), / unavailable/);
    });

    it('claim-before-outcome fail parks with a one-line names-only comment (label first)', () => {
      const gh = ghFor({ comments: [emitC(RUN, 5)] });
      const { logs } = run(['build', N, RUN, '--apply'], { gh });
      assert.match(line(logs, 'claim-before-outcome'), / fail — no trusted claim/);
      assert.ok(logs.includes('post-check: #89 (build) FAILED claim-before-outcome'));
      assert.deepEqual(ghWrites(gh), [
        ['issue', 'edit', N, '--add-label', 'sdlc:needs-human'],
        ['issue', 'comment', N, '--body',
          `sdlc-dispatch: post-pass check failed — claim-before-outcome (worker ${RUN}); parked for human review.`],
      ]);
    });

    it('without --apply a fail writes nothing and deletes nothing', () => {
      const gh = ghFor({ comments: [emitC(RUN, 5)] });
      const files = fakeFiles({ [CAP]: '' });
      run(['build', N, RUN], { gh, files });
      assert.deepEqual(ghWrites(gh), []);
      assert.ok(files.store.has(CAP));
      assert.deepEqual(files.ops, []);
    });

    it('remote-head pass and fail', () => {
      const ls = `${SHA1}\trefs/heads/feat/89-x\n`;
      const ok = run(['build', N, RUN, '--head', SHA1.slice(0, 7)], { git: fakeGit({ ls }) });
      assert.match(line(ok.logs, 'remote-head'), / pass/);
      const gh = ghFor();
      const bad = run(['build', N, RUN, '--head', SHA2, '--apply'], { gh, git: fakeGit({ ls }) });
      assert.match(line(bad.logs, 'remote-head'), / fail — reported head bbbbbbb is not the remote head of feat\/89-x/);
      assert.match(ghWrites(gh)[1][4], /check failed — remote-head \(worker/);
      assert.ok(!ghWrites(gh)[1][4].includes('bbbbbbb'), 'no SHA in the park comment');
    });

    it('intake-sections pass and fail after an intake ADVANCE', () => {
      const IRUN = 'dispatch-20261206-0000-b622-intake';
      const comments = [claimC(IRUN, 0, 'intake'), emitC(IRUN, 5, 'ADVANCE → stage:design')];
      const files = () => fakeFiles({ [statusCapturePath(ROOT, IRUN)]: '' });
      const ok = run(['intake', N, IRUN], {
        gh: ghFor({ comments, body: 'x\n## Requirements\n## Acceptance criteria\n' }), files: files(),
      });
      assert.match(line(ok.logs, 'intake-sections'), / pass$/);
      const gh = ghFor({ comments, body: 'x\n## Requirements\n' });
      const bad = run(['intake', N, IRUN, '--apply'], { gh, files: files() });
      assert.match(line(bad.logs, 'intake-sections'), /fail — missing heading\(s\) ## Acceptance criteria at line start/);
      assert.equal(ghWrites(gh).length, 2);
    });

    describe('ship-evidence', () => {
      const SRUN = 'dispatch-20261206-0000-b622-ship';
      const comments = [
        emitC('a-audit', 1, 'ADVANCE → stage:ship', [`sdlc:head ${SHA1}`]),
        claimC(SRUN, 2, 'ship'),
        emitC(SRUN, 5, 'ADVANCE'),
      ];
      const ls = `${SHA2}\trefs/heads/feat/89-x\n${SHA3}\trefs/heads/docs/89-design\n`;
      const files = () => fakeFiles({ [statusCapturePath(ROOT, SRUN)]: '' });
      const DOCS = ['--doc-path', 'docs/', '--doc-path', 'README.md'];
      const shipGh = (over = {}) => ghFor({ labels: [SHIPPED_LABEL], comments, ...over });

      it('passes on docs-only commits and a clean merge', () => {
        const git = fakeGit({
          ls,
          log: `\0${SHA2} ${SHA3}\n\ndocs/a.md\n\0${SHA3} ${SHA1} ${SHA2}\n`,
          remerge: { [SHA3]: [] },
        });
        const { logs } = run(['ship', N, SRUN, ...DOCS], { gh: shipGh(), git, files: files() });
        assert.match(line(logs, 'ship-evidence'), / pass$/);
        const logCall = git.calls.find((c) => c.includes('log'));
        assert.ok(logCall.includes(`${SHA1}..origin/feat/89-x`) && logCall.includes(`origin/${DEFAULT_BRANCH}`));
      });

      it('fails on a non-doc commit and parks the stage-less shipped issue', () => {
        const git = fakeGit({ ls, log: `\0${SHA2} ${SHA1}\n\nsdlc/x.mjs\n` });
        const gh = shipGh();
        const { logs } = run(['ship', N, SRUN, ...DOCS, '--apply'], { gh, git, files: files() });
        assert.match(line(logs, 'ship-evidence'), /fail — non-doc commits after aaaaaaa: bbbbbbb/);
        assert.deepEqual(ghWrites(gh)[0], ['issue', 'edit', N, '--add-label', 'sdlc:needs-human']);
        assert.ok(!ghWrites(gh)[1][4].includes('sdlc/x.mjs'));
      });

      it('fails on a hand-resolved non-doc merge, and on a merge when remerge-diff is unsupported', () => {
        const log = `\0${SHA3} ${SHA1} ${SHA2}\n`;
        const a = run(['ship', N, SRUN, ...DOCS], {
          gh: shipGh(), git: fakeGit({ ls, log, remerge: { [SHA3]: ['code.js'] } }), files: files(),
        });
        assert.match(line(a.logs, 'ship-evidence'), / fail/);
        const b = run(['ship', N, SRUN, ...DOCS], {
          gh: shipGh(), git: fakeGit({ ls, log, remerge: { [SHA3]: null } }), files: files(),
        });
        assert.match(line(b.logs, 'ship-evidence'), / fail/);
      });

      it('fails on wrong labels or a non-open PR', () => {
        const git = fakeGit({ ls, log: '' });
        const a = run(['ship', N, SRUN, ...DOCS], { gh: shipGh({ labels: ['stage:ship'] }), git, files: files() });
        assert.match(line(a.logs, 'ship-evidence'), /fail — labels are not/);
        const b = run(['ship', N, SRUN, ...DOCS], { gh: shipGh({ pr: 'MERGED\n' }), git, files: files() });
        assert.match(line(b.logs, 'ship-evidence'), /fail — PR is MERGED/);
      });

      it('is unavailable with no doc paths or no audited SHA, and --audited-sha supplies one', () => {
        const git = fakeGit({ ls, log: '' });
        const a = run(['ship', N, SRUN], { gh: shipGh(), git, files: files() });
        assert.match(line(a.logs, 'ship-evidence'), /unavailable — no --doc-path/);
        const noAudit = [claimC(SRUN, 2, 'ship'), emitC(SRUN, 5, 'ADVANCE')];
        const b = run(['ship', N, SRUN, ...DOCS], { gh: shipGh({ comments: noAudit }), git, files: files() });
        assert.match(line(b.logs, 'ship-evidence'), /unavailable — no audited SHA/);
        const c = run(['ship', N, SRUN, ...DOCS, '--audited-sha', SHA1], {
          gh: shipGh({ comments: noAudit }), git, files: files(),
        });
        assert.match(line(c.logs, 'ship-evidence'), / pass$/);
      });

      it('is unavailable with zero or two conforming branches (#100)', () => {
        const zero = run(['ship', N, SRUN, ...DOCS], {
          gh: shipGh(), git: fakeGit({ ls: `${SHA3}\trefs/heads/docs/89-design\n`, log: '' }), files: files(),
        });
        assert.match(line(zero.logs, 'ship-evidence'), /unavailable — 0 issue branches on origin/);
        const two = run(['ship', N, SRUN, ...DOCS], {
          gh: shipGh(), git: fakeGit({ ls: `${SHA2}\trefs/heads/feat/89-a\n${SHA3}\trefs/heads/fix/89-b\n`, log: '' }),
          files: files(),
        });
        assert.match(line(two.logs, 'ship-evidence'), /unavailable — 2 issue branches on origin/);
      });

      it('a sole test/<N>-host branch is used for the PR view and the log range (#100)', () => {
        const gh = fakeExec({
          [issueTrustKey(N)]: issueTrust(89, { labels: [SHIPPED_LABEL], body: '', state: 'open' }),
          [commentsKey(N)]: JSON.stringify(trusted(comments)),
          [timelineKey(N)]: JSON.stringify([]),
          [PR_KEY('test/89-host')]: 'OPEN\n',
        });
        const git = fakeGit({ ls: `${SHA2}\trefs/heads/test/89-host\n`, log: `\0${SHA2} ${SHA1}\n\ndocs/a.md\n` });
        const { logs } = run(['ship', N, SRUN, ...DOCS], { gh, git, files: files() });
        assert.match(line(logs, 'ship-evidence'), / pass$/);
        assert.ok(gh.calls.some((c) => c.join(' ') === PR_KEY('test/89-host')));
        assert.ok(git.calls.find((c) => c.includes('log')).includes(`${SHA1}..origin/test/89-host`));
      });

      it('adopted off-pattern branch beside its recut: the recut is read (#100)', () => {
        const git = fakeGit({
          ls: `${SHA2}\trefs/heads/feature/legacy-export\n${SHA2}\trefs/heads/feat/89-x\n`,
          log: `\0${SHA2} ${SHA1}\n\ndocs/a.md\n`,
        });
        const { logs } = run(['ship', N, SRUN, ...DOCS], { gh: shipGh(), git, files: files() });
        assert.match(line(logs, 'ship-evidence'), / pass$/);
        assert.ok(git.calls.find((c) => c.includes('log')).includes(`${SHA1}..origin/feat/89-x`));
      });
    });

    it('still locked by the run-id: every check skips and the capture is kept', () => {
      const gh = ghFor({ labels: ['stage:build', WIP_LABEL], comments: [claimC(RUN, 0)] });
      const files = fakeFiles({ [CAP]: '' });
      const { logs } = run(['build', N, RUN, '--apply'], { gh, files });
      for (const check of POST_CHECKS) assert.match(line(logs, check), /skip — still locked/);
      assert.ok(files.store.has(CAP));
      assert.deepEqual(ghWrites(gh), []);
    });

    it('no outcome record: every check skips, and --apply still deletes the capture', () => {
      const gh = ghFor({ comments: [claimC(RUN, 0), emitC('someone-else', 3)] });
      const files = fakeFiles({ [CAP]: '' });
      const { logs } = run(['build', N, RUN, '--apply'], { gh, files });
      for (const check of POST_CHECKS) assert.match(line(logs, check), /skip — no outcome record/);
      assert.ok(!files.store.has(CAP));
    });

    it('verify-before-write: a park is skipped when the issue was claimed by another run since', () => {
      const other = 'dispatch-x-verify';
      const gh = ghFor({
        labels: ['stage:verify', WIP_LABEL],
        comments: [emitC(RUN, 5), claimC(other, 6, 'verify')],
      });
      const { logs } = run(['build', N, RUN, '--apply'], { gh });
      assert.ok(logs.includes(`post-check: #89 park skipped — claimed by ${other} since`), logs.join('\n'));
      assert.deepEqual(ghWrites(gh), []);
    });

    it('verify-before-write: a park is skipped when another run recorded a newer outcome since (#91)', () => {
      const other = 'dispatch-x-verify';
      const ls = `${SHA1}\trefs/heads/feat/89-x\n`;
      const gh = ghFor({
        labels: ['stage:audit'],
        comments: [claimC(RUN, 0), emitC(RUN, 5), claimC(other, 6, 'verify'), emitC(other, 7, 'ADVANCE → stage:audit')],
      });
      const { logs } = run(['build', N, RUN, '--head', SHA2, '--apply'], { gh, git: fakeGit({ ls }) });
      assert.ok(logs.includes('post-check: #89 (build) FAILED remote-head'), logs.join('\n'));
      assert.ok(logs.includes(`post-check: #89 park skipped — newer outcome by ${other} since`), logs.join('\n'));
      assert.deepEqual(ghWrites(gh), []);
    });

    it('an outcome by an earlier run that predates the judged claim never skips the park (#91)', () => {
      const ls = `${SHA1}\trefs/heads/feat/89-x\n`;
      const gh = ghFor({
        comments: [claimC('earlier-design', 0, 'design'), emitC('earlier-design', 1, 'ADVANCE → stage:queued'),
          claimC(RUN, 2), emitC(RUN, 5)],
      });
      const { logs } = run(['build', N, RUN, '--head', SHA2, '--apply'], { gh, git: fakeGit({ ls }) });
      assert.ok(logs.includes('post-check: #89 parked (+sdlc:needs-human)'), logs.join('\n'));
      assert.equal(ghWrites(gh).length, 2);
    });

    describe('--idle <run-id> (#91)', () => {
      const idle = (git, files) => {
        const logs = [];
        const gh = fakeExec();
        runSdlc(['post-check', '--idle', RUN], { gh, git, files, log: (m) => logs.push(m) });
        return { logs, gh };
      };
      it('unchanged status: pass, capture deleted, no gh call', () => {
        const files = fakeFiles({ [CAP]: ' M a\n' });
        const { logs, gh } = idle(fakeGit({ status: ' M a\n' }), files);
        assert.deepEqual(logs, [
          `post-check: idle ${RUN} main-checkout pass`,
          `post-check: idle ${RUN} capture deleted`,
        ]);
        assert.ok(!files.store.has(CAP));
        assert.deepEqual(files.ops.filter((o) => o[0] === 'rm'), [['rm', CAP]]);
        assert.deepEqual(gh.calls, []);
      });
      it('changed status: warn plus one changed line per entry, capture deleted', () => {
        const files = fakeFiles({ [CAP]: ' M gone\n' });
        const { logs } = idle(fakeGit({ status: '?? stray\n' }), files);
        assert.deepEqual(logs, [
          `post-check: idle ${RUN} main-checkout warn — main checkout changed (1 entries added, 1 removed)`,
          `post-check: idle ${RUN} main-checkout changed ?? stray`,
          `post-check: idle ${RUN} main-checkout changed  M gone`,
          `post-check: idle ${RUN} capture deleted`,
        ]);
        assert.ok(!files.store.has(CAP));
      });
      it('missing capture: unavailable, nothing deleted', () => {
        const files = fakeFiles();
        const { logs } = idle(fakeGit({ status: ' M a\n' }), files);
        assert.deepEqual(logs, [`post-check: idle ${RUN} main-checkout unavailable — no status capture for this run-id`]);
        assert.deepEqual(files.ops, []);
      });
    });

    it('refuses bad arguments before any call', () => {
      for (const argv of [
        ['build', N, RUN, '--head', 'XYZ'],
        ['build', N, RUN, '--audited-sha', '123'],
        ['build', N, RUN, '--doc-path', '../etc'],
        ['build', N, RUN, '--doc-path', '/abs'],
        ['build', N, RUN, '--bogus'],
        ['nolane', N, RUN],
        ['build', '089', RUN],
        ['build', N, 'unknown'],
        ['build', N],
        ['--capture'],
        ['--idle'],
        ['--idle', RUN, 'extra'],
        ['--idle', '../x'],
      ]) {
        const gh = fakeExec();
        const git = fakeGit();
        throwsSdlc(() => runSdlc(['post-check', ...argv], { gh, git, files: fakeFiles(), log: () => {} }));
        assert.deepEqual(gh.calls, [], argv.join(' '));
        assert.deepEqual(git.calls, [], argv.join(' '));
      }
    });
  });

  describe('runSdlc held-finding', () => {
    const DETAIL = 'SECRET-DETAIL path/to/thing weakness';
    const NOW = () => new Date(Date.UTC(2026, 11, 6, 1, 2, 3));
    const FILE = path.join(ROOT, '.git', HELD_FINDING_DIR, `20261206T010203Z-89-${RUN}.md`);
    it('writes stdin verbatim (exclusive, 0o600), prints only the path; no gh call, git reads only', () => {
      const gh = fakeExec();
      const git = fakeGit();
      const files = fakeFiles();
      const logs = [];
      runSdlc(['held-finding', N, RUN], { gh, git, files, readStdin: () => DETAIL, now: NOW, log: (m) => logs.push(m) });
      assert.equal(files.store.get(FILE), DETAIL);
      assert.deepEqual(files.ops.find((o) => o[0] === 'write')[2], { flag: 'wx', mode: 0o600 });
      assert.deepEqual(logs, [`held-finding: #89 held at ${FILE}`]);
      assert.ok(!logs.join('\n').includes('SECRET-DETAIL'));
      assert.deepEqual(gh.calls, []);
      assert.ok(git.calls.every((c) => c[0] === 'rev-parse'), JSON.stringify(git.calls));
    });
    it('a second write with the same name refuses (exclusive create)', () => {
      const files = fakeFiles({ [FILE]: 'first' });
      throwsSdlc(() => runSdlc(['held-finding', N, RUN], {
        gh: fakeExec(), git: fakeGit(), files, readStdin: () => DETAIL, now: NOW, log: () => {},
      }), /already exists/);
      assert.equal(files.store.get(FILE), 'first');
    });
    it('refuses empty stdin, a bad issue or run-id, with nothing written', () => {
      for (const [argv, stdin] of [[[N, RUN], '  '], [['0', RUN], DETAIL], [[N, '../x'], DETAIL], [[N], DETAIL]]) {
        const files = fakeFiles();
        throwsSdlc(() => runSdlc(['held-finding', ...argv], {
          gh: fakeExec(), git: fakeGit(), files, readStdin: () => stdin, now: NOW, log: () => {},
        }));
        assert.equal(files.ops.filter((o) => o[0] === 'write').length, 0);
      }
    });
    it('creates the held directory with mode 0o700', () => {
      const files = fakeFiles();
      runSdlc(['held-finding', N, RUN], {
        gh: fakeExec(), git: fakeGit(), files, readStdin: () => DETAIL, now: NOW, log: () => {},
      });
      assert.deepEqual(files.ops.find((o) => o[0] === 'mkdir'),
        ['mkdir', path.dirname(FILE), { recursive: true, mode: 0o700 }]);
    });
    describe('--file input (no shell string carries the detail)', () => {
      const SCRATCH = path.join(path.parse(ROOT).root, 'scratch', 'held.txt');
      const RAW = "SECRET-DETAIL with 'quotes' $(cmd) `tick` → arrow > redirect\nline two\n";
      const noStdin = () => { throw new Error('stdin must not be read with --file'); };
      it('reads the file verbatim, never stdin; prints only the path; no gh call, git reads only', () => {
        const gh = fakeExec();
        const git = fakeGit();
        const files = fakeFiles({ [SCRATCH]: RAW });
        const logs = [];
        runSdlc(['held-finding', N, RUN, '--file', SCRATCH], {
          gh, git, files, readStdin: noStdin, now: NOW, log: (m) => logs.push(m),
        });
        assert.equal(files.store.get(FILE), RAW);
        assert.deepEqual(files.ops.find((o) => o[0] === 'write')[2], { flag: 'wx', mode: 0o600 });
        assert.deepEqual(logs, [`held-finding: #89 held at ${FILE}`]);
        assert.ok(!logs.join('\n').includes('SECRET-DETAIL'));
        assert.deepEqual(gh.calls, []);
        assert.ok(git.calls.every((c) => c[0] === 'rev-parse'), JSON.stringify(git.calls));
      });
      it('also accepts the --file=<path> form', () => {
        const files = fakeFiles({ [SCRATCH]: RAW });
        runSdlc(['held-finding', N, RUN, `--file=${SCRATCH}`], {
          gh: fakeExec(), git: fakeGit(), files, readStdin: noStdin, now: NOW, log: () => {},
        });
        assert.equal(files.store.get(FILE), RAW);
      });
      it('refuses a missing, empty or unreadable file, writing nothing', () => {
        for (const initial of [{}, { [SCRATCH]: ' \n ' }]) {
          const files = fakeFiles(initial);
          throwsSdlc(() => runSdlc(['held-finding', N, RUN, '--file', SCRATCH], {
            gh: fakeExec(), git: fakeGit(), files, readStdin: noStdin, now: NOW, log: () => {},
          }));
          assert.equal(files.ops.filter((o) => o[0] === 'write').length, 0);
        }
      });
      it('refuses a bad --file value or an unknown flag before any call', () => {
        for (const argv of [
          [N, RUN, '--file'],
          [N, RUN, '--file', ''],
          [N, RUN, '--file='],
          [N, RUN, '--file', 'a\nb'],
          [N, RUN, '--file', SCRATCH, '--file', SCRATCH],
          [N, RUN, '--bogus'],
          [N, RUN, SCRATCH],
        ]) {
          const gh = fakeExec();
          const git = fakeGit();
          const files = fakeFiles({ [SCRATCH]: RAW });
          throwsSdlc(() => runSdlc(['held-finding', ...argv], {
            gh, git, files, readStdin: noStdin, now: NOW, log: () => {},
          }));
          assert.deepEqual(gh.calls, [], JSON.stringify(argv));
          assert.deepEqual(git.calls, [], JSON.stringify(argv));
          assert.equal(files.ops.length, 0, JSON.stringify(argv));
        }
      });
    });
  });
});
