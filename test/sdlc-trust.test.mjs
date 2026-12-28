import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

import {
  WIP_LABEL,
  SHIPPED_LABEL,
  SdlcError,
  runSdlc,
  computeLanes,
  computeDigest,
  REFUSAL_TAG,
  TRUSTED_ASSOCIATIONS,
  VOUCHED_LABEL,
  isUntrustedAssociation,
  TRUST_PARK_COMMENT,
  TRUST_PARK_COMMENT_PREFIX,
  trustParkComment,
  hasTrustParkComment,
  planTrustPark,
  planTrustParkWrite,
  planVouch,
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

describe('runSdlc emit / gate — forged markers in untrusted comments (#17)', () => {
  const by = (authorAssociation, body, createdAt) => ({ body, createdAt, authorAssociation });

  it('emit: a stranger\'s earlier sdlc:claim cannot steal ownership', () => {
    const gh = fakeExec({
      [commentsKey(609)]: JSON.stringify([
        by('NONE', 'sdlc:claim run-evil build', '2026-07-09T11:00:00Z'),
        by('OWNER', 'sdlc:claim run-a build', '2026-07-09T12:00:00Z'),
      ]),
      'issue view 609 --json labels --jq .labels[].name': 'stage:build\nsdlc:wip\n',
    });
    runSdlc(['emit', '609', 'run-a', 'CONTINUE'], { gh, log: () => {} });
    const posted = gh.calls.find((c) => c[1] === 'comment');
    assert.ok(posted[4].startsWith('sdlc:emit run-a CONTINUE'));
  });

  it('emit: a stranger\'s forged sdlc:emit does not settle the live claim', () => {
    const gh = fakeExec({
      [commentsKey(609)]: JSON.stringify([
        by('OWNER', 'sdlc:claim run-a build', '2026-07-09T12:00:00Z'),
        by('NONE', 'sdlc:emit run-a ADVANCE → stage:verify', '2026-07-09T12:30:00Z'),
      ]),
      'issue view 609 --json labels --jq .labels[].name': 'stage:build\nsdlc:wip\n',
    });
    assert.doesNotThrow(() => runSdlc(['emit', '609', 'run-a', 'CONTINUE'], { gh, log: () => {} }));
  });

  it('gate --reap: a stranger\'s fresh sdlc:claim does not keep a dead lock alive', () => {
    const oldIso = new Date(Date.now() - 5 * 3600000).toISOString();
    const freshIso = new Date(Date.now() - 5 * 60000).toISOString();
    const gh = fakeExec({
      'issue list --state open --json number,labels,updatedAt --limit 200': JSON.stringify([
        { number: 5, labels: [{ name: 'stage:build' }, { name: WIP_LABEL }], updatedAt: oldIso },
      ]),
      'api repos/{owner}/{repo}/issues/5/timeline --paginate': JSON.stringify([
        { event: 'labeled', label: { name: WIP_LABEL }, created_at: oldIso },
      ]),
      [commentsKey(5)]: JSON.stringify([
        { body: 'sdlc:claim run-dead build', createdAt: oldIso, authorAssociation: 'OWNER' },
        { body: 'sdlc:claim run-evil build', createdAt: freshIso, authorAssociation: 'NONE' },
      ]),
    });
    const logs = [];
    runSdlc(['gate', '--reap'], { gh, log: (m) => logs.push(m) });
    assert.ok(logs.join('\n').includes(`reaped: removed ${WIP_LABEL} from #5`), logs.join('\n'));
  });
});

describe('runSdlc stage-repair (Step 0b enrolment, #17)', () => {
  const edits = (gh) => gh.calls.filter((c) => c[0] === 'issue' && c[1] === 'edit');
  const run = (over) => {
    const gh = fakeExec({ [issueTrustKey(33)]: issueTrust(33, over) });
    const logs = [];
    runSdlc(['stage-repair', '33'], { gh, log: (m) => logs.push(m) });
    return { gh, logs };
  };

  it('adds stage:intake to a trusted zero-stage issue', () => {
    const { gh, logs } = run({ labels: ['enhancement'] });
    assert.deepEqual(edits(gh), [['issue', 'edit', '33', '--add-label', 'stage:intake']]);
    assert.ok(logs.includes('stage-repair: #33 added stage:intake'));
  });

  it('accepts an untrusted author whose issue carries sdlc:vouched', () => {
    const { gh } = run({ authorAssociation: 'NONE', labels: [VOUCHED_LABEL] });
    assert.deepEqual(edits(gh), [['issue', 'edit', '33', '--add-label', 'stage:intake']]);
  });

  it('refuses an untrusted, unvouched issue, and an unreadable one, without writing', () => {
    for (const over of [{ authorAssociation: 'NONE' }, { authorAssociation: undefined }]) {
      const gh = fakeExec({ [issueTrustKey(33)]: issueTrust(33, over) });
      throwsSdlc(
        () => runSdlc(['stage-repair', '33'], { gh, log: () => {} }),
        /^stage-repair refused: #33 is by .*untrusted/,
      );
      assert.deepEqual(edits(gh), []);
    }
    const gh = fakeExec({});
    throwsSdlc(
      () => runSdlc(['stage-repair', '33'], { gh, log: () => {} }),
      /could not read author trust/,
    );
    assert.deepEqual(edits(gh), []);
  });

  it('refuses a held issue, a multi-stage issue, a closed issue and a pull request', () => {
    const cases = [
      [{ labels: ['sdlc:hold'] }, /is on sdlc:hold/],
      [{ labels: ['stage:build', 'stage:verify'] }, /multiple stage labels \(stage:build, stage:/],
      [{ state: 'closed' }, /is not open/],
      [{ pullRequest: true }, /is a pull request/],
    ];
    for (const [over, re] of cases) {
      const gh = fakeExec({ [issueTrustKey(33)]: issueTrust(33, over) });
      throwsSdlc(() => runSdlc(['stage-repair', '33'], { gh, log: () => {} }), re);
      assert.deepEqual(edits(gh), [], JSON.stringify(over));
    }
  });

  it('refuses a shipped issue awaiting merge without writing (#61)', () => {
    const gh = fakeExec({ [issueTrustKey(33)]: issueTrust(33, { labels: [SHIPPED_LABEL] }) });
    throwsSdlc(
      () => runSdlc(['stage-repair', '33'], { gh, log: () => {} }),
      /^stage-repair refused: #33 carries sdlc:shipped \(awaiting merge\)$/,
    );
    assert.deepEqual(edits(gh), []);
  });

  it('is a logged no-op when another run already repaired it (verify-before-write)', () => {
    const { gh, logs } = run({ labels: ['stage:intake'] });
    assert.deepEqual(edits(gh), []);
    assert.ok(logs[0].startsWith('stage-repair: #33 skipped — already stage:intake'));
  });

  it('validates the issue argument before fetching', () => {
    const gh = fakeExec({});
    throwsSdlc(
      () => runSdlc(['stage-repair', 'x'], { gh, log: () => {} }),
      /expected an issue number/,
    );
    assert.deepEqual(gh.calls, []);
  });
});

describe('trust park and vouch (#88)', () => {
  const issue = (number, authorAssociation, labels = [], extra = {}) =>
    ({ number, createdAt: '2026-07-01T00:00:00Z', labels, authorAssociation, ...extra });
  const DISPATCH_PARK = /^sdlc-dispatch:.*parked for human review/;

  describe('isUntrustedAssociation', () => {
    it('is true only for a non-empty association string outside the trusted set', () => {
      for (const a of ['NONE', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'MANNEQUIN']) {
        assert.equal(isUntrustedAssociation(a), true, a);
      }
      for (const a of [...TRUSTED_ASSOCIATIONS, null, undefined, '', ['NONE'], 7]) {
        assert.equal(isUntrustedAssociation(a), false, String(a));
      }
    });
  });

  describe('the park comment', () => {
    it('is one fixed line with only the validated issue number substituted', () => {
      const body = trustParkComment(42);
      assert.equal(
        body,
        'sdlc-dispatch: this issue was not filed by a trusted author of this repository, so the '
        + 'pipeline will not work it until an authorized user approves it (gh-issue: '
        + '`sdlc vouch 42`, run by a human).',
      );
      assert.equal(body, TRUST_PARK_COMMENT.replace('<issue>', '42'));
      assert.ok(body.startsWith(TRUST_PARK_COMMENT_PREFIX));
      assert.ok(!TRUST_PARK_COMMENT_PREFIX.includes('42'));
      assert.equal(trustParkComment('42'), body);
      assert.ok(!/\r|\n/.test(body));
    });

    it('DISPATCHER.md quotes it byte-identically on its own line inside a fenced block', () => {
      const binding = fs.readFileSync(
        fileURLToPath(new URL('../sdlc/bindings/gh-issue/DISPATCHER.md', import.meta.url)), 'utf8',
      );
      const lines = binding.split(/\r?\n/).map((l) => l.trim());
      const at = lines.indexOf(TRUST_PARK_COMMENT);
      assert.ok(at > 0, 'comment line not found verbatim');
      assert.match(lines[at - 1], /^```/);
      assert.equal(lines[at + 1], '```');
    });

    it('never matches the human-review boundary marker', () => {
      assert.equal(DISPATCH_PARK.test(TRUST_PARK_COMMENT), false);
      assert.equal(DISPATCH_PARK.test(trustParkComment(5)), false);
      assert.ok(!TRUST_PARK_COMMENT.includes('parked for human review'));
    });

    it('refuses anything but a canonical issue number', () => {
      for (const bad of ['0', '-1', '1e3', '4 2', '#4', '`x`', '', null, undefined, 1.5, '042']) {
        throwsSdlc(() => trustParkComment(bad));
      }
    });

    it('hasTrustParkComment counts only a trusted comment starting with the fixed prefix', () => {
      const text = trustParkComment(9);
      assert.equal(hasTrustParkComment(trusted([{ body: text }])), true);
      assert.equal(hasTrustParkComment(trusted([{ body: `${TRUST_PARK_COMMENT_PREFIX} (old)` }])), true);
      assert.equal(hasTrustParkComment([{ body: text, authorAssociation: 'NONE' }]), false);
      assert.equal(hasTrustParkComment([{ body: text }]), false);
      assert.equal(hasTrustParkComment(trusted([{ body: `> ${text}` }])), false);
      assert.equal(hasTrustParkComment([]), false);
      assert.equal(hasTrustParkComment(null), false);
    });
  });

  describe('planTrustPark', () => {
    it('lists open, positively untrusted, unvouched, unheld, unparked, zero-stage, unlocked issues', () => {
      const plan = planTrustPark([
        issue(1, 'NONE'),
        issue(2, 'OWNER'),
        issue(3, 'MEMBER', ['stage:build']),
        issue(4, 'NONE', [VOUCHED_LABEL]),
        issue(5, 'CONTRIBUTOR', ['sdlc:hold']),
        issue(6, 'FIRST_TIMER', ['sdlc:needs-human']),
        issue(7, null),
        issue(8, undefined),
        issue(9, ''),
        issue(10, 'NONE', [], { pullRequest: true }),
        issue(11, 'NONE', [], { isPullRequest: true }),
        issue(12, 'FIRST_TIME_CONTRIBUTOR', [{ name: 'stage:intake' }]),
        issue(13, 'NONE', ['bug', { name: 'priority:medium' }]),
        issue(14, 'NONE', [WIP_LABEL]),
        issue(15, 'CONTRIBUTOR', ['stage:build', WIP_LABEL]),
        issue(16, 'NONE', [{ name: SHIPPED_LABEL }]),
        issue(17, 'NONE', ['stage:ship', SHIPPED_LABEL]),
      ]);
      assert.equal(plan.available, true);
      assert.deepEqual(plan.candidates, [1, 13]);
      assert.deepEqual(plan.skipped, {
        pullRequest: 2, unknown: 3, trusted: 2, vouched: 1, hold: 1, 'needs-human': 1,
        wip: 2, shipped: 2, staged: 1,
      });
    });

    it('never plans a shipped untrusted issue (vouch leaves a shipped park in place)', () => {
      const plan = planTrustPark([issue(4, 'NONE', [{ name: SHIPPED_LABEL }])]);
      assert.deepEqual(plan.candidates, []);
      assert.equal(plan.skipped.shipped, 1);
      // Every planned park is one vouch would lift.
      assert.deepEqual(planTrustPark([issue(5, 'NONE')]).candidates, [5]);
      assert.equal(planVouch({
        state: 'OPEN', labels: ['sdlc:needs-human'], authorAssociation: 'NONE',
      }).removePark, true);
    });

    it('never plans a staged or locked untrusted issue', () => {
      const plan = planTrustPark([
        issue(20, 'NONE', ['stage:queued']),
        issue(21, 'NONE', ['stage:ship', 'stage:build']),
        issue(22, 'NONE', [WIP_LABEL]),
        issue(23, 'NONE'),
      ]);
      assert.deepEqual(plan.candidates, [23]);
      assert.equal(plan.skipped.staged, 2);
      assert.equal(plan.skipped.wip, 1);
    });

    it('sorts candidates and tolerates an empty snapshot', () => {
      assert.deepEqual(planTrustPark([issue(9, 'NONE'), issue(3, 'NONE')]).candidates, [3, 9]);
      assert.deepEqual(planTrustPark([]).candidates, []);
      assert.deepEqual(planTrustPark(null).candidates, []);
    });

    it('an unavailable snapshot plans nothing at all', () => {
      const plan = planTrustPark([issue(1, 'NONE'), issue(2, null)], { available: false });
      assert.equal(plan.available, false);
      assert.deepEqual(plan.candidates, []);
    });
  });

  describe('planTrustParkWrite (verify-before-write)', () => {
    const live = (over = {}) => ({
      state: 'OPEN', isPullRequest: false, labels: [], authorAssociation: 'NONE',
      alreadyCommented: false, ...over,
    });

    it('writes the label and the comment for a still-untrusted open issue', () => {
      assert.deepEqual(planTrustParkWrite(live()), { write: true, comment: true, reason: null });
    });

    it('writes the label only when a trusted park comment is already present', () => {
      assert.deepEqual(
        planTrustParkWrite(live({ alreadyCommented: true })),
        { write: true, comment: false, reason: null },
      );
    });

    it('writes nothing when anything changed since the snapshot', () => {
      const cases = [
        [{ state: 'CLOSED' }, 'issue is not open'],
        [{ isPullRequest: true }, 'is a pull request'],
        [{ authorAssociation: 'COLLABORATOR' }, 'author is trusted'],
        [{ authorAssociation: null }, 'author association unknown'],
        [{ authorAssociation: '' }, 'author association unknown'],
        [{ labels: [VOUCHED_LABEL] }, `now ${VOUCHED_LABEL}`],
        [{ labels: ['sdlc:hold'] }, 'now on sdlc:hold'],
        [{ labels: ['sdlc:needs-human'] }, 'already sdlc:needs-human'],
        [{ labels: [WIP_LABEL] }, `now ${WIP_LABEL}`],
        [{ labels: ['stage:intake'] }, 'now has a stage label'],
        [{ labels: ['stage:build', WIP_LABEL] }, `now ${WIP_LABEL}`],
        [{ labels: [SHIPPED_LABEL] }, `now ${SHIPPED_LABEL}`],
        [{ labels: ['stage:ship', SHIPPED_LABEL] }, `now ${SHIPPED_LABEL}`],
      ];
      for (const [over, reason] of cases) {
        const plan = planTrustParkWrite(live(over));
        assert.equal(plan.write, false, JSON.stringify(over));
        assert.equal(plan.comment, false, JSON.stringify(over));
        assert.equal(plan.reason, reason, JSON.stringify(over));
      }
      assert.equal(planTrustParkWrite().write, false);
    });
  });

  describe('runSdlc trust-park', () => {
    const SNAP = 'issue list --state open --json number,labels,createdAt,title --limit 200';
    const N = 60;
    const snapGh = (nodes, extra = {}) => fakeExec({
      [SNAP]: JSON.stringify(nodes.map((n) => ({
        number: n.number, createdAt: '2026-07-01T00:00:00Z',
        labels: (n.labels ?? []).map((name) => ({ name })),
      }))),
      [graphqlKey('OPEN')]: graphqlPage(nodes),
      ...extra,
    });
    const writes = (gh) => gh.calls.filter(
      (c) => c[0] === 'issue' && ['edit', 'comment'].includes(c[1]),
    );
    const run = (argv, gh) => {
      const logs = [];
      runSdlc(['trust-park', ...argv], { gh, log: (m) => logs.push(m) });
      return logs;
    };

    it('dry run lists candidates and writes nothing', () => {
      const gh = snapGh([
        { number: 61, authorAssociation: 'NONE' },
        { number: N, authorAssociation: 'NONE' },
        { number: 62 },
      ]);
      const logs = run([], gh);
      assert.deepEqual(logs, ['trust-park: would park #60, #61']);
      assert.deepEqual(writes(gh), []);
      assert.equal(gh.calls.some((c) => c[0] === 'api' && c[1] !== 'graphql'), false);
    });

    it('--apply never touches a staged or locked untrusted issue; a zero-stage one is still parked', () => {
      const gh = snapGh([
        { number: N, authorAssociation: 'NONE' },
        { number: 63, authorAssociation: 'NONE', labels: ['stage:build'] },
        { number: 64, authorAssociation: 'CONTRIBUTOR', labels: [WIP_LABEL] },
      ], {
        [issueTrustKey(N)]: issueTrust(N, { authorAssociation: 'NONE' }),
        [commentsKey(N)]: '[]',
      });
      const logs = run(['--apply'], gh);
      assert.deepEqual(writes(gh), [
        ['issue', 'edit', '60', '--add-label', 'sdlc:needs-human'],
        ['issue', 'comment', '60', '--body', trustParkComment(N)],
      ]);
      // Neither the staged nor the locked issue is even re-read.
      for (const n of [63, 64]) {
        assert.equal(gh.calls.some((c) => c.join(' ') === issueTrustKey(n)), false, String(n));
      }
      assert.ok(logs.includes('trust-park: skipped: wip 1, staged 1'), logs.join('\n'));
      assert.ok(logs.includes('trust-park: parked 1, skipped 0'), logs.join('\n'));
    });

    it('dry run with only staged or locked untrusted issues parks nothing', () => {
      const gh = snapGh([
        { number: 63, authorAssociation: 'NONE', labels: ['stage:intake'] },
        { number: 64, authorAssociation: 'NONE', labels: [WIP_LABEL] },
      ]);
      assert.deepEqual(run([], gh), [
        'trust-park: skipped: wip 1, staged 1', 'trust-park: nothing to park',
      ]);
      assert.deepEqual(writes(gh), []);
    });

    it('--apply never touches a shipped untrusted issue', () => {
      const gh = snapGh([
        { number: 65, authorAssociation: 'NONE', labels: [SHIPPED_LABEL] },
        { number: 66, authorAssociation: 'NONE', labels: [WIP_LABEL] },
        { number: 67, authorAssociation: 'NONE', labels: ['stage:build'] },
      ]);
      const logs = run(['--apply'], gh);
      assert.deepEqual(writes(gh), []);
      assert.equal(gh.calls.some((c) => c.join(' ') === issueTrustKey(65)), false);
      assert.deepEqual(logs, [
        'trust-park: skipped: wip 1, shipped 1, staged 1', 'trust-park: nothing to park',
      ]);
    });

    it('dry run with no candidate says so', () => {
      const gh = snapGh([{ number: 62 }]);
      assert.deepEqual(run([], gh), ['trust-park: nothing to park']);
      assert.deepEqual(writes(gh), []);
    });

    it('counts issues whose association is unknown and never parks them', () => {
      const gh = snapGh([{ number: N, authorAssociation: undefined }]);
      const logs = run(['--apply'], gh);
      assert.ok(logs.includes('trust-park: skipped: association unknown 1'), logs.join('\n'));
      assert.ok(logs.includes('trust-park: nothing to park'), logs.join('\n'));
      assert.deepEqual(writes(gh), []);
    });

    it('an issue missing from the trust query is unknown, not untrusted', () => {
      const gh = fakeExec({
        [SNAP]: JSON.stringify([{ number: N, labels: [] }]),
        [graphqlKey('OPEN')]: graphqlPage([]),
      });
      const logs = run(['--apply'], gh);
      assert.ok(logs.includes('trust-park: skipped: association unknown 1'));
      assert.deepEqual(writes(gh), []);
    });

    it('unavailable associations: one line, nothing read per issue, nothing written', () => {
      for (const argv of [[], ['--apply']]) {
        const gh = fakeExec({ [SNAP]: JSON.stringify([{ number: N, labels: [] }]) });
        const logs = run(argv, gh);
        assert.deepEqual(logs, [
          'trust-park: unavailable — author associations could not be read; nothing parked',
        ]);
        assert.deepEqual(writes(gh), []);
        assert.equal(gh.calls.some((c) => c[0] === 'api' && c[1] !== 'graphql'), false);
      }
    });

    it('--apply re-reads, then adds the label and posts the comment, in that order', () => {
      const gh = snapGh([{ number: N, authorAssociation: 'NONE' }], {
        [issueTrustKey(N)]: issueTrust(N, { authorAssociation: 'NONE' }),
        [commentsKey(N)]: '[]',
      });
      const logs = run(['--apply'], gh);
      assert.deepEqual(writes(gh), [
        ['issue', 'edit', '60', '--add-label', 'sdlc:needs-human'],
        ['issue', 'comment', '60', '--body', trustParkComment(N)],
      ]);
      const keys = gh.calls.map((c) => c.join(' '));
      assert.ok(keys.indexOf(issueTrustKey(N)) < keys.indexOf('issue edit 60 --add-label sdlc:needs-human'));
      assert.deepEqual(logs, ['trust-park: #60 parked', 'trust-park: parked 1, skipped 0']);
    });

    it('a trusted copy of the comment suppresses a second one; the label still goes back', () => {
      const gh = snapGh([{ number: N, authorAssociation: 'NONE' }], {
        [issueTrustKey(N)]: issueTrust(N, { authorAssociation: 'NONE' }),
        [commentsKey(N)]: JSON.stringify(trusted([{ body: trustParkComment(N) }])),
      });
      const logs = run(['--apply'], gh);
      assert.deepEqual(writes(gh), [['issue', 'edit', '60', '--add-label', 'sdlc:needs-human']]);
      assert.ok(logs.includes('trust-park: #60 parked (comment already present)'));
    });

    it('an untrusted comment carrying the fixed text does not suppress the comment', () => {
      const gh = snapGh([{ number: N, authorAssociation: 'NONE' }], {
        [issueTrustKey(N)]: issueTrust(N, { authorAssociation: 'NONE' }),
        [commentsKey(N)]: JSON.stringify([
          { body: trustParkComment(N), authorAssociation: 'NONE' },
          { body: trustParkComment(N) },
        ]),
      });
      run(['--apply'], gh);
      assert.deepEqual(writes(gh), [
        ['issue', 'edit', '60', '--add-label', 'sdlc:needs-human'],
        ['issue', 'comment', '60', '--body', trustParkComment(N)],
      ]);
    });

    it('each verify-before-write skip writes nothing and logs the reason', () => {
      const cases = [
        [{ state: 'closed' }, 'issue is not open'],
        [{ pullRequest: true }, 'is a pull request'],
        [{ authorAssociation: 'MEMBER' }, 'author is trusted'],
        [{ authorAssociation: null }, 'author association unknown'],
        [{ authorAssociation: 'NONE', labels: [VOUCHED_LABEL] }, `now ${VOUCHED_LABEL}`],
        [{ authorAssociation: 'NONE', labels: ['sdlc:hold'] }, 'now on sdlc:hold'],
        [{ authorAssociation: 'NONE', labels: ['sdlc:needs-human'] }, 'already sdlc:needs-human'],
        [{ authorAssociation: 'NONE', labels: [WIP_LABEL] }, `now ${WIP_LABEL}`],
        [{ authorAssociation: 'NONE', labels: ['stage:intake'] }, 'now has a stage label'],
        [{ authorAssociation: 'NONE', labels: [SHIPPED_LABEL] }, `now ${SHIPPED_LABEL}`],
      ];
      for (const [over, reason] of cases) {
        const gh = snapGh([{ number: N, authorAssociation: 'NONE' }], {
          [issueTrustKey(N)]: issueTrust(N, over),
          [commentsKey(N)]: '[]',
        });
        const logs = run(['--apply'], gh);
        assert.deepEqual(writes(gh), [], JSON.stringify(over));
        assert.ok(logs.includes(`trust-park: #60 skipped — ${reason}`), logs.join('\n'));
        assert.ok(logs.includes('trust-park: parked 0, skipped 1'), logs.join('\n'));
      }
    });

    it('a failed re-read (issue or comments) writes nothing', () => {
      for (const extra of [
        { [commentsKey(N)]: '[]' },
        { [issueTrustKey(N)]: issueTrust(N, { authorAssociation: 'NONE' }) },
        { [issueTrustKey(N)]: issueTrust(N, { authorAssociation: 'NONE' }), [commentsKey(N)]: '{}' },
      ]) {
        const gh = snapGh([{ number: N, authorAssociation: 'NONE' }], extra);
        const logs = run(['--apply'], gh);
        assert.deepEqual(writes(gh), []);
        assert.ok(logs.some((l) => l.startsWith('trust-park: #60 skipped — could not re-read #60')), logs.join('\n'));
      }
    });

    it('a failed comment after the label is logged; the label alone stays', () => {
      const base = snapGh([{ number: N, authorAssociation: 'NONE' }], {
        [issueTrustKey(N)]: issueTrust(N, { authorAssociation: 'NONE' }),
        [commentsKey(N)]: '[]',
      });
      const gh = (args) => {
        if (args[0] === 'issue' && args[1] === 'comment') {
          base.calls.push(args);
          throw new Error('rate limited\nmore');
        }
        return base(args);
      };
      gh.calls = base.calls;
      const logs = [];
      runSdlc(['trust-park', '--apply'], { gh, log: (m) => logs.push(m) });
      assert.deepEqual(writes(base).map((c) => c[1]), ['edit', 'comment']);
      assert.ok(logs.includes('trust-park: #60 parked (comment not posted — rate limited)'), logs.join('\n'));
    });

    it('a failed label write posts no comment and moves on', () => {
      const base = snapGh([
        { number: N, authorAssociation: 'NONE' }, { number: 61, authorAssociation: 'NONE' },
      ], {
        [issueTrustKey(N)]: issueTrust(N, { authorAssociation: 'NONE' }),
        [commentsKey(N)]: '[]',
        [issueTrustKey(61)]: issueTrust(61, { authorAssociation: 'NONE' }),
        [commentsKey(61)]: '[]',
      });
      const gh = (args) => {
        if (args[0] === 'issue' && args[1] === 'edit' && args[2] === '60') {
          base.calls.push(args);
          throw new Error('forbidden');
        }
        return base(args);
      };
      gh.calls = base.calls;
      const logs = [];
      runSdlc(['trust-park', '--apply'], { gh, log: (m) => logs.push(m) });
      assert.equal(writes(base).some((c) => c[1] === 'comment' && c[2] === '60'), false);
      assert.ok(logs.includes('trust-park: #60 skipped — label write failed (forbidden)'));
      assert.ok(logs.includes('trust-park: #61 parked'));
      assert.ok(logs.includes('trust-park: parked 1, skipped 1'));
    });
  });

  describe('computeLanes trust-park exemption', () => {
    it('a zero-stage, untrusted, unvouched needs-human issue without wip is not a fault', () => {
      const { integrity, enrol, enrolSkipped } = computeLanes([
        issue(1, 'NONE', ['sdlc:needs-human']),
        issue(2, null, ['sdlc:needs-human']),
        issue(3, undefined, ['sdlc:needs-human', 'sdlc:hold']),
      ]);
      assert.deepEqual(integrity, []);
      assert.deepEqual(enrol, []);
      assert.deepEqual(enrolSkipped, { hold: 1, untrusted: 2, shipped: 0 });
    });

    it('the same labels on a trusted, vouched or wip issue stay a fault', () => {
      const { integrity } = computeLanes([
        issue(4, 'OWNER', ['sdlc:needs-human']),
        issue(5, 'NONE', ['sdlc:needs-human', VOUCHED_LABEL]),
        issue(6, 'NONE', ['sdlc:needs-human', WIP_LABEL]),
      ]);
      assert.deepEqual(integrity.map((v) => v.number), [4, 5, 6]);
    });
  });

  describe('planVouch', () => {
    const live = (over = {}) => ({
      state: 'OPEN', isPullRequest: false, labels: [], authorAssociation: 'NONE', ...over,
    });

    it('refuses a pull request and a closed issue', () => {
      assert.equal(planVouch(live({ isPullRequest: true })).action, 'refuse');
      assert.equal(planVouch(live({ state: 'CLOSED' })).action, 'refuse');
    });

    it('is a no-op for a trusted author', () => {
      assert.deepEqual(planVouch(live({ authorAssociation: 'OWNER' })), {
        action: 'noop', reason: 'trusted', removePark: false, parkLeft: false,
      });
    });

    it('vouches and removes a zero-stage trust park; an unknown association is untrusted', () => {
      for (const authorAssociation of ['NONE', null]) {
        assert.deepEqual(planVouch(live({ authorAssociation, labels: ['sdlc:needs-human'] })), {
          action: 'edit', reason: null, removePark: true, parkLeft: false,
        });
      }
    });

    it('keeps a needs-human park beside a stage label, or on a shipped issue', () => {
      for (const labels of [
        ['stage:build', 'sdlc:needs-human'], [SHIPPED_LABEL, 'sdlc:needs-human'],
      ]) {
        assert.deepEqual(planVouch(live({ labels })), {
          action: 'edit', reason: null, removePark: false, parkLeft: true,
        });
      }
    });

    it('is a no-op when already vouched with nothing to remove', () => {
      assert.deepEqual(planVouch(live({ labels: [VOUCHED_LABEL] })), {
        action: 'noop', reason: 'vouched', removePark: false, parkLeft: false,
      });
      assert.deepEqual(planVouch(live({ labels: [VOUCHED_LABEL, 'stage:build', 'sdlc:needs-human'] })), {
        action: 'noop', reason: 'vouched', removePark: false, parkLeft: true,
      });
      assert.deepEqual(planVouch(live({ labels: [VOUCHED_LABEL, 'sdlc:needs-human'] })), {
        action: 'edit', reason: null, removePark: true, parkLeft: false,
      });
    });
  });

  describe('runSdlc vouch', () => {
    const N = 70;
    const run = (over, { isTTY = true, argv = [String(N)] } = {}) => {
      const gh = fakeExec({ [issueTrustKey(N)]: issueTrust(N, over) });
      const logs = [];
      runSdlc(['vouch', ...argv], { gh, isTTY, log: (m) => logs.push(m) });
      return { gh, logs };
    };
    const edits = (gh) => gh.calls.filter((c) => c[0] === 'issue' && c[1] === 'edit');
    const REFUSAL =
      'vouch refused: run it yourself in a terminal — vouching is a human\'s decision and '
      + 'automation never does it';

    it('refuses without a terminal before any gh call', () => {
      for (const isTTY of [false, null, 'yes', 1, () => false, () => 'yes']) {
        const gh = fakeExec({ [issueTrustKey(N)]: issueTrust(N, { authorAssociation: 'NONE' }) });
        assert.throws(
          () => runSdlc(['vouch', String(N)], { gh, isTTY, log: () => {} }),
          (err) => err instanceof SdlcError && err.message === REFUSAL,
        );
        assert.deepEqual(gh.calls, [], String(isTTY));
      }
    });

    it('refuses a bad or missing argument before any gh call', () => {
      for (const argv of [[], ['x'], ['7a']]) {
        const gh = fakeExec({});
        throwsSdlc(() => runSdlc(['vouch', ...argv], { gh, isTTY: true, log: () => {} }),
          /expected an issue number/);
        assert.deepEqual(gh.calls, []);
      }
    });

    it('refuses a pull request, a closed issue and an unreadable issue, writing nothing', () => {
      for (const [over, re] of [
        [{ authorAssociation: 'NONE', pullRequest: true }, /^vouch refused: #70 is a pull request/],
        [{ authorAssociation: 'NONE', state: 'closed' }, /^vouch refused: #70 is not open/],
      ]) {
        const gh = fakeExec({ [issueTrustKey(N)]: issueTrust(N, over) });
        throwsSdlc(() => runSdlc(['vouch', String(N)], { gh, isTTY: true, log: () => {} }), re);
        assert.deepEqual(edits(gh), []);
      }
      const gh = fakeExec({});
      throwsSdlc(() => runSdlc(['vouch', String(N)], { gh, isTTY: true, log: () => {} }),
        /^vouch refused: could not read #70/);
      assert.deepEqual(edits(gh), []);
    });

    it('the CLI with piped stdin refuses (exit 1) without running gh', () => {
      const cli = fileURLToPath(new URL('../sdlc/bindings/gh-issue/sdlc.mjs', import.meta.url));
      // An empty PATH: any gh call would fail with ENOENT (exit 70), not this refusal.
      const res = spawnSync(process.execPath, [cli, 'vouch', '1'], {
        cwd: os.tmpdir(),
        env: { SystemRoot: process.env.SystemRoot ?? '', PATH: '' },
        input: '',
        encoding: 'utf8',
      });
      assert.equal(res.status, 1, res.stderr);
      assert.ok(res.stderr.startsWith(`sdlc: ${REFUSAL_TAG} ${REFUSAL}`), res.stderr);
    });

    it('accepts an injected terminal check that answers true', () => {
      const { gh } = run({ authorAssociation: 'NONE' }, { isTTY: () => true });
      assert.deepEqual(edits(gh), [['issue', 'edit', '70', '--add-label', VOUCHED_LABEL]]);
    });

    it('a trusted author is a logged no-op', () => {
      const { gh, logs } = run({ authorAssociation: 'COLLABORATOR' });
      assert.deepEqual(edits(gh), []);
      assert.deepEqual(logs, ['vouch: #70 is by a trusted author — nothing to do']);
    });

    it('removes the trust park in the same single edit', () => {
      const { gh, logs } = run({ authorAssociation: 'NONE', labels: ['sdlc:needs-human'] });
      assert.deepEqual(edits(gh), [[
        'issue', 'edit', '70', '--add-label', VOUCHED_LABEL, '--remove-label', 'sdlc:needs-human',
      ]]);
      assert.deepEqual(logs, ['vouch: #70 vouched; trust park removed']);
    });

    it('accepts #N and vouches an unparked issue; an unknown association counts as untrusted', () => {
      const { gh, logs } = run({ authorAssociation: null }, { argv: [`#${N}`] });
      assert.deepEqual(edits(gh), [['issue', 'edit', '70', '--add-label', VOUCHED_LABEL]]);
      assert.deepEqual(logs, ['vouch: #70 vouched']);
    });

    it('a staged, parked issue gets the vouch only; the park is left and said so', () => {
      const { gh, logs } = run({ authorAssociation: 'NONE', labels: ['stage:build', 'sdlc:needs-human'] });
      assert.deepEqual(edits(gh), [['issue', 'edit', '70', '--add-label', VOUCHED_LABEL]]);
      assert.equal(logs.length, 1);
      assert.match(logs[0], /^vouch: #70 vouched; sdlc:needs-human left in place — /);
    });

    it('already vouched with nothing to remove is a logged no-op', () => {
      const { gh, logs } = run({ authorAssociation: 'NONE', labels: [VOUCHED_LABEL] });
      assert.deepEqual(edits(gh), []);
      assert.deepEqual(logs, [`vouch: #70 already ${VOUCHED_LABEL} — nothing to do`]);
    });
  });

  describe('digest awaiting-approval line', () => {
    const DIGEST_SNAP = 'issue list --state open --json number,labels --limit 200';
    const runDigest = (gh) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-digest-test-'));
      const statePath = path.join(dir, 'last-digest.json');
      try {
        const logs = [];
        runSdlc(['digest', '--state', statePath], { gh, log: (m) => logs.push(m) });
        const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        return { logs, saved };
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };
    const nodes = [
      { number: 5, authorAssociation: 'NONE', labels: ['sdlc:needs-human'] },
      { number: 3, authorAssociation: 'FIRST_TIMER', labels: ['sdlc:hold'] },
      { number: 4, authorAssociation: 'NONE', labels: [VOUCHED_LABEL] },
      { number: 6, labels: ['stage:build'] },
      { number: 7, authorAssociation: undefined },
    ];
    const snap = (list) => JSON.stringify(list.map((n) => ({
      number: n.number, labels: (n.labels ?? []).map((name) => ({ name })),
    })));

    it('lists open, positively untrusted, unvouched issues right after the hold line', () => {
      const gh = fakeExec({ [DIGEST_SNAP]: snap(nodes), [graphqlKey('OPEN')]: graphqlPage(nodes) });
      const { logs, saved } = runDigest(gh);
      const hold = logs.findIndex((l) => l.startsWith('hold:'));
      assert.equal(logs[hold + 1], 'awaiting approval: #3, #5');
      // The persisted state keeps its existing fields only.
      assert.deepEqual(Object.keys(saved).sort(), ['at', 'current', 'hold', 'parked']);
    });

    it('also lists a staged or locked untrusted, unvouched issue that trust-park leaves alone', () => {
      const list = [
        { number: 8, authorAssociation: 'NONE', labels: ['stage:build'] },
        { number: 9, authorAssociation: 'CONTRIBUTOR', labels: ['stage:intake', WIP_LABEL] },
        { number: 10, authorAssociation: 'NONE', labels: ['stage:build', VOUCHED_LABEL] },
      ];
      const gh = fakeExec({ [DIGEST_SNAP]: snap(list), [graphqlKey('OPEN')]: graphqlPage(list) });
      assert.ok(runDigest(gh).logs.includes('awaiting approval: #8, #9'));
    });

    it('says none when every author is trusted or vouched', () => {
      const list = [nodes[2], nodes[3]];
      const gh = fakeExec({ [DIGEST_SNAP]: snap(list), [graphqlKey('OPEN')]: graphqlPage(list) });
      assert.ok(runDigest(gh).logs.includes('awaiting approval: none'));
    });

    it('says unavailable when associations could not be read', () => {
      const gh = fakeExec({ [DIGEST_SNAP]: snap(nodes) });
      const { logs } = runDigest(gh);
      const hold = logs.findIndex((l) => l.startsWith('hold:'));
      assert.equal(logs[hold + 1], 'awaiting approval: unavailable');
      assert.equal(logs.some((l) => l.startsWith('deps:') || l.startsWith('trust:')), false);
    });

    it('computeDigest carries the list, or null when trust is unavailable', () => {
      const issues = nodes.map((n) => ({ ...n }));
      assert.deepEqual(computeDigest(issues).awaitingApproval, [3, 5]);
      assert.equal(computeDigest(issues, null, { trustAvailable: false }).awaitingApproval, null);
    });
  });

  describe('usage', () => {
    it('lists trust-park and vouch', () => {
      const logs = [];
      runSdlc(['--help'], { log: (m) => logs.push(m) });
      assert.match(logs.join('\n'), /sdlc trust-park \[--apply\]/);
      assert.match(logs.join('\n'), /sdlc vouch +<issue>/);
    });
  });
});
