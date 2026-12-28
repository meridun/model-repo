import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import fs from 'fs';

import {
  DEFAULT_BRANCH,
  SdlcError,
  runSdlc,
  findWorktreeFor,
  resolveMainCheckout,
  unlinkWorktreeRootLinks,
  linkWorktreeNodeModules,
  isIssueBranch,
} from '../sdlc/bindings/gh-issue/sdlc.mjs';
import {
  fakeExec,
  EXAMPLE_COMMON_DIR,
  MAIN_PROBE,
  EXAMPLE_MAIN_PROBE,
  SEPARATE_DOT_GIT,
  BAD_COMMON_DIRS,
} from './sdlc-helpers.mjs';

describe('linkWorktreeNodeModules (#17 — creation half of the junction convention)', () => {
  function makeScratch({ withSource = true } = {}) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-wt-link-'));
    const root = path.join(base, 'main');
    fs.mkdirSync(root);
    if (withSource) {
      fs.mkdirSync(path.join(root, 'node_modules', '.bin'), { recursive: true });
      fs.writeFileSync(path.join(root, 'node_modules', 'canary.txt'), 'canary');
    }
    const tree = path.join(base, 'wt');
    fs.mkdirSync(tree);
    return { base, root, tree };
  }

  it('links node_modules to the main checkout install and reports linked', () => {
    const { base, root, tree } = makeScratch();
    try {
      const logs = [];
      assert.equal(linkWorktreeNodeModules(root, tree, (m) => logs.push(m)), 'linked');
      const link = path.join(tree, 'node_modules');
      assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
      assert.equal(fs.readFileSync(path.join(link, 'canary.txt'), 'utf8'), 'canary');
      assert.ok(logs.some((m) => m.includes('junction ->')));
      // Round-trip with the teardown twin: unlink removes the link, not the target.
      assert.deepEqual(unlinkWorktreeRootLinks(tree), ['node_modules']);
      assert.equal(fs.existsSync(path.join(root, 'node_modules', 'canary.txt')), true);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('reports no-source (and creates nothing) when the main checkout has no node_modules', () => {
    const { base, root, tree } = makeScratch({ withSource: false });
    try {
      assert.equal(linkWorktreeNodeModules(root, tree), 'no-source');
      assert.throws(() => fs.lstatSync(path.join(tree, 'node_modules')));
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('leaves a real node_modules directory alone and reports exists', () => {
    const { base, root, tree } = makeScratch();
    try {
      fs.mkdirSync(path.join(tree, 'node_modules'));
      fs.writeFileSync(path.join(tree, 'node_modules', 'own.txt'), 'own');
      assert.equal(linkWorktreeNodeModules(root, tree), 'exists');
      assert.equal(fs.lstatSync(path.join(tree, 'node_modules')).isSymbolicLink(), false);
      assert.equal(fs.existsSync(path.join(tree, 'node_modules', 'own.txt')), true);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('regression: a dangling junction counts as present (lstat, not existsSync)', () => {
    const { base, root, tree } = makeScratch();
    try {
      const gone = path.join(base, 'deleted-install');
      fs.mkdirSync(gone);
      fs.symlinkSync(gone, path.join(tree, 'node_modules'), 'junction');
      fs.rmSync(gone, { recursive: true, force: true });
      assert.equal(fs.existsSync(path.join(tree, 'node_modules')), false); // the trap
      // Must not throw EEXIST and must not replace the dangling link.
      assert.equal(linkWorktreeNodeModules(root, tree), 'exists');
      assert.equal(fs.lstatSync(path.join(tree, 'node_modules')).isSymbolicLink(), true);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('reports error without throwing when the link cannot be created', () => {
    const { base, root } = makeScratch();
    try {
      const missingTree = path.join(base, 'no-such-wt');
      const logs = [];
      assert.equal(linkWorktreeNodeModules(root, missingTree, (m) => logs.push(m)), 'error');
      assert.ok(logs.some((m) => m.includes('could not link')));
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('resolveMainCheckout (strict, for worktree / worktree-sweep)', () => {
  const answer = (out) => () => out;
  const COMMON = 'rev-parse --path-format=absolute --git-common-dir';
  /**
   * Keyed fake: `common` answers the common-dir probe, `probe` the cross-check probe
   * (a string, or an Error to throw). Records every call.
   */
  const keyed = (common, probe) => {
    const calls = [];
    const fn = (args) => {
      const key = args.join(' ');
      calls.push(key);
      if (key === COMMON) return common;
      if (key === MAIN_PROBE) {
        if (probe instanceof Error) throw probe;
        return probe;
      }
      return '';
    };
    fn.calls = calls;
    return fn;
  };
  /** Keyed fake for a plain main checkout: git dir is `common`, top level its parent. */
  const mainAt = (common, top) => keyed(common, `${common.trim()}\n${top}\n`);

  it('accepts exactly one absolute <main>/.git line (posix and win32)', () => {
    assert.deepEqual(resolveMainCheckout(mainAt('/x/acme/.git\n', '/x/acme'), 'linux'), {
      root: '/x/acme',
    });
    assert.deepEqual(resolveMainCheckout(mainAt('C:/work/acme/.git\n', 'C:/work/acme'), 'win32'), {
      root: 'C:\\work\\acme',
    });
    const backslash = mainAt('c:\\work\\acme\\.git\r\n', 'c:/work/acme');
    assert.deepEqual(resolveMainCheckout(backslash, 'win32'), { root: 'c:\\work\\acme' });
    const unc = mainAt('//srv/share/acme/.git\n', '//srv/share/acme');
    assert.deepEqual(resolveMainCheckout(unc, 'win32'), { root: '\\\\srv\\share\\acme' });
  });

  it('refuses a separate git dir named .git outside its checkout (#64, posix and win32)', () => {
    const posix = keyed('/x/elsewhere/.git\n', '/x/elsewhere/.git\n/x/co\n');
    const r = resolveMainCheckout(posix, 'linux');
    assert.match(r.error ?? '', /^unsupported layout: .*separate git dir/);
    assert.equal(r.root, undefined);
    const win = keyed('C:/x/elsewhere/.git\n', 'C:/x/elsewhere/.git\nC:/x/co\n');
    const w = resolveMainCheckout(win, 'win32');
    assert.match(w.error ?? '', /^unsupported layout: .*separate git dir/);
    assert.equal(w.root, undefined);
  });

  it('accepts a main checkout whose probes differ only in drive case and separators (win32)', () => {
    const git = keyed('C:/work/acme/.git\n', 'c:\\work\\acme\\.git\r\nc:\\Work\\ACME\r\n');
    assert.deepEqual(resolveMainCheckout(git, 'win32'), { root: 'C:\\work\\acme' });
    // posix compares exactly: a case mismatch there is a different directory.
    const posix = keyed('/x/acme/.git\n', '/x/acme/.git\n/x/ACME\n');
    assert.match(resolveMainCheckout(posix, 'linux').error ?? '', /^unsupported layout/);
  });

  it('resolves an issue worktree to the main checkout (posix and win32)', () => {
    const posix = keyed('/x/acme/.git\n', '/x/acme/.git/worktrees/5\n/x/acme-wt/5\n');
    assert.deepEqual(resolveMainCheckout(posix, 'linux'), { root: '/x/acme' });
    const win = keyed('C:/x/acme/.git\n', 'c:/X/acme/.git/worktrees/5\nC:/x/acme-wt/5\n');
    assert.deepEqual(resolveMainCheckout(win, 'win32'), { root: 'C:\\x\\acme' });
  });

  it('refuses a linked worktree whose git dir is not under <common>/worktrees', () => {
    for (const gitDir of ['/x/acme/.git/modules/5', '/x/other/.git/worktrees/5', '/x/acme/.git/worktrees']) {
      const git = keyed('/x/acme/.git\n', `${gitDir}\n/x/acme-wt/5\n`);
      assert.match(resolveMainCheckout(git, 'linux').error ?? '', /^unsupported layout/, gitDir);
    }
  });

  it('refuses a throwing, wrong-length or relative cross-check probe, with no further calls', () => {
    const cases = [
      [new Error('fatal: this operation must be run in a work tree\nmore'), 'linux'],
      ['/x/acme/.git\n', 'linux'],
      ['/x/acme/.git\n/x/acme\n/x/extra\n', 'linux'],
      ['', 'linux'],
      ['.git\n/x/acme\n', 'linux'],
      ['/x/acme/.git\n../acme\n', 'linux'],
      ['/x/acme/.git\n/x/acme\n', 'win32'], // rooted but driveless: not absolute on win32
    ];
    for (const [probe, platform] of cases) {
      const common = platform === 'win32' ? 'C:/x/acme/.git\n' : '/x/acme/.git\n';
      const git = keyed(common, probe);
      const r = resolveMainCheckout(git, platform);
      assert.ok(r.error && !r.root, `${String(probe)} on ${platform}`);
      assert.deepEqual(git.calls, [COMMON, MAIN_PROBE], String(probe));
    }
    const thrown = resolveMainCheckout(keyed('/x/acme/.git\n', new Error('boom\nmore')), 'linux');
    assert.equal(thrown.error, 'git rev-parse --git-dir --show-toplevel failed: boom');
  });

  it('refuses relative, multi-line, fatal and empty output', () => {
    for (const [out, platform] of [
      ['.git\n', 'linux'],
      ['../.git\n', 'linux'],
      ['fatal: whatever\n', 'linux'],
      ['--path-format=absolute\n.git\n', 'linux'],
      ['/x/acme/.git\n/y/.git\n', 'linux'],
      ['', 'linux'],
      ['/x/acme/.git\n', 'win32'], // rooted but driveless: not absolute on win32
      ['C:/work/acme/.git\n', 'linux'],
    ]) {
      const r = resolveMainCheckout(answer(out), platform);
      assert.ok(r.error && !r.root, `${JSON.stringify(out)} on ${platform}`);
    }
  });

  it('refuses separate-git-dir, submodule and bare layouts as unsupported', () => {
    for (const out of ['/x/gd\n', '/x/super/.git/modules/lib\n', '/x/repo.git\n', '/.git\n']) {
      const r = resolveMainCheckout(answer(out), 'linux');
      assert.match(r.error, /^unsupported layout: .* is not <main checkout>\/\.git/, out);
    }
    const r = resolveMainCheckout(answer('C:/x/super/.git/modules/lib\n'), 'win32');
    assert.match(r.error, /^unsupported layout/);
  });

  it('reports a throwing probe, never falling back to the relative form', () => {
    const calls = [];
    const git = (args) => {
      calls.push(args.join(' '));
      if (args.includes('--path-format=absolute')) throw new Error('unknown option\nmore');
      return '../.git\n';
    };
    const r = resolveMainCheckout(git, 'linux');
    assert.equal(r.error, 'git rev-parse --git-common-dir failed: unknown option');
    assert.deepEqual(calls, ['rev-parse --path-format=absolute --git-common-dir']);
  });
});

describe('runSdlc worktree', () => {
  const COMMON_DIR = 'rev-parse --path-format=absolute --git-common-dir';
  const expected = path.join(path.resolve('/x/example-repo', '..', 'example-repo-wt'), '7');

  for (const root of ['/x/example-repo', '/x/example-repo-wt/36']) {
    it(`reuses an existing branch at <parent>/<repo>-wt/<issue> (root ${root})`, () => {
      const git = fakeExec({
        [COMMON_DIR]: EXAMPLE_COMMON_DIR,
        [MAIN_PROBE]: EXAMPLE_MAIN_PROBE,
        'branch --list feat/7-x': '  feat/7-x\n',
      });
      const logs = [];
      runSdlc(['worktree', '7', 'feat/7-x'], { git, log: (m) => logs.push(m), root });
      const add = ['worktree', 'add', expected, 'feat/7-x'];
      assert.ok(git.calls.some((c) => JSON.stringify(c) === JSON.stringify(add)));
      assert.ok(logs.includes(`worktree: ${expected} (branch feat/7-x)`));
    });

    it(`creates a new branch off origin/${DEFAULT_BRANCH} at the same path (root ${root})`, () => {
      const git = fakeExec({ [COMMON_DIR]: EXAMPLE_COMMON_DIR, [MAIN_PROBE]: EXAMPLE_MAIN_PROBE });
      runSdlc(['worktree', '7', 'fix/7-x'], { git, log: () => {}, root });
      const add = ['worktree', 'add', '-b', 'fix/7-x', expected, `origin/${DEFAULT_BRANCH}`];
      assert.ok(git.calls.some((c) => JSON.stringify(c) === JSON.stringify(add)));
    });
  }

  it('links node_modules from the MAIN checkout even when run from an issue worktree', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-wt-cmd-'));
    try {
      const main = path.join(base, 'acme');
      fs.mkdirSync(path.join(main, 'node_modules'), { recursive: true });
      fs.writeFileSync(path.join(main, 'node_modules', 'canary.txt'), 'canary');
      const target = path.join(base, 'acme-wt', '12');
      // Stand in for `git worktree add`: create the tree when asked to.
      const git = (args) => {
        if (args.join(' ') === COMMON_DIR) return `${path.join(main, '.git')}\n`;
        if (args.join(' ') === MAIN_PROBE) return `${path.join(main, '.git')}\n${main}\n`;
        if (args[0] === 'worktree' && args[1] === 'add') {
          fs.mkdirSync(args.at(-2), { recursive: true });
        }
        return '';
      };
      const logs = [];
      const fromWorktree = path.join(base, 'acme-wt', '5');
      runSdlc(['worktree', '12', 'feat/12-x'], { git, log: (m) => logs.push(m), root: fromWorktree });
      assert.ok(logs.includes(`worktree: ${target} (branch feat/12-x)`));
      const link = path.join(target, 'node_modules');
      assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
      assert.equal(fs.readFileSync(path.join(link, 'canary.txt'), 'utf8'), 'canary');
      assert.equal(unlinkWorktreeRootLinks(target).length, 1);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('refuses when the main checkout cannot be resolved, before any fetch or worktree add', () => {
    for (const { name, responses, throwKeys } of BAD_COMMON_DIRS) {
      const calls = [];
      const git = (args) => {
        calls.push(args);
        const key = args.join(' ');
        if (throwKeys.includes(key)) throw new Error(`nonzero: ${key}`);
        return responses[key] ?? '';
      };
      assert.throws(
        () => runSdlc(['worktree', '33', 'feat/33-x'], { git, log: () => {}, root: '/x/example-repo' }),
        (err) =>
          err instanceof SdlcError && /could not resolve the main checkout/.test(err.message),
        name,
      );
      assert.equal(calls.some((c) => c[0] === 'worktree' || c[0] === 'fetch'), false, name);
    }
  });

  it('names an unsupported layout (separate git dir / submodule) in the refusal', () => {
    const submodule = path.join(path.resolve('/x/super'), '.git', 'modules', 'lib');
    for (const dir of [path.resolve('/x/gd'), submodule]) {
      const git = fakeExec({ [COMMON_DIR]: `${dir}\n` });
      assert.throws(
        () => runSdlc(['worktree', '33', 'feat/33-x'], { git, log: () => {}, root: '/x/example-repo' }),
        /could not resolve the main checkout \(unsupported layout: /,
      );
    }
  });

  it('refuses a separate git dir named .git outside the checkout, before any fetch (#64)', () => {
    const git = fakeExec({ ...SEPARATE_DOT_GIT });
    assert.throws(
      () => runSdlc(['worktree', '33', 'feat/33-x'], { git, log: () => {}, root: '/x/co' }),
      (err) =>
        err instanceof SdlcError &&
        /could not resolve the main checkout \(unsupported layout: /.test(err.message),
    );
    assert.equal(git.calls.some((c) => c[0] === 'worktree' || c[0] === 'fetch'), false);
  });

  it('refuses a non-canonical issue number before touching git', () => {
    for (const arg of ['021', '0', '00', '#07']) {
      const git = fakeExec({ [COMMON_DIR]: EXAMPLE_COMMON_DIR, [MAIN_PROBE]: EXAMPLE_MAIN_PROBE });
      assert.throws(
        () => runSdlc(['worktree', arg], { git, log: () => {}, root: '/x/example-repo' }),
        (err) => err instanceof SdlcError && /without leading zeros, got "/.test(err.message),
        arg,
      );
      assert.equal(git.calls.length, 0, arg);
    }
  });

  it('refuses a missing branch before touching git, naming the <type>/<N>-<slug> form (#83)', () => {
    for (const args of [['worktree', '83'], ['worktree', '83', '']]) {
      const git = fakeExec({ [COMMON_DIR]: EXAMPLE_COMMON_DIR, [MAIN_PROBE]: EXAMPLE_MAIN_PROBE });
      assert.throws(
        () => runSdlc(args, { git, log: () => {}, root: '/x/example-repo' }),
        (err) =>
          err instanceof SdlcError &&
          /a branch is required/.test(err.message) &&
          err.message.includes('<type>/83-<slug>') &&
          typeof err.next === 'string' &&
          err.next.includes('sdlc worktree 83 <type>/83-<slug>'),
        JSON.stringify(args),
      );
      assert.equal(git.calls.length, 0, JSON.stringify(args));
    }
  });

  it('refuses a branch that does not match <type>/<N>-<slug> before touching git (#83)', () => {
    for (const branch of ['feat/83', 'feat/84-x', 'feat/830-x', '-b/83-x']) {
      const git = fakeExec({ [COMMON_DIR]: EXAMPLE_COMMON_DIR, [MAIN_PROBE]: EXAMPLE_MAIN_PROBE });
      assert.throws(
        () => runSdlc(['worktree', '83', branch], { git, log: () => {}, root: '/x/example-repo' }),
        (err) =>
          err instanceof SdlcError &&
          err.message.includes(`branch "${branch}" does not match <type>/83-<slug> for #83`) &&
          typeof err.next === 'string' &&
          err.next.includes('sdlc worktree 83 <type>/83-<slug>'),
        branch,
      );
      assert.equal(git.calls.length, 0, branch);
    }
  });

  it('refuses a name git ref rules reject before any git call (#103)', () => {
    for (const branch of ['fix/13-a..b', 'fix/13-a.lock', 'fix./13-x']) {
      const git = fakeExec({ [COMMON_DIR]: EXAMPLE_COMMON_DIR, [MAIN_PROBE]: EXAMPLE_MAIN_PROBE });
      assert.throws(
        () => runSdlc(['worktree', '13', branch], { git, log: () => {}, root: '/x/example-repo' }),
        (err) => err instanceof SdlcError && typeof err.next === 'string' && err.next.length > 0,
        branch,
      );
      assert.equal(git.calls.length, 0, branch);
    }
  });

  it('a mixed-case refusal states the lower-case rule (#103)', () => {
    const git = fakeExec({});
    assert.throws(
      () => runSdlc(['worktree', '12', 'fix/12-Windows-fix'], { git, log: () => {}, root: '/x/example-repo' }),
      (err) => err instanceof SdlcError && /lower-case/.test(`${err.message}\n${err.next}`),
    );
    assert.equal(git.calls.length, 0);
  });

  describe('repeat call on an existing tree (#103)', () => {
    const block = (p, ...lines) => [`worktree ${p}`, 'HEAD aaa', ...lines, ''].join('\n');
    const mainBlock = block(path.resolve('/x/example-repo'), `branch refs/heads/${DEFAULT_BRANCH}`);
    const gitWith = (porcelain) => fakeExec({
      [COMMON_DIR]: EXAMPLE_COMMON_DIR, [MAIN_PROBE]: EXAMPLE_MAIN_PROBE, 'worktree list --porcelain': porcelain,
    });
    const untouched = (git) =>
      assert.equal(git.calls.some((c) => c[0] === 'fetch' || (c[0] === 'worktree' && c[1] === 'add')), false);
    const run = (git, existing = []) => {
      const logs = [];
      runSdlc(['worktree', '7', 'feat/7-x'], {
        git, log: (m) => logs.push(m), root: '/x/example-repo',
        files: { existsSync: (p) => existing.includes(p) },
      });
      return logs;
    };

    it('is a no-op when the tree is registered on the requested branch and present', () => {
      const git = gitWith(`${mainBlock}\n${block(expected, 'branch refs/heads/feat/7-x')}`);
      const logs = run(git, [expected]);
      untouched(git);
      assert.ok(logs.includes(`worktree: ${expected} (branch feat/7-x) already present — nothing to do`), logs.join('\n'));
    });

    it('refuses, naming git worktree prune, when the registered tree\'s directory is missing', () => {
      const git = gitWith(`${mainBlock}\n${block(expected, 'branch refs/heads/feat/7-x', 'prunable gitdir file points to non-existent location')}`);
      assert.throws(
        () => run(git, []),
        (err) => err instanceof SdlcError && /git worktree prune/.test(err.next ?? ''),
      );
      untouched(git);
    });

    it('refuses when the tree is on another branch or detached', () => {
      for (const extra of ['branch refs/heads/fix/7-other', 'detached']) {
        const git = gitWith(`${mainBlock}\n${block(expected, extra)}`);
        assert.throws(
          () => run(git, [expected]),
          (err) => err instanceof SdlcError && /already exists on/.test(err.message) && Boolean(err.next),
          extra,
        );
        untouched(git);
      }
    });

    it('refuses when the branch is checked out in another worktree, case-folded', () => {
      const elsewhere = path.resolve('/x/other-place');
      for (const held of ['feat/7-x', 'FEAT/7-X']) {
        const git = gitWith(`${mainBlock}\n${block(elsewhere, `branch refs/heads/${held}`)}`);
        assert.throws(
          () => run(git, []),
          (err) => err instanceof SdlcError && err.message.includes(elsewhere) && /lost claim race/.test(err.next ?? ''),
          held,
        );
        untouched(git);
      }
    });

    it('refuses when the path exists but is not a registered worktree', () => {
      const git = gitWith(mainBlock);
      assert.throws(
        () => run(git, [expected]),
        (err) => err instanceof SdlcError && /not a registered worktree/.test(err.message) && Boolean(err.next),
      );
      untouched(git);
    });

    it('refuses when the worktree list cannot be read', () => {
      const calls = [];
      const git = (args) => {
        calls.push(args);
        const key = args.join(' ');
        if (key === 'worktree list --porcelain') throw new Error('fatal: nope');
        return { [COMMON_DIR]: EXAMPLE_COMMON_DIR, [MAIN_PROBE]: EXAMPLE_MAIN_PROBE }[key] ?? '';
      };
      git.calls = calls;
      assert.throws(() => run(git, []), (err) => err instanceof SdlcError && Boolean(err.next));
      untouched(git);
    });
  });

  it('findWorktreeFor classifies the target tree and a branch held elsewhere (#103)', () => {
    const mainRoot = path.resolve('/x/example-repo');
    const t7 = path.join(path.resolve('/x/example-repo-wt'), '7');
    const por = (...blocks) => blocks.map((b) => [...b, ''].join('\n')).join('\n');
    const main = [`worktree ${mainRoot}`, 'HEAD a', `branch refs/heads/${DEFAULT_BRANCH}`];
    assert.deepEqual(findWorktreeFor(por(main), mainRoot, 7, 'feat/7-x'), { kind: 'none' });
    assert.deepEqual(
      findWorktreeFor(por(main, [`worktree ${t7}`, 'HEAD b', 'branch refs/heads/feat/7-x']), mainRoot, 7, 'feat/7-x'),
      { kind: 'same', path: t7 },
    );
    assert.deepEqual(
      findWorktreeFor(por(main, [`worktree ${t7}`, 'HEAD b', 'branch refs/heads/feat/7-y']), mainRoot, 7, 'feat/7-x'),
      { kind: 'other-branch', path: t7, branch: 'feat/7-y' },
    );
    assert.deepEqual(
      findWorktreeFor(por(main, [`worktree ${t7}`, 'HEAD b', 'detached']), mainRoot, 7, 'feat/7-x'),
      { kind: 'detached', path: t7 },
    );
    assert.deepEqual(
      findWorktreeFor(por(main, ['worktree /x/y', 'HEAD b', 'branch refs/heads/Feat/7-X']), mainRoot, 7, 'feat/7-x'),
      { kind: 'held-elsewhere', path: '/x/y', branch: 'Feat/7-X' },
    );
  });

  it('masks control characters in a refused branch name (#83)', () => {
    const git = fakeExec({});
    assert.throws(
      () => runSdlc(['worktree', '83', 'feat/83\nx'], { git, log: () => {}, root: '/x/example-repo' }),
      (err) => err instanceof SdlcError && !err.message.includes('\n') && err.message.includes('"feat/83 x"'),
    );
    assert.equal(git.calls.length, 0);
  });

  it('creates <WORKTREE_ROOT>/83 on a conforming branch (#83)', () => {
    const git = fakeExec({ [COMMON_DIR]: EXAMPLE_COMMON_DIR, [MAIN_PROBE]: EXAMPLE_MAIN_PROBE });
    const logs = [];
    runSdlc(['worktree', '83', 'feat/83-worktree-branch'], {
      git, log: (m) => logs.push(m), root: '/x/example-repo',
    });
    const target = path.join(path.resolve('/x/example-repo', '..', 'example-repo-wt'), '83');
    const add = ['worktree', 'add', '-b', 'feat/83-worktree-branch', target, `origin/${DEFAULT_BRANCH}`];
    assert.ok(git.calls.some((c) => JSON.stringify(c) === JSON.stringify(add)));
    assert.ok(logs.includes(`worktree: ${target} (branch feat/83-worktree-branch)`));
  });
});

describe('isIssueBranch (#83)', () => {
  it('accepts <type>/<N>-<slug> for exactly that issue', () => {
    for (const name of ['feat/83-worktree-branch', 'fix/83-x', 'docs/83-design', 'chore/83-a.b_c-d']) {
      assert.equal(isIssueBranch(name, 83), true, name);
      assert.equal(isIssueBranch(name, '83'), true, name);
    }
  });

  it('rejects anything else', () => {
    for (const name of [
      'feat/83', 'feat/84-x', 'feat/830-x', '83-x', 'feat/83-', 'feat/83-a/b', '-x/83-y',
      'feat/83-a b', 'feat/83--x', '/83-x', 'a/b/83-x', 'feat/083-x', 'feat/83-x\n', '', undefined, null, 83,
    ]) {
      assert.equal(isIssueBranch(name, 83), false, JSON.stringify(name));
    }
  });
});

describe('isIssueBranch lower-case and git ref rules (#103)', () => {
  it('rejects any upper-case letter, in the type or the slug', () => {
    assert.equal(isIssueBranch('fix/12-x', 12), true);
    for (const name of ['FIX/12-x', 'Fix/12-x', 'fix/12-X', 'fix/12-Windows-fix']) {
      assert.equal(isIssueBranch(name, 12), false, name);
    }
  });

  it('rejects names git ref rules reject: `..`, a `.lock` component, a component ending `.`', () => {
    for (const name of [
      'fix/12-a..b', 'fix/12-a.lock', 'fix.lock/12-x', 'fix/12-a.', 'fix./12-x', 'fix/12-a@{b',
      'fix/12-a~1', 'fix/12-a^', 'fix/12-a:b',
    ]) {
      assert.equal(isIssueBranch(name, 12), false, name);
    }
  });

  it('still accepts dots that git allows', () => {
    for (const name of ['fix/12-x', 'fix/12-a.b', 'fix/12-a.lockfile', 'chore.x/12-a_b-c']) {
      assert.equal(isIssueBranch(name, 12), true, name);
    }
  });
});
