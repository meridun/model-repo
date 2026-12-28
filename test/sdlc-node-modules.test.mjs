import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import fs from 'fs';

import {
  runSdlc,
  planNodeModulesRefresh,
  mainCheckoutRoot,
  INSTALL_STAMP_PATH,
} from '../sdlc/bindings/gh-issue/sdlc.mjs';
import {
  fakeExec,
} from './sdlc-helpers.mjs';

describe('planNodeModulesRefresh / node-modules (shared install drift)', () => {
  it('no drift: the lockfile hash matches the stamp, so no install churn', () => {
    const plan = planNodeModulesRefresh({ lockHash: 'a'.repeat(64), stampHash: 'a'.repeat(64), apply: true });
    assert.equal(plan.action, 'none');
    assert.equal(plan.reason, 'current');
    assert.ok(plan.message.includes('node-modules: current (lock aaaaaaaa)'));
  });

  it('drift with --apply: installs', () => {
    const plan = planNodeModulesRefresh({ lockHash: 'b'.repeat(64), stampHash: 'a'.repeat(64), apply: true });
    assert.equal(plan.action, 'install');
    assert.equal(plan.reason, 'drift');
    assert.ok(plan.drift.includes('aaaaaaaa'));
    assert.ok(plan.drift.includes('bbbbbbbb'));
  });

  it('a missing stamp counts as drift — the one-time self-heal on a fresh or wiped node_modules', () => {
    const plan = planNodeModulesRefresh({ lockHash: 'b'.repeat(64), stampHash: null, apply: true });
    assert.equal(plan.action, 'install');
    assert.ok(plan.drift.includes('none'));
  });

  it('never installs over human dependency WIP in the main checkout', () => {
    const plan = planNodeModulesRefresh({
      lockHash: 'b'.repeat(64),
      stampHash: 'a'.repeat(64),
      dirtyDepFiles: ['package-lock.json'],
      apply: true,
    });
    assert.equal(plan.action, 'skip');
    assert.equal(plan.reason, 'dirty');
    assert.ok(plan.message.includes('package-lock.json dirty in main checkout'));
  });

  it('drift without --apply previews, like every other mutator', () => {
    const plan = planNodeModulesRefresh({ lockHash: 'b'.repeat(64), stampHash: 'a'.repeat(64) });
    assert.equal(plan.action, 'plan');
    assert.ok(plan.message.includes('would install'));
    assert.ok(plan.message.includes('dry run'));
  });

  it('an unreadable lockfile is a skip, not a guessed install', () => {
    const plan = planNodeModulesRefresh({ lockHash: null, apply: true });
    assert.equal(plan.action, 'skip');
    assert.equal(plan.reason, 'no-lockfile');
  });

  describe('runSdlc node-modules', () => {
    /**
     * A throwaway main checkout: .git dir, a lockfile, and an empty node_modules
     * (omitted with `{ nodeModules: false }`, as after a zero-dependency install).
     */
    const makeMain = (lockBody = '{"lockfileVersion":3}', { nodeModules = true } = {}) => {
      const main = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-node-modules-test-'));
      fs.mkdirSync(path.join(main, '.git'));
      if (nodeModules) fs.mkdirSync(path.join(main, 'node_modules'));
      fs.writeFileSync(path.join(main, 'package-lock.json'), lockBody);
      return main;
    };
    /** git fake answering the common-dir probe for `main`, from a worktree `root`. */
    const gitFor = (main, extra = {}) => fakeExec({
      'rev-parse --path-format=absolute --git-common-dir': `${path.join(main, '.git')}\n`,
      [`-C ${main} status --porcelain -- package.json package-lock.json`]: '',
      [`-C ${main} status --porcelain -- package-lock.json`]: '',
      ...extra,
    });
    /** npm fake recording argv AND the cwd it was told to install in. */
    const fakeNpm = () => {
      const calls = [];
      const fn = (args, opts) => {
        calls.push({ args, opts });
        return '';
      };
      fn.calls = calls;
      return fn;
    };
    const worktreeRoot = path.join(os.tmpdir(), 'acme-wt-12');

    it('installs in the MAIN checkout (not the worktree it was run from), then stamps the lock hash', () => {
      const main = makeMain();
      try {
        const npm = fakeNpm();
        const logs = [];
        // `root` is an issue worktree whose node_modules is a junction into `main`.
        runSdlc(['node-modules', '--apply'], { git: gitFor(main), npm, log: (m) => logs.push(m), root: worktreeRoot });

        assert.equal(npm.calls.length, 1);
        assert.deepEqual(npm.calls[0].args, ['install', '--no-audit', '--no-fund']);
        assert.equal(npm.calls[0].opts.cwd, main);
        assert.ok(logs.join('\n').includes('installed'));
        // Stamp written next to the install it describes.
        const stamp = JSON.parse(fs.readFileSync(path.join(main, ...INSTALL_STAMP_PATH), 'utf8'));
        assert.equal(typeof stamp.lockHash, 'string');
        assert.equal(stamp.lockHash.length, 64);
        assert.match(stamp.installedAt, /^\d{4}-\d{2}-\d{2}T/);

        // Second run: the stamp now matches, so npm is not called again.
        const npm2 = fakeNpm();
        const logs2 = [];
        runSdlc(['node-modules', '--apply'], { git: gitFor(main), npm: npm2, log: (m) => logs2.push(m), root: worktreeRoot });
        assert.equal(npm2.calls.length, 0);
        assert.ok(logs2.join('\n').includes('node-modules: current'));
      } finally {
        fs.rmSync(main, { recursive: true, force: true });
      }
    });

    it('with no node_modules (zero-dependency install), creates it, stamps, and is current next run (#102)', () => {
      const main = makeMain(undefined, { nodeModules: false });
      try {
        const npm = fakeNpm();
        const logs = [];
        runSdlc(['node-modules', '--apply'], { git: gitFor(main), npm, log: (m) => logs.push(m), root: worktreeRoot });
        assert.equal(npm.calls.length, 1);
        assert.equal(logs.join('\n').includes('stamp not written'), false);
        const stamp = JSON.parse(fs.readFileSync(path.join(main, ...INSTALL_STAMP_PATH), 'utf8'));
        assert.match(stamp.lockHash, /^[0-9a-f]{64}$/);

        const npm2 = fakeNpm();
        const logs2 = [];
        runSdlc(['node-modules', '--apply'], { git: gitFor(main), npm: npm2, log: (m) => logs2.push(m), root: worktreeRoot });
        assert.equal(npm2.calls.length, 0);
        assert.match(logs2.join('\n'), /node-modules: current \(lock [0-9a-f]{8}\)/);
      } finally {
        fs.rmSync(main, { recursive: true, force: true });
      }
    });

    it('a stamp write that still fails is non-fatal and reported (#102)', () => {
      const main = makeMain(undefined, { nodeModules: false });
      try {
        // A regular file where the directory belongs: mkdir and write both fail on every OS.
        fs.writeFileSync(path.join(main, 'node_modules'), '');
        const logs = [];
        assert.doesNotThrow(() =>
          runSdlc(['node-modules', '--apply'], { git: gitFor(main), npm: fakeNpm(), log: (m) => logs.push(m), root: main }),
        );
        const out = logs.join('\n');
        assert.ok(out.includes('installed'));
        assert.ok(out.includes('node-modules: stamp not written — the next cycle will reinstall'));
      } finally {
        fs.rmSync(main, { recursive: true, force: true });
      }
    });

    it('a dirty main-checkout lockfile skips the install entirely', () => {
      const main = makeMain();
      try {
        const git = gitFor(main, {
          [`-C ${main} status --porcelain -- package.json package-lock.json`]: ' M package-lock.json\n',
        });
        const npm = fakeNpm();
        const logs = [];
        runSdlc(['node-modules', '--apply'], { git, npm, log: (m) => logs.push(m), root: main });
        assert.equal(npm.calls.length, 0);
        assert.ok(logs.join('\n').includes('node-modules: skipped (package-lock.json dirty in main checkout)'));
      } finally {
        fs.rmSync(main, { recursive: true, force: true });
      }
    });

    it('a failed install is one greppable line, never a throw — the next cycle retries', () => {
      const main = makeMain();
      try {
        const npm = () => {
          throw new Error('npm ERR! code ENOENT\nmore noise');
        };
        const logs = [];
        assert.doesNotThrow(() =>
          runSdlc(['node-modules', '--apply'], { git: gitFor(main), npm, log: (m) => logs.push(m), root: main }),
        );
        assert.ok(logs.join('\n').includes('node-modules: install FAILED (npm ERR! code ENOENT)'));
        // No stamp: the drift is still live, so the next cycle tries again.
        assert.equal(fs.existsSync(path.join(main, ...INSTALL_STAMP_PATH)), false);
      } finally {
        fs.rmSync(main, { recursive: true, force: true });
      }
    });

    it('reports a lockfile the install rewrote instead of committing it', () => {
      const main = makeMain();
      try {
        const git = gitFor(main, {
          [`-C ${main} status --porcelain -- package-lock.json`]: ' M package-lock.json\n',
        });
        const logs = [];
        runSdlc(['node-modules', '--apply'], { git, npm: fakeNpm(), log: (m) => logs.push(m), root: main });
        assert.ok(logs.join('\n').includes('install rewrote package-lock.json — left uncommitted for a human'));
        assert.equal(git.calls.some((c) => c[0] === 'commit' || c.includes('add')), false);
      } finally {
        fs.rmSync(main, { recursive: true, force: true });
      }
    });

    it('falls back to the relative --git-common-dir on a git that rejects --path-format', () => {
      const main = makeMain();
      try {
        const git = fakeExec({ 'rev-parse --git-common-dir': '.git\n' });
        // --path-format returns '' here (unanswered key), so the fallback resolves against root.
        assert.equal(mainCheckoutRoot(git, main), path.resolve(main, '.git', '..'));
      } finally {
        fs.rmSync(main, { recursive: true, force: true });
      }
    });
  });
});
