import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import fs from 'fs';

import {
  DEFAULT_BRANCH,
  PROD_BRANCH,
  runSdlc,
  planBranchPrune,
  parseGoneBranches,
  parseWorktrees,
  worktreeBranches,
  matchIssueWorktree,
  worktreeRootFor,
  issueWorktreePath,
  planWorktreeSweep,
  classifyIssueForSweep,
  isLandedByAncestry,
  isLandedByMergedPr,
  readMergedPrLanded,
  unlinkWorktreeRootLinks,
  classifyStatusForSweep,
} from '../sdlc/bindings/gh-issue/sdlc.mjs';
import {
  fakeExec,
  isMutation,
  EXAMPLE_COMMON_DIR,
  MAIN_PROBE,
  EXAMPLE_MAIN_PROBE,
  SEPARATE_DOT_GIT,
  BAD_COMMON_DIRS,
} from './sdlc-helpers.mjs';

describe('branch-prune helpers', () => {
  it('planBranchPrune excludes the default branch, the prod branch, and current', () => {
    const merged = [`  ${DEFAULT_BRANCH}`, '* feat/615-x', '  feat/600-done', `  ${PROD_BRANCH}`, '  chore/1'];
    assert.deepEqual(planBranchPrune(merged, 'feat/615-x'), ['feat/600-done', 'chore/1']);
  });

  it('planBranchPrune excludes `+ ` worktree-held branches, never captures the marker', () => {
    // `git branch` prefixes a linked-worktree branch with `+ ` — off-limits to
    // `git branch -D`, and the marker must not leak into the branch name.
    const merged = [`  ${DEFAULT_BRANCH}`, '* feat/615-x', '+ docs/held-elsewhere', '  feat/600-done'];
    assert.deepEqual(planBranchPrune(merged, 'feat/615-x'), ['feat/600-done']);
  });

  it('parseGoneBranches finds [gone] upstreams, skipping current/default/prod', () => {
    const out = [
      '* feat/615-x   abc1234 [origin/feat/615-x] wip',
      '  feat/600-done def5678 [origin/feat/600-done: gone] done',
      `  ${DEFAULT_BRANCH}          aaa1111 [origin/${DEFAULT_BRANCH}] base`,
      `  ${PROD_BRANCH}       bbb2222 [origin/${PROD_BRANCH}: gone] x`,
    ].join('\n');
    assert.deepEqual(parseGoneBranches(out, 'feat/615-x'), ['feat/600-done']);
  });

  it('parseGoneBranches skips `+ ` worktree-held branches even when upstream is gone', () => {
    const out = [
      '* feat/615-x            abc1234 [origin/feat/615-x] wip',
      '+ docs/held-elsewhere   ccc3333 [origin/docs/held-elsewhere: gone] wt',
      '  feat/600-done         def5678 [origin/feat/600-done: gone] done',
    ].join('\n');
    assert.deepEqual(parseGoneBranches(out, 'feat/615-x'), ['feat/600-done']);
  });

  it('planBranchPrune drops a case-folded twin of a worktree-held branch (#103)', () => {
    assert.deepEqual(
      planBranchPrune(['  FIX/17-x', '  feat/600-done'], DEFAULT_BRANCH, ['fix/17-x']),
      ['feat/600-done'],
    );
  });

  it('planBranchPrune drops a case-folded twin of a `+`/`*`-marked, current, default or prod branch (#103)', () => {
    const merged = [
      '+ fix/17-x', '  FIX/17-x', '* feat/9-w', '  FEAT/9-W', `  ${DEFAULT_BRANCH.toUpperCase()}`,
      `  ${PROD_BRANCH.toUpperCase()}`, '  feat/600-done',
    ];
    assert.deepEqual(planBranchPrune(merged, 'feat/9-w'), ['feat/600-done']);
  });

  it('parseGoneBranches drops a case-folded twin of a held or marked branch (#103)', () => {
    const out = [
      '* feat/615-x            abc1234 [origin/feat/615-x] wip',
      '+ fix/18-y              ccc3333 [origin/fix/18-y] wt',
      '  FIX/18-y              ccc3333 [origin/FIX/18-y: gone] twin',
      '  FIX/17-x              ddd4444 [origin/FIX/17-x: gone] twin',
      '  feat/600-done         def5678 [origin/feat/600-done: gone] done',
    ].join('\n');
    assert.deepEqual(parseGoneBranches(out, 'feat/615-x', ['fix/17-x']), ['feat/600-done']);
  });

  it('worktreeBranches lists the branch of every worktree block, main included, detached skipped (#103)', () => {
    const porcelain = [
      'worktree /x/example-repo', 'HEAD aaa', `branch refs/heads/${DEFAULT_BRANCH}`, '',
      'worktree /x/example-repo-wt/17', 'HEAD bbb', 'branch refs/heads/fix/17-x', '',
      'worktree /x/example-repo-wt/18', 'HEAD ccc', 'detached', '',
      'worktree /x/elsewhere', 'HEAD ddd', 'branch refs/heads/feat/9-w', 'prunable gitdir file points to non-existent location', '',
    ].join('\n');
    assert.deepEqual(worktreeBranches(porcelain), [DEFAULT_BRANCH, 'fix/17-x', 'feat/9-w']);
    assert.deepEqual(worktreeBranches(''), []);
    assert.deepEqual(worktreeBranches(undefined), []);
  });
});

describe('worktree-sweep helpers', () => {
  const porcelain = [
    'worktree /x/example-repo',
    'HEAD aaa',
    `branch refs/heads/${DEFAULT_BRANCH}`,
    '',
    'worktree /x/example-repo-wt/500',
    'HEAD bbb',
    'branch refs/heads/feat/500',
    '',
    'worktree /x/example-repo-wt/641',
    'HEAD ccc',
    'detached',
    '',
    'worktree /x/my-scratch-tree',
    'HEAD ddd',
    'branch refs/heads/wip/scratch',
  ].join('\n');

  it('parseWorktrees keeps only <WORKTREE_ROOT>/<issue#> trees, extracting issue + branch', () => {
    const trees = parseWorktrees(porcelain, '/x/example-repo');
    assert.deepEqual(trees, [
      { path: '/x/example-repo-wt/500', branch: 'feat/500', issue: 500 },
      { path: '/x/example-repo-wt/641', branch: null, issue: 641 },
    ]);
  });

  it('parseWorktrees ignores the main checkout and human-named worktrees', () => {
    const paths = parseWorktrees(porcelain, '/x/example-repo').map((t) => t.path);
    assert.ok(!paths.includes('/x/example-repo'));
    assert.ok(!paths.includes('/x/my-scratch-tree'));
  });

  it('parseWorktrees returns [] on empty input', () => {
    assert.deepEqual(parseWorktrees('', '/x/example-repo'), []);
  });

  it('worktreeRootFor / issueWorktreePath: <parent>/<repo>-wt and <root>/<issue#>', () => {
    assert.equal(worktreeRootFor('/x/acme', path.posix), '/x/acme-wt');
    assert.equal(worktreeRootFor('/x/acme/', path.posix), '/x/acme-wt');
    assert.equal(worktreeRootFor('C:/work/acme', path.win32), 'C:\\work\\acme-wt');
    assert.equal(issueWorktreePath('/x/acme', 21), path.join(path.resolve('/x/acme-wt'), '21'));
  });

  describe('matchIssueWorktree (posix: exact, case-sensitive)', () => {
    const m = (p) => matchIssueWorktree(p, '/x/example-repo', 'linux');
    it('matches exactly <root>/<digits>, trailing separator ignored', () => {
      assert.equal(m('/x/example-repo-wt/21'), 21);
      assert.equal(m('/x/example-repo-wt/21/'), 21);
      assert.equal(m('/x/example-repo-wt//21'), 21);
    });
    it('rejects every near-miss', () => {
      for (const p of [
        '/x/example-repo', // the main checkout
        '/x/example-repo-wt-21', // legacy sibling form
        '/x/example-repo-wt', // the root itself
        '/x/example-repo-wt/21x', // digits with trailing text
        '/x/example-repo-wt/021', // leading zero: not what `sdlc worktree` creates
        '/x/example-repo-wt/0', // not an issue number
        '/x/example-repo-wt/00',
        '/x/example-repo-wt/x21', // non-digit prefix
        '/x/example-repo-wt/scratch', // human-named tree under the root
        '/x/example-repo-wt/21/nested', // nested below an issue tree
        '/x/other-wt/21', // a different root
        '/y/example-repo-wt/21', // same name, different parent
        '/x/21', // bare digits basename elsewhere
        '/x/Example-Repo-wt/21', // case differs: never folded on posix
      ]) {
        assert.equal(m(p), null, p);
      }
    });
  });

  describe('matchIssueWorktree (win32: separators and case normalized)', () => {
    const main = 'C:\\Claude\\model-repo';
    const m = (p) => matchIssueWorktree(p, main, 'win32');
    it('matches git-style forward slashes, backslashes, case and trailing separators', () => {
      assert.equal(m('C:/Claude/model-repo-wt/36'), 36);
      assert.equal(m('C:\\Claude\\model-repo-wt\\36'), 36);
      assert.equal(m('c:/Claude/model-repo-wt/36'), 36); // drive-letter case
      assert.equal(m('C:/claude/MODEL-REPO-WT/36'), 36); // directory case
      assert.equal(m('C:/Claude/model-repo-wt/36/'), 36);
      assert.equal(m('C:\\Claude\\model-repo-wt\\36\\'), 36);
      const lowerMain = 'c:/claude/model-repo/';
      assert.equal(matchIssueWorktree('C:/Claude/model-repo-wt/36', lowerMain, 'win32'), 36);
    });
    it('rejects near-misses, other drives and the main checkout', () => {
      for (const p of [
        'C:/Claude/model-repo',
        'c:\\claude\\model-repo\\',
        'C:/Claude/model-repo-wt-36',
        'C:/Claude/model-repo-wt/36x',
        'C:/Claude/model-repo-wt/036',
        'C:/Claude/model-repo-wt/0',
        'C:/Claude/model-repo-wt/name',
        'C:/Claude/model-repo-wt/36/nested',
        'C:/Claude/other-wt/36',
        'D:/Claude/model-repo-wt/36',
      ]) {
        assert.equal(m(p), null, p);
      }
    });
  });

  it('planWorktreeSweep removes clean + done, leaves active/dirty', () => {
    const trees = [
      { path: 'a', branch: 'feat/1', issue: 1, clean: true, branchGone: false, issueClosed: true },
      { path: 'b', branch: 'feat/2', issue: 2, clean: true, branchGone: true, issueClosed: false },
      { path: 'c', branch: 'feat/3', issue: 3, clean: false, branchGone: true, issueClosed: true },
      { path: 'd', branch: 'feat/4', issue: 4, clean: true, branchGone: false, issueClosed: false },
    ];
    const { remove, leave } = planWorktreeSweep(trees);
    assert.deepEqual(remove.map((t) => t.issue), [1, 2]);
    assert.deepEqual(leave.map((t) => t.issue), [3, 4]);
    assert.match(leave.find((t) => t.issue === 3).reason, /dirty/);
    assert.match(leave.find((t) => t.issue === 4).reason, /active/);
  });

  it('planWorktreeSweep never removes a dirty tree even when fully done', () => {
    const { remove, leave } = planWorktreeSweep([
      { path: 'x', branch: 'feat/9', issue: 9, clean: false, branchGone: true, issueClosed: true },
    ]);
    assert.deepEqual(remove, []);
    assert.equal(leave.length, 1);
  });

  it('planWorktreeSweep removes a done tree that is clean-modulo-strays', () => {
    const { remove, leave } = planWorktreeSweep([
      { path: 's', branch: 'feat/5', issue: 5, clean: true, strays: ['stray'], branchGone: true, issueClosed: true },
    ]);
    assert.deepEqual(remove.map((t) => t.issue), [5]);
    assert.deepEqual(remove[0].strays, ['stray']);
    assert.deepEqual(leave, []);
  });

  const WIP_REASON = 'in use (issue open with sdlc:wip — live claim)';
  const UNKNOWN_REASON = 'issue state unreadable — not provably done';

  it('classifyIssueForSweep maps the issue read to closed / wip / unknown (#113)', () => {
    const none = { issueClosed: false, issueWip: false, issueUnknown: false };
    const closed = { ...none, issueClosed: true };
    const wip = { ...none, issueWip: true };
    const unknown = { ...none, issueUnknown: true };
    const cases = [
      ['{"state":"CLOSED","labels":[{"name":"sdlc:wip"}]}', closed],
      ['{"state":"OPEN","labels":[{"name":"sdlc:wip"}]}', wip],
      ['{"state":"OPEN","labels":["sdlc:wip"]}', wip],
      ['{"state":"OPEN","labels":[]}', none],
      ['{"state":"OPEN","labels":[{"name":"bug"}]}', none],
      ['{"state":"OPEN"}', unknown],
      ['{"state":"OPEN","labels":null}', unknown],
      ['{"state":"OPEN","labels":"sdlc:wip"}', unknown],
      ['{"state":"MERGED","labels":[]}', unknown],
      ['{"state":"open","labels":[]}', unknown],
      ['{"labels":[]}', unknown],
      [null, unknown],
      ['', unknown],
      ['not json', unknown],
      ['null', unknown],
    ];
    for (const [raw, expected] of cases) {
      const got = classifyIssueForSweep(raw);
      assert.deepEqual(got, expected, String(raw));
      assert.ok(Object.values(got).filter(Boolean).length <= 1, String(raw));
    }
  });

  it('planWorktreeSweep leaves a wip tree whatever the branch looks like (#113)', () => {
    const base = { path: 'w', branch: 'feat/7', issue: 7, issueClosed: false, issueWip: true };
    const { remove, leave } = planWorktreeSweep([
      { ...base, clean: true, branchGone: true },
      { ...base, issue: 8, clean: true, branchGone: false },
      { ...base, issue: 9, clean: false, branchGone: true },
    ]);
    assert.deepEqual(remove, []);
    assert.deepEqual(leave.map((t) => t.issue), [7, 8, 9]);
    for (const t of leave) assert.equal(t.reason, WIP_REASON);
  });

  it('planWorktreeSweep leaves an unreadable-issue tree even with its branch gone (#113)', () => {
    const { remove, leave } = planWorktreeSweep([
      { path: 'u', branch: 'feat/6', issue: 6, clean: true, branchGone: true, issueClosed: false, issueUnknown: true },
    ]);
    assert.deepEqual(remove, []);
    assert.equal(leave.length, 1);
    assert.equal(leave[0].reason, UNKNOWN_REASON);
  });

  it('planWorktreeSweep still removes a detached tree whose issue is closed (#113)', () => {
    const { remove, leave } = planWorktreeSweep([
      { path: 'd', branch: null, issue: 4, clean: true, branchGone: true, issueClosed: true },
    ]);
    assert.deepEqual(remove.map((t) => t.issue), [4]);
    assert.deepEqual(leave, []);
  });

  it('isLandedByAncestry counts ancestry only for a pushed branch (#101)', () => {
    const b = 'feat/7-x';
    const cases = [
      [{ branch: b, ancestor: false, remoteBranchExists: true, upstream: `refs/remotes/origin/${b}` }, false],
      [{ branch: b, ancestor: true, remoteBranchExists: false, upstream: `refs/remotes/origin/${DEFAULT_BRANCH}` }, false],
      [{ branch: b, ancestor: true, remoteBranchExists: false, upstream: '' }, false],
      [{ branch: b, ancestor: true, remoteBranchExists: true, upstream: '' }, true],
      [{ branch: b, ancestor: true, remoteBranchExists: false, upstream: `refs/remotes/origin/${b}` }, true],
      [{ branch: b, ancestor: true, remoteBranchExists: false, upstream: `refs/remotes/origin/${b}-other` }, false],
      [{}, false],
    ];
    for (const [input, want] of cases) {
      assert.equal(isLandedByAncestry(input), want, JSON.stringify(input));
    }
  });

  it('isLandedByMergedPr counts a merged PR only at the local tip (#112)', () => {
    const tip = 'a'.repeat(40);
    const other = 'b'.repeat(40);
    const cases = [
      [{ prs: [{ number: 9, headRefOid: tip }], localTip: tip }, true],
      [{ prs: [{ number: 8, headRefOid: other }, { number: 9, headRefOid: tip }], localTip: tip }, true],
      [{ prs: [{ number: 9, headRefOid: 'c'.repeat(64) }], localTip: 'c'.repeat(64) }, true],
      [{ prs: [{ number: 8, headRefOid: other }, { number: 9, headRefOid: other }], localTip: tip }, false],
      [{ prs: [], localTip: tip }, false],
      [{ prs: null, localTip: tip }, false],
      [{ prs: { headRefOid: tip }, localTip: tip }, false],
      [{ prs: 'x', localTip: tip }, false],
      [{ prs: [null, 3, { number: 9 }], localTip: tip }, false],
      [{ prs: [{ number: 9, headRefOid: 42 }], localTip: tip }, false],
      [{ prs: [{ number: 9, headRefOid: tip.toUpperCase() }], localTip: tip.toUpperCase() }, false],
      [{ prs: [{ number: 9, headRefOid: '' }], localTip: '' }, false],
      [{ prs: [{ number: 9 }], localTip: undefined }, false],
      [{ prs: [{ number: 9, headRefOid: 'abc' }], localTip: 'abc' }, false],
      [{ prs: [{ number: 9, headRefOid: tip }] }, false],
      [{}, false],
    ];
    for (const [input, want] of cases) {
      assert.equal(isLandedByMergedPr(input), want, JSON.stringify(input));
    }
    assert.equal(isLandedByMergedPr(), false);
  });

  describe('readMergedPrLanded (#112)', () => {
    const b = 'feat/7-x';
    const tip = 'a'.repeat(40);
    const PR_KEY = `pr list --head ${b} --state merged --json number,headRefOid`;
    const TIP_KEY = `rev-parse refs/heads/${b}`;
    function fake(responses, throwKeys = []) {
      const calls = [];
      const fn = (args) => {
        calls.push(args);
        const key = args.join(' ');
        if (throwKeys.includes(key)) throw new Error(`nonzero: ${key}`);
        return responses[key] ?? '';
      };
      fn.calls = calls;
      return fn;
    }

    it('is true when a merged PR head equals the local tip, with fixed argv', () => {
      const gh = fake({ [PR_KEY]: JSON.stringify([{ number: 9, headRefOid: tip }]) });
      const git = fake({ [TIP_KEY]: `${tip}\n` });
      assert.equal(readMergedPrLanded(b, { git, gh }), true);
      assert.deepEqual(gh.calls, [['pr', 'list', '--head', b, '--state', 'merged', '--json', 'number,headRefOid']]);
      assert.deepEqual(git.calls, [['rev-parse', `refs/heads/${b}`]]);
    });

    it('is false when every merged PR head differs from the local tip', () => {
      const gh = fake({ [PR_KEY]: JSON.stringify([{ number: 9, headRefOid: 'b'.repeat(40) }]) });
      const git = fake({ [TIP_KEY]: `${tip}\n` });
      assert.equal(readMergedPrLanded(b, { git, gh }), false);
    });

    it('is false on an empty list, without reading the tip', () => {
      const gh = fake({ [PR_KEY]: '[]' });
      const git = fake({ [TIP_KEY]: `${tip}\n` });
      assert.equal(readMergedPrLanded(b, { git, gh }), false);
      assert.deepEqual(git.calls, []);
    });

    it('is false when the query throws or is not JSON', () => {
      const git = fake({ [TIP_KEY]: `${tip}\n` });
      assert.equal(readMergedPrLanded(b, { git, gh: fake({}, [PR_KEY]) }), false);
      assert.equal(readMergedPrLanded(b, { git, gh: fake({ [PR_KEY]: 'not json' }) }), false);
    });

    it('is false when the tip read throws or is empty', () => {
      const gh = fake({ [PR_KEY]: JSON.stringify([{ number: 9, headRefOid: tip }]) });
      assert.equal(readMergedPrLanded(b, { git: fake({}, [TIP_KEY]), gh }), false);
      assert.equal(readMergedPrLanded(b, { git: fake({ [TIP_KEY]: '' }), gh }), false);
    });
  });
});

describe('unlinkWorktreeRootLinks (#723 — junction-safe sweep)', () => {
  /** Make a scratch area with a link target holding a canary file. */
  function makeScratch() {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-wt-links-'));
    const target = path.join(base, 'shared-target');
    fs.mkdirSync(path.join(target, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(target, 'canary.txt'), 'canary');
    fs.writeFileSync(path.join(target, 'sub', 'deep.txt'), 'deep');
    const tree = path.join(base, 'wt');
    fs.mkdirSync(tree);
    return { base, target, tree };
  }

  it('unlinks a root node_modules junction without touching its target', () => {
    const { base, target, tree } = makeScratch();
    try {
      // 'junction' type is honored on Windows (no admin needed) and ignored
      // elsewhere, where a plain directory symlink is created instead.
      fs.symlinkSync(target, path.join(tree, 'node_modules'), 'junction');
      fs.writeFileSync(path.join(tree, 'regular.txt'), 'keep');

      const removed = unlinkWorktreeRootLinks(tree);

      assert.deepEqual(removed, ['node_modules']);
      assert.equal(fs.existsSync(path.join(tree, 'node_modules')), false);
      assert.equal(fs.existsSync(path.join(tree, 'regular.txt')), true);
      // The whole point: the shared target survives intact.
      assert.equal(fs.readFileSync(path.join(target, 'canary.txt'), 'utf8'), 'canary');
      assert.equal(fs.readFileSync(path.join(target, 'sub', 'deep.txt'), 'utf8'), 'deep');
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('leaves plain files and directories alone, returns [] when no links', () => {
    const { base, tree } = makeScratch();
    try {
      fs.mkdirSync(path.join(tree, 'real-dir'));
      fs.writeFileSync(path.join(tree, 'file.txt'), 'x');
      assert.deepEqual(unlinkWorktreeRootLinks(tree), []);
      assert.equal(fs.existsSync(path.join(tree, 'real-dir')), true);
      assert.equal(fs.existsSync(path.join(tree, 'file.txt')), true);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('returns [] for a missing tree path', () => {
    assert.deepEqual(unlinkWorktreeRootLinks(path.join(os.tmpdir(), 'sdlc-no-such-tree-xyz')), []);
  });
});

describe('classifyStatusForSweep', () => {
  it('empty status → clean, no strays', () => {
    assert.deepEqual(classifyStatusForSweep('', () => 0), { clean: true, strays: [] });
  });

  it('only 0-byte untracked strays → clean-modulo-strays', () => {
    const r = classifyStatusForSweep('?? stray\n?? stray)\n', () => 0);
    assert.equal(r.clean, true);
    assert.deepEqual(r.strays, ['stray', 'stray)']);
  });

  it('an untracked file with content → dirty, no strays', () => {
    assert.deepEqual(classifyStatusForSweep('?? notes.txt\n', () => 42), { clean: false, strays: [] });
  });

  it('a tracked modification → dirty even alongside 0-byte strays', () => {
    assert.deepEqual(classifyStatusForSweep(' M src/x.js\n?? stray\n', () => 0), { clean: false, strays: [] });
  });

  it('an unreadable stray path (sizeOf throws) → dirty', () => {
    const r = classifyStatusForSweep('?? stray\n', () => {
      throw new Error('ENOENT');
    });
    assert.deepEqual(r, { clean: false, strays: [] });
  });

  it('a quoted special-char path → dirty (not cleared)', () => {
    assert.deepEqual(classifyStatusForSweep('?? "wë ird"\n', () => 0), { clean: false, strays: [] });
  });
});

describe('runSdlc worktree-sweep', () => {
  const porcelain = [
    'worktree /x/example-repo',
    'HEAD aaa',
    `branch refs/heads/${DEFAULT_BRANCH}`,
    '',
    'worktree /x/example-repo-wt/500',
    'HEAD bbb',
    'branch refs/heads/feat/500',
    '',
    'worktree /x/example-repo-wt/641',
    'HEAD ccc',
    'branch refs/heads/feat/641',
  ].join('\n');

  const COMMON_DIR = 'rev-parse --path-format=absolute --git-common-dir';
  const COMMON_DIR_REL = 'rev-parse --git-common-dir';

  /**
   * Exec fake that throws for the given arg-join keys (simulates git nonzero exit).
   * The common-dir probe answers the main checkout `/x/example-repo` (made absolute for
   * the running platform, as git prints it) unless overridden.
   */
  function exec(responses = {}, throwKeys = []) {
    const calls = [];
    const all = { [COMMON_DIR]: EXAMPLE_COMMON_DIR, [MAIN_PROBE]: EXAMPLE_MAIN_PROBE, ...responses };
    const fn = (args) => {
      calls.push(args);
      const key = args.join(' ');
      if (throwKeys.includes(key)) throw new Error(`nonzero: ${key}`);
      return all[key] ?? '';
    };
    fn.calls = calls;
    return fn;
  }

  it('removes a clean closed-issue worktree, leaves an active one (with --apply)', () => {
    const git = exec(
      { 'worktree list --porcelain': porcelain },
      [
        `merge-base --is-ancestor feat/500 origin/${DEFAULT_BRANCH}`,
        `merge-base --is-ancestor feat/641 origin/${DEFAULT_BRANCH}`,
      ],
    );
    const gh = exec({
      'pr list --head feat/500 --state merged --json number,headRefOid': '[]',
      'pr list --head feat/641 --state merged --json number,headRefOid': '[]',
      'issue view 500 --json state,labels': '{"state":"CLOSED"}',
      'issue view 641 --json state,labels': '{"state":"OPEN","labels":[]}',
    });
    const logs = [];
    runSdlc(['worktree-sweep', '--apply'], { git, gh, log: (m) => logs.push(m), root: '/x/example-repo' });
    const out = logs.join('\n');
    assert.ok(out.includes('REMOVE /x/example-repo-wt/500 (#500)'));
    assert.ok(out.includes('LEAVE /x/example-repo-wt/641 (#641)'));
    const removes = (p) => (c) => c[0] === 'worktree' && c[1] === 'remove' && c[2] === p;
    const remove500 = JSON.stringify(['worktree', 'remove', '/x/example-repo-wt/500']);
    assert.ok(git.calls.some((c) => JSON.stringify(c) === remove500));
    assert.equal(git.calls.some(removes('/x/example-repo-wt/641')), false);
    assert.ok(git.calls.some((c) => JSON.stringify(c) === JSON.stringify(['worktree', 'prune'])));
  });

  it('without --apply, reports the plan and removes nothing', () => {
    const git = exec(
      { 'worktree list --porcelain': porcelain },
      [
        `merge-base --is-ancestor feat/500 origin/${DEFAULT_BRANCH}`,
        `merge-base --is-ancestor feat/641 origin/${DEFAULT_BRANCH}`,
      ],
    );
    const gh = exec({
      'pr list --head feat/500 --state merged --json number,headRefOid': '[]',
      'pr list --head feat/641 --state merged --json number,headRefOid': '[]',
      'issue view 500 --json state,labels': '{"state":"CLOSED"}',
      'issue view 641 --json state,labels': '{"state":"OPEN","labels":[]}',
    });
    const logs = [];
    runSdlc(['worktree-sweep'], { git, gh, log: (m) => logs.push(m), root: '/x/example-repo' });
    assert.ok(logs.join('\n').includes('run with --apply'));
    assert.equal(git.calls.some((c) => c[0] === 'worktree' && c[1] === 'remove'), false);
  });

  it('clears a 0-byte untracked stray on a done tree, then removes it (--apply)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-sweep-'));
    const wtPath = path.join(tmp, 'example-repo-wt', '500');
    fs.mkdirSync(wtPath, { recursive: true });
    const strayPath = path.join(wtPath, 'stray');
    fs.writeFileSync(strayPath, ''); // 0-byte stray
    try {
      const listPorcelain = [
        `worktree ${tmp}/example-repo`,
        'HEAD aaa',
        `branch refs/heads/${DEFAULT_BRANCH}`,
        '',
        `worktree ${wtPath}`,
        'HEAD bbb',
        'branch refs/heads/feat/500',
      ].join('\n');
      const git = exec(
        {
          [COMMON_DIR]: `${tmp}/example-repo/.git\n`,
          [MAIN_PROBE]: `${tmp}/example-repo/.git\n${tmp}/example-repo\n`,
          'worktree list --porcelain': listPorcelain,
          [`-C ${wtPath} status --porcelain`]: '?? stray\n',
        },
        [`merge-base --is-ancestor feat/500 origin/${DEFAULT_BRANCH}`],
      );
      const gh = exec({
        'pr list --head feat/500 --state merged --json number,headRefOid': '[]',
        'issue view 500 --json state,labels': '{"state":"CLOSED"}',
      });
      const logs = [];
      runSdlc(['worktree-sweep', '--apply'], {
        git,
        gh,
        log: (m) => logs.push(m),
        root: `${tmp}/example-repo`,
      });
      const out = logs.join('\n');
      assert.ok(out.includes(`REMOVE ${wtPath} (#500)`));
      assert.ok(out.includes('cleared 1 0-byte stray'));
      assert.equal(fs.existsSync(strayPath), false);
      assert.ok(git.calls.some((c) => JSON.stringify(c) === JSON.stringify(['worktree', 'remove', wtPath])));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('leaves a done tree whose untracked stray has content (>0 bytes)', () => {
    const git = exec(
      {
        'worktree list --porcelain': porcelain,
        '-C /x/example-repo-wt/641 status --porcelain': '?? notes.txt\n',
        '-C /x/example-repo-wt/500 status --porcelain': '?? notes.txt\n',
      },
      [
        `merge-base --is-ancestor feat/500 origin/${DEFAULT_BRANCH}`,
        `merge-base --is-ancestor feat/641 origin/${DEFAULT_BRANCH}`,
      ],
    );
    const gh = exec({
      'pr list --head feat/500 --state merged --json number,headRefOid': '[]',
      'pr list --head feat/641 --state merged --json number,headRefOid': '[]',
      'issue view 500 --json state,labels': '{"state":"CLOSED"}',
      'issue view 641 --json state,labels': '{"state":"CLOSED"}',
    });
    const logs = [];
    // statSize reports content → not a stray → dirty → left.
    runSdlc(['worktree-sweep', '--apply'], {
      git,
      gh,
      log: (m) => logs.push(m),
      root: '/x/example-repo',
      statSize: () => 42,
    });
    const out = logs.join('\n');
    assert.match(out, /LEAVE \/x\/example-repo-wt\/500 \(#500\).*dirty/);
    assert.equal(git.calls.some((c) => c[1] === 'remove'), false);
  });

  // #101: a branch freshly cut from origin/<DEFAULT_BRANCH> is an ancestor of it,
  // so ancestry alone must not mark it landed unless the branch was pushed.
  describe('fresh never-pushed branch (#101)', () => {
    const one = [
      'worktree /x/example-repo',
      'HEAD aaa',
      `branch refs/heads/${DEFAULT_BRANCH}`,
      '',
      'worktree /x/example-repo-wt/641',
      'HEAD aaa',
      'branch refs/heads/feat/641',
    ].join('\n');
    const REMOTE_REF = 'show-ref --verify --quiet refs/remotes/origin/feat/641';
    const UPSTREAM = 'for-each-ref --format=%(upstream) refs/heads/feat/641';

    function sweep({
      responses = {},
      throwKeys = [],
      prs = '[]',
      state = 'OPEN',
      labels = [],
      ghThrowKeys = [],
      issueRaw,
      tip = '',
    } = {}) {
      const git = exec(
        { 'worktree list --porcelain': one, 'rev-parse refs/heads/feat/641': tip, ...responses },
        throwKeys,
      );
      const gh = exec(
        {
          'pr list --head feat/641 --state merged --json number,headRefOid': prs,
          'issue view 641 --json state,labels': issueRaw ?? JSON.stringify({ state, labels }),
        },
        ghThrowKeys,
      );
      const logs = [];
      runSdlc(['worktree-sweep', '--apply'], { git, gh, log: (m) => logs.push(m), root: '/x/example-repo' });
      const removed = git.calls.some(
        (c) => c[0] === 'worktree' && c[1] === 'remove' && c[2] === '/x/example-repo-wt/641',
      );
      return { out: logs.join('\n'), removed, gh };
    }

    it('leaves a clean commit-less tree for an open issue (upstream origin/<DEFAULT_BRANCH>)', () => {
      const { out, removed } = sweep({
        responses: { [UPSTREAM]: `refs/remotes/origin/${DEFAULT_BRANCH}\n` },
        throwKeys: [REMOTE_REF],
      });
      assert.match(out, /LEAVE \/x\/example-repo-wt\/641 \(#641\) — active/);
      assert.equal(removed, false);
    });

    it('leaves it when the branch has no upstream and the upstream probe fails', () => {
      const { out, removed } = sweep({ throwKeys: [REMOTE_REF, UPSTREAM] });
      assert.match(out, /LEAVE \/x\/example-repo-wt\/641 \(#641\) — active/);
      assert.equal(removed, false);
    });

    it('still removes the fresh tree once its issue is closed', () => {
      const { out, removed } = sweep({
        responses: { [UPSTREAM]: `refs/remotes/origin/${DEFAULT_BRANCH}\n` },
        throwKeys: [REMOTE_REF],
        state: 'CLOSED',
      });
      assert.match(out, /REMOVE \/x\/example-repo-wt\/641 \(#641\) — issue closed/);
      assert.equal(removed, true);
    });

    it('removes an ancestry-merged branch whose remote ref exists', () => {
      const { out, removed } = sweep();
      assert.match(out, /REMOVE \/x\/example-repo-wt\/641 \(#641\) — branch gone\/merged/);
      assert.equal(removed, true);
    });

    it('removes an ancestry-merged branch whose remote is gone but upstream is same-named', () => {
      const { out, removed } = sweep({
        responses: { [UPSTREAM]: 'refs/remotes/origin/feat/641\n' },
        throwKeys: [REMOTE_REF],
      });
      assert.match(out, /REMOVE \/x\/example-repo-wt\/641 \(#641\) — branch gone\/merged/);
      assert.equal(removed, true);
    });

    it('removes a never-tracked ancestor branch when its PR is merged', () => {
      const { out, removed } = sweep({
        responses: { [UPSTREAM]: `refs/remotes/origin/${DEFAULT_BRANCH}\n` },
        throwKeys: [REMOTE_REF],
        prs: `[{"number":9,"headRefOid":"${'a'.repeat(40)}"}]`,
        tip: `${'a'.repeat(40)}\n`,
      });
      assert.match(out, /REMOVE \/x\/example-repo-wt\/641 \(#641\) — branch gone\/merged/);
      assert.equal(removed, true);
    });

    // #112: `pr list --head` matches by branch name only, so a merged PR from an
    // earlier round under the same name must not mark a recut branch landed.
    const TIP = 'a'.repeat(40);
    const OTHER = 'b'.repeat(40);
    const NOT_ANCESTOR = `merge-base --is-ancestor feat/641 origin/${DEFAULT_BRANCH}`;

    it('leaves a recut branch when an older same-name PR is merged at another head (#112)', () => {
      const { out, removed } = sweep({
        throwKeys: [NOT_ANCESTOR],
        prs: `[{"number":9,"headRefOid":"${OTHER}"}]`,
        tip: `${TIP}\n`,
      });
      assert.match(out, /LEAVE \/x\/example-repo-wt\/641 \(#641\) — active/);
      assert.equal(removed, false);
    });

    it('removes a branch whose merged PR head equals the local tip (#112)', () => {
      const { out, removed } = sweep({
        throwKeys: [NOT_ANCESTOR],
        prs: `[{"number":9,"headRefOid":"${TIP}"}]`,
        tip: `${TIP}\n`,
      });
      assert.match(out, /REMOVE \/x\/example-repo-wt\/641 \(#641\) — branch gone\/merged/);
      assert.equal(removed, true);
    });

    it('leaves a fresh recut branch for a reopened issue with an older same-name merged PR (#112)', () => {
      const { out, removed } = sweep({
        responses: { [UPSTREAM]: `refs/remotes/origin/${DEFAULT_BRANCH}\n` },
        throwKeys: [REMOTE_REF],
        prs: `[{"number":9,"headRefOid":"${OTHER}"}]`,
        tip: `${TIP}\n`,
      });
      assert.match(out, /LEAVE \/x\/example-repo-wt\/641 \(#641\) — active/);
      assert.equal(removed, false);
    });

    it('leaves the tree when the merged-PR query fails or returns malformed output (#112)', () => {
      const failed = sweep({
        throwKeys: [NOT_ANCESTOR],
        ghThrowKeys: ['pr list --head feat/641 --state merged --json number,headRefOid'],
        tip: `${TIP}\n`,
      });
      assert.match(failed.out, /LEAVE \/x\/example-repo-wt\/641 \(#641\) — active/);
      assert.equal(failed.removed, false);
      const malformed = sweep({ throwKeys: [NOT_ANCESTOR], prs: 'not json', tip: `${TIP}\n` });
      assert.match(malformed.out, /LEAVE \/x\/example-repo-wt\/641 \(#641\) — active/);
      assert.equal(malformed.removed, false);
    });

    it('leaves the tree when the local tip is unreadable (#112)', () => {
      const { out, removed } = sweep({
        throwKeys: [NOT_ANCESTOR, 'rev-parse refs/heads/feat/641'],
        prs: `[{"number":9,"headRefOid":"${TIP}"}]`,
      });
      assert.match(out, /LEAVE \/x\/example-repo-wt\/641 \(#641\) — active/);
      assert.equal(removed, false);
    });

    it('removes a tree whose local branch ref is gone', () => {
      const { out, removed } = sweep({ throwKeys: ['show-ref --verify --quiet refs/heads/feat/641'] });
      assert.match(out, /REMOVE \/x\/example-repo-wt\/641 \(#641\) — branch gone\/merged/);
      assert.equal(removed, true);
    });

    it('leaves a dirty ancestry-merged tree', () => {
      const { out, removed } = sweep({
        responses: { '-C /x/example-repo-wt/641 status --porcelain': ' M a.txt\n' },
      });
      assert.match(out, /LEAVE \/x\/example-repo-wt\/641 \(#641\) — dirty/);
      assert.equal(removed, false);
    });

    // #113: a pushed branch with no commits of its own looks landed by ancestry;
    // a live sdlc:wip claim on the open issue must still keep its tree.
    it('leaves a pushed zero-commit tree whose issue is open with sdlc:wip (#113)', () => {
      const { out, removed, gh } = sweep({ labels: [{ name: 'sdlc:wip' }] });
      assert.match(
        out,
        /LEAVE \/x\/example-repo-wt\/641 \(#641\) — in use \(issue open with sdlc:wip — live claim\)/,
      );
      assert.equal(removed, false);
      const reads = gh.calls.filter((c) => c[0] === 'issue' && c[1] === 'view' && c[2] === '641');
      assert.deepEqual(reads, [['issue', 'view', '641', '--json', 'state,labels']]);
    });

    it('leaves a branch-gone tree whose issue read throws (#113)', () => {
      const { out, removed } = sweep({
        throwKeys: ['show-ref --verify --quiet refs/heads/feat/641'],
        ghThrowKeys: ['issue view 641 --json state,labels'],
      });
      assert.match(out, /LEAVE \/x\/example-repo-wt\/641 \(#641\) — issue state unreadable — not provably done/);
      assert.equal(removed, false);
    });

    it('leaves a branch-gone tree whose issue read is not JSON (#113)', () => {
      const { out, removed } = sweep({
        throwKeys: ['show-ref --verify --quiet refs/heads/feat/641'],
        issueRaw: 'not json',
      });
      assert.match(out, /LEAVE \/x\/example-repo-wt\/641 \(#641\) — issue state unreadable — not provably done/);
      assert.equal(removed, false);
    });
  });

  it('run from inside an issue worktree, resolves the same root via the main checkout', () => {
    const git = exec(
      { 'worktree list --porcelain': porcelain },
      [
        `merge-base --is-ancestor feat/500 origin/${DEFAULT_BRANCH}`,
        `merge-base --is-ancestor feat/641 origin/${DEFAULT_BRANCH}`,
      ],
    );
    const gh = exec({
      'pr list --head feat/500 --state merged --json number,headRefOid': '[]',
      'pr list --head feat/641 --state merged --json number,headRefOid': '[]',
      'issue view 500 --json state,labels': '{"state":"CLOSED"}',
      'issue view 641 --json state,labels': '{"state":"OPEN","labels":[]}',
    });
    const logs = [];
    // `root` is issue 641's worktree; basename(root) would have been "641".
    runSdlc(['worktree-sweep', '--apply'], {
      git,
      gh,
      log: (m) => logs.push(m),
      root: '/x/example-repo-wt/641',
    });
    const out = logs.join('\n');
    assert.ok(out.includes('REMOVE /x/example-repo-wt/500 (#500)'));
    assert.ok(out.includes('LEAVE /x/example-repo-wt/641 (#641)'));
    const removed = git.calls.filter((c) => c[0] === 'worktree' && c[1] === 'remove');
    assert.deepEqual(removed, [['worktree', 'remove', '/x/example-repo-wt/500']]);
  });

  it('fails closed when the main checkout cannot be resolved: lists and removes nothing', () => {
    for (const { name, responses, throwKeys } of BAD_COMMON_DIRS) {
      const git = exec({ 'worktree list --porcelain': porcelain, ...responses }, throwKeys);
      const gh = exec({
        'issue view 500 --json state,labels': '{"state":"CLOSED"}',
        'issue view 641 --json state,labels': '{"state":"CLOSED"}',
      });
      const logs = [];
      runSdlc(['worktree-sweep', '--apply'], {
        git,
        gh,
        log: (m) => logs.push(m),
        root: '/x/example-repo-wt/641',
      });
      const out = logs.join('\n');
      const refusal =
        /^worktree-sweep: could not resolve the main checkout \(.*\) — removing nothing\.$/m;
      assert.match(out, refusal, name);
      assert.equal(git.calls.some((c) => c[0] === 'worktree' || c[0] === 'fetch'), false, name);
      assert.equal(gh.calls.length, 0, name);
    }
  });

  it('says the layout is unsupported for an absolute common dir that is not <main>/.git', () => {
    const git = exec({
      [COMMON_DIR]: `${path.resolve('/x/gd')}\n`,
      'worktree list --porcelain': porcelain,
    });
    const logs = [];
    const deps = { git, gh: exec(), log: (m) => logs.push(m), root: '/x/gd-wt/1' };
    runSdlc(['worktree-sweep', '--apply'], deps);
    assert.match(logs.join('\n'), /could not resolve the main checkout \(unsupported layout: /);
  });

  it('refuses a separate git dir named .git outside the checkout: no worktree or gh calls (#64)', () => {
    const git = exec({ ...SEPARATE_DOT_GIT, 'worktree list --porcelain': porcelain });
    const gh = exec();
    const logs = [];
    runSdlc(['worktree-sweep', '--apply'], { git, gh, log: (m) => logs.push(m), root: '/x/co' });
    assert.match(logs.join('\n'), /could not resolve the main checkout \(unsupported layout: /);
    assert.equal(git.calls.some((c) => c[0] === 'worktree'), false);
    assert.equal(gh.calls.length, 0);
  });

  it('never matches legacy <repo>-wt-<N> siblings or near-misses under the root', () => {
    const block = (p) => [`worktree ${p}`, 'HEAD eee', 'branch refs/heads/feat/9'].join('\n');
    const list = [
      '/x/example-repo',
      '/x/example-repo-wt-9',
      '/x/example-repo-wt/9x',
      '/x/example-repo-wt/scratch',
      '/x/example-repo-wt/9/nested',
      '/x/other-wt/9',
      '/x/example-repo-wt/09',
      '/x/example-repo-wt/0',
    ].map(block).join('\n\n');
    const git = exec({ 'worktree list --porcelain': list });
    const logs = [];
    const deps = { git, gh: exec(), log: (m) => logs.push(m), root: '/x/example-repo' };
    runSdlc(['worktree-sweep', '--apply'], deps);
    assert.ok(logs.join('\n').includes('worktree-sweep: no issue-scoped worktrees.'));
    assert.equal(git.calls.some((c) => c[0] === 'worktree' && c[1] !== 'list'), false);
  });
});

describe('git-maint dry run vs --apply (#44)', () => {
  const D = DEFAULT_BRANCH;
  /**
   * Fake git for git-maint: `D` is behind `origin/D` (a fast-forward unless
   * `ff` is false); old/1-merged is a true ancestor, old/2-diverged is listed
   * by `--merged` but fails the ancestry re-check; sq/3-squashed is gone
   * upstream with a MERGED PR at its tip, sq/4-unconfirmed has an OPEN PR.
   */
  const maintGit = ({ current = 'feat/9-work', ff = true } = {}) => {
    const merged = `  old/1-merged\n  old/2-diverged\n* ${current}\n  ${D}\n`;
    const responses = {
      'rev-parse --abbrev-ref HEAD': `${current}\n`,
      [`rev-parse ${D}`]: 'aaaaaaaa11112222\n',
      [`rev-parse origin/${D}`]: 'bbbbbbbb33334444\n',
      [`branch --merged ${D}`]: merged,
      [`branch --merged origin/${D}`]: merged,
      'branch -vv':
        '  sq/3-squashed 1234abc [origin/sq/3-squashed: gone] msg\n' +
        '  sq/4-unconfirmed 5678def [origin/sq/4-unconfirmed: gone] msg\n',
      'rev-parse sq/3-squashed': 'c0ffee\n',
      'rev-parse sq/4-unconfirmed': 'deadbeef\n',
    };
    const calls = [];
    const fn = (args) => {
      calls.push(args);
      if (args[0] === 'merge-base' && args[1] === '--is-ancestor') {
        if (args[2] === D && args[3] === `origin/${D}` && !ff) throw new Error('exit 1');
        if (args[2] === 'old/2-diverged') throw new Error('exit 1');
        return '';
      }
      return responses[args.join(' ')] ?? '';
    };
    fn.calls = calls;
    return fn;
  };
  const maintGh = () => fakeExec({
    'pr view sq/3-squashed --json state,headRefOid': JSON.stringify({ state: 'MERGED', headRefOid: 'c0ffee' }),
    'pr view sq/4-unconfirmed --json state,headRefOid': JSON.stringify({ state: 'OPEN', headRefOid: 'deadbeef' }),
    'pr list --state open --json number,title,headRefName,mergeable,reviewDecision,isDraft': '[]',
  });

  it('bare git-maint is a dry run: fetches with prune, reports, mutates nothing', () => {
    const git = maintGit();
    const logs = [];
    runSdlc(['git-maint'], { gh: maintGh(), git, log: (m) => logs.push(m) });
    const out = logs.join('\n');
    assert.deepEqual(git.calls.filter(isMutation), []);
    assert.ok(git.calls.some((c) => c.join(' ') === 'fetch origin --prune'));
    // Prune candidates are computed against the ref D would sit at after the ff.
    assert.ok(git.calls.some((c) => c.join(' ') === `branch --merged origin/${D}`));
    assert.ok(out.includes(`${D} update: would fast-forward aaaaaaaa..bbbbbbbb`), out);
    assert.ok(out.includes('would prune (ancestry-merged): old/1-merged'), out);
    assert.ok(out.includes('would prune (squash-merged): sq/3-squashed'), out);
    assert.ok(out.includes('left (gone upstream, unconfirmed): sq/4-unconfirmed (pr OPEN, tip = head)'), out);
    assert.ok(out.includes('open PRs: none'), out);
    assert.equal(
      logs[logs.length - 1],
      `git-maint: dry run — re-run with --apply to update ${D} and delete the listed branches.`,
    );
    assert.ok(!/^pruned /m.test(out), out);
  });

  it('dry run with the default branch checked out issues no pull', () => {
    const git = maintGit({ current: D });
    runSdlc(['git-maint'], { gh: maintGh(), git, log: () => {} });
    assert.deepEqual(git.calls.filter(isMutation), []);
  });

  it('--apply keeps today\'s behaviour: updates the default branch and deletes the confirmed branches', () => {
    const git = maintGit();
    const logs = [];
    runSdlc(['git-maint', '--apply'], { gh: maintGh(), git, log: (m) => logs.push(m) });
    const out = logs.join('\n');
    const joined = git.calls.map((c) => c.join(' '));
    assert.ok(joined.includes(`fetch origin ${D}:${D}`), JSON.stringify(joined));
    assert.ok(!joined.some((c) => c.startsWith('pull')));
    assert.deepEqual(
      joined.filter((c) => c.startsWith('branch -D')),
      ['branch -D old/1-merged', 'branch -D sq/3-squashed'],
    );
    assert.ok(joined.includes(`branch --merged ${D}`));
    assert.ok(out.includes('pruned (ancestry-merged): old/1-merged'), out);
    assert.ok(out.includes('pruned (squash-merged): sq/3-squashed'), out);
    assert.ok(!out.includes('would '), out);
    assert.ok(!out.includes('dry run'), out);
  });

  it('--apply with the default branch checked out pulls --ff-only', () => {
    const git = maintGit({ current: D });
    runSdlc(['git-maint', '--apply'], { gh: maintGh(), git, log: () => {} });
    assert.ok(git.calls.some((c) => c.join(' ') === `pull --ff-only origin ${D}`));
  });

  it('dry run, not a fast-forward: reports the skip and computes candidates against the local branch', () => {
    const git = maintGit({ ff: false });
    const logs = [];
    runSdlc(['git-maint'], { gh: maintGh(), git, log: (m) => logs.push(m) });
    const joined = git.calls.map((c) => c.join(' '));
    assert.ok(logs.includes(`${D} update: would skip (not a fast-forward)`), logs.join('\n'));
    assert.ok(joined.includes(`branch --merged ${D}`));
    assert.ok(!joined.includes(`branch --merged origin/${D}`));
    assert.deepEqual(git.calls.filter(isMutation), []);
  });

  /** maintGit plus a case-twin `FIX/17-x` listed merged and gone, and a worktree-list answer. */
  const twinGit = ({ worktreeList }) => {
    const base = maintGit();
    const calls = [];
    const fn = (args) => {
      const key = args.join(' ');
      if (key === 'worktree list --porcelain') {
        calls.push(args);
        if (worktreeList instanceof Error) throw worktreeList;
        return worktreeList;
      }
      if (key === `branch --merged ${D}` || key === `branch --merged origin/${D}`) {
        calls.push(args);
        return `  old/1-merged\n  FIX/17-x\n* feat/9-work\n  ${D}\n`;
      }
      if (key === 'branch -vv') {
        calls.push(args);
        return '  sq/3-squashed 1234abc [origin/sq/3-squashed: gone] msg\n' +
          '  FIX/18-y 9999aaa [origin/FIX/18-y: gone] msg\n';
      }
      if (key === 'rev-parse FIX/18-y') {
        calls.push(args);
        return '9999aaa\n';
      }
      const out = base(args);
      calls.push(args);
      return out;
    };
    fn.calls = calls;
    return fn;
  };
  const twinGh = () => fakeExec({
    'pr view sq/3-squashed --json state,headRefOid': JSON.stringify({ state: 'MERGED', headRefOid: 'c0ffee' }),
    'pr view FIX/18-y --json state,headRefOid': JSON.stringify({ state: 'MERGED', headRefOid: '9999aaa' }),
    'pr list --state open --json number,title,headRefName,mergeable,reviewDecision,isDraft': '[]',
  });
  const held = [
    'worktree /x/example-repo', 'HEAD aaa', 'branch refs/heads/feat/9-work', '',
    'worktree /x/example-repo-wt/17', 'HEAD bbb', 'branch refs/heads/fix/17-x', '',
    'worktree /x/example-repo-wt/18', 'HEAD ccc', 'branch refs/heads/fix/18-y', '',
  ].join('\n');

  it('--apply never deletes a case-folded twin of a worktree-held branch (#103)', () => {
    const git = twinGit({ worktreeList: held });
    const logs = [];
    runSdlc(['git-maint', '--apply'], { gh: twinGh(), git, log: (m) => logs.push(m) });
    const deletes = git.calls.map((c) => c.join(' ')).filter((c) => c.startsWith('branch -D'));
    assert.deepEqual(deletes, ['branch -D old/1-merged', 'branch -D sq/3-squashed']);
  });

  it('dry run lists no case-folded twin of a worktree-held branch (#103)', () => {
    const git = twinGit({ worktreeList: held });
    const logs = [];
    runSdlc(['git-maint'], { gh: twinGh(), git, log: (m) => logs.push(m) });
    const out = logs.join('\n');
    assert.ok(out.includes('would prune (ancestry-merged): old/1-merged\n'), out);
    assert.ok(!/FIX\/1[78]/.test(out), out);
  });

  it('--apply skips both prune passes when the worktree list cannot be read (#103)', () => {
    const git = twinGit({ worktreeList: new Error('fatal: boom\nmore') });
    const logs = [];
    runSdlc(['git-maint', '--apply'], { gh: twinGh(), git, log: (m) => logs.push(m) });
    assert.deepEqual(git.calls.filter((c) => c[0] === 'branch' && c[1] === '-D'), []);
    assert.ok(logs.includes('pruned: skipped (worktree list unavailable — fatal: boom)'), logs.join('\n'));
    assert.ok(logs.includes('open PRs: none'), logs.join('\n'));
  });

  it('dry run reports the skip when the worktree list cannot be read (#103)', () => {
    const git = twinGit({ worktreeList: new Error('fatal: boom') });
    const logs = [];
    runSdlc(['git-maint'], { gh: twinGh(), git, log: (m) => logs.push(m) });
    assert.ok(logs.includes('would prune: skipped (worktree list unavailable — fatal: boom)'), logs.join('\n'));
    assert.ok(!logs.some((l) => l.startsWith('would prune (')), logs.join('\n'));
    assert.equal(
      logs[logs.length - 1],
      `git-maint: dry run — re-run with --apply to update ${D} and delete the listed branches.`,
    );
  });
});
