import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import fs from 'fs';

import {
  SdlcError,
  findOpenMarkers,
  runSdlc,
  planClaimVerify,
  computeLanes,
  laneIneligibilityBreakdown,
  parseProseDependencies,
  DISCOVERY_CAP,
  DISCOVERY_STAGES,
  HOLD_LABEL,
  DISCOVERY_HELD_NOTE,
  parseDiscoveries,
  discoveryKey,
  parseDiscoveryRecords,
  planDiscoveries,
  discoveryIssueBody,
  discoveryNoteBody,
  discoveryRecordBody,
} from '../sdlc/bindings/gh-issue/sdlc.mjs';
import {
  fakeExec,
  graphqlKey,
  graphqlPage,
  commentsKey,
} from './sdlc-helpers.mjs';

describe('discover (#19)', () => {
  const ORIGIN = 50;
  const RUN = 'run-d';
  const entry = (title, body = `evidence for ${title}`, extra = {}) => ({ title, body, ...extra });
  const json = (v) => JSON.stringify(v);
  const refuses = (fn, re) => assert.throws(fn, (e) => e instanceof SdlcError && re.test(e.message));
  const rec = (body, extra = {}) => ({
    body, createdAt: '2026-07-09T12:00:00Z', authorAssociation: 'OWNER', ...extra,
  });

  describe('parseDiscoveries', () => {
    it('parses a valid array, trimming title and body', () => {
      const out = parseDiscoveries(json([
        { title: '  Stale cache  ', body: ' seen at a.mjs:3 ' },
        { title: 'Dup thing', body: 'x', duplicate_of: 7 },
      ]));
      assert.deepEqual(out, [
        { title: 'Stale cache', body: 'seen at a.mjs:3', duplicateOf: null },
        { title: 'Dup thing', body: 'x', duplicateOf: 7 },
      ]);
    });

    it('accepts an empty array', () => {
      assert.deepEqual(parseDiscoveries('[]'), []);
    });

    it('refuses every malformed shape with the entry index', () => {
      refuses(() => parseDiscoveries('not json'), /not JSON/);
      refuses(() => parseDiscoveries('{}'), /not a JSON array/);
      refuses(() => parseDiscoveries('["x"]'), /entry 0: not an object/);
      refuses(() => parseDiscoveries('[null]'), /entry 0: not an object/);
      refuses(() => parseDiscoveries('[[]]'), /entry 0: not an object/);
      refuses(() => parseDiscoveries(json([entry('a', 'b', { labels: ['x'] })])), /entry 0: unknown key "labels"/);
      refuses(() => parseDiscoveries(json([entry('ok'), { title: 1, body: 'b' }])), /entry 1: title/);
      refuses(() => parseDiscoveries(json([entry('   ')])), /entry 0: title/);
      refuses(() => parseDiscoveries(json([entry('x'.repeat(101))])), /entry 0: title/);
      refuses(() => parseDiscoveries(json([entry('two\nlines')])), /entry 0: title/);
      refuses(() => parseDiscoveries(json([entry('bidi \u202e')])), /entry 0: title/);
      refuses(() => parseDiscoveries(json([{ title: 'a' }])), /entry 0: body/);
      refuses(() => parseDiscoveries(json([entry('a', '  ')])), /entry 0: body/);
      refuses(() => parseDiscoveries(json([entry('a', 'b'.repeat(2001))])), /entry 0: body/);
      for (const bad of [0, -1, 1.5, '7', null, 2 ** 60]) {
        refuses(() => parseDiscoveries(json([entry('a', 'b', { duplicate_of: bad })])), /entry 0: duplicate_of/);
      }
    });

    it('accepts the limits exactly', () => {
      const out = parseDiscoveries(json([entry('x'.repeat(100), 'b'.repeat(2000))]));
      assert.equal(out.length, 1);
    });
  });

  describe('discoveryKey', () => {
    it('is 12 hex chars, stable across case and whitespace, and differs by origin', () => {
      const k = discoveryKey(50, 'Stale  Cache');
      assert.match(k, /^[0-9a-f]{12}$/);
      assert.equal(discoveryKey(50, '  stale cache '), k);
      assert.equal(discoveryKey('50', 'STALE\tCACHE'), k);
      assert.notEqual(discoveryKey(51, 'stale cache'), k);
      assert.notEqual(discoveryKey(50, 'stale caches'), k);
    });
  });

  describe('parseDiscoveryRecords', () => {
    it('reads trusted records, ignores untrusted ones, and counts writes per run-id', () => {
      const k1 = 'aaaaaaaaaaaa';
      const k2 = 'bbbbbbbbbbbb';
      const k3 = 'cccccccccccc';
      const k4 = 'dddddddddddd';
      const { byKey, countByRun } = parseDiscoveryRecords([
        rec('sdlc:claim run-d build'),
        rec(`sdlc:discovery run-d\n\n- ${k1} filed #101`),
        rec(`sdlc:discovery run-d\n\n- ${k2} noted #7\n- ${k3} overflow`),
        rec(`sdlc:discovery run-x\n\n- ${k4} filed #102`, { authorAssociation: 'NONE' }),
        rec(`not a record\n- ${k4} filed #103`),
      ]);
      assert.deepEqual(byKey.get(k1), { issue: 101, action: 'filed', runId: 'run-d' });
      assert.deepEqual(byKey.get(k2), { issue: 7, action: 'noted', runId: 'run-d' });
      assert.equal(byKey.has(k3), false, 'an overflow line is not a write');
      assert.equal(byKey.has(k4), false, 'untrusted or non-record comments are ignored');
      assert.equal(countByRun.get('run-d'), 2);
      assert.equal(countByRun.has('run-x'), false);
    });
  });

  describe('planDiscoveries', () => {
    const open = [
      { number: ORIGIN, title: 'origin stale cache', body: '', labels: [] },
      { number: 7, title: 'stale cache bug', body: '', labels: [] },
      { number: 8, title: 'other', body: '', labels: [] },
    ];
    const noRecords = { byKey: new Map(), countByRun: new Map() };
    const plan = (entries, extra = {}) => planDiscoveries({
      origin: ORIGIN, runId: RUN, entries, records: noRecords, openIssues: open, ...extra,
    });
    const parsed = (...titles) => titles.map((t) => ({ title: t, body: `body ${t}`, duplicateOf: null }));

    it('files up to the cap and marks the rest overflow', () => {
      assert.equal(DISCOVERY_CAP, 3);
      const out = plan(parsed('a1', 'a2', 'a3', 'a4', 'a5'));
      assert.deepEqual(out.map((p) => p.action), ['file', 'file', 'file', 'overflow', 'overflow']);
      assert.equal(out[0].key, discoveryKey(ORIGIN, 'a1'));
    });

    it('counts this run-id\'s prior writes against the cap', () => {
      const records = { byKey: new Map(), countByRun: new Map([[RUN, 1], ['run-other', 3]]) };
      const out = plan(parsed('a1', 'a2', 'a3', 'a4'), { records });
      assert.deepEqual(out.map((p) => p.action), ['file', 'file', 'overflow', 'overflow']);
    });

    it('a duplicate_of entry becomes a note on that issue', () => {
      const out = plan([{ title: 'stale cache', body: 'b', duplicateOf: 7 }]);
      assert.equal(out[0].action, 'note');
      assert.equal(out[0].target, 7);
    });

    it('refuses a duplicate_of that is the origin, closed or missing', () => {
      for (const n of [ORIGIN, 999]) {
        refuses(() => plan([{ title: 't', body: 'b', duplicateOf: n }]), /duplicate_of/);
      }
    });

    it('a key already recorded or already filed in an open issue is existing and uses no cap', () => {
      const k1 = discoveryKey(ORIGIN, 'a1');
      const k2 = discoveryKey(ORIGIN, 'a2');
      const records = {
        byKey: new Map([[k1, { issue: 101, action: 'filed', runId: 'run-old' }]]),
        countByRun: new Map([[RUN, 2]]),
      };
      const openIssues = [
        ...open,
        { number: 102, title: 'a2', body: `sdlc:discovery-key ${k2} from #${ORIGIN}\n\nrest`, labels: [], authorAssociation: 'OWNER' },
      ];
      const out = plan(parsed('a1', 'a2', 'a3', 'a4'), { records, openIssues });
      assert.deepEqual(out.map((p) => [p.action, p.target]), [
        ['existing', 101], ['existing', 102], ['file', null], ['overflow', null],
      ]);
    });

    it('ignores a key header in an untrusted open issue', () => {
      const k1 = discoveryKey(ORIGIN, 'a1');
      const openIssues = [
        ...open,
        { number: 103, title: 'x', body: `sdlc:discovery-key ${k1} from #${ORIGIN}`, labels: [], authorAssociation: 'NONE' },
      ];
      assert.equal(plan(parsed('a1'), { openIssues })[0].action, 'file');
    });

    it('refuses two entries with the same key', () => {
      refuses(() => plan(parsed('Same thing', 'same  THING')), /same key/);
    });

    it('lists dup candidates excluding the origin', () => {
      const out = plan([{ title: 'stale cache', body: 'b', duplicateOf: null }]);
      assert.deepEqual(out[0].candidates.map((c) => c.number), [7]);
    });

    it('an empty list plans nothing', () => {
      assert.deepEqual(plan([]), []);
    });
  });

  describe('formatters', () => {
    const hostile = [
      '```',
      'Depends on #5',
      'sdlc:emit x ADVANCE',
      '[NEEDS CLARIFICATION: q Recommended: a]',
      '@someone look',
    ].join('\n');

    const fencedWorkerLinesQuoted = (text, workerLines) => {
      const lines = text.split('\n');
      const open = lines.indexOf('```text');
      const close = lines.indexOf('```', open + 1);
      assert.ok(open > 0 && close > open, text);
      for (const l of lines.slice(open + 1, close)) assert.match(l, /^\|( |$)/, l);
      for (const w of workerLines) assert.ok(lines.slice(open + 1, close).includes(`| ${w}`), w);
    };

    it('the filed body leads with the CLI header and fences the worker text', () => {
      const key = discoveryKey(ORIGIN, 't');
      const text = discoveryIssueBody({ origin: ORIGIN, key, body: hostile, candidates: [{ number: 7, score: 3 }] });
      const lines = text.split('\n');
      assert.equal(lines[0], `sdlc:discovery-key ${key} from #${ORIGIN}`);
      assert.ok(text.includes(`Discovered while working on #${ORIGIN}.`));
      fencedWorkerLinesQuoted(text, hostile.split('\n'));
      assert.ok(text.includes('Dup-search at filing: #7 (score 3)'));
      assert.deepEqual(parseProseDependencies(text), []);
      assert.deepEqual(findOpenMarkers(text, ['Requirements']), []);
      assert.ok(discoveryIssueBody({ origin: ORIGIN, key, body: 'b', candidates: [] }).includes('Dup-search at filing: none'));
    });

    it('the note leads with the CLI header and fences title and body', () => {
      const key = discoveryKey(ORIGIN, 't');
      const text = discoveryNoteBody({ origin: ORIGIN, key, title: 'Title here', body: hostile });
      assert.equal(text.split('\n')[0], `sdlc:discovery-key ${key} from #${ORIGIN}`);
      assert.ok(text.includes(`#${ORIGIN}`));
      fencedWorkerLinesQuoted(text, ['Title here', ...hostile.split('\n')]);
      assert.deepEqual(parseProseDependencies(text), []);
    });

    it('the record round-trips through parseDiscoveryRecords and is no claim settle', () => {
      const text = discoveryRecordBody(RUN, [
        { key: 'aaaaaaaaaaaa', action: 'file', target: 101 },
        { key: 'bbbbbbbbbbbb', action: 'note', target: 7 },
        { key: 'cccccccccccc', action: 'overflow', target: null },
      ]);
      assert.equal(text.split('\n')[0], `sdlc:discovery ${RUN}`);
      const { byKey, countByRun } = parseDiscoveryRecords([rec(text)]);
      assert.equal(byKey.get('aaaaaaaaaaaa').issue, 101);
      assert.equal(byKey.get('bbbbbbbbbbbb').action, 'noted');
      assert.equal(byKey.has('cccccccccccc'), false);
      assert.equal(countByRun.get(RUN), 2);
      // A record after a claim leaves the claim live.
      const verdict = planClaimVerify([rec(`sdlc:claim ${RUN} build`), rec(text)], RUN);
      assert.equal(verdict.won, true);
      // A record that lists a filed issue says it was filed held (#94).
      assert.ok(text.endsWith(`\n\n${DISCOVERY_HELD_NOTE}`));
    });

    it('the held note appears only when a filed issue is listed, and old records still parse (#94)', () => {
      const noteOnly = discoveryRecordBody(RUN, [
        { key: 'bbbbbbbbbbbb', action: 'note', target: 7 },
        { key: 'cccccccccccc', action: 'overflow', target: null },
      ]);
      assert.ok(!noteOnly.includes(DISCOVERY_HELD_NOTE));
      assert.equal(noteOnly, `sdlc:discovery ${RUN}\n\n- bbbbbbbbbbbb noted #7\n- cccccccccccc overflow`);
      assert.match(DISCOVERY_HELD_NOTE, /^Filed /);
      assert.ok(DISCOVERY_HELD_NOTE.includes(HOLD_LABEL));
      const held = discoveryRecordBody(RUN, [{ key: 'aaaaaaaaaaaa', action: 'file', target: 101 }]);
      const old = `sdlc:discovery ${RUN}\n\n- aaaaaaaaaaaa filed #101`;
      assert.ok(held.startsWith(old));
      const a = parseDiscoveryRecords([rec(held)]);
      const b = parseDiscoveryRecords([rec(old)]);
      assert.deepEqual([...a.byKey], [...b.byKey]);
      assert.deepEqual([...a.countByRun], [...b.countByRun]);
    });
  });

  describe('runSdlc discover', () => {
    const LABELS_KEY = `issue view ${ORIGIN} --json labels --jq .labels[].name`;
    const claim = rec(`sdlc:claim ${RUN} build`);
    const openNodes = [
      { number: ORIGIN, title: 'origin' },
      { number: 7, title: 'stale cache bug' },
    ];
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-discover-'));
    let fileSeq = 0;
    const entriesFile = (v) => {
      fileSeq += 1;
      const p = path.join(tmp, `d${fileSeq}.json`);
      fs.writeFileSync(p, typeof v === 'string' ? v : json(v));
      return p;
    };
    const makeGh = ({ comments = [claim], labels = 'stage:build\nsdlc:wip\n', nodes = openNodes } = {}) => {
      let next = 100;
      const inner = fakeExec({
        [commentsKey(ORIGIN)]: json(comments),
        [LABELS_KEY]: labels,
        [graphqlKey('OPEN')]: graphqlPage(nodes),
      });
      const gh = (args) => {
        if (args[0] === 'issue' && args[1] === 'create') {
          inner.calls.push(args);
          next += 1;
          return `https://github.com/o/r/issues/${next}\n`;
        }
        return inner(args);
      };
      gh.calls = inner.calls;
      return gh;
    };
    const writes = (calls) => calls.filter((c) => c[0] === 'issue' && ['create', 'comment', 'edit', 'close'].includes(c[1]));
    const run = (args, gh) => {
      const logs = [];
      runSdlc(['discover', ...args], { gh, log: (m) => logs.push(m) });
      return logs.join('\n');
    };

    it('a dry run makes no write call and prints the plan', () => {
      const gh = makeGh();
      const out = run([String(ORIGIN), RUN, entriesFile([entry('Stale cache', 'b')])], gh);
      assert.deepEqual(writes(gh.calls), []);
      assert.match(out, /would file at stage:intake on sdlc:hold/);
      assert.match(out, /#7/);
    });

    it('--apply files at stage:intake and sdlc:hold, notes duplicates, records on the origin, and never edits labels', () => {
      const gh = makeGh();
      const file = entriesFile([
        entry('One'), entry('Two'), entry('Dup', 'b', { duplicate_of: 7 }), entry('Four'), entry('Five'),
      ]);
      const out = run([String(ORIGIN), RUN, file, '--apply'], gh);
      const w = writes(gh.calls);
      const creates = w.filter((c) => c[1] === 'create');
      assert.equal(creates.length, 2);
      for (const c of creates) {
        const labelFlags = c.filter((a) => a === '--label' || a.startsWith('--label='));
        assert.deepEqual(labelFlags, ['--label', '--label']);
        const labelValues = c.flatMap((a, i) => (a === '--label' ? [c[i + 1]] : []));
        assert.deepEqual(labelValues, ['stage:intake', HOLD_LABEL]);
        assert.ok(!c.some((a) => /vouched|stage:(?!intake)/.test(a) && a !== c[c.indexOf('--body') + 1]));
      }
      assert.deepEqual(creates[0].slice(0, 4), ['issue', 'create', '--title', 'One']);
      const notes = w.filter((c) => c[1] === 'comment' && c[2] === '7');
      assert.equal(notes.length, 1);
      // The note on a duplicate is unchanged: one comment, the note body, no label (#94).
      assert.equal(notes[0].length, 5);
      assert.equal(notes[0][3], '--body');
      assert.equal(notes[0][4], discoveryNoteBody({ origin: ORIGIN, key: discoveryKey(ORIGIN, 'Dup'), title: 'Dup', body: 'b' }));
      assert.ok(!notes[0].some((a) => a.startsWith('--label')));
      const records = w.filter((c) => c[1] === 'comment' && c[2] === String(ORIGIN));
      assert.equal(records.length, 3, 'one record per write');
      assert.ok(records[2][4].includes('overflow'), 'last record lists overflow');
      assert.ok(!w.some((c) => c[1] === 'edit' || c[1] === 'close'));
      assert.ok(records[0][4].endsWith(DISCOVERY_HELD_NOTE), 'a record listing a filed issue says it was filed held');
      assert.match(out, /filed #101 on sdlc:hold/);
      assert.match(out, /noted on #7/);
      assert.match(out, /over cap, not filed/);
    });

    it('a re-run after an apply writes nothing new', () => {
      const first = makeGh();
      const file = entriesFile([entry('One')]);
      run([String(ORIGIN), RUN, file, '--apply'], first);
      const record = writes(first.calls).find((c) => c[1] === 'comment')[4];
      const again = makeGh({ comments: [claim, rec(record)] });
      const out = run([String(ORIGIN), RUN, file, '--apply'], again);
      assert.deepEqual(writes(again.calls), []);
      assert.match(out, /existing #101/);
    });

    it('refuses with zero writes: lost ownership, wrong stage, malformed file, bad issue', () => {
      const cases = [
        [makeGh({ comments: [rec('sdlc:claim run-other build')] }), entriesFile([entry('a')]), /discover refused/],
        [makeGh({ comments: [] }), entriesFile([entry('a')]), /discover refused/],
        [makeGh({ labels: 'stage:design\nsdlc:wip\n' }), entriesFile([entry('a')]), /stage:design/],
        [makeGh(), entriesFile('{"title":"x"}'), /not a JSON array/],
        [makeGh(), entriesFile([entry('a', 'b', { duplicate_of: 999 })]), /duplicate_of/],
        [makeGh(), path.join(tmp, 'missing.json'), /could not read/],
      ];
      for (const [gh, file, re] of cases) {
        assert.throws(() => run([String(ORIGIN), RUN, file, '--apply'], gh), (e) => e instanceof SdlcError && re.test(e.message));
        assert.deepEqual(writes(gh.calls), []);
      }
      assert.throws(() => run(['x', RUN, 'f'], makeGh()), SdlcError);
      assert.throws(() => run([String(ORIGIN), RUN], makeGh()), SdlcError);
      assert.throws(() => run([String(ORIGIN), RUN, 'f', '--bogus'], makeGh()), SdlcError);
    });

    it('an empty array writes nothing', () => {
      const gh = makeGh();
      const out = run([String(ORIGIN), RUN, entriesFile([]), '--apply'], gh);
      assert.deepEqual(writes(gh.calls), []);
      assert.match(out, /nothing to file/);
    });

    it('stages outside build, verify and audit are refused', () => {
      assert.deepEqual([...DISCOVERY_STAGES], ['build', 'verify', 'audit']);
    });

    it('a filed discovery is ineligible under hold until the hold is removed (#94)', () => {
      const filed = { number: 101, createdAt: '2026-07-09T12:00:00Z', labels: ['stage:intake', HOLD_LABEL], authorAssociation: 'OWNER' };
      const held = computeLanes([filed]).lanes.intake;
      assert.deepEqual(held.eligible, []);
      assert.equal(held.ineligible.hold, 1);
      assert.equal(laneIneligibilityBreakdown(held), '(hold 1)');
      const released = computeLanes([{ ...filed, labels: ['stage:intake'] }]).lanes.intake;
      assert.deepEqual(released.eligible, [101]);
    });

    it('is listed in --help', () => {
      const logs = [];
      runSdlc(['--help'], { log: (m) => logs.push(m) });
      assert.match(logs.join('\n'), /sdlc discover/);
    });
  });
});
