# SDLC profile: model-repo

**This repository's filled profile** — its instance layer, kept outside the copied `sdlc/` tree.
Per the resolution rule in `sdlc/README.md`, the profile is `.sdlc/PROFILE.md` when that file
exists, otherwise `sdlc/PROFILE.md`; here it exists, so `sdlc/PROFILE.md` is only the blank
template. Every `<KEY>` a prompt in `sdlc/` names resolves to a row of § Keys; the binding
chosen here says how every abstract operation is performed; the variation points and deviations
make drift audits against `docs/Development_SdlcComposability.md` mechanical.
Worked examples: `docs/Development_SdlcProfileExample.md` in the framework repo.

Spec version: `<SPEC_VERSION>` — the framework pin this profile was written against.

## Keys

Required:

| Key | Value | Meaning |
|---|---|---|
| `BINDING` | `gh-issue` | which `bindings/<name>/BINDING.md` is bound (`gh-issue` here; `ado-feature` · `ado-pbi` also carried) |
| `SDLC_CLI` | `node <REPO_PATH>/sdlc/bindings/gh-issue/sdlc.mjs` | the binding's deterministic core invocation, or `none` (`sdlc …` in any prompt means this). Pinned to the main checkout (`<REPO_PATH>`) so a worker inside an issue worktree never runs its branch's unmerged copy of the CLI. `<REPO_PATH>` is derived, so the dispatcher resolves it to an absolute path once and inlines it in each worker prompt; no tracked file holds a machine-specific path |
| `SPEC_VERSION` | `model-repo bfb9716 (unreleased, 2026-12-07)` | this repo is the canonical spec and pins itself. No `v0.1.0` tag exists, so the bare-sha form applies. The value is a placeholder: it is not bumped per merge to `dev`, and is refreshed only at release prep, when the owner's release-prep PR for the next release moves it to `model-repo v0.2.0` (a breaking change at `0.x` bumps MINOR). Downstream profiles pin per `docs/Development_SdlcAdoption.md` §10 |
| `PROJECT` | `model-repo` | project name (every worker's opening line) |
| `REPO_PATH` | the main checkout: the first entry of `git worktree list` (derived, never a literal path) | local working directory the scheduled agent runs in |
| `WORKER_AGENT` | `sdlc-worker` | the isolated worker agent's `subagent_type` name — `.github/agents/sdlc-worker.agent.md` here; rename project-scoped (e.g. `acme-sdlc-worker`) on adoption |
| `DEFAULT_BRANCH` | `dev` | integration branch — PRs target it, branches cut from it |
| `PROD_BRANCH` | `main` | release branch — **off-limits** to all workers |
| `WORKTREE_ROOT` | `../model-repo-wt` | where issue-scoped worktrees live: issue N's worktree is `<WORKTREE_ROOT>/<N>` (e.g. `../acme-wt`). With `gh-issue` it must equal `../<repo>-wt`, `<repo>` being the main checkout's directory name: `sdlc.mjs` derives the root that way and takes no override |
| `BUILD_CMD` | `none` — plain Node ESM, zero dependencies, nothing to compile or launch (see `KNOWN_ENV_LIMITS`) | build/compile/launch the software for a real run |
| `TEST_CMD` | `node --test test/<file>.test.mjs` (the suite file covering what changed; whole suite is under a second) | targeted test run (build stage) |
| `FULL_SUITE_CMD` | `npm run sync:claude-config:check && npm run check:meta-drift && npm run check:doc-issue-refs && npm test` — the four steps CI runs | full test suite (verify stage) |
| `LINT_CMD` | `npm run sync:claude-config:check && npm run check:meta-drift` — the repo has no linter; these two static gates are the lint bar (the ratchet tool is shipped for adopters, not bound here) | lint/format/type gate; on a repo with a lint backlog bind the ratchet (`<LINT_RATCHET_CMD>`) |
| `SMOKE_CMD` | `node sdlc/bindings/gh-issue/sdlc.mjs --help && node sdlc/bindings/gh-issue/sdlc.mjs lanes`, run **from the issue worktree** with the relative path — deliberately the branch's copy of the CLI (the thing under test), unlike the pinned `SDLC_CLI`; both are read-only | repeatable real-run / e2e / smoke spec (verify stage) |
| `LANG_CONVENTIONS` | Node 22 ESM (`.mjs`), no dependencies, `node:test` + `node:assert` in `test/*.test.mjs`, conventional commits, Markdown wrapped at ~100 columns | the lint/format/test bar in one line |
| `INVARIANTS` | (1) **Zero runtime dependencies** — no `dependencies`, no install step; CI runs without `npm install`. (2) **`.claude/skills/` and `.claude/agents/` are generated mirrors** — edit the `.github/` source and run `npm run sync:claude-config`; never hand-edit the mirror. (3) **Core stays substrate- and project-neutral** — `sdlc/README.md`, `sdlc/lanes/*.md`, `sdlc/dispatch.md`, `sdlc/focus.md` name abstract operations and `<KEY>`s; a tracker command appears only as a binding-labelled example (`gh-issue: …`), and no project-specific value appears at all, because adopters copy these files verbatim; `scripts/check-meta-drift.mjs` rule 9 fails on an absolute machine path or a `.github/` path anywhere under `sdlc/`. (4) **CLI discipline** — each command's core is a pure exported function with the `gh`/`git` executors injected and unit-tested; it throws `SdlcError` rather than guessing; every stage transition is validated against `STAGE_GRAPH`; free text never reaches a shell string (fixed argv only). (5) **Doc tiers hold** — L1 `.github/copilot-instructions.md` ≤100 lines, L2 `SKILL.md` ≤400 lines, the Caveman-mode hook text matches L1 verbatim. (6) **Downstream impact is stated** — this repo is the upstream spec, so a change a fork must act on (prompt behavior, binding contract, CLI commands, profile keys) says so in the PR body | project rules that are ACs on **every** change — list them; the key that most repays effort |
| `DECISION_RECORD` | `docs/Decisions.md` — one line per decision linking the issue that holds the debate; the file does not exist yet, intake creates it with the first decision | where decisions are logged (a doc section, a registry file) |
| `DOCS_SINKS` | `README.md`; `docs/Development_AgenticSDLC.md` and `sdlc/README.md` for pipeline behavior; `docs/Development_SdlcAdoption.md` for anything an adopter must do; the other `docs/Development_*.md` by topic; `.github/skills/*/SKILL.md` via the `proj-agent-skill` rules | documentation targets ship fans out to |

Optional — an unbound key means the lane step it gates is **skipped, not improvised** (for the
three cap keys, that cap is not applied; `dispatch.md` per-lane step 5 holds what each does):

| Key | Value | Meaning |
|---|---|---|
| `DESIGN_ARTIFACTS` | | design UX track: the project's conventions for storyboards/mockups — what they are, where they live, how they're authored; unbound → spec track only |
| `KNOWN_ENV_LIMITS` | There is no launchable product. A change confined to prompt or doc text (`sdlc/**/*.md`, `docs/`, `.github/` instructions, skills, agents) cannot be real-run. Accepted substitute: walk every acceptance criterion against the changed text as a literal-minded worker would, end to end across each lane the change touches, and execute every shell or git command the text gives in a throwaway repo outside the checkout. Report wording: `real run: not applicable (prompt-only change) — scenario walk + command execution substituted`. A change to `sdlc.mjs` or `sdlc/tools/` is **not** covered by this limit: run `SMOKE_CMD` | verify: a gate that can't run here, its accepted substitute, and the report wording |
| `LINT_RATCHET_CMD` | `node sdlc/tools/check-lint-baseline.mjs` — shipped for adopters and **not enforced here**: `LINT_CMD` is not bound to the ratchet in this repo | build, verify: the lint ratchet's invocation, read only where `LINT_CMD` is bound to the ratchet; leave unbound otherwise |
| `DEP_AUDIT_CMD` | | dependency-vulnerability scanner (intake's per-pass sweep; audit's lockfile-diff check) |
| `MIGRATIONS_DIR` | | schema-migrations directory (verify migration checks; audit diff-shape check) |
| `MIGRATE_DOWN_CMD` / `MIGRATE_UP_CMD` | | with `MIGRATIONS_DIR`: roll the newest migration back / forward on a disposable DB |
| `SCHEMA_DUMP` | | with `MIGRATIONS_DIR`: the committed schema dump the migration tool regenerates |
| `DOCS_ROOT` | `docs/` | docs-tiers skill: root of the L3 documentation tree |
| `DOC_DOMAINS` | `Development_*` (plus the hubs `Overview.md`, `Architecture.md`, `Documentation.md`) | docs-tiers skill: thematic domain prefixes |
| `SDLC_DOCS` | `docs` | directory or URL prefix holding the framework's reference docs (`Development_Sdlc*.md`, `Development_AgenticSDLC.md`), joined as `<SDLC_DOCS>/<file>`. Bind without a trailing slash; the pointers add the `/`. A fork binds its local copy or upstream's URL. Unbound → the doc pointers in the core and bindings are skipped |
| `DOCS_SKILL` | `proj-doc-tiers` | name of the installed docs-tiers skill whose naming/sizing/placement rules ship applies inline in its docs fan-out (per that skill's `SKILL.md`). Unbound → that clause is skipped |
| `LESSONS_DIR` | `docs/lessons` | the lessons store: one file per issue, `<LESSONS_DIR>/<issue#>.md`, with the fields **Issue, Paths, Failure class, Lesson** (full format in `lanes/ship.md`). Bind without a trailing slash; the pointers add the `/`. Ship writes an entry when the item bounced or parked on its way through; design reads the entries whose Paths overlap its touched paths. Unbound → both steps are skipped |
| `PASS_TOKEN_CAP` | `250000` | dispatch: one worker pass's token ceiling, judged as it ends |
| `PASS_DURATION_CAP_MIN` | `45` | dispatch: minutes one worker pass may run before it is stopped |
| `CYCLE_TOKEN_CAP` | `750000` | dispatch: token total after which a cycle spawns no worker |
| `TOKEN_TOOL` | `vtk`, transparent-wrapper mode — never prefix it (see `docs/Development_TokenTools.md`); commands run unwrapped where it is absent | shell-output compactor and its mode (explicit-prefix / transparent-wrapper — see `.github/agents/sdlc-worker.agent.md`) |
| `VERIFY_STANCE` | the `verifier` role's adversarial stance, checklist in `.github/agents/verifier.agent.md` (this repo ships the role agents, `docs/Development_ModelRouting.md`) | verify: an extra review stance or checklist the lane applies **inline** — never spawned, never delegated. Unbound → that clause is skipped |
| `AUDIT_STANCE` | the `security-executor` role's checklist in `.github/agents/security-executor.agent.md` | audit: an extra review stance or checklist the lane applies **inline**, adversarially — never spawned, never delegated. Unbound → that clause is skipped |
| `TELEMETRY_ENV` | | dispatch: where the dispatcher's launch environment enables Claude Code telemetry, and the static resource tag it sets (variable list in `docs/Development_SdlcAdoption.md`); never the secret itself. Unbound → no telemetry, and the digest says `telemetry: off`. Prompt, response and tool content stay redacted; never bind a content-logging variable |
| `GARDEN_FINDINGS` | *(unbound: no detector until the doc-drift detector, part (b) of #32, lands)* | dispatch Step 0c: path, relative to `<REPO_PATH>`, of a drift detector's findings file (a JSON array of `{"title", "body", "duplicate_of"?}`, the `discover` schema). Bound → the binding's `garden` op files each new finding as a `stage:intake` issue on `sdlc:hold`, at most 3 open at once; a human removes the hold to release each one. Unbound → Step 0c is skipped and the digest says `garden: off`. A detector must never write a security-sensitive finding there |

## Variation points (`docs/Development_SdlcComposability.md`)

- **Spine:** `intake → design → queued → build → verify → audit → ship` with the collapsed tail.
- **VP1 tracker:** exactly as `bindings/gh-issue/BINDING.md`; labels per its `labels.md`.
- **VP2 topology:** single repo.
- **VP3 modules:** design UX track **off** (`DESIGN_ARTIFACTS` unbound — spec track only); PSI
  lane **off**; lessons loop **on** (`LESSONS_DIR` bound); gardening generator **off**
  (`GARDEN_FINDINGS` unbound — dispatch Step 0c skipped).
- **VP4 dispatcher:** trigger is **a scheduled task** (`sdlc-dispatch`, hourly, one
  `dispatch.md` cycle per run), plus manual focused runs (`focus.md`) under `attended.md`. Work
  is released by hand: the owner files issues with `sdlc:hold` and removes the hold one issue at
  a time, worker discoveries arrive held, and an untrusted author's issue stays parked until a
  human runs `sdlc vouch`. The human gates are unchanged: plan approval at `stage:queued`, the
  merge, and every PARK. Registering the task was the owner's call, made with the binding's
  residual trust risks in view (the repo is public). Machine lock
  `.git/sdlc-maint.lock`; issue-scoped worktrees at `<WORKTREE_ROOT>/<issue#>`; lane tiers per
  `dispatch.md`'s table; shared dependency install not applicable (zero dependencies — the
  `node-modules` step is a no-op). Expected main-checkout state: the main checkout carries an
  owner-held uncommitted change to `.claude/settings.json`. The dispatcher and workers leave it
  alone (never stage, stash, commit or revert it); a digest or claim `status:` line showing it is
  expected, not a fault.
- **VP5 quality bars:** the commands above; no linter, so the lint gate is the two static
  checks; `KNOWN_ENV_LIMITS` declares the prompt-only substitute for the real run.
- **Deterministic core:** `<SDLC_CLI>` owns every operation `BINDING.md` or `DISPATCHER.md` marks
  **CLI**.
- **Self-hosting:** this repo is the canonical spec, so the pipeline edits its own prompts and
  CLI. `SDLC_CLI` is pinned to the main checkout (`<REPO_PATH>`, which the dispatcher resolves to
  an absolute path) so a worker never executes its branch's unmerged CLI. Issues that change the
  dispatcher, claim, emit or eligibility machinery are built by hand and carry `sdlc:hold`.

## Known deviations from spec

List each with why. Undeclared divergence is drift; declared divergence is legitimate.

None. The `verifier` / `security-executor` stances the verify and audit lanes apply are bound
through `VERIFY_STANCE` / `AUDIT_STANCE` above, not added to the lane prompts.
