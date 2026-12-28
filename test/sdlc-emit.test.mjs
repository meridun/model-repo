import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

import {
  WIP_LABEL,
  SHIPPED_LABEL,
  SdlcError,
  currentStage,
  planAdvance,
  planEmit,
  EMIT_OUTCOMES,
  CLARIFICATION_PREFIX,
  summarizeBounces,
  runSdlc,
  REFUSAL_TAG,
  DEFAULT_NEXT,
  formatRefusal,
  ERROR_TAG,
  ERROR_EXIT_CODE,
  DEFAULT_ERROR_NEXT,
  formatFailure,
  isDebugEnabled,
} from '../sdlc/bindings/gh-issue/sdlc.mjs';
import {
  fakeExec,
  throwsSdlc,
  trusted,
  commentsKey,
} from './sdlc-helpers.mjs';

describe('planAdvance', () => {
  it('advances forward and drops sdlc:wip when present', () => {
    const plan = planAdvance(['stage:build', WIP_LABEL], 'verify');
    assert.equal(plan.from, 'build');
    assert.equal(plan.to, 'verify');
    assert.deepEqual([...plan.removeLabels].sort(), ['stage:build', WIP_LABEL].sort());
    assert.deepEqual(plan.addLabels, ['stage:verify']);
  });

  it('does not try to remove sdlc:wip when it is absent', () => {
    const plan = planAdvance(['stage:build'], 'queued');
    assert.deepEqual(plan.removeLabels, ['stage:build']);
  });

  it('rejects an illegal transition with a helpful message', () => {
    throwsSdlc(() => planAdvance(['stage:build'], 'ship'), /illegal transition stage:build → stage:ship/);
  });

  it('rejects an unknown target stage', () => {
    throwsSdlc(() => planAdvance(['stage:build'], 'verfy'), /unknown target/);
  });

  it('rejects a no-op advance to the current stage', () => {
    throwsSdlc(() => planAdvance(['stage:build'], 'build'), /already at/);
  });

  it('drops a leftover sdlc:shipped when a stage label is added (#61)', () => {
    const plan = planAdvance(['stage:build', SHIPPED_LABEL], 'verify');
    assert.deepEqual(plan.removeLabels, ['stage:build', SHIPPED_LABEL]);
    assert.deepEqual(plan.addLabels, ['stage:verify']);
  });
});

describe('planEmit', () => {
  it('ADVANCE with a target reuses the advance label math', () => {
    assert.deepEqual(planEmit(['stage:build', WIP_LABEL], 'ADVANCE', 'verify'), {
      removeLabels: ['stage:build', WIP_LABEL],
      addLabels: ['stage:verify'],
      close: false,
    });
  });

  it('BOUNCE with a legal bounce edge swaps back', () => {
    const p = planEmit(['stage:verify', WIP_LABEL], 'BOUNCE', 'build');
    assert.deepEqual(p.removeLabels, ['stage:verify', WIP_LABEL]);
    assert.deepEqual(p.addLabels, ['stage:build']);
  });

  it('terminal ADVANCE from ship needs no target, removes the stage, marks it shipped', () => {
    assert.equal(SHIPPED_LABEL, 'sdlc:shipped');
    assert.deepEqual(planEmit(['stage:ship', WIP_LABEL], 'ADVANCE'), {
      removeLabels: ['stage:ship', WIP_LABEL],
      addLabels: [SHIPPED_LABEL],
      close: false,
    });
  });

  it('no other outcome from ship adds sdlc:shipped (#61)', () => {
    const ship = ['stage:ship', WIP_LABEL];
    assert.deepEqual(planEmit(ship, 'BOUNCE', 'build'), {
      removeLabels: ['stage:ship', WIP_LABEL],
      addLabels: ['stage:build'],
      close: false,
    });
    assert.deepEqual(planEmit(ship, 'PARK'), {
      removeLabels: [WIP_LABEL],
      addLabels: ['sdlc:needs-human'],
      close: false,
    });
    assert.deepEqual(planEmit(ship, 'CONTINUE'), {
      removeLabels: [WIP_LABEL],
      addLabels: [],
      close: false,
    });
    assert.deepEqual(planEmit(ship, 'CLOSE'), {
      removeLabels: [WIP_LABEL],
      addLabels: [],
      close: true,
    });
  });

  it('a non-terminal ADVANCE/BOUNCE drops a leftover sdlc:shipped (#61)', () => {
    assert.deepEqual(planEmit(['stage:build', WIP_LABEL, SHIPPED_LABEL], 'ADVANCE', 'verify'), {
      removeLabels: ['stage:build', WIP_LABEL, SHIPPED_LABEL],
      addLabels: ['stage:verify'],
      close: false,
    });
    assert.deepEqual(planEmit(['stage:ship', SHIPPED_LABEL], 'BOUNCE', 'build').removeLabels, [
      'stage:ship', SHIPPED_LABEL,
    ]);
  });

  it('ADVANCE without a target off any other stage is rejected', () => {
    throwsSdlc(() => planEmit(['stage:build', WIP_LABEL], 'ADVANCE'), /requires a target stage/);
  });

  it('BOUNCE always requires a target', () => {
    throwsSdlc(() => planEmit(['stage:ship', WIP_LABEL], 'BOUNCE'), /requires a target stage/);
  });

  it('ADVANCE/BOUNCE reject illegal transitions', () => {
    throwsSdlc(() => planEmit(['stage:build', WIP_LABEL], 'ADVANCE', 'ship'), /illegal transition/);
  });

  it('PARK drops wip and parks for a human, keeping the stage', () => {
    assert.deepEqual(planEmit(['stage:design', WIP_LABEL], 'PARK'), {
      removeLabels: [WIP_LABEL],
      addLabels: ['sdlc:needs-human'],
      close: false,
    });
  });

  it('CONTINUE only drops wip', () => {
    assert.deepEqual(planEmit(['stage:build', WIP_LABEL], 'CONTINUE'), {
      removeLabels: [WIP_LABEL],
      addLabels: [],
      close: false,
    });
  });

  it('CLOSE drops wip and closes', () => {
    assert.deepEqual(planEmit(['stage:intake', WIP_LABEL], 'CLOSE'), {
      removeLabels: [WIP_LABEL],
      addLabels: [],
      close: true,
    });
  });

  it('rejects unknown outcomes', () => {
    throwsSdlc(() => planEmit(['stage:build'], 'FROBNICATE'), /unknown outcome/);
    assert.deepEqual(EMIT_OUTCOMES, ['ADVANCE', 'BOUNCE', 'PARK', 'CONTINUE', 'CLOSE']);
  });
});

describe('summarizeBounces (bounce cap)', () => {
  const bounce = (runId, to, createdAt) => ({
    body: `sdlc:emit ${runId} BOUNCE → stage:${to}`,
    createdAt,
    authorAssociation: 'OWNER',
  });

  it('returns nothing for empty or missing input', () => {
    assert.deepEqual(summarizeBounces([]), []);
    assert.deepEqual(summarizeBounces(null), []);
  });

  it('counts same-pair bounces, deriving the source lane from the run-id', () => {
    const comments = [
      bounce('dispatch-20260823-1707-ce23-verify', 'build', '2026-08-23T10:00:00Z'),
      bounce('dispatch-20260823-1807-aa11-verify', 'build', '2026-08-23T12:00:00Z'),
    ];
    assert.deepEqual(summarizeBounces(comments), [{ from: 'verify', to: 'build', count: 2 }]);
  });

  it('ignores non-BOUNCE markers and prose that merely mentions a bounce', () => {
    const comments = trusted([
      { body: 'sdlc:emit run-a ADVANCE → stage:verify', createdAt: '2026-08-23T10:00:00Z' },
      { body: 'sdlc:emit run-b PARK', createdAt: '2026-08-23T10:05:00Z' },
      { body: 'sdlc:emit run-c CONTINUE', createdAt: '2026-08-23T10:10:00Z' },
      {
        body: 'sdlc:emit run-d ADVANCE → stage:audit\n\nprior sdlc:emit run-x BOUNCE → stage:build was fixed',
        createdAt: '2026-08-23T10:15:00Z',
      },
      { body: 'sdlc:claim run-e build', createdAt: '2026-08-23T10:20:00Z' },
    ]);
    assert.deepEqual(summarizeBounces(comments), []);
  });

  it('marks an unrecognizable lane or a missing target as ?', () => {
    const comments = trusted([
      bounce('handrolled', 'design', '2026-08-23T10:00:00Z'),
      { body: 'sdlc:emit dispatch-20260823-1707-ce23-audit BOUNCE', createdAt: '2026-08-23T11:00:00Z' },
    ]);
    assert.deepEqual(summarizeBounces(comments), [
      { from: '?', to: 'design', count: 1 },
      { from: 'audit', to: '?', count: 1 },
    ]);
  });

  it('accepts the ASCII arrow fallback alongside the Unicode arrow cmdEmit writes', () => {
    const comments = trusted([
      { body: 'sdlc:emit run-a-verify BOUNCE -> stage:build', createdAt: '2026-08-23T10:00:00Z' },
      bounce('run-b-verify', 'build', '2026-08-23T11:00:00Z'),
    ]);
    assert.deepEqual(summarizeBounces(comments), [{ from: 'verify', to: 'build', count: 2 }]);
  });

  it('orders pairs by count desc, then from, then to', () => {
    const comments = [
      bounce('r1-audit', 'build', '2026-08-23T10:00:00Z'),
      bounce('r2-verify', 'build', '2026-08-23T11:00:00Z'),
      bounce('r3-verify', 'build', '2026-08-23T12:00:00Z'),
      bounce('r4-build', 'design', '2026-08-23T13:00:00Z'),
    ];
    assert.deepEqual(summarizeBounces(comments), [
      { from: 'verify', to: 'build', count: 2 },
      { from: 'audit', to: 'build', count: 1 },
      { from: 'build', to: 'design', count: 1 },
    ]);
  });

  it('#17: ignores a forged BOUNCE marker from an untrusted or unknown author', () => {
    const comments = [
      bounce('r1-verify', 'build', '2026-08-23T10:00:00Z'),
      { ...bounce('r2-verify', 'build', '2026-08-23T11:00:00Z'), authorAssociation: 'NONE' },
      { ...bounce('r3-verify', 'build', '2026-08-23T12:00:00Z'), authorAssociation: 'CONTRIBUTOR' },
      { body: 'sdlc:emit r4-verify BOUNCE → stage:build', createdAt: '2026-08-23T13:00:00Z' },
    ];
    assert.deepEqual(summarizeBounces(comments), [{ from: 'verify', to: 'build', count: 1 }]);
  });
});

describe('runSdlc context (bounce advisory)', () => {
  const COMMENTS_KEY = commentsKey(7);
  const contextGh = (comments) => {
    const responses = {
      'issue view 7 --json number,title,state,labels':
        JSON.stringify({ number: 7, title: 'T', state: 'OPEN', labels: [{ name: 'stage:build' }] }),
      'pr list --head feat/7 --json number,title,state': '[]',
    };
    if (comments !== undefined) responses[COMMENTS_KEY] = comments;
    return fakeExec(responses);
  };
  const git = fakeExec({ 'rev-parse --abbrev-ref HEAD': 'feat/7\n', 'status --short': '' });

  it('reports the per-pair bounce counts', () => {
    const gh = contextGh(JSON.stringify(trusted([
      { body: 'sdlc:emit r1-verify BOUNCE → stage:build', createdAt: '2026-08-23T10:00:00Z' },
      { body: 'sdlc:emit r2-verify BOUNCE → stage:build', createdAt: '2026-08-23T11:00:00Z' },
    ])));
    const logs = [];
    runSdlc(['context', '7'], { gh, git, log: (m) => logs.push(m) });
    assert.ok(logs.includes('bounces: verify→build ×2'), logs.join('\n'));
  });

  it('reports none when the issue never bounced', () => {
    const logs = [];
    runSdlc(['context', '7'], { gh: contextGh('[]'), git, log: (m) => logs.push(m) });
    assert.ok(logs.includes('bounces: none'), logs.join('\n'));
  });

  it('degrades to "unavailable" instead of throwing when the comment fetch fails', () => {
    const gh = contextGh();
    const wrapped = (args) => {
      if (args.join(' ') === COMMENTS_KEY) throw new Error('gh exploded');
      return gh(args);
    };
    const logs = [];
    assert.doesNotThrow(() => runSdlc(['context', '7'], { gh: wrapped, git, log: (m) => logs.push(m) }));
    assert.ok(logs.includes('bounces: unavailable'), logs.join('\n'));
  });
});

describe('runSdlc emit', () => {
  const COMMENTS_KEY = commentsKey(609);
  const LABELS_KEY = 'issue view 609 --json labels --jq .labels[].name';
  const ownClaim = JSON.stringify(trusted([
    { body: 'sdlc:claim run-a build', createdAt: '2026-07-09T12:00:00Z' },
  ]));

  it('posts the marker comment before the label edit', () => {
    const gh = fakeExec({
      [COMMENTS_KEY]: ownClaim,
      [LABELS_KEY]: 'stage:build\nsdlc:wip\n',
    });
    const logs = [];
    runSdlc(['emit', '609', 'run-a', 'ADVANCE', '--to', 'verify', '--body', 'tests green'], {
      gh,
      log: (m) => logs.push(m),
    });

    const commentIdx = gh.calls.findIndex((c) => c[1] === 'comment');
    const editIdx = gh.calls.findIndex((c) => c[1] === 'edit');
    assert.ok(commentIdx > -1);
    assert.ok(editIdx > commentIdx, 'marker comment must precede the label edit');
    assert.deepEqual(gh.calls[commentIdx], [
      'issue', 'comment', '609', '--body',
      'sdlc:emit run-a ADVANCE → stage:verify\n\ntests green',
    ]);
    assert.deepEqual(gh.calls[editIdx], [
      'issue', 'edit', '609',
      '--remove-label', 'stage:build', '--remove-label', WIP_LABEL,
      '--add-label', 'stage:verify',
    ]);
    assert.ok(logs.join('\n').includes('ADVANCE → stage:verify'));
  });

  const shipClaim = JSON.stringify(trusted([
    { body: 'sdlc:claim run-a ship', createdAt: '2026-07-09T12:00:00Z' },
  ]));
  const SHIPPED_ADD = ['issue', 'edit', '609', '--add-label', SHIPPED_LABEL];
  const SHIP_REMOVES = [
    'issue', 'edit', '609', '--remove-label', 'stage:ship', '--remove-label', WIP_LABEL,
  ];
  const writesOf = (calls) => calls.filter((c) => c[1] === 'edit' || c[1] === 'comment');

  it("ship's terminal ADVANCE adds sdlc:shipped first, then comments, then removes (#61)", () => {
    const gh = fakeExec({ [COMMENTS_KEY]: shipClaim, [LABELS_KEY]: 'stage:ship\nsdlc:wip\n' });
    const logs = [];
    runSdlc(['emit', '609', 'run-a', 'ADVANCE', '--body', 'PR #900 open'], {
      gh,
      log: (m) => logs.push(m),
    });
    assert.deepEqual(writesOf(gh.calls), [
      SHIPPED_ADD,
      ['issue', 'comment', '609', '--body', 'sdlc:emit run-a ADVANCE\n\nPR #900 open'],
      SHIP_REMOVES,
    ]);
    assert.ok(!gh.calls.some((c) => c[1] === 'close'), 'the merge closes the issue, not emit');
    assert.ok(logs.join('\n').includes(`added ${SHIPPED_LABEL}`), logs.join('\n'));
  });

  it('a failing sdlc:shipped add refuses the emit with nothing else written (#61)', () => {
    const inner = fakeExec({ [COMMENTS_KEY]: shipClaim, [LABELS_KEY]: 'stage:ship\nsdlc:wip\n' });
    const gh = (args) => {
      if (args.join(' ') === SHIPPED_ADD.join(' ')) {
        inner.calls.push(args);
        throw new Error("'sdlc:shipped' not found\nmore detail");
      }
      return inner(args);
    };
    let err = null;
    try {
      runSdlc(['emit', '609', 'run-a', 'ADVANCE'], { gh, log: () => {} });
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof SdlcError, String(err));
    assert.equal(
      err.message,
      "emit refused: could not add sdlc:shipped to #609 ('sdlc:shipped' not found)",
    );
    assert.match(err.next, /label is probably missing: create it .*labels\.md, then rerun/);
    assert.deepEqual(writesOf(inner.calls), [SHIPPED_ADD]);
  });

  it('a rerun after a failed sdlc:shipped add still owns the live claim (#61)', () => {
    // The failed attempt wrote no marker, so the claim is still live; a leftover
    // sdlc:shipped beside stage:ship (a partial earlier run) changes nothing.
    const gh = fakeExec({
      [COMMENTS_KEY]: shipClaim,
      [LABELS_KEY]: `stage:ship\nsdlc:wip\n${SHIPPED_LABEL}\n`,
    });
    runSdlc(['emit', '609', 'run-a', 'ADVANCE'], { gh, log: () => {} });
    assert.deepEqual(writesOf(gh.calls), [
      SHIPPED_ADD,
      ['issue', 'comment', '609', '--body', 'sdlc:emit run-a ADVANCE'],
      SHIP_REMOVES,
    ]);
  });

  it('refuses to emit when another run-id owns the live claim', () => {
    const gh = fakeExec({
      [COMMENTS_KEY]: JSON.stringify(trusted([
        { body: 'sdlc:claim run-old build', createdAt: '2026-07-09T11:00:00Z' },
        { body: 'sdlc:claim run-a build', createdAt: '2026-07-09T12:00:00Z' },
      ])),
    });
    throwsSdlc(
      () => runSdlc(['emit', '609', 'run-a', 'ADVANCE', '--to', 'verify'], { gh, log: () => {} }),
      /owned by run-old/,
    );
    assert.equal(gh.calls.some((c) => c[1] === 'comment' || c[1] === 'edit'), false);
  });

  it('refuses to emit when the claim was already settled', () => {
    const gh = fakeExec({
      [COMMENTS_KEY]: JSON.stringify(trusted([
        { body: 'sdlc:claim run-a build', createdAt: '2026-07-09T12:00:00Z' },
        { body: 'sdlc:emit run-a ADVANCE → stage:verify', createdAt: '2026-07-09T12:30:00Z' },
      ])),
    });
    throwsSdlc(
      () => runSdlc(['emit', '609', 'run-a', 'ADVANCE', '--to', 'verify'], { gh, log: () => {} }),
      /no live sdlc:claim/,
    );
  });

  describe('clarification-marker guard (#46)', () => {
    const BODY_KEY = 'issue view 609 --json body --jq .body';
    const M = `${CLARIFICATION_PREFIX} Which one? Recommended: this one.]`;
    const claimFor = (lane) => JSON.stringify(trusted([
      { body: `sdlc:claim run-a ${lane}`, createdAt: '2026-07-09T12:00:00Z' },
    ]));
    const proseReqs = `Author.\n\n## Requirements\nProse ${M}\n\n## Acceptance criteria\n- [ ] ok\n`;
    const spanReqs = `Author.\n\n## Requirements\nQuote \`${M}\`\n\n## Acceptance criteria\n- [ ] ok\n`;
    const planOnly = `Author.\n\n## Requirements\nok\n\n## Implementation plan\nStep ${M}\n`;
    const setup = (lane, body) => fakeExec({
      [COMMENTS_KEY]: claimFor(lane),
      [LABELS_KEY]: `stage:${lane}\nsdlc:wip\n`,
      [BODY_KEY]: body,
    });
    const catchErr = (fn) => {
      try {
        fn();
      } catch (err) {
        return err;
      }
      return assert.fail('expected a throw');
    };

    it('refuses an intake ADVANCE on a prose marker, with nothing written', () => {
      const gh = setup('intake', proseReqs);
      const err = catchErr(() =>
        runSdlc(['emit', '609', 'run-a', 'ADVANCE', '--to', 'design', '--body', 'x'], { gh, log: () => {} }));
      assert.ok(err instanceof SdlcError, String(err));
      assert.match(err.message, /^emit refused: #609 has open clarification markers \(## Requirements: 1\)/);
      const lines = formatRefusal(err);
      assert.ok(lines[0].startsWith(`sdlc: ${REFUSAL_TAG} emit refused`));
      assert.match(lines.at(-1), new RegExp(`^sdlc: ${REFUSAL_TAG} next: .*PARK`));
      assert.equal(writesOf(gh.calls).length, 0);
    });

    it('allows an intake ADVANCE when the marker is only in a code span', () => {
      const gh = setup('intake', spanReqs);
      runSdlc(['emit', '609', 'run-a', 'ADVANCE', '--to', 'design'], { gh, log: () => {} });
      const writes = writesOf(gh.calls);
      assert.equal(writes[0][1], 'comment');
      assert.equal(writes[1][1], 'edit');
    });

    it('design ADVANCE refuses on a marker in Implementation plan; intake ADVANCE does not', () => {
      const design = setup('design', planOnly);
      throwsSdlc(
        () => runSdlc(['emit', '609', 'run-a', 'ADVANCE', '--to', 'queued'], { gh: design, log: () => {} }),
        /## Implementation plan: 1/,
      );
      assert.equal(writesOf(design.calls).length, 0);

      const intake = setup('intake', planOnly);
      runSdlc(['emit', '609', 'run-a', 'ADVANCE', '--to', 'design'], { gh: intake, log: () => {} });
      assert.equal(writesOf(intake.calls).length, 2);
    });

    it('refuses an intake ADVANCE on a marker under a non-canonical ATX heading (#77)', () => {
      const gh = setup('intake', `Author.\n\n## requirements ##\nProse ${M}\n`);
      throwsSdlc(
        () => runSdlc(['emit', '609', 'run-a', 'ADVANCE', '--to', 'design'], { gh, log: () => {} }),
        /## Requirements: 1/,
      );
      assert.equal(writesOf(gh.calls).length, 0);
    });

    it('refuses a design ADVANCE on a marker under a setext plan heading (#77)', () => {
      const gh = setup('design', `Author.\n\n## Requirements\nok\n\n## Notes\n\nImplementation plan\n---\nStep ${M}\n`);
      throwsSdlc(
        () => runSdlc(['emit', '609', 'run-a', 'ADVANCE', '--to', 'queued'], { gh, log: () => {} }),
        /## Implementation plan: 1/,
      );
      assert.equal(writesOf(gh.calls).length, 0);
    });

    it('a marker only in the author text does not refuse', () => {
      const gh = setup('intake', `Author ${M}\n\n## Requirements\nok\n`);
      runSdlc(['emit', '609', 'run-a', 'ADVANCE', '--to', 'design'], { gh, log: () => {} });
      assert.equal(writesOf(gh.calls).length, 2);
    });

    for (const lane of ['intake', 'design']) {
      for (const [outcome, extra] of [
        ['PARK', []], ['BOUNCE', ['--to', 'intake']], ['CLOSE', []], ['CONTINUE', []],
      ]) {
        if (lane === 'intake' && outcome === 'BOUNCE') continue; // intake → intake is no transition
        it(`${outcome} from ${lane} is never refused by the guard`, () => {
          const gh = setup(lane, proseReqs);
          runSdlc(['emit', '609', 'run-a', outcome, ...extra], { gh, log: () => {} });
          assert.ok(writesOf(gh.calls).some((c) => c[1] === 'comment'));
        });
      }
    }

    it('a PARK on an issue with no stage label reads no stage and no body', () => {
      const gh = fakeExec({ [COMMENTS_KEY]: claimFor('intake'), [LABELS_KEY]: 'sdlc:wip\n' });
      runSdlc(['emit', '609', 'run-a', 'PARK'], { gh, log: () => {} });
      assert.ok(!gh.calls.some((c) => c.includes('body') && c.includes('--json')));
      assert.equal(writesOf(gh.calls).length, 2);
    });

    it('ADVANCE from build makes no body read and is not refused', () => {
      const gh = setup('build', proseReqs);
      runSdlc(['emit', '609', 'run-a', 'ADVANCE', '--to', 'verify'], { gh, log: () => {} });
      assert.ok(!gh.calls.some((c) => c.includes('body') && c.includes('--json')));
      assert.equal(writesOf(gh.calls).length, 2);
    });
  });

  describe('formatRefusal (#31)', () => {
    const catchSdlc = (fn) => {
      try {
        fn();
      } catch (err) {
        if (err instanceof SdlcError) return err;
        throw err;
      }
      return assert.fail('expected an SdlcError');
    };
    const TAG = `sdlc: ${REFUSAL_TAG} `;
    const NEXT = `sdlc: ${REFUSAL_TAG} next: `;

    it('the tag is one stable token with no regex metacharacters', () => {
      assert.equal(REFUSAL_TAG, 'SDLC-REFUSAL');
      assert.ok(DEFAULT_NEXT.length > 0);
      assert.ok(!DEFAULT_NEXT.includes('\n'));
    });

    it('(a) illegal transition: tagged first line, next line mentions PARK', () => {
      const lines = formatRefusal(catchSdlc(() => planAdvance(['stage:build'], 'ship')));
      assert.ok(lines[0].startsWith(`${TAG}illegal transition`));
      assert.ok(lines.at(-1).startsWith(NEXT));
      assert.match(lines.at(-1), /PARK/);
    });

    it('(b) emit owned by another run: tagged, next says not to emit', () => {
      const gh = fakeExec({
        [COMMENTS_KEY]: JSON.stringify(trusted([
          { body: 'sdlc:claim run-old build', createdAt: '2026-07-09T11:00:00Z' },
          { body: 'sdlc:claim run-a build', createdAt: '2026-07-09T12:00:00Z' },
        ])),
      });
      const err = catchSdlc(() => runSdlc(['emit', '609', 'run-a', 'ADVANCE', '--to', 'verify'], { gh, log: () => {} }));
      const lines = formatRefusal(err);
      assert.ok(lines[0].startsWith(`${TAG}emit refused`));
      assert.ok(lines.at(-1).startsWith(NEXT));
      assert.match(lines.at(-1), /do not emit/i);
    });

    it('(c) emit with no live claim: tagged, next says not to emit', () => {
      const gh = fakeExec({
        [COMMENTS_KEY]: JSON.stringify(trusted([
          { body: 'sdlc:claim run-a build', createdAt: '2026-07-09T12:00:00Z' },
          { body: 'sdlc:emit run-a ADVANCE → stage:verify', createdAt: '2026-07-09T12:30:00Z' },
        ])),
      });
      const err = catchSdlc(() => runSdlc(['emit', '609', 'run-a', 'ADVANCE', '--to', 'verify'], { gh, log: () => {} }));
      const lines = formatRefusal(err);
      assert.ok(lines[0].startsWith(`${TAG}emit refused: no live sdlc:claim`));
      assert.ok(lines.at(-1).startsWith(NEXT));
      assert.match(lines.at(-1), /do not emit/i);
    });

    it('(d) missing argument: tagged, next is DEFAULT_NEXT', () => {
      const gh = fakeExec({});
      const err = catchSdlc(() => runSdlc(['emit', '609', 'run-a'], { gh, log: () => {} }));
      const lines = formatRefusal(err);
      assert.ok(lines[0].startsWith(`${TAG}emit requires a run-id and outcome`));
      assert.equal(lines.at(-1), `${NEXT}${DEFAULT_NEXT}`);
      assert.equal(gh.calls.length, 0);
    });

    it('(e) unknown command: tag on first and last lines only, USAGE intact', () => {
      const err = catchSdlc(() => runSdlc(['bogus'], { log: () => {} }));
      const lines = formatRefusal(err);
      assert.equal(lines[0], `${TAG}unknown command "bogus"`);
      assert.ok(lines.at(-1).startsWith(NEXT));
      const middle = lines.slice(1, -1);
      assert.ok(middle.length > 1);
      assert.ok(middle.every((l) => !l.includes(REFUSAL_TAG)));
      assert.equal(middle.join('\n'), err.message.split('\n').slice(1).join('\n'));
    });

    it('(f) a bare SdlcError has next === null and formats with DEFAULT_NEXT', () => {
      const err = new SdlcError('x');
      assert.equal(err.next, null);
      assert.equal(err.message, 'x');
      assert.deepEqual(formatRefusal(err), [`${TAG}x`, `${NEXT}${DEFAULT_NEXT}`]);
    });

    it('(g) err.message is unchanged (report contracts embed it)', () => {
      const err = catchSdlc(() => planAdvance(['stage:build'], 'ship'));
      assert.equal(
        err.message,
        'illegal transition stage:build → stage:ship (legal from build: stage:verify, stage:queued, stage:design, stage:intake)',
      );
      assert.ok(!err.message.includes('next:'));
    });

    it('specific next lines for unknown stage/outcome, already-at, missing --to, corrupt stage', () => {
      const cases = [
        [() => planAdvance(['stage:build'], 'nope'), /listed/],
        [() => planEmit(['stage:build'], 'NOPE'), /listed/],
        [() => planAdvance(['stage:build'], 'build'), /sdlc context/],
        [() => planEmit(['stage:build'], 'BOUNCE'), /--to <stage>/],
        [() => currentStage([]), /stage repair/],
        [() => currentStage(['stage:a', 'stage:b']), /stage repair/],
      ];
      for (const [fn, re] of cases) {
        const err = catchSdlc(fn);
        assert.equal(typeof err.next, 'string');
        assert.match(formatRefusal(err).at(-1), re);
      }
    });

    it('(h) #43: caller-supplied newlines are tagged on every line; err.message unchanged', () => {
      for (const [fn, raw] of [
        [() => planEmit(['stage:build'], 'NO\nPE'), 'NO\nPE'],
        [() => planAdvance(['stage:build'], 'a\r\nb\rc'), 'a\r\nb\rc'],
      ]) {
        const err = catchSdlc(fn);
        assert.ok(err.message.includes(raw));
        const lines = formatRefusal(err);
        assert.ok(lines.length >= 3);
        assert.ok(lines.every((l) => l.startsWith(TAG)), JSON.stringify(lines));
        assert.ok(lines.every((l) => !/[\r\n]/.test(l)));
        assert.ok(lines.at(-1).startsWith(NEXT));
      }
    });

    it('(i) #43: verbatimTail is appended to the message and emitted untagged', () => {
      const err = new SdlcError('x', { verbatimTail: 'A\nB' });
      assert.equal(err.message, 'x\nA\nB');
      assert.equal(err.verbatimTail, 'A\nB');
      assert.deepEqual(formatRefusal(err), [`${TAG}x`, 'A', 'B', `${NEXT}${DEFAULT_NEXT}`]);
      assert.equal(new SdlcError('y').verbatimTail, null);
    });

    it('(j) #43: a next with embedded newlines stays exactly one trailing line', () => {
      const lines = formatRefusal(new SdlcError('x', { next: 'do\nthis\r\nnow' }));
      assert.deepEqual(lines, [`${TAG}x`, `${NEXT}do this now`]);
    });

    it('(k) #43: unknown command with a newline: head tagged, USAGE verbatim, message unchanged', () => {
      const err = catchSdlc(() => runSdlc(['bo\ngus'], { log: () => {} }));
      assert.ok(err.message.startsWith('unknown command "bo\ngus"\n\n'));
      const usage = err.message.slice('unknown command "bo\ngus"\n\n'.length);
      const lines = formatRefusal(err);
      assert.deepEqual(lines.slice(0, 2), [`${TAG}unknown command "bo`, `${TAG}gus"`]);
      assert.ok(lines.at(-1).startsWith(NEXT));
      const middle = lines.slice(2, -1);
      assert.equal(middle.join('\n'), `\n${usage}`);
      assert.ok(middle.every((l) => !l.includes(REFUSAL_TAG)));
    });
  });

  describe('formatFailure (#52)', () => {
    const TAG = `sdlc: ${ERROR_TAG} `;
    const NEXT = `${TAG}next: `;
    const allTagged = (lines) => lines.every((l) => l.startsWith(TAG));

    it('(a) constants: tag, exit code 70, one-line next', () => {
      assert.equal(ERROR_TAG, 'SDLC-ERROR');
      assert.equal(ERROR_EXIT_CODE, 70);
      assert.ok(DEFAULT_ERROR_NEXT.length > 0);
      assert.ok(!/[\r\n]/.test(DEFAULT_ERROR_NEXT));
    });

    it('(b) a plain Error gives one tagged line then the next line', () => {
      assert.deepEqual(formatFailure(new Error('boom')), [
        `${TAG}boom`,
        `${NEXT}${DEFAULT_ERROR_NEXT}`,
      ]);
    });

    it('(c) a multi-line message tags every line, no untagged line', () => {
      const lines = formatFailure(new Error('a\nb\r\nc'));
      assert.deepEqual(lines, [`${TAG}a`, `${TAG}b`, `${TAG}c`, `${NEXT}${DEFAULT_ERROR_NEXT}`]);
    });

    it('(d) non-Error throws are tagged and never throw', () => {
      const nullProto = Object.create(null);
      const cases = [
        ['a string', 'a string'],
        [{ toString: () => 'obj' }, 'obj'],
        [nullProto, 'non-Error value thrown'],
        [undefined, 'unknown error'],
        [null, 'unknown error'],
        ['', 'unknown error'],
        [42, '42'],
      ];
      for (const [value, text] of cases) {
        const lines = formatFailure(value);
        assert.deepEqual(lines, [`${TAG}${text}`, `${NEXT}${DEFAULT_ERROR_NEXT}`]);
      }
      const multi = formatFailure('x\ny');
      assert.deepEqual(multi, [`${TAG}x`, `${TAG}y`, `${NEXT}${DEFAULT_ERROR_NEXT}`]);
    });

    it('(e) an Error with an empty message falls back to its name', () => {
      assert.deepEqual(formatFailure(new TypeError('')), [
        `${TAG}TypeError`,
        `${NEXT}${DEFAULT_ERROR_NEXT}`,
      ]);
    });

    it('(f) no stack by default; debug appends the stack after next', () => {
      const err = new Error('boom');
      err.stack = 'Error: boom\n    at frame (file.mjs:1:1)';
      const plain = formatFailure(err);
      assert.ok(allTagged(plain));
      assert.ok(!plain.join('\n').includes('    at '));
      const debug = formatFailure(err, { debug: true });
      assert.deepEqual(debug.slice(0, 2), plain);
      assert.deepEqual(debug.slice(2), ['Error: boom', '    at frame (file.mjs:1:1)']);
      assert.deepEqual(formatFailure('str', { debug: true }), formatFailure('str'));
    });

    it('(g) isDebugEnabled: non-empty and not 0', () => {
      assert.equal(isDebugEnabled({ SDLC_DEBUG: '1' }), true);
      assert.equal(isDebugEnabled({ SDLC_DEBUG: 'true' }), true);
      assert.equal(isDebugEnabled({}), false);
      assert.equal(isDebugEnabled({ SDLC_DEBUG: '' }), false);
      assert.equal(isDebugEnabled({ SDLC_DEBUG: '0' }), false);
      assert.equal(isDebugEnabled(undefined), false);
    });

    describe('entry point (child process)', () => {
      const cli = fileURLToPath(new URL('../sdlc/bindings/gh-issue/sdlc.mjs', import.meta.url));
      // An empty PATH makes the first `git` call fail with a raw ENOENT — offline, deterministic.
      const run = (extra = {}) =>
        spawnSync(process.execPath, [cli, 'context', '1'], {
          cwd: os.tmpdir(),
          env: { SystemRoot: process.env.SystemRoot ?? '', PATH: '', ...extra },
          encoding: 'utf8',
        });

      it('(h) a non-SdlcError exits 70 with tagged lines and no stack', () => {
        const res = run();
        assert.equal(res.status, ERROR_EXIT_CODE, res.stderr);
        const lines = res.stderr.split(/\r?\n/).filter((l) => l !== '');
        assert.ok(lines.length >= 2, res.stderr);
        assert.ok(allTagged(lines), res.stderr);
        assert.equal(lines.at(-1), `${NEXT}${DEFAULT_ERROR_NEXT}`);
        assert.ok(!/^\s+at /m.test(res.stderr), res.stderr);
      });

      it('(i) SDLC_DEBUG=1 also prints the stack; 0 does not', () => {
        const res = run({ SDLC_DEBUG: '1' });
        assert.equal(res.status, ERROR_EXIT_CODE, res.stderr);
        assert.ok(/^\s+at /m.test(res.stderr), res.stderr);
        const off = run({ SDLC_DEBUG: '0' });
        assert.equal(off.status, ERROR_EXIT_CODE, off.stderr);
        assert.ok(!/^\s+at /m.test(off.stderr), off.stderr);
      });

      it('(j) an SdlcError still exits 1 with the refusal tag', () => {
        const res = spawnSync(process.execPath, [cli, 'nosuchcommand'], {
          cwd: os.tmpdir(),
          encoding: 'utf8',
        });
        assert.equal(res.status, 1);
        assert.ok(res.stderr.startsWith(`sdlc: ${REFUSAL_TAG} unknown command "nosuchcommand"`));
        assert.ok(!res.stderr.includes(ERROR_TAG));
      });
    });
  });

  it('CLOSE comments, drops wip, and closes the issue', () => {
    const gh = fakeExec({
      [COMMENTS_KEY]: JSON.stringify(trusted([
        { body: 'sdlc:claim run-a intake', createdAt: '2026-07-09T12:00:00Z' },
      ])),
      [LABELS_KEY]: 'stage:intake\nsdlc:wip\n',
    });
    runSdlc(['emit', '609', 'run-a', 'CLOSE', '--body', 'duplicate of #123'], { gh, log: () => {} });
    assert.equal(gh.calls.some((c) => c[1] === 'close'), true);
    const edit = gh.calls.find((c) => c[1] === 'edit');
    assert.deepEqual(edit, ['issue', 'edit', '609', '--remove-label', WIP_LABEL]);
  });

  it('requires run-id and outcome', () => {
    throwsSdlc(() => runSdlc(['emit', '609', 'run-a'], { gh: fakeExec(), log: () => {} }), /requires a run-id and outcome/);
  });
});

describe('runSdlc advance', () => {
  it('drops a leftover sdlc:shipped in the stage swap (#61)', () => {
    const gh = fakeExec({
      'issue view 61 --json labels --jq .labels[].name': `stage:build\n${SHIPPED_LABEL}\n`,
    });
    runSdlc(['advance', '61', 'verify'], { gh, log: () => {} });
    assert.deepEqual(gh.calls.filter((c) => c[1] === 'edit'), [[
      'issue', 'edit', '61',
      '--remove-label', 'stage:build', '--remove-label', SHIPPED_LABEL,
      '--add-label', 'stage:verify',
    ]]);
  });
});
