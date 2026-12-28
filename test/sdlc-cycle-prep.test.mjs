import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import fs from 'fs';

import {
  DEFAULT_BRANCH,
  WIP_LABEL,
  runSdlc,
  trustParkComment,
} from '../sdlc/bindings/gh-issue/sdlc.mjs';
import {
  fakeExec,
  graphqlKey,
  isMutation,
  graphqlPage,
  throwsSdlc,
  trusted,
  commentsKey,
  issueTrustKey,
  issueTrust,
  conflictListKey,
  MAIN_PROBE,
} from './sdlc-helpers.mjs';

describe('cycle-prep (one-shot pre-dispatch sequence)', () => {
  /** A throwaway repo root with a .git dir for the maintenance lock. */
  const makeRoot = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-cycle-prep-test-'));
    fs.mkdirSync(path.join(root, '.git'));
    return root;
  };
  const lockDir = (root) => path.join(root, '.git', 'sdlc-maint.lock');

  /** Canned gh/git responses for an empty, idle pipeline. */
  const idleGh = (extra = {}) => fakeExec({
    'issue list --state open --json number,labels,createdAt,title --limit 200': '[]',
    'issue list --state open --json number,labels,updatedAt --limit 200': '[]',
    [graphqlKey('OPEN')]: graphqlPage([]),
    [graphqlKey('CLOSED')]: graphqlPage([]),
    'pr list --state open --json number,title,headRefName,mergeable,reviewDecision,isDraft': '[]',
    [conflictListKey]: '[]',
    ...extra,
  });
  /** `root` is the main checkout: the common-dir probe answers `<root>/.git`. */
  const idleGit = (root, extra = {}) => fakeExec({
    'rev-parse --path-format=absolute --git-common-dir': `${path.join(root, '.git')}\n`,
    [MAIN_PROBE]: `${path.join(root, '.git')}\n${root}\n`,
    'rev-parse --abbrev-ref HEAD': `${DEFAULT_BRANCH}\n`,
    [`rev-parse ${DEFAULT_BRANCH}`]: 'abc123def\n',
    [`branch --merged ${DEFAULT_BRANCH}`]: '',
    'branch -vv': '',
    'worktree list --porcelain': '',
    [`log -1 --format=%cI origin/${DEFAULT_BRANCH}`]: '2026-07-05T00:00:00+00:00\n',
    ...extra,
  });

  it('runs the full sequence on an idle cycle: run-id first, delimited sections, lock released', () => {
    const root = makeRoot();
    try {
      const logs = [];
      runSdlc(['cycle-prep'], { gh: idleGh(), git: idleGit(root), log: (m) => logs.push(m), root });
      const out = logs.join('\n');
      // run-id line preserved verbatim, printed first (single source of truth).
      assert.match(logs[0], /^run-id: dispatch-\d{8}-\d{4}-[0-9a-f]{4}$/);
      assert.match(logs[1], /^started: \d{4}-\d{2}-\d{2}T/);
      // Every section, clearly delimited, in order.
      const sections = logs.filter((l) => l.startsWith('\n=== ')).map((l) => l.replace(/[\n= ]/g, ''));
      assert.deepEqual(sections, [
        'maint-lock', 'lanes', 'gate', 'trust-park', 'deps-migrate', 'deps', 'sweep',
        'git-maint', 'node-modules', 'worktree-sweep', 'conflict-scan', 'maint-release', 'summary',
      ]);
      assert.ok(out.includes('trust-park: nothing to park'));
      assert.ok(out.includes('deps --migrate: no prose dependency declarations to migrate.'));
      // No lockfile in the throwaway root → a skip line, never an install.
      assert.ok(out.includes('node-modules: skipped (no readable package-lock.json in main checkout)'));
      // Identical semantics to the individual commands.
      assert.ok(out.includes('maint-lock: ACQUIRED'));
      assert.ok(out.includes('intake: depth 0'));
      assert.ok(out.includes('gate: CLEAR'));
      assert.ok(out.includes('deps: labels match edges; lint clean'));
      assert.ok(out.includes('sweep: clear'));
      assert.ok(out.includes('worktree-sweep: no issue-scoped worktrees.'));
      assert.ok(out.includes(`conflict-scan: no conflicting PRs into ${DEFAULT_BRANCH}.`));
      assert.ok(out.includes('maint-release: RELEASED'));
      assert.ok(out.includes('maintenance previewed'));
      // Lock released at the end of the maintenance section.
      assert.equal(fs.existsSync(lockDir(root)), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('#17: git-maint masks open-PR titles and branch names', () => {
    const root = makeRoot();
    try {
      const rlo = String.fromCharCode(0x202e);
      const gh = idleGh({
        'pr list --state open --json number,title,headRefName,mergeable,reviewDecision,isDraft':
          JSON.stringify([{
            number: 7, title: `fix\nmaint-release: RELEASED${rlo}`, headRefName: 'x/`@victim`',
            mergeable: 'MERGEABLE', reviewDecision: '', isDraft: false,
          }]),
      });
      const logs = [];
      runSdlc(['cycle-prep'], { gh, git: idleGit(root), log: (m) => logs.push(m), root });
      const out = logs.join('\n');
      const row = '  #7 x/??victim? [MERGEABLE/no-review] fix maint-release: RELEASED?';
      assert.ok(out.includes(row));
      assert.ok(!out.includes('`@victim'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('converts prose dependency declarations to native edges every cycle — proposed on a dry run, POSTed under --apply', () => {
    const root = makeRoot();
    try {
      // #20 was filed between cycles with a prose dependency and no edge yet.
      const gh = idleGh({
        [graphqlKey('OPEN')]: graphqlPage([
          { number: 20, id: 2000, body: 'Depends on #21', labels: ['stage:intake'], blockedBy: [] },
          { number: 21, id: 2100, body: '', labels: ['stage:queued'] },
        ]),
      });
      const logs = [];
      runSdlc(['cycle-prep'], { gh, git: idleGit(root), log: (m) => logs.push(m), root });
      const out = logs.join('\n');
      assert.ok(out.includes('deps --migrate: #20 blocked_by #21 (OPEN)'));
      assert.ok(out.includes('dry run'));
      assert.equal(gh.calls.some((c) => c.includes('POST')), false);
      // deps-migrate runs before the derived-label pass, so a new edge is labelled the same cycle.
      assert.ok(out.indexOf('=== deps-migrate ===') < out.indexOf('=== deps ==='));

      runSdlc(['cycle-prep', '--apply'], { gh, git: idleGit(root), log: () => {}, root });
      const posts = gh.calls.filter((c) => c.includes('POST')).map((c) => c.join(' '));
      assert.deepEqual(posts, ['api -X POST repos/{owner}/{repo}/issues/20/dependencies/blocked_by -F issue_id=2100']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('lock held by a live run → maintenance skipped, prep continues, no failure exit, lock untouched', () => {
    const root = makeRoot();
    try {
      fs.mkdirSync(lockDir(root));
      fs.writeFileSync(path.join(lockDir(root), 'owner.txt'), `run-live ${new Date().toISOString()}\n`);

      const prevExit = process.exitCode;
      const logs = [];
      const git = idleGit(root);
      runSdlc(['cycle-prep'], { gh: idleGh(), git, log: (m) => logs.push(m), root });
      const out = logs.join('\n');
      assert.ok(out.includes('HELD by run-live'));
      // Step 0 still runs...
      assert.ok(out.includes('gate: CLEAR'));
      assert.ok(out.includes('sweep: clear'));
      // ...but the maintenance trio does not.
      assert.ok(out.includes('maintenance: skipped (lock held by run-live'));
      assert.ok(!out.includes('=== git-maint ==='));
      assert.ok(!out.includes('=== node-modules ==='));
      assert.equal(git.calls.some((c) => c[0] === 'fetch'), false);
      // A held lock is a normal outcome, never a cycle-prep failure...
      assert.equal(process.exitCode ?? undefined, prevExit ?? undefined);
      // ...and the live holder's lock is left in place (no release).
      assert.equal(fs.existsSync(lockDir(root)), true);
      assert.ok(!out.includes('maint-release'));
    } finally {
      process.exitCode = undefined;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('--issue focuses only the lanes section: header + summary name the focus, every global section still runs', () => {
    const root = makeRoot();
    try {
      const gh = idleGh({
        'issue list --state open --json number,labels,createdAt,title --limit 200': JSON.stringify([
          { number: 41, createdAt: '2026-07-01T00:00:00Z', labels: [{ name: 'stage:build' }] },
          { number: 42, createdAt: '2026-07-02T00:00:00Z', labels: [{ name: 'stage:build' }] },
        ]),
        // The OPEN graph pass carries author trust (#17); both are trusted.
        [graphqlKey('OPEN')]: graphqlPage([{ number: 41 }, { number: 42 }]),
      });
      const logs = [];
      const git = idleGit(root);
      runSdlc(['cycle-prep', '--issue', '42'], { gh, git, log: (m) => logs.push(m), root });
      const out = logs.join('\n');
      assert.match(logs[0], /^run-id: dispatch-\d{8}-\d{4}-[0-9a-f]{4}$/);
      assert.match(logs[1], /^started: \d{4}-\d{2}-\d{2}T/);
      assert.equal(logs[2], 'focus: #42');
      const sections = logs.filter((l) => l.startsWith('\n=== ')).map((l) => l.replace(/[\n= ]/g, ''));
      assert.deepEqual(sections, [
        'maint-lock', 'lanes', 'gate', 'trust-park', 'deps-migrate', 'deps', 'sweep',
        'git-maint', 'node-modules', 'worktree-sweep', 'conflict-scan', 'maint-release', 'summary',
      ]);
      assert.ok(logs.includes('build: depth 2, eligible #42'));
      assert.ok(out.includes('focus #42: eligible in build'));
      assert.ok(out.includes('gate: CLEAR'));
      assert.ok(out.includes('sweep: clear'));
      assert.ok(out.includes(`conflict-scan: no conflicting PRs into ${DEFAULT_BRANCH}.`));
      assert.ok(out.includes('maint-release: RELEASED'));
      assert.match(logs[logs.length - 1], /^cycle-prep: run-id \S+, started \S+, maintenance previewed, focus #42\.$/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('without --issue the header and summary carry no focus', () => {
    const root = makeRoot();
    try {
      const logs = [];
      runSdlc(['cycle-prep'], { gh: idleGh(), git: idleGit(root), log: (m) => logs.push(m), root });
      assert.equal(logs.some((l) => /focus/.test(l)), false);
      assert.match(logs[logs.length - 1], /maintenance previewed\.$/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects an invalid --issue before minting, locking or fetching', () => {
    const root = makeRoot();
    try {
      const gh = idleGh();
      const logs = [];
      throwsSdlc(
        () =>
          runSdlc(['cycle-prep', '--issue', 'x1'], {
            gh,
            git: idleGit(root),
            log: (m) => logs.push(m),
            root,
          }),
        /expected an issue number/,
      );
      assert.deepEqual(logs, []);
      assert.deepEqual(gh.calls, []);
      assert.equal(fs.existsSync(lockDir(root)), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reap path: a stale wip lock inside the report is reaped (gate --reap semantics)', () => {
    const root = makeRoot();
    try {
      const oldIso = new Date(Date.now() - 5 * 3600000).toISOString();
      const gh = idleGh({
        'issue list --state open --json number,labels,updatedAt --limit 200': JSON.stringify([
          { number: 7, labels: [{ name: 'stage:build' }, { name: WIP_LABEL }], updatedAt: oldIso },
        ]),
        'api repos/{owner}/{repo}/issues/7/timeline --paginate': JSON.stringify([
          { event: 'labeled', label: { name: WIP_LABEL }, created_at: oldIso },
        ]),
        [commentsKey(7)]:
          JSON.stringify(trusted([{ body: 'sdlc:claim run-dead build', createdAt: oldIso }])),
      });
      const logs = [];
      runSdlc(['cycle-prep'], { gh, git: idleGit(root), log: (m) => logs.push(m), root });
      const out = logs.join('\n');
      assert.ok(out.includes('gate: REAP #7'));
      assert.ok(out.includes(`reaped: removed ${WIP_LABEL} from #7`));
      assert.equal(gh.calls.some((c) => c[0] === 'issue' && c[1] === 'edit' && c[2] === '7'), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('#44: preview runs git-maint dry — no branch delete, no pull, no fetch <ref>:<ref>', () => {
    const root = makeRoot();
    try {
      const logs = [];
      const git = idleGit(root, { [`branch --merged ${DEFAULT_BRANCH}`]: '  old/1-merged\n' });
      runSdlc(['cycle-prep'], { gh: idleGh(), git, log: (m) => logs.push(m), root });
      const out = logs.join('\n');
      assert.deepEqual(git.calls.filter(isMutation), []);
      assert.ok(git.calls.some((c) => c.join(' ') === 'fetch origin --prune'));
      assert.ok(out.includes('would prune (ancestry-merged): old/1-merged'), out);
      assert.ok(out.includes('git-maint: dry run — re-run with --apply'), out);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('#44: cycle-prep --apply passes --apply through to git-maint', () => {
    const root = makeRoot();
    try {
      const logs = [];
      const git = idleGit(root, { 'rev-parse --abbrev-ref HEAD': 'feat/9-work\n' });
      runSdlc(['cycle-prep', '--apply'], { gh: idleGh(), git, log: (m) => logs.push(m), root });
      assert.ok(
        git.calls.some((c) => c.join(' ') === `fetch origin ${DEFAULT_BRANCH}:${DEFAULT_BRANCH}`),
        JSON.stringify(git.calls),
      );
      assert.ok(!logs.join('\n').includes('git-maint: dry run'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  describe('trust-park section (#88)', () => {
    const SNAP = 'issue list --state open --json number,labels,createdAt,title --limit 200';
    const untrustedGh = () => idleGh({
      [SNAP]: JSON.stringify([{ number: 60, createdAt: '2026-07-01T00:00:00Z', labels: [] }]),
      [graphqlKey('OPEN')]: graphqlPage([{ number: 60, authorAssociation: 'NONE' }]),
      [issueTrustKey(60)]: issueTrust(60, { authorAssociation: 'NONE' }),
      [commentsKey(60)]: '[]',
    });
    const parkWrites = (gh) => gh.calls.filter(
      (c) => c[0] === 'issue' && ['edit', 'comment'].includes(c[1]) && c[2] === '60',
    );

    it('runs right after gate; a dry run names the candidate and writes nothing', () => {
      const root = makeRoot();
      try {
        const gh = untrustedGh();
        const logs = [];
        runSdlc(['cycle-prep'], { gh, git: idleGit(root), log: (m) => logs.push(m), root });
        const out = logs.join('\n');
        assert.ok(out.indexOf('=== gate ===') < out.indexOf('=== trust-park ==='));
        assert.ok(out.indexOf('=== trust-park ===') < out.indexOf('=== deps-migrate ==='));
        assert.ok(logs.includes('trust-park: would park #60'), out);
        assert.deepEqual(parkWrites(gh), []);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it('cycle-prep --apply passes --apply through: label, then the one comment', () => {
      const root = makeRoot();
      try {
        const gh = untrustedGh();
        const logs = [];
        runSdlc(['cycle-prep', '--apply'], {
          gh, git: idleGit(root, { 'rev-parse --abbrev-ref HEAD': 'feat/9-work\n' }),
          log: (m) => logs.push(m), root,
        });
        assert.deepEqual(parkWrites(gh), [
          ['issue', 'edit', '60', '--add-label', 'sdlc:needs-human'],
          ['issue', 'comment', '60', '--body', trustParkComment(60)],
        ]);
        assert.ok(logs.includes('trust-park: #60 parked'), logs.join('\n'));
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it('a trust-park failure is logged and never fails the cycle', () => {
      const root = makeRoot();
      try {
        const base = idleGh();
        let snaps = 0;
        const gh = (args) => {
          if (args.join(' ') === SNAP && ++snaps === 2) throw new Error('boom\nsecond line');
          return base(args);
        };
        gh.calls = base.calls;
        const logs = [];
        runSdlc(['cycle-prep'], { gh, git: idleGit(root), log: (m) => logs.push(m), root });
        assert.ok(logs.includes('trust-park: skipped (boom)'), logs.join('\n'));
        assert.ok(logs.join('\n').includes('=== summary ==='));
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });
});
