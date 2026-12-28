// Tests for sdlc/bindings/gh-issue/sdlc.mjs — zero-dependency, node's built-in runner:
//   node --test              (default discovery finds test/*.test.mjs)
//   node --test "test/*.test.mjs"
// (On Node ≥22 the positional arg is a glob, so a bare directory like
// `node --test test/` may not resolve on every platform — prefer the forms above.)
// Ported (and generalized) from an adopting project's Mocha/Chai suite.

import assert from 'node:assert/strict';
import path from 'path';

import {
  DEFAULT_BRANCH,
  SdlcError,
} from '../sdlc/bindings/gh-issue/sdlc.mjs';

/**
 * Build a fake gh/git executor that records calls and returns canned output.
 * A GraphQL call (`gh api graphql -f query=… -f states=OPEN …`) carries the
 * whole query text, so it is keyed by the short form `api graphql states=<S>`
 * instead (see `graphqlKey`); a canned page never claims `hasNextPage`.
 */
export function fakeExec(responses = {}) {
  const calls = [];
  const fn = (args) => {
    calls.push(args);
    const key = args.join(' ');
    if (key in responses) return responses[key];
    if (args[0] === 'api' && args[1] === 'graphql') {
      const states = args.find((a) => /^states=/.test(a)) ?? '';
      return responses[`api graphql ${states}`] ?? '';
    }
    return '';
  };
  fn.calls = calls;
  return fn;
}

/** The fakeExec key for the issue-graph GraphQL query in a given state. */
export const graphqlKey = (states) => `api graphql states=${states}`;

/** A git call that deletes a branch or moves a local ref (#44). */
export const isMutation = (c) =>
  (c[0] === 'branch' && c[1] === '-D') ||
  c[0] === 'pull' ||
  (c[0] === 'fetch' && c.some((a) => a.includes(':')));

/** A canned issue-graph GraphQL page (the shape `fetchIssueGraph` parses). */
export function graphqlPage(nodes) {
  return JSON.stringify({
    data: {
      repository: {
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: nodes.map((n) => ({
            number: n.number,
            databaseId: n.id ?? n.number * 1000,
            title: n.title ?? '',
            state: n.state ?? 'OPEN',
            closedAt: n.closedAt ?? null,
            createdAt: n.createdAt ?? null,
            updatedAt: n.updatedAt ?? n.closedAt ?? n.createdAt ?? null,
            body: n.body ?? '',
            // Trusted (#17) unless the fixture says otherwise; an explicit
            // `authorAssociation: undefined` drops the field (fail-closed cases).
            authorAssociation: 'authorAssociation' in n ? n.authorAssociation : 'OWNER',
            author: { login: n.author ?? 'owner' },
            labels: { nodes: (n.labels ?? []).map((name) => ({ name })) },
            blockedBy: { nodes: n.blockedBy ?? [] },
            blocking: { nodes: n.blocking ?? [] },
          })),
        },
      },
    },
  });
}

/** assert.throws with an SdlcError class + message-regex check. */
export function throwsSdlc(fn, re) {
  assert.throws(fn, (err) => err instanceof SdlcError && (!re || re.test(err.message)));
}

/**
 * Mark fixture comments/issues as by a trusted author (#17: every parser fails
 * closed on a missing `authorAssociation`). An item's own value wins.
 */
export const trusted = (items) => items.map((x) => ({ authorAssociation: 'OWNER', ...x }));

/** The fakeExec key for an issue's comment fetch (`fetchLockComments`). */
export const commentsKey = (n) =>
  `issue view ${n} --json comments --jq [.comments[] | {body: .body, createdAt: .createdAt, `
  + 'author: .author.login, authorAssociation: .authorAssociation}]';

/** The fakeExec key for an issue's REST trust fetch (`fetchIssueTrust`). */
export const issueTrustKey = (n) =>
  `api repos/{owner}/{repo}/issues/${n} --jq {number: .number, state: .state, title: .title, `
  + 'body: .body, author: .user.login, authorAssociation: .author_association, '
  + 'labels: [.labels[].name], pullRequest: (.pull_request != null)}';

/** A canned REST trust-fetch payload (the `--jq` projection's output). */
export const issueTrust = (n, over = {}) => JSON.stringify({
  number: n, state: 'open', title: `Issue ${n}`, body: '', author: 'owner',
  authorAssociation: 'OWNER', labels: [], pullRequest: false, ...over,
});

/** The fakeExec key for conflict-scan's open-PR listing. */
export const conflictListKey = `pr list --state open --base ${DEFAULT_BRANCH} --json `
  + 'number,headRefName,baseRefName,mergeable,closingIssuesReferences,isCrossRepository '
  + '--limit 200';

/** The probe answer for main checkout `/x/example-repo`, absolute on this platform. */
export const EXAMPLE_COMMON_DIR = `${path.join(path.resolve('/x/example-repo'), '.git')}\n`;

/** The resolver's cross-check probe, and its answer run from main checkout `/x/example-repo`. */
export const MAIN_PROBE = 'rev-parse --path-format=absolute --git-dir --show-toplevel';

export const EXAMPLE_MAIN_PROBE =
  `${path.join(path.resolve('/x/example-repo'), '.git')}\n${path.resolve('/x/example-repo')}\n`;

/** A separate git dir named `.git` outside its checkout, as both probes answer it (#64). */
export const SEPARATE_DOT_GIT = {
  'rev-parse --path-format=absolute --git-common-dir':
    `${path.join(path.resolve('/x/elsewhere'), '.git')}\n`,
  [MAIN_PROBE]: `${path.join(path.resolve('/x/elsewhere'), '.git')}\n${path.resolve('/x/co')}\n`,
};

/**
 * Common-dir probe answers the strict resolver must refuse, as fake-git response maps
 * (absolute probe key; relative key where it matters) plus the keys that throw.
 */
export const BAD_COMMON_DIRS = (() => {
  const ABS = 'rev-parse --path-format=absolute --git-common-dir';
  const REL = 'rev-parse --git-common-dir';
  const abs = (out) => ({ name: JSON.stringify(out), responses: { [ABS]: out }, throwKeys: [] });
  return [
    abs('.git\n'),
    abs('fatal: whatever\n'),
    abs('--path-format=absolute\n.git\n'),
    abs('../.git\n'),
    abs(''),
    // separate git dir, submodule, bare repo: absolute but not <main>/.git
    abs(`${path.resolve('/x/gd')}\n`),
    abs(`${path.join(path.resolve('/x/super'), '.git', 'modules', 'lib')}\n`),
    abs(`${path.resolve('/x/repo.git')}\n`),
    // separate git dir that is itself named .git, outside the checkout (#64)
    { name: 'separate git dir named .git', responses: { ...SEPARATE_DOT_GIT }, throwKeys: [] },
    { name: 'probe throws',responses: {}, throwKeys: [ABS, REL] },
    // Old git: absolute probe fails, relative answers — never used (cwd-relative).
    { name: 'relative fallback', responses: { [REL]: '../.git\n' }, throwKeys: [ABS] },
  ];
})();

// --- #62: the live claim's owner, and the owner-scoped release ------------------

/** The fakeExec key for an issue's timeline read. */
export const timelineKey = (n) => `api repos/{owner}/{repo}/issues/${n}/timeline --paginate`;

/** Only the writes (`issue comment` / `issue edit` / `issue close`) from fakeExec calls. */
export const writesOf62 = (calls) => calls.filter((c) => c[0] === 'issue'
  && (c[1] === 'comment' || c[1] === 'edit' || c[1] === 'close'));

/** A fake gh whose call for `key` throws; every call is still recorded. */
export function failingOn(responses, ...keys) {
  const inner = fakeExec(responses);
  const fn = (args) => {
    if (keys.includes(args.join(' '))) {
      inner.calls.push(args);
      throw new Error('gh exploded\nstack');
    }
    return inner(args);
  };
  fn.calls = inner.calls;
  return fn;
}
