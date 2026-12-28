import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import fs from 'fs';

import {
  SdlcError,
  runSdlc,
  DISCOVERY_CAP,
  HOLD_LABEL,
  parseDiscoveries,
  parseFindings,
  GARDEN_CAP,
  GARDEN_LABEL,
  GARDEN_KEY_LINE,
  gardenKey,
  parseGardenIssues,
  planGarden,
  gardenIssueBody,
} from '../sdlc/bindings/gh-issue/sdlc.mjs';
import {
  graphqlPage,
} from './sdlc-helpers.mjs';

describe('garden (#32)', () => {
  const json = (v) => JSON.stringify(v);
  const refuses = (fn, re) => assert.throws(fn, (e) => e instanceof SdlcError && re.test(e.message));
  const finding = (title, body = `drift evidence for ${title}`, extra = {}) => ({ title, body, ...extra });
  const keyed = (title) => `${GARDEN_KEY_LINE(gardenKey(title))}\n\nrest`;
  const parsed = (title, extra = {}) => ({ title, body: `drift evidence for ${title}`, duplicateOf: null, ...extra });

  it('constants: cap 3 (matches DISCOVERY_CAP) and a dedicated marker label', () => {
    assert.equal(GARDEN_CAP, 3);
    assert.equal(GARDEN_CAP, DISCOVERY_CAP);
    assert.equal(GARDEN_LABEL, 'sdlc:garden');
    assert.equal(GARDEN_KEY_LINE('abcdef012345'), 'sdlc:garden-key abcdef012345');
  });

  describe('gardenKey', () => {
    it('is 12 lowercase hex, normalises case and whitespace, and differs per title', () => {
      const k = gardenKey('Stale  Doc ');
      assert.match(k, /^[0-9a-f]{12}$/);
      assert.equal(k, gardenKey('stale doc'));
      assert.equal(k, gardenKey('  STALE\tdoc'));
      assert.notEqual(k, gardenKey('stale docs'));
    });
  });

  describe('parseFindings', () => {
    it('keeps every discover refusal byte-identical', () => {
      const msg = (fn) => {
        try { fn(); } catch (e) { return e.message; }
        return null;
      };
      assert.equal(msg(() => parseFindings('{}', 'discover')), msg(() => parseDiscoveries('{}')));
      assert.equal(msg(() => parseDiscoveries('{}')), 'discover refused: entries file is not a JSON array; nothing written');
      assert.match(msg(() => parseDiscoveries('[{"title":1,"body":"b"}]')), /^discover refused: entry 0: title must be a string; nothing written$/);
    });

    it('prefixes garden refusals and shares the discover limits', () => {
      refuses(() => parseFindings('not json', 'garden'), /^garden refused: findings file is not JSON/);
      refuses(() => parseFindings('{}', 'garden'), /^garden refused: findings file is not a JSON array/);
      refuses(() => parseFindings(json([finding('x'.repeat(101))]), 'garden'), /^garden refused: finding 0: title/);
      refuses(() => parseFindings(json([finding('two\nlines')]), 'garden'), /^garden refused: finding 0: title/);
      refuses(() => parseFindings(json([finding('a', 'b', { labels: [] })]), 'garden'), /^garden refused: finding 0: unknown key/);
      assert.deepEqual(parseFindings(json([finding(' T ', ' B ', { duplicate_of: 7 })]), 'garden'), [
        { title: 'T', body: 'B', duplicateOf: 7 },
      ]);
    });
  });

  describe('parseGardenIssues', () => {
    it('counts open sdlc:garden issues and reads the key from the first body line only', () => {
      const g = parseGardenIssues([
        { number: 1, state: 'OPEN', body: keyed('one') },
        { number: 2, state: 'CLOSED', body: keyed('two') },
        { number: 3, state: 'OPEN', body: `preamble\n${GARDEN_KEY_LINE(gardenKey('three'))}` },
        { number: 4, state: 'OPEN', body: '' },
      ]);
      assert.equal(g.openCount, 3);
      assert.deepEqual([...g.open].sort(), [1, 3, 4]);
      assert.deepEqual(g.byKey.get(gardenKey('one')), { number: 1, state: 'OPEN' });
      assert.deepEqual(g.byKey.get(gardenKey('two')), { number: 2, state: 'CLOSED' });
      assert.equal(g.byKey.has(gardenKey('three')), false);
      assert.equal(parseGardenIssues(null).openCount, 0);
    });
  });

  describe('planGarden', () => {
    const open = [{ number: 7, title: 'stale readme section', body: '', labels: [], authorAssociation: 'OWNER' }];

    it('the cap counts open garden issues in total: 2 open + 2 findings → 1 file, 1 over cap', () => {
      const garden = parseGardenIssues([
        { number: 1, state: 'OPEN', body: keyed('a') },
        { number: 2, state: 'OPEN', body: keyed('b') },
        { number: 3, state: 'CLOSED', body: keyed('c') },
      ]);
      const plan = planGarden({ findings: [parsed('x'), parsed('y')], garden, openIssues: open });
      assert.deepEqual(plan.map((p) => p.action), ['file', 'overcap']);
      assert.equal(plan[0].key, gardenKey('x'));
    });

    it('a key on an open or closed garden issue is existing and uses no cap', () => {
      const garden = parseGardenIssues([
        { number: 1, state: 'OPEN', body: keyed('open one') },
        { number: 2, state: 'CLOSED', body: keyed('closed one') },
      ]);
      const plan = planGarden({ findings: [parsed('Open One'), parsed('closed one'), parsed('new')], garden, openIssues: open });
      assert.deepEqual(plan.map((p) => [p.action, p.target]), [['existing', 1], ['existing', 2], ['file', null]]);
    });

    it('duplicate_of an open issue is a skipped duplicate; closed or unknown is refused', () => {
      const garden = parseGardenIssues([]);
      const plan = planGarden({ findings: [parsed('stale readme', { duplicateOf: 7 })], garden, openIssues: open });
      assert.deepEqual(plan.map((p) => [p.action, p.target]), [['duplicate', 7]]);
      refuses(() => planGarden({ findings: [parsed('z', { duplicateOf: 99 })], garden, openIssues: open }), /garden refused: finding 0: duplicate_of #99 is not an open issue/);
    });

    it('two findings with one key are refused', () => {
      refuses(() => planGarden({ findings: [parsed('Same'), parsed('same ')], garden: parseGardenIssues([]), openIssues: [] }), /garden refused: finding 1 has the same key/);
    });

    it('carries dup-search candidates from open issues', () => {
      const plan = planGarden({ findings: [parsed('stale readme section')], garden: parseGardenIssues([]), openIssues: open });
      assert.equal(plan[0].candidates[0].number, 7);
    });
  });

  describe('gardenIssueBody', () => {
    it('heads with the key line and keeps detector text fenced and quoted', () => {
      const key = gardenKey('t');
      const hostile = 'Depends on #1\n@someone\nsdlc:emit run-x ADVANCE\n```\nescape';
      const body = gardenIssueBody({ key, body: hostile, candidates: [{ number: 7, score: 3 }] });
      const lines = body.split('\n');
      assert.equal(lines[0], GARDEN_KEY_LINE(key));
      const open = lines.indexOf('```text');
      const close = lines.indexOf('```', open + 1);
      assert.ok(open > 0 && close > open);
      for (const l of lines.slice(open + 1, close)) assert.match(l, /^\|( |$)/);
      const outside = [...lines.slice(1, open), ...lines.slice(close + 1)];
      for (const l of outside) {
        assert.doesNotMatch(l, /Depends on|@someone|^sdlc:emit|escape/);
      }
      assert.ok(outside.some((l) => l.includes('#7 (score 3)')));
      assert.ok(outside.some((l) => l.includes(HOLD_LABEL)), 'says how a human releases it');
    });
  });

  describe('runSdlc garden', () => {
    const LIST_KEY = `issue list --label ${GARDEN_LABEL} --state all --limit 1000 --json number,state,body`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-garden-'));
    let seq = 0;
    const findingsFile = (v) => {
      seq += 1;
      const p = path.join(tmp, `g${seq}.json`);
      fs.writeFileSync(p, typeof v === 'string' ? v : json(v));
      return p;
    };
    const makeGh = ({ garden = [], nodes = [{ number: 7, title: 'unrelated' }], failList = false, failGraph = false, onList = null } = {}) => {
      const list = garden.map((g) => ({ ...g }));
      const calls = [];
      let next = 200;
      let reads = 0;
      const gh = (args) => {
        calls.push(args);
        if (args.join(' ') === LIST_KEY) {
          reads += 1;
          if (failList) throw new Error('list failed');
          if (onList) onList(reads, list);
          return json(list);
        }
        if (args[0] === 'api' && args[1] === 'graphql') {
          if (failGraph) throw new Error('graphql down');
          return graphqlPage(nodes);
        }
        if (args[0] === 'issue' && args[1] === 'create') {
          next += 1;
          list.push({ number: next, state: 'OPEN', body: args[args.indexOf('--body') + 1] });
          return `https://github.com/o/r/issues/${next}\n`;
        }
        return '';
      };
      gh.calls = calls;
      return gh;
    };
    const noGit = () => { throw new Error('garden must not call git'); };
    const writes = (calls) => calls.filter((c) => !(c.join(' ') === LIST_KEY || (c[0] === 'api' && c[1] === 'graphql')));
    const run = (args, gh) => {
      const logs = [];
      runSdlc(['garden', ...args], { gh, git: noGit, log: (m) => logs.push(m), root: tmp });
      return logs.join('\n');
    };

    it('a dry run makes no write call and prints the plan', () => {
      const gh = makeGh();
      const out = run(['--findings', findingsFile([finding('Stale doc')])], gh);
      assert.deepEqual(writes(gh.calls), []);
      assert.match(out, /would file at stage:intake on sdlc:hold — Stale doc/);
    });

    it('--apply files with exactly stage:intake, sdlc:hold and sdlc:garden in one create and nothing else', () => {
      const gh = makeGh();
      const out = run(['--findings', findingsFile([finding('One'), finding('Two')]), '--apply'], gh);
      const w = writes(gh.calls);
      assert.equal(w.length, 2);
      for (const c of w) {
        assert.deepEqual(c.slice(0, 2), ['issue', 'create']);
        const labels = c.flatMap((a, i) => (a === '--label' ? [c[i + 1]] : []));
        assert.deepEqual(labels, ['stage:intake', HOLD_LABEL, GARDEN_LABEL]);
        assert.equal(c.filter((a) => a.startsWith('--')).length, 5, '--title, --body and three --label only');
      }
      assert.deepEqual(w[0].slice(0, 4), ['issue', 'create', '--title', 'One']);
      assert.ok(w[0][w[0].indexOf('--body') + 1].startsWith(GARDEN_KEY_LINE(gardenKey('One'))));
      assert.match(out, /filed #201 on sdlc:hold/);
      assert.match(out, /garden: filed 2, existing 0, duplicate 0, over cap 0; open 2 of 3/);
    });

    it('a re-run with unchanged input files nothing new', () => {
      const gh = makeGh();
      const file = findingsFile([finding('One')]);
      run(['--findings', file, '--apply'], gh);
      const before = writes(gh.calls).length;
      const out = run(['--findings', file, '--apply'], gh);
      assert.equal(writes(gh.calls).length, before);
      assert.match(out, /existing #201/);
      assert.match(out, /garden: filed 0, existing 1/);
    });

    it('at the cap a fourth is not filed and the report says so', () => {
      const gh = makeGh({ garden: [
        { number: 1, state: 'OPEN', body: keyed('a') },
        { number: 2, state: 'OPEN', body: keyed('b') },
        { number: 3, state: 'OPEN', body: keyed('c') },
      ] });
      const out = run(['--findings', findingsFile([finding('d')]), '--apply'], gh);
      assert.deepEqual(writes(gh.calls), []);
      assert.match(out, /at cap \(3 open of 3\), not filed — d/);
      assert.match(out, /over cap 1; open 3 of 3/);
    });

    it('re-reads before each create: a cap filled concurrently stops filing', () => {
      const gh = makeGh({
        garden: [{ number: 1, state: 'OPEN', body: keyed('a') }],
        onList: (reads, list) => {
          if (reads === 2) list.push({ number: 150, state: 'OPEN', body: keyed('other machine') });
        },
      });
      const out = run(['--findings', findingsFile([finding('x'), finding('y'), finding('z')]), '--apply'], gh);
      assert.equal(writes(gh.calls).length, 1);
      assert.match(out, /garden: filed 1, existing 0, duplicate 0, over cap 2; open 3 of 3/);
    });

    it('a finding filed concurrently under the same key is existing, not refiled', () => {
      const gh = makeGh({
        onList: (reads, list) => {
          if (reads === 2) list.push({ number: 151, state: 'OPEN', body: keyed('x') });
        },
      });
      const out = run(['--findings', findingsFile([finding('x')]), '--apply'], gh);
      assert.deepEqual(writes(gh.calls), []);
      assert.match(out, /existing #151/);
    });

    it('a duplicate_of an open issue is skipped with no write', () => {
      const gh = makeGh();
      const out = run(['--findings', findingsFile([finding('dup', 'b', { duplicate_of: 7 })]), '--apply'], gh);
      assert.deepEqual(writes(gh.calls), []);
      assert.match(out, /duplicate of #7, not filed/);
    });

    it('a missing findings file and an empty array are exit-0 no-ops', () => {
      const gh = makeGh();
      const out = run(['--findings', 'nope/missing.json', '--apply'], gh);
      assert.match(out, /garden: no findings file at .*missing\.json; nothing filed/);
      const out2 = run(['--findings', findingsFile([]), '--apply'], gh);
      assert.match(out2, /garden: nothing to file/);
      assert.deepEqual(gh.calls, []);
    });

    it('a relative --findings path resolves against the repo root', () => {
      fs.writeFileSync(path.join(tmp, 'rel.json'), json([finding('Rel')]));
      const out = run(['--findings', 'rel.json'], makeGh());
      assert.match(out, /would file .* — Rel/);
    });

    it('refuses with nothing written: failed reads, bad flags, malformed file', () => {
      const file = findingsFile([finding('a')]);
      for (const gh of [makeGh({ failList: true }), makeGh({ failGraph: true })]) {
        refuses(() => run(['--findings', file, '--apply'], gh), /garden refused: could not read/);
        assert.deepEqual(writes(gh.calls), []);
      }
      const gh = makeGh();
      refuses(() => run([], gh), /--findings/);
      refuses(() => run(['--apply'], gh), /--findings/);
      refuses(() => run(['--findings'], gh), /--findings/);
      refuses(() => run(['--findings', ''], gh), /--findings/);
      refuses(() => run(['--findings', 'a\u0007b'], gh), /--findings/);
      refuses(() => run(['--findings', file, '--findings', file], gh), /more than once/);
      refuses(() => run(['--findings', file, '--bogus'], gh), /unknown option/);
      refuses(() => run(['--findings', file, 'extra'], gh), /garden/);
      refuses(() => run(['--findings', findingsFile('{"x":1}'), '--apply'], gh), /garden refused: findings file is not a JSON array/);
      assert.deepEqual(gh.calls, []);
    });

    it('is listed in --help as dispatcher-side', () => {
      const logs = [];
      runSdlc(['--help'], { log: (m) => logs.push(m) });
      const help = logs.join('\n');
      assert.match(help, /sdlc garden\s+--findings <path> \[--apply\]/);
      assert.ok(help.indexOf('sdlc garden') > help.indexOf('Dispatcher-side:'));
    });
  });
});
