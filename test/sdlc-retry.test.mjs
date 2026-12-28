import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import fs from 'fs';

import {
  DEFAULT_BRANCH,
  WIP_LABEL,
  runSdlc,
  planGate,
  planClaimVerify,
  liveClaimOwner,
  computeLanes,
  focusLanes,
  formatFocusLine,
  laneIneligibilityBreakdown,
  RETRY_BASE_MS,
  RETRY_CAP_MS,
  RETRY_MAX_ATTEMPTS,
  RETRY_SKEW_MS,
  TRANSIENT_CLASSES,
  isTransientClass,
  retryDelayMs,
  parseRetryRecords,
  planRetry,
  retryHold,
  retryScheduleComment,
  retryDueComment,
  retryParkComment,
} from '../sdlc/bindings/gh-issue/sdlc.mjs';
import {
  fakeExec,
  graphqlKey,
  graphqlPage,
  throwsSdlc,
  commentsKey,
  issueTrustKey,
  issueTrust,
  conflictListKey,
  MAIN_PROBE,
  timelineKey,
  writesOf62,
  failingOn,
} from './sdlc-helpers.mjs';

describe('transient-failure retry backoff (#30)', () => {
  const RUN = 'dispatch-20261207-0100-ab12-build';
  const T0 = Date.parse('2026-12-07T01:00:00.000Z');
  const iso = (ms) => new Date(ms).toISOString();
  const at = (body, createdAt, extra = {}) => ({
    body, createdAt, authorAssociation: 'OWNER', ...extra,
  });
  const sched = (k, createdMs, { run = RUN, cls = 'network', retryAtMs } = {}) => at(
    retryScheduleComment({
      runId: run, cls, attempt: k, max: RETRY_MAX_ATTEMPTS,
      retryAt: iso(retryAtMs ?? createdMs + retryDelayMs(k)),
    }),
    iso(createdMs),
  );

  describe('constants and pure math', () => {
    it('names and exports the defaults', () => {
      assert.equal(RETRY_BASE_MS, 30 * 60000);
      assert.equal(RETRY_CAP_MS, 4 * 3600000);
      assert.equal(RETRY_MAX_ATTEMPTS, 4);
      assert.equal(RETRY_SKEW_MS, 5 * 60000);
      assert.deepEqual([...TRANSIENT_CLASSES], ['rate-limit', 'host-outage', 'network']);
      assert.ok(Object.isFrozen(TRANSIENT_CLASSES));
    });

    it('retryDelayMs doubles from the base and clamps at the cap', () => {
      assert.deepEqual([1, 2, 3, 4].map((k) => retryDelayMs(k)),
        [30 * 60000, 60 * 60000, 120 * 60000, 240 * 60000]);
      assert.equal(retryDelayMs(5), RETRY_CAP_MS);
      assert.equal(retryDelayMs(40), RETRY_CAP_MS);
      for (const bad of [0, -1, 1.5, '2', null, undefined, NaN, Infinity]) {
        assert.equal(retryDelayMs(bad), null, String(bad));
      }
      assert.equal(retryDelayMs(3, { base: 1000, cap: 3000 }), 3000);
      assert.equal(retryDelayMs(2, { base: 1000, cap: 3000 }), 2000);
    });

    it('isTransientClass accepts exactly the closed list', () => {
      for (const c of TRANSIENT_CLASSES) assert.equal(isTransientClass(c), true);
      for (const c of ['red-tests', '', 'RATE-LIMIT', 'network ', null, undefined, 5]) {
        assert.equal(isTransientClass(c), false, String(c));
      }
    });
  });

  describe('comments round-trip', () => {
    it('schedule comment: fixed first line, attribute block, blank line, sentence', () => {
      const body = retryScheduleComment({
        runId: RUN, cls: 'rate-limit', attempt: 2, max: 4, retryAt: '2026-12-07T02:00:00.000Z',
      });
      const lines = body.split('\n');
      assert.equal(lines[0], `sdlc-dispatch: retry scheduled — claim by ${RUN} settled; sdlc:wip `
        + 'kept as a retry hold (transient failure rate-limit, attempt 2 of 4, not before '
        + '2026-12-07T02:00:00.000Z).');
      assert.deepEqual(lines.slice(1, 5), [
        'sdlc:retry-attempt 2', 'sdlc:retry-at 2026-12-07T02:00:00.000Z', 'sdlc:class rate-limit', '',
      ]);
      assert.match(lines[5], /removing sdlc:wip/);
      assert.equal(lines.length, 6);
    });

    it('due and limit-park comments are one line; the park is a review boundary', () => {
      assert.equal(retryDueComment({ attempt: 2, max: 4, cls: 'network' }),
        'sdlc-dispatch: retry due — released the sdlc:wip retry hold (attempt 2 of 4, network). '
        + 'Item re-enters its lane. Its worktree is left in place for reuse.');
      const park = retryParkComment({ runId: RUN, cls: 'network', max: 4, runIds: ['a', 'b'] });
      assert.equal(park, 'sdlc-dispatch: retry limit reached — transient failure network after 4 '
        + `attempts (a, b); claim by ${RUN} settled; parked for human review.`);
      assert.equal(park.includes('\n'), false);
    });

    it('every retry comment settles an earlier claim', () => {
      const claim = at(`sdlc:claim ${RUN} build`, iso(T0));
      for (const body of [
        retryScheduleComment({ runId: RUN, cls: 'network', attempt: 1, max: 4, retryAt: iso(T0 + 1) }),
        retryDueComment({ attempt: 1, max: 4, cls: 'network' }),
        retryParkComment({ runId: RUN, cls: 'network', max: 4, runIds: [RUN] }),
      ]) {
        const comments = [claim, at(body, iso(T0 + 1000))];
        assert.equal(liveClaimOwner(comments), null, body);
        assert.equal(planClaimVerify(comments, RUN).won, false);
      }
    });
  });

  describe('parseRetryRecords / planRetry', () => {
    it('parses a trusted schedule record; null for a non-array', () => {
      const recs = parseRetryRecords([sched(1, T0)]);
      assert.deepEqual(recs, [{
        runId: RUN, attempt: 1, retryAt: iso(T0 + RETRY_BASE_MS), cls: 'network', createdAt: iso(T0),
      }]);
      assert.equal(parseRetryRecords(null), null);
      assert.equal(parseRetryRecords({}), null);
    });

    it('ignores untrusted records, quoted copies and stray attribute lines', () => {
      const real = sched(1, T0);
      const forged = { ...sched(1, T0 + 1), authorAssociation: 'NONE' };
      const quoted = at(`sdlc:emit ${RUN} CONTINUE\n\n> ${real.body}`, iso(T0 + 2));
      assert.deepEqual(parseRetryRecords([forged]), []);
      // The emit is a reset point, and the quoted copy never parses as a record.
      assert.deepEqual(parseRetryRecords([real, quoted]), []);
      const stray = at(`sdlc-dispatch: retry scheduled — claim by ${RUN} settled; x\n\n`
        + 'sdlc:retry-attempt 1\nsdlc:retry-at 2026-12-07T02:00:00.000Z', iso(T0));
      const [r] = parseRetryRecords([stray]);
      assert.equal(r.attempt, null);
      assert.equal(r.retryAt, null);
    });

    it('a malformed record still counts toward the limit', () => {
      const bad = at(`sdlc-dispatch: retry scheduled — claim by ${RUN} settled; x\n`
        + 'sdlc:retry-attempt zero\nsdlc:retry-at tomorrow\nsdlc:class weird', iso(T0));
      const [r] = parseRetryRecords([bad]);
      assert.deepEqual(r, { runId: RUN, attempt: null, retryAt: null, cls: null, createdAt: iso(T0) });
      const four = [bad, bad, bad, bad];
      assert.equal(planRetry(four, T0).action, 'park');
    });

    it('resets after a trusted emit or a dispatcher park comment, including the limit park', () => {
      const emit = at(`sdlc:emit ${RUN} CONTINUE`, iso(T0 + 10));
      const park = at('sdlc-dispatch: post-pass check failed — x (worker y); parked for human review.', iso(T0 + 10));
      const limit = at(retryParkComment({ runId: RUN, cls: 'network', max: 4, runIds: [RUN] }), iso(T0 + 10));
      for (const reset of [emit, park, limit]) {
        assert.deepEqual(parseRetryRecords([sched(1, T0), sched(2, T0 + 5), reset]), []);
        assert.equal(parseRetryRecords([sched(1, T0), reset, sched(1, T0 + 20)]).length, 1);
      }
      // An untrusted reset resets nothing.
      const fake = { ...emit, authorAssociation: 'NONE' };
      assert.equal(parseRetryRecords([sched(1, T0), fake]).length, 1);
    });

    it('schedules attempts 1 to 4 with the doubled delay, then parks listing run-ids', () => {
      const comments = [];
      for (let k = 1; k <= RETRY_MAX_ATTEMPTS; k += 1) {
        const plan = planRetry(comments, T0);
        assert.deepEqual(plan, {
          action: 'schedule', attempt: k, delayMs: retryDelayMs(k), retryAt: iso(T0 + retryDelayMs(k)),
        });
        comments.push(sched(k, T0 + k, { run: `run-${k}` }));
      }
      assert.deepEqual(planRetry(comments, T0),
        { action: 'park', attempts: 4, runIds: ['run-1', 'run-2', 'run-3', 'run-4'] });
      assert.equal(planRetry(comments.slice(0, 1), T0, { max: 1 }).action, 'park');
    });

    it('throws on unreadable input', () => {
      throwsSdlc(() => planRetry(null, T0));
      throwsSdlc(() => planRetry('x', T0));
    });
  });

  describe('retryHold', () => {
    it('pending before retry-at, due at or after it', () => {
      const comments = [at(`sdlc:claim ${RUN} build`, iso(T0 - 1000)), sched(1, T0)];
      const pending = retryHold(comments, { nowMs: T0 + 60000 });
      assert.deepEqual(pending, {
        runId: RUN, attempt: 1, retryAt: iso(T0 + RETRY_BASE_MS), cls: 'network',
        createdAt: iso(T0), due: false,
      });
      assert.equal(retryHold(comments, { nowMs: T0 + RETRY_BASE_MS }).due, true);
    });

    it('is cleared by any later trusted claim, emit, release, reap or due comment', () => {
      const later = [
        `sdlc:claim run-next build`,
        `sdlc:emit ${RUN} CONTINUE`,
        'sdlc-dispatch: released sdlc:wip lock owned by x (owner-scoped release; that claim is settled).',
        'sdlc-dispatch: reaped stale sdlc:wip lock owned by x',
        retryDueComment({ attempt: 1, max: 4, cls: 'network' }),
      ];
      for (const body of later) {
        assert.equal(retryHold([sched(1, T0), at(body, iso(T0 + 1000))], { nowMs: T0 + 1 }), null, body);
        const untrusted = at(body, iso(T0 + 1000), { authorAssociation: 'NONE' });
        assert.notEqual(retryHold([sched(1, T0), untrusted], { nowMs: T0 + 1 }), null, body);
      }
      // A superseded claim clears nothing.
      const sup = at('sdlc:claim run-next build (superseded)', iso(T0 + 1000));
      assert.notEqual(retryHold([sched(1, T0), sup], { nowMs: T0 + 1 }), null);
      // A newer schedule record replaces the older one.
      const two = retryHold([sched(1, T0), sched(2, T0 + 1000)], { nowMs: T0 + 2000 });
      assert.equal(two.attempt, 2);
    });

    it('an untrusted record, a record at or before the boundary, or a bad retry-at is no hold', () => {
      const forged = { ...sched(1, T0), authorAssociation: 'NONE' };
      assert.equal(retryHold([forged], { nowMs: T0 + 1 }), null);
      assert.equal(retryHold([sched(1, T0)], { nowMs: T0 + 1, boundaryIso: iso(T0) }), null);
      assert.notEqual(retryHold([sched(1, T0)], { nowMs: T0 + 1, boundaryIso: iso(T0 - 1) }), null);
      const cap = RETRY_CAP_MS + RETRY_SKEW_MS;
      for (const retryAtMs of [T0, T0 - 5000, T0 + cap + 1]) {
        assert.equal(retryHold([sched(1, T0, { retryAtMs })], { nowMs: T0 + 1 }), null, iso(retryAtMs));
      }
      assert.notEqual(retryHold([sched(1, T0, { retryAtMs: T0 + cap })], { nowMs: T0 + 1 }), null);
      const garbled = at(`sdlc-dispatch: retry scheduled — claim by ${RUN} settled; x\n`
        + 'sdlc:retry-attempt 1\nsdlc:retry-at soon', iso(T0));
      assert.equal(retryHold([garbled], { nowMs: T0 + 1 }), null);
      for (const bad of [null, undefined, {}, 'x']) assert.equal(retryHold(bad, { nowMs: T0 }), null);
    });
  });

  describe('planGate / computeLanes / focusLanes with holds', () => {
    const pending = { attempt: 1, retryAt: iso(T0 + 1), cls: 'network', due: false };
    const dueHold = { ...pending, due: true };

    it('planGate never reaps a pending hold, sends a due one to due, leaves the rest by age', () => {
      const plan = planGate([
        { number: 1, ageMs: 5 * 3600000, hold: pending },
        { number: 2, ageMs: 60000, hold: dueHold },
        { number: 3, ageMs: 60000 },
        { number: 4, ageMs: 3 * 3600000, hold: null },
      ]);
      assert.deepEqual(plan.retry.map((i) => i.number), [1]);
      assert.deepEqual(plan.due.map((i) => i.number), [2]);
      assert.deepEqual(plan.live.map((i) => i.number), [3]);
      assert.deepEqual(plan.reap.map((i) => i.number), [4]);
      assert.equal(plan.decision, 'reap');
      assert.equal(planGate([{ number: 1, ageMs: 9e9, hold: pending }]).decision, 'live');
      assert.equal(planGate([{ number: 2, ageMs: 1, hold: dueHold }]).decision, 'reap');
      assert.deepEqual(planGate([]), { decision: 'clear', live: [], reap: [], retry: [], due: [] });
    });

    const snap = [
      { number: 30, createdAt: 'a', labels: ['stage:build', WIP_LABEL], retryHold: pending },
      { number: 31, createdAt: 'b', labels: ['stage:build', WIP_LABEL], retryHold: dueHold },
      { number: 32, createdAt: 'c', labels: ['stage:build', WIP_LABEL] },
      { number: 33, createdAt: 'd', labels: ['stage:build', WIP_LABEL, 'sdlc:hold'], retryHold: pending },
      { number: 34, createdAt: 'e', labels: ['stage:build'] },
    ].map((i) => ({ ...i, authorAssociation: 'OWNER' }));

    it('computeLanes counts a held lock under retry, not wip, and lists it', () => {
      const { lanes } = computeLanes(snap);
      assert.deepEqual(lanes.build.ineligible,
        { hold: 1, 'needs-human': 0, retry: 2, wip: 1, untrusted: 0, blocked: 0 });
      assert.deepEqual(lanes.build.retry, [
        { number: 30, retryAt: pending.retryAt, due: false },
        { number: 31, retryAt: dueHold.retryAt, due: true },
      ]);
      assert.deepEqual(lanes.build.eligible, [34]);
      assert.equal(laneIneligibilityBreakdown(lanes.build), '(hold 1, retry 2, wip 1)');
      // A hold on an unlocked issue means nothing.
      const stray = computeLanes([{ ...snap[4], retryHold: pending }]);
      assert.deepEqual(stray.lanes.build.eligible, [34]);
      assert.deepEqual(stray.lanes.build.retry, []);
    });

    it('focusLanes reports retry instead of wip, with the time', () => {
      let { focus } = focusLanes(snap, 30);
      assert.deepEqual(focus, {
        number: 30, verdict: 'ineligible', lane: 'build', reasons: ['retry'], blockers: [],
        retryAt: pending.retryAt, due: false,
      });
      assert.equal(formatFocusLine(focus), `focus #30: ineligible in build (retry until ${pending.retryAt})`);
      ({ focus } = focusLanes(snap, 31));
      assert.equal(formatFocusLine(focus), 'focus #31: ineligible in build (retry due)');
      ({ focus } = focusLanes(snap, 32));
      assert.deepEqual(focus.reasons, ['wip']);
      assert.equal('retryAt' in focus, false);
    });
  });

  describe('commands', () => {
    const N = '70';
    const ago = (ms) => iso(Date.now() - ms);
    const claimC = (run, createdAt) => at(`sdlc:claim ${run} build`, createdAt);
    const schedC = (k, createdAt, retryAtIso, { run = RUN, cls = 'network' } = {}) => at(
      retryScheduleComment({ runId: run, cls, attempt: k, max: RETRY_MAX_ATTEMPTS, retryAt: retryAtIso }),
      createdAt,
    );
    const labelsKey = (n) => `issue view ${n} --json labels --jq .labels[].name`;
    /** fakeExec whose `key` answers `answers[i]` on its i-th call (last one repeats). */
    const seqExec = (responses, key, answers) => {
      let i = 0;
      const inner = fakeExec(responses);
      const fn = (args) => {
        if (args.join(' ') === key) {
          inner.calls.push(args);
          const a = answers[Math.min(i, answers.length - 1)];
          i += 1;
          return a;
        }
        return inner(args);
      };
      fn.calls = inner.calls;
      return fn;
    };

    describe('sdlc retry', () => {
      const fixture = (comments, over = {}) => ({
        [issueTrustKey(N)]: issueTrust(70, { labels: ['stage:build', WIP_LABEL] }),
        [timelineKey(N)]: JSON.stringify([
          { event: 'labeled', label: { name: WIP_LABEL }, created_at: ago(3600000) },
        ]),
        [commentsKey(N)]: JSON.stringify(comments),
        ...over,
      });
      const owned = [claimC(RUN, ago(3500000))];

      it('schedules attempt 1: one comment, sdlc:wip untouched', () => {
        const gh = fakeExec(fixture(owned));
        const logs = [];
        const before = Date.now();
        runSdlc(['retry', N, RUN, 'network'], { gh, log: (m) => logs.push(m) });
        const writes = writesOf62(gh.calls);
        assert.equal(writes.length, 1);
        assert.deepEqual(writes[0].slice(0, 4), ['issue', 'comment', N, '--body']);
        const [rec] = parseRetryRecords([at(writes[0][4], iso(before))]);
        assert.equal(rec.runId, RUN);
        assert.equal(rec.attempt, 1);
        assert.equal(rec.cls, 'network');
        const delay = Date.parse(rec.retryAt) - before;
        assert.ok(delay >= RETRY_BASE_MS && delay < RETRY_BASE_MS + 60000, String(delay));
        assert.deepEqual(gh.calls.slice(0, 3).map((c) => c.join(' ')),
          [issueTrustKey(N), timelineKey(N), commentsKey(N)]);
        assert.match(logs[0], new RegExp(`^retry: #70 attempt 1 of 4 scheduled — not before \\S+Z `
          + `\\(network\\); claim by ${RUN} settled; sdlc:wip kept as the hold$`));
        // The posted record settles the claim and forms a pending hold.
        const after = [...owned, at(writes[0][4], iso(Date.now()))];
        assert.equal(liveClaimOwner(after), null);
        assert.equal(retryHold(after).due, false);
      });

      it('parks at the attempt limit: add needs-human, comment, remove wip', () => {
        const prior = [1, 2, 3, 4].map((k) => schedC(k, ago(9e6 - k), ago(8e6), { run: `run-${k}` }));
        const gh = fakeExec(fixture([...prior, claimC(RUN, ago(60000))]));
        const logs = [];
        runSdlc(['retry', N, RUN, 'host-outage'], { gh, log: (m) => logs.push(m) });
        assert.deepEqual(writesOf62(gh.calls), [
          ['issue', 'edit', N, '--add-label', 'sdlc:needs-human'],
          ['issue', 'comment', N, '--body', retryParkComment({
            runId: RUN, cls: 'host-outage', max: 4, runIds: ['run-1', 'run-2', 'run-3', 'run-4'],
          })],
          ['issue', 'edit', N, '--remove-label', WIP_LABEL],
        ]);
        assert.deepEqual(logs, [
          `retry: #70 attempt limit 4 reached — parked; released sdlc:wip (owner ${RUN})`,
        ]);
      });

      it('refuses bad arguments before any gh call', () => {
        for (const args of [
          [], [N, RUN], [N, RUN, 'network', 'x'], [N, RUN, 'red-tests'], [N, RUN, 'RATE-LIMIT'],
          [N, RUN, ''], ['07', RUN, 'network'], ['abc', RUN, 'network'], [N, 'unknown', 'network'],
          [N, '@x', 'network'],
        ]) {
          const gh = fakeExec(fixture(owned));
          throwsSdlc(() => runSdlc(['retry', ...args], { gh, log: () => {} }));
          assert.equal(gh.calls.length, 0, JSON.stringify(args));
        }
      });

      it('refuses with nothing written: another owner, no sdlc:wip, unreadable comments', () => {
        const cases = [
          [fakeExec(fixture([claimC('run-other', ago(60000))])), /^retry refused: #70 is owned by run-other/],
          [fakeExec(fixture(owned, { [issueTrustKey(N)]: issueTrust(70, { labels: ['stage:build'] }) })),
            /^retry refused: #70 does not carry sdlc:wip/],
          [failingOn(fixture(owned), commentsKey(N)), /^retry refused: could not read #70/],
          [fakeExec(fixture(owned, { [commentsKey(N)]: '{}' })), /^retry refused: could not read #70/],
        ];
        for (const [gh, re] of cases) {
          throwsSdlc(() => runSdlc(['retry', N, RUN, 'network'], { gh, log: () => {} }), re);
          assert.deepEqual(writesOf62(gh.calls), []);
        }
      });

      it('a failed needs-human add writes nothing else', () => {
        const prior = [1, 2, 3, 4].map((k) => schedC(k, ago(9e6 - k), ago(8e6)));
        const gh = failingOn(fixture([...prior, claimC(RUN, ago(60000))]),
          `issue edit ${N} --add-label sdlc:needs-human`);
        throwsSdlc(() => runSdlc(['retry', N, RUN, 'network'], { gh, log: () => {} }));
        assert.equal(gh.calls.some((c) => c[1] === 'comment'), false);
      });
    });

    describe('gate / heal / lanes / claim / cycle-prep', () => {
      const SNAP_KEY = 'issue list --state open --json number,labels,updatedAt --limit 200';
      const gateFixture = (lockAgeMs, comments, extra = {}) => ({
        [SNAP_KEY]: JSON.stringify([
          { number: 7, labels: [{ name: 'stage:build' }, { name: WIP_LABEL }], updatedAt: ago(lockAgeMs) },
        ]),
        [timelineKey(7)]: JSON.stringify([
          { event: 'labeled', label: { name: WIP_LABEL }, created_at: ago(lockAgeMs) },
        ]),
        [commentsKey(7)]: JSON.stringify(comments),
        [labelsKey(7)]: `stage:build\n${WIP_LABEL}\n`,
        ...extra,
      });
      const retryAtPending = () => iso(Date.now() + 20 * 60000);
      const heldPending = () => [claimC(RUN, ago(5 * 3600000)), schedC(1, ago(10 * 60000), retryAtPending())];
      const heldDue = () => [claimC(RUN, ago(3600000)), schedC(1, ago(40 * 60000), ago(10 * 60000))];

      it('gate: a pending hold prints RETRY and is never reaped, at any lock age', () => {
        const comments = heldPending();
        const gh = fakeExec(gateFixture(5 * 3600000, comments));
        const logs = [];
        runSdlc(['gate', '--reap'], { gh, log: (m) => logs.push(m) });
        const until = parseRetryRecords(comments)[0].retryAt;
        assert.deepEqual(logs, [
          `gate: RETRY #7 (lock 5h0m) — transient-failure retry hold, attempt 1 of 4 (network), `
            + `until ${until}; ineligible this cycle. owner unknown`,
        ]);
        assert.deepEqual(writesOf62(gh.calls), []);
      });

      it('gate --reap: a due hold is released, comment first, after a fresh re-read', () => {
        const gh = fakeExec(gateFixture(3600000, heldDue()));
        const logs = [];
        runSdlc(['gate', '--reap'], { gh, log: (m) => logs.push(m) });
        assert.deepEqual(writesOf62(gh.calls), [
          ['issue', 'comment', '7', '--body', retryDueComment({ attempt: 1, max: 4, cls: 'network' })],
          ['issue', 'edit', '7', '--remove-label', WIP_LABEL],
        ]);
        assert.match(logs[0], /^gate: RETRY-DUE #7 — retry hold due since \S+Z \(attempt 1 of 4, network\)$/);
        assert.ok(logs.includes(`  retry released: removed ${WIP_LABEL} from #7 (attempt 1 of 4 due)`), logs.join('\n'));
        assert.equal(gh.calls.filter((c) => c.join(' ') === labelsKey(7)).length, 1);
        assert.equal(gh.calls.filter((c) => c.join(' ') === commentsKey(7)).length, 2);
        // Without --reap: reported, nothing written.
        const dry = fakeExec(gateFixture(3600000, heldDue()));
        runSdlc(['gate'], { gh: dry, log: () => {} });
        assert.deepEqual(writesOf62(dry.calls), []);
      });

      it('gate --reap: a due release is skipped when the fresh re-read shows a claim or no wip', () => {
        const due = heldDue();
        const claimed = [...due, claimC('run-next', ago(1000))];
        let gh = seqExec(gateFixture(3600000, due), commentsKey(7),
          [JSON.stringify(due), JSON.stringify(claimed)]);
        let logs = [];
        runSdlc(['gate', '--reap'], { gh, log: (m) => logs.push(m) });
        assert.deepEqual(writesOf62(gh.calls), []);
        assert.ok(logs.some((l) => /^ {2}retry release skipped — /.test(l)), logs.join('\n'));
        gh = fakeExec(gateFixture(3600000, due, { [labelsKey(7)]: 'stage:build\n' }));
        logs = [];
        runSdlc(['gate', '--reap'], { gh, log: (m) => logs.push(m) });
        assert.deepEqual(writesOf62(gh.calls), []);
        assert.ok(logs.some((l) => /^ {2}retry release skipped — /.test(l)), logs.join('\n'));
      });

      it('gate --reap: a stale lock whose fresh re-read shows a pending hold is not reaped', () => {
        const stale = [claimC(RUN, ago(3 * 3600000))];
        const held = [...stale, schedC(1, ago(1000), retryAtPending())];
        const gh = seqExec(gateFixture(3 * 3600000, stale), commentsKey(7),
          [JSON.stringify(stale), JSON.stringify(held)]);
        const logs = [];
        runSdlc(['gate', '--reap'], { gh, log: (m) => logs.push(m) });
        assert.deepEqual(writesOf62(gh.calls), []);
        assert.ok(logs.some((l) => /^ {2}reap skipped — retry hold until \S+Z$/.test(l)), logs.join('\n'));
      });

      it('gate: a lock without a hold reads its comments once, as before', () => {
        const gh = fakeExec(gateFixture(5 * 60000, [claimC(RUN, ago(5 * 60000))]));
        const logs = [];
        runSdlc(['gate'], { gh, log: (m) => logs.push(m) });
        assert.deepEqual(logs, [`gate: LIVE #7 (5m) — worker running; ineligible this cycle. owner ${RUN}`]);
        assert.equal(gh.calls.filter((c) => c.join(' ') === commentsKey(7)).length, 1);
      });

      it('heal: a hold is a RETRY HOLD line, not STALLED, with no extra read', () => {
        const LANE_KEY = 'issue list --state open --json number,labels --limit 200';
        for (const [comments, tail] of [
          [heldPending(), (r) => `not before ${r}; not a stalled worker. owner unknown`],
          [heldDue(), () => 'due; Step 0 releases it. owner unknown'],
        ]) {
          const gh = fakeExec({
            [LANE_KEY]: JSON.stringify([{ number: 7, labels: [{ name: 'stage:build' }, { name: WIP_LABEL }] }]),
            [timelineKey(7)]: '[]',
            [commentsKey(7)]: JSON.stringify(comments),
          });
          const logs = [];
          runSdlc(['heal', 'build'], { gh, log: (m) => logs.push(m) });
          const r = parseRetryRecords(comments)[0].retryAt;
          assert.deepEqual(logs, [
            `heal: #7 (build) RETRY HOLD — transient-failure retry 1 of 4 ${tail(r)}`,
          ]);
          assert.equal(gh.calls.filter((c) => c.join(' ') === commentsKey(7)).length, 1);
        }
      });

      const lanesGh = (comments, fail = false) => {
        const responses = {
          'issue list --state open --json number,labels,createdAt,title --limit 200': JSON.stringify([
            { number: 7, createdAt: '2026-07-01T00:00:00Z', labels: [{ name: 'stage:build' }, { name: WIP_LABEL }] },
          ]),
          [graphqlKey('OPEN')]: graphqlPage([{ number: 7 }]),
          [commentsKey(7)]: JSON.stringify(comments),
        };
        return fail ? failingOn(responses, commentsKey(7)) : fakeExec(responses);
      };

      it('lanes: a held lock is counted under retry and listed; a failed read counts wip', () => {
        const comments = heldPending();
        const r = parseRetryRecords(comments)[0].retryAt;
        let logs = [];
        runSdlc(['lanes'], { gh: lanesGh(comments), log: (m) => logs.push(m) });
        assert.ok(logs.includes('build: depth 1, eligible — (retry 1)'), logs.join('\n'));
        assert.ok(logs.includes(`retry hold (transient failure): #7 until ${r} (attempt 1 of 4)`), logs.join('\n'));
        logs = [];
        runSdlc(['lanes'], { gh: lanesGh(heldDue()), log: (m) => logs.push(m) });
        assert.ok(logs.includes('retry hold (transient failure): #7 due (attempt 1 of 4)'), logs.join('\n'));
        logs = [];
        runSdlc(['lanes'], { gh: lanesGh(comments, true), log: (m) => logs.push(m) });
        assert.ok(logs.includes('build: depth 1, eligible — (wip 1)'), logs.join('\n'));
        assert.equal(logs.some((l) => l.startsWith('retry hold')), false);
      });

      it('explicit claim: refused in a pending hold with no write; proceeds when due or unreadable', () => {
        const base = (comments) => ({
          [issueTrustKey(N)]: issueTrust(70, { labels: ['stage:build', WIP_LABEL] }),
          [timelineKey(N)]: '[]',
          [commentsKey(N)]: JSON.stringify(comments),
        });
        let gh = fakeExec(base(heldPending()));
        throwsSdlc(() => runSdlc(['claim', N, 'run-x', 'build'], { gh, git: fakeExec(), log: () => {} }),
          /^claim refused: #70 is in a transient-failure retry hold until \S+Z \(attempt 1 of 4, network\)$/);
        assert.deepEqual(writesOf62(gh.calls), []);
        for (gh of [fakeExec(base(heldDue())), failingOn(base(heldPending()), commentsKey(N))]) {
          runSdlc(['claim', N, 'run-x', 'build'], { gh, git: fakeExec(), log: () => {} });
          assert.equal(writesOf62(gh.calls).length, 2);
        }
      });

      it('cycle-prep: a locked issue\'s comments are read once across lanes and gate', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-retry-test-'));
        fs.mkdirSync(path.join(root, '.git'));
        try {
          const lockIso = ago(30 * 60000);
          const gh = fakeExec({
            'issue list --state open --json number,labels,createdAt,title --limit 200': JSON.stringify([
              { number: 7, createdAt: '2026-07-01T00:00:00Z', labels: [{ name: 'stage:build' }, { name: WIP_LABEL }] },
            ]),
            'issue list --state open --json number,labels,updatedAt --limit 200': JSON.stringify([
              { number: 7, labels: [{ name: 'stage:build' }, { name: WIP_LABEL }], updatedAt: lockIso },
            ]),
            [graphqlKey('OPEN')]: graphqlPage([{ number: 7 }]),
            [graphqlKey('CLOSED')]: graphqlPage([]),
            [timelineKey(7)]: JSON.stringify([{ event: 'labeled', label: { name: WIP_LABEL }, created_at: lockIso }]),
            [commentsKey(7)]: JSON.stringify(heldPending()),
            'pr list --state open --json number,title,headRefName,mergeable,reviewDecision,isDraft': '[]',
            [conflictListKey]: '[]',
          });
          const git = fakeExec({
            'rev-parse --path-format=absolute --git-common-dir': `${path.join(root, '.git')}\n`,
            [MAIN_PROBE]: `${path.join(root, '.git')}\n${root}\n`,
            'rev-parse --abbrev-ref HEAD': `${DEFAULT_BRANCH}\n`,
            'worktree list --porcelain': '',
          });
          const logs = [];
          runSdlc(['cycle-prep'], { gh, git, log: (m) => logs.push(m), root });
          assert.ok(logs.some((l) => l.startsWith('gate: RETRY #7')), logs.join('\n'));
          assert.ok(logs.includes('build: depth 1, eligible — (retry 1)'), logs.join('\n'));
          assert.equal(gh.calls.filter((c) => c.join(' ') === commentsKey(7)).length, 1);
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      });
    });
  });
});
