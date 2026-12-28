import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  runSdlc,
  NO_PROGRESS_CONTINUE_LIMIT,
  REPEATED_CLASS_LIMIT,
  PING_PONG_CYCLES,
  FAILURE_CLASS_PATTERN,
  isValidFailureClass,
  parseOutcomeRecords,
  detectProgressStalls,
  formatProgressLine,
} from '../sdlc/bindings/gh-issue/sdlc.mjs';
import {
  fakeExec,
  throwsSdlc,
  trusted,
  commentsKey,
  failingOn,
} from './sdlc-helpers.mjs';

describe('progress-stall detection (#26)', () => {
  const SHA_A = 'a'.repeat(40);
  const SHA_B = 'b'.repeat(40);
  let minute = 0;
  /** A trusted outcome record as `sdlc emit` writes it: marker, attribute lines, blank, body. */
  const rec = (runId, outcome, { to = null, head, cls, body = '', assoc = 'OWNER' } = {}) => {
    const marker = `sdlc:emit ${runId} ${outcome}${to ? ` → stage:${to}` : ''}`;
    const attrs = [];
    if (head !== undefined) attrs.push(`sdlc:head ${head}`);
    if (cls !== undefined) attrs.push(`sdlc:class ${cls}`);
    const top = [marker, ...attrs].join('\n');
    minute += 1;
    return {
      body: body ? `${top}\n\n${body}` : top,
      createdAt: new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString(),
      authorAssociation: assoc,
    };
  };
  const cont = (runId, head) => rec(runId, 'CONTINUE', { head });
  const bounce = (runId, to, cls) => rec(runId, 'BOUNCE', { to, cls });
  const adv = (runId, to) => rec(runId, 'ADVANCE', { to });
  const signals = (comments) => detectProgressStalls(comments).map((s) => s.signal);

  describe('constants and slugs', () => {
    it('thresholds are named constants with the planned defaults', () => {
      assert.equal(NO_PROGRESS_CONTINUE_LIMIT, 2);
      assert.equal(REPEATED_CLASS_LIMIT, 3);
      assert.equal(PING_PONG_CYCLES, 3);
      assert.ok(FAILURE_CLASS_PATTERN instanceof RegExp);
    });

    it('isValidFailureClass accepts kebab-case slugs up to 40 characters only', () => {
      for (const ok of ['red-tests', 'merge-conflict', 'a', 'x1-y2', 'a'.repeat(40)]) {
        assert.equal(isValidFailureClass(ok), true, ok);
      }
      for (const bad of ['', 'Bad_Slug', 'red tests', '-x', 'x-', 'a--b', 'a'.repeat(41), null, 7]) {
        assert.equal(isValidFailureClass(bad), false, String(bad));
      }
    });
  });

  describe('parseOutcomeRecords', () => {
    it('reads the marker, target, head and class', () => {
      const out = parseOutcomeRecords([
        rec('run-a-build', 'CONTINUE', { head: SHA_A, body: 'partial' }),
        rec('run-b-verify', 'BOUNCE', { to: 'build', cls: 'red-tests' }),
      ]);
      assert.deepEqual(out.map(({ createdAt, ...r }) => r), [
        { runId: 'run-a-build', outcome: 'CONTINUE', to: null, head: SHA_A, cls: null },
        { runId: 'run-b-verify', outcome: 'BOUNCE', to: 'build', head: null, cls: 'red-tests' },
      ]);
      assert.ok(out.every((r) => typeof r.createdAt === 'string'));
    });

    it('ignores untrusted records and legacy or prose lines', () => {
      const out = parseOutcomeRecords([
        rec('run-evil', 'CONTINUE', { head: SHA_A, assoc: 'NONE' }),
        { body: 'CONTINUE partial', createdAt: '2026-12-01T00:00:00Z', authorAssociation: 'OWNER' },
        { body: 'note: sdlc:emit run-x CONTINUE', createdAt: '2026-12-01T00:00:01Z', authorAssociation: 'OWNER' },
        rec('run-a', 'CONTINUE', { head: SHA_A }),
      ]);
      assert.deepEqual(out.map((r) => r.runId), ['run-a']);
    });

    it('drops records at or before a PARK emit or a dispatcher park comment', () => {
      const parkComment = {
        body: 'sdlc-dispatch: progress stall — x: y (r); parked for human review.',
        createdAt: '2026-12-02T00:00:00Z',
        authorAssociation: 'OWNER',
      };
      let out = parseOutcomeRecords([cont('r1', SHA_A), rec('r2', 'PARK'), cont('r3', SHA_A)]);
      assert.deepEqual(out.map((r) => r.runId), ['r3']);
      out = parseOutcomeRecords([cont('r1', SHA_A), parkComment, cont('r4', SHA_A)]);
      assert.deepEqual(out.map((r) => r.runId), ['r4']);
      // An untrusted park comment is no boundary.
      out = parseOutcomeRecords([cont('r1', SHA_A), { ...parkComment, authorAssociation: 'NONE' }]);
      assert.deepEqual(out.map((r) => r.runId), ['r1']);
    });

    it('never reads an attribute line placed in the body', () => {
      const [r] = parseOutcomeRecords([{
        body: `sdlc:emit run-a BOUNCE → stage:build\n\nsdlc:class red-tests\nsdlc:head ${SHA_A}`,
        createdAt: '2026-12-01T00:00:00Z',
        authorAssociation: 'OWNER',
      }]);
      assert.equal(r.cls, null);
      assert.equal(r.head, null);
    });

    it('turns a bad slug, an unknown or malformed head, and a bad run-id into null / unknown', () => {
      const out = parseOutcomeRecords([
        rec('run-a', 'BOUNCE', { to: 'build', cls: 'Bad_Slug' }),
        rec('run-b', 'CONTINUE', { head: 'unknown' }),
        rec('run-c', 'CONTINUE', { head: 'abc123' }),
        rec('unknown', 'CONTINUE', { head: SHA_A }),
      ]);
      assert.deepEqual(out.map((r) => [r.runId, r.cls, r.head]), [
        ['run-a', null, null], ['run-b', null, null], ['run-c', null, null], ['unknown', null, SHA_A],
      ]);
    });

    it('returns [] for missing input', () => {
      assert.deepEqual(parseOutcomeRecords(null), []);
    });
  });

  describe('detectProgressStalls', () => {
    it('three CONTINUEs on one head trip no-progress-continue; two do not', () => {
      const three = [cont('r1-build', SHA_A), cont('r2-build', SHA_A), cont('r3-build', SHA_A)];
      const stalls = detectProgressStalls(three);
      assert.deepEqual(stalls, [{
        signal: 'no-progress-continue',
        detail: `3 CONTINUE at head ${SHA_A.slice(0, 7)}`,
        runIds: ['r1-build', 'r2-build', 'r3-build'],
      }]);
      assert.deepEqual(detectProgressStalls(three.slice(1)), []);
    });

    it('a changed head resets the run; an unknown head never trips', () => {
      assert.deepEqual(signals([cont('r1', SHA_A), cont('r2', SHA_B), cont('r3', SHA_B)]), []);
      assert.deepEqual(signals([cont('r1', 'unknown'), cont('r2', 'unknown'), cont('r3', 'unknown')]), []);
      assert.deepEqual(signals([cont('r1', SHA_A), cont('r2'), cont('r3', SHA_A)]), []);
      assert.deepEqual(
        signals([cont('r1', SHA_A), cont('r2', SHA_A), adv('r3', 'verify'), cont('r4', SHA_A)]),
        [],
      );
    });

    it('three classed records with one class trip repeated-class; unclassed records are transparent', () => {
      const comments = [
        bounce('r1-verify', 'build', 'red-tests'), adv('r2-build', 'verify'),
        bounce('r3-audit', 'build', 'red-tests'), adv('r4-build', 'verify'),
        rec('r5-build', 'CONTINUE', { cls: 'red-tests' }),
      ];
      assert.deepEqual(detectProgressStalls(comments), [{
        signal: 'repeated-class',
        detail: 'class red-tests x3',
        runIds: ['r1-verify', 'r3-audit', 'r5-build'],
      }]);
      assert.deepEqual(signals(comments.slice(0, 4)), []);
    });

    it('a different class in between resets the streak', () => {
      assert.deepEqual(signals([
        bounce('r1', 'build', 'red-tests'), bounce('r2', 'build', 'red-tests'),
        bounce('r3', 'build', 'merge-conflict'), bounce('r4', 'build', 'red-tests'),
      ]), []);
    });

    it('a two-stage alternation trips ping-pong at 6 targets, not at 5', () => {
      const six = [
        adv('r1-build', 'verify'), bounce('r2-verify', 'build', 'a'),
        adv('r3-build', 'verify'), bounce('r4-verify', 'build', 'b'),
        adv('r5-build', 'verify'), bounce('r6-verify', 'build', 'c'),
      ];
      assert.deepEqual(detectProgressStalls(six), [{
        signal: 'ping-pong',
        detail: 'verify/build x3 cycles',
        runIds: ['r1-build', 'r2-verify', 'r3-build', 'r4-verify', 'r5-build', 'r6-verify'],
      }]);
      assert.deepEqual(signals(six.slice(1)), []);
    });

    it('a three-stage loop does not trip ping-pong', () => {
      assert.deepEqual(signals([
        adv('r1', 'verify'), adv('r2', 'audit'), bounce('r3', 'build'),
        adv('r4', 'verify'), adv('r5', 'audit'), bounce('r6', 'build'),
        adv('r7', 'verify'), adv('r8', 'audit'), bounce('r9', 'build'),
      ]), []);
    });

    it('a healthy history trips nothing', () => {
      assert.deepEqual(detectProgressStalls([
        adv('r1-intake', 'design'), adv('r2-design', 'queued'),
        cont('r3-build', SHA_A), cont('r4-build', SHA_B), adv('r5-build', 'verify'),
        bounce('r6-verify', 'build', 'red-tests'), adv('r7-build', 'verify'),
        adv('r8-verify', 'audit'), adv('r9-audit', 'ship'),
      ]), []);
    });

    it('non-array input is unavailable (null), never a trip', () => {
      for (const bad of [null, undefined, 'x', {}]) assert.equal(detectProgressStalls(bad), null);
    });

    it('a tripped history followed by a progress-park comment trips nothing (round trip)', () => {
      const tripped = [cont('r1', SHA_A), cont('r2', SHA_A), cont('r3', SHA_A)];
      const stalls = detectProgressStalls(tripped);
      assert.equal(stalls.length, 1);
      // The comment dispatch.md Step 4 posts on a tripped signal.
      const evidence = stalls.map((s) => `${s.signal}: ${s.detail} (${s.runIds.join(', ')})`).join('; ');
      const park = {
        body: `sdlc-dispatch: progress stall — ${evidence}; parked for human review.`,
        createdAt: '2026-12-03T00:00:00Z',
        authorAssociation: 'OWNER',
      };
      assert.deepEqual(detectProgressStalls([...tripped, park]), []);
      assert.deepEqual(detectProgressStalls([...tripped, park, cont('r4', SHA_A)]), []);
    });

    it('limits can be overridden', () => {
      const two = [cont('r1', SHA_A), cont('r2', SHA_A)];
      assert.deepEqual(signals(two), []);
      assert.deepEqual(
        detectProgressStalls(two, { noProgress: 1 }).map((s) => s.signal),
        ['no-progress-continue'],
      );
    });
  });

  describe('formatProgressLine', () => {
    it('prints none, unavailable, or the stalls joined with "; "', () => {
      assert.equal(formatProgressLine([]), 'none');
      assert.equal(formatProgressLine(null), 'unavailable');
      assert.equal(formatProgressLine([
        { signal: 'ping-pong', detail: 'verify/build x3 cycles', runIds: ['r1', 'r2'] },
        { signal: 'repeated-class', detail: 'class red-tests x3', runIds: ['r3'] },
      ]), 'ping-pong — verify/build x3 cycles (r1, r2); repeated-class — class red-tests x3 (r3)');
    });
  });

  describe('runSdlc emit --class / sdlc:head', () => {
    const N = '609';
    const COMMENTS = commentsKey(609);
    const LABELS = 'issue view 609 --json labels --jq .labels[].name';
    const BRANCHES = 'api repos/{owner}/{repo}/branches --paginate --jq .[] | [.name, .commit.sha] | @tsv';
    const claim = JSON.stringify(trusted([
      { body: 'sdlc:claim run-a build', createdAt: '2026-12-01T00:00:00Z' },
    ]));
    const base = { [COMMENTS]: claim, [LABELS]: 'stage:build\nsdlc:wip\n' };
    const writes = (calls) => calls.filter((c) => c[0] === 'issue' && (c[1] === 'comment' || c[1] === 'edit'));
    const posted = (gh) => gh.calls.find((c) => c[1] === 'comment')[4];

    it('CONTINUE with one matching branch writes sdlc:head <sha> on line 2, a blank, then the body', () => {
      const gh = fakeExec({
        ...base,
        [BRANCHES]: `dev\t${SHA_B}\nfeat/609-thing\t${SHA_A}\ndocs/609-design\t${SHA_B}\nfeat/6090-x\t${SHA_B}\n`,
      });
      runSdlc(['emit', N, 'run-a', 'CONTINUE', '--body', 'partial'], { gh, log: () => {} });
      assert.equal(posted(gh), `sdlc:emit run-a CONTINUE\nsdlc:head ${SHA_A}\n\npartial`);
      assert.deepEqual(writes(gh.calls).map((c) => c[1]), ['comment', 'edit']);
    });

    it('no branch, two branches or a throwing branch read writes sdlc:head unknown and still emits', () => {
      const cases = [
        fakeExec({ ...base, [BRANCHES]: `dev\t${SHA_B}\n` }),
        fakeExec({ ...base, [BRANCHES]: `feat/609-a\t${SHA_A}\nfix/609-b\t${SHA_B}\n` }),
        failingOn({ ...base }, BRANCHES),
      ];
      for (const gh of cases) {
        runSdlc(['emit', N, 'run-a', 'CONTINUE'], { gh, log: () => {} });
        assert.equal(posted(gh), 'sdlc:emit run-a CONTINUE\nsdlc:head unknown');
        assert.deepEqual(writes(gh.calls).map((c) => c[1]), ['comment', 'edit']);
      }
    });

    it('--class on a BOUNCE writes sdlc:class under the marker', () => {
      const gh = fakeExec({ ...base, [LABELS]: 'stage:verify\nsdlc:wip\n' });
      runSdlc(['emit', N, 'run-a', 'BOUNCE', '--to', 'build', '--class', 'red-tests', '--body', 'red'], {
        gh, log: () => {},
      });
      assert.equal(posted(gh), 'sdlc:emit run-a BOUNCE → stage:build\nsdlc:class red-tests\n\nred');
      assert.ok(!gh.calls.some((c) => c.join(' ') === BRANCHES), 'a BOUNCE reads no branch');
    });

    it('--class on ADVANCE, a bad slug, or a missing value is refused with no reads or writes', () => {
      for (const extra of [
        ['ADVANCE', '--to', 'verify', '--class', 'red-tests'],
        ['BOUNCE', '--to', 'design', '--class', 'Bad_Slug'],
        ['CONTINUE', '--class'],
      ]) {
        const gh = fakeExec(base);
        throwsSdlc(() => runSdlc(['emit', N, 'run-a', ...extra], { gh, log: () => {} }), /--class/);
        assert.deepEqual(gh.calls, [], extra.join(' '));
      }
    });

    it('ADVANCE, PARK and CLOSE without --class post exactly the old comment shape', () => {
      for (const [outcome, extra, labels] of [
        ['ADVANCE', ['--to', 'verify'], 'stage:build\nsdlc:wip\n'],
        ['PARK', [], 'stage:build\nsdlc:wip\n'],
        ['CLOSE', [], 'stage:intake\nsdlc:wip\n'],
      ]) {
        const gh = fakeExec({ ...base, [LABELS]: labels });
        runSdlc(['emit', N, 'run-a', outcome, ...extra, '--body', 'b'], { gh, log: () => {} });
        const marker = `sdlc:emit run-a ${outcome}${extra.length ? ' → stage:verify' : ''}`;
        assert.equal(posted(gh), `${marker}\n\nb`);
        assert.ok(!gh.calls.some((c) => c.join(' ') === BRANCHES));
      }
    });

    it('usage lists --class on emit and --progress on heal', () => {
      const logs = [];
      runSdlc(['--help'], { log: (m) => logs.push(m) });
      assert.match(logs.join('\n'), /sdlc emit .*--class <slug>/);
      assert.match(logs.join('\n'), /sdlc heal .*\[--progress\]/);
    });
  });

  describe('runSdlc heal --progress', () => {
    const LABELS = 'issue view 7 --json labels --jq .labels[].name';
    const stalled = [cont('r1-build', SHA_A), cont('r2-build', SHA_A), cont('r3-build', SHA_A)];
    const pingPong = [
      adv('p1-build', 'verify'), bounce('p2-verify', 'build', 'a'),
      adv('p3-build', 'verify'), bounce('p4-verify', 'build', 'b'),
      adv('p5-build', 'verify'), bounce('p6-verify', 'build', 'c'),
    ];

    it('the issue form prints one stall line per tripped signal after the lock line', () => {
      const gh = fakeExec({ [LABELS]: 'stage:build\n', [commentsKey(7)]: JSON.stringify(stalled) });
      const logs = [];
      runSdlc(['heal', '7', '--progress'], { gh, log: (m) => logs.push(m) });
      assert.deepEqual(logs, [
        'heal: #7 OK — lock cleared; now stage:build.',
        `heal: #7 progress-stall no-progress-continue — 3 CONTINUE at head ${SHA_A.slice(0, 7)} (r1-build, r2-build, r3-build)`,
      ]);
      const gh2 = fakeExec({ [LABELS]: 'stage:build\n', [commentsKey(7)]: JSON.stringify(pingPong) });
      const logs2 = [];
      runSdlc(['heal', 'build', '7', '--progress'], { gh: gh2, log: (m) => logs2.push(m) });
      assert.equal(logs2[1], 'heal: #7 (build) progress-stall ping-pong — verify/build x3 cycles '
        + '(p1-build, p2-verify, p3-build, p4-verify, p5-build, p6-verify)');
    });

    it('a clean history prints progress OK; a failing read prints progress unavailable', () => {
      let logs = [];
      runSdlc(['heal', '7', '--progress'], {
        gh: fakeExec({ [LABELS]: 'stage:build\n', [commentsKey(7)]: '[]' }), log: (m) => logs.push(m),
      });
      assert.equal(logs[1], 'heal: #7 progress OK');
      for (const gh of [
        failingOn({ [LABELS]: 'stage:build\n' }, commentsKey(7)),
        fakeExec({ [LABELS]: 'stage:build\n', [commentsKey(7)]: 'not json' }),
      ]) {
        logs = [];
        runSdlc(['heal', '7', '--progress'], { gh, log: (m) => logs.push(m) });
        assert.equal(logs[1], 'heal: #7 progress unavailable');
      }
    });

    it('the lane-only form with --progress refuses', () => {
      throwsSdlc(() => runSdlc(['heal', 'build', '--progress'], { gh: fakeExec({}), log: () => {} }),
        /heal --progress needs an issue/);
    });

    it('without --progress, heal reads no comments for an unlocked issue', () => {
      const gh = fakeExec({ [LABELS]: 'stage:build\n', [commentsKey(7)]: JSON.stringify(stalled) });
      const logs = [];
      runSdlc(['heal', '7'], { gh, log: (m) => logs.push(m) });
      assert.deepEqual(logs, ['heal: #7 OK — lock cleared; now stage:build.']);
      assert.equal(gh.calls.length, 1);
    });
  });

  describe('runSdlc context progress line', () => {
    const responses = (comments) => {
      const r = {
        'issue view 7 --json number,title,state,labels':
          JSON.stringify({ number: 7, title: 'T', state: 'OPEN', labels: [{ name: 'stage:build' }] }),
        'pr list --head feat/7 --json number,title,state': '[]',
      };
      if (comments !== undefined) r[commentsKey(7)] = comments;
      return r;
    };
    const git = fakeExec({ 'rev-parse --abbrev-ref HEAD': 'feat/7\n', 'status --short': '' });
    const run = (gh) => {
      const logs = [];
      runSdlc(['context', '7'], { gh, git, log: (m) => logs.push(m) });
      return logs;
    };

    it('prints progress: none beside bounces: from the same single comments read', () => {
      const gh = fakeExec(responses('[]'));
      const logs = run(gh);
      assert.ok(logs.includes('progress: none'), logs.join('\n'));
      assert.equal(logs.indexOf('progress: none'), logs.indexOf('bounces: none') + 1);
      assert.equal(gh.calls.filter((c) => c.join(' ') === commentsKey(7)).length, 1);
    });

    it('prints a stall line', () => {
      const logs = run(fakeExec(responses(JSON.stringify(
        [cont('r1', SHA_A), cont('r2', SHA_A), cont('r3', SHA_A)],
      ))));
      assert.ok(logs.includes(
        `progress: no-progress-continue — 3 CONTINUE at head ${SHA_A.slice(0, 7)} (r1, r2, r3)`,
      ), logs.join('\n'));
    });

    it('prints progress: unavailable when the comments read throws', () => {
      const logs = run(failingOn(responses('[]'), commentsKey(7)));
      assert.ok(logs.includes('bounces: unavailable'));
      assert.ok(logs.includes('progress: unavailable'), logs.join('\n'));
    });
  });
});
