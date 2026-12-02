# Changelog

Releases of the model-repo spec, newest first. The version is the version of the **spec** that
forks port, under semver: while the spec is at `0.x`, a breaking change bumps MINOR and anything
else bumps PATCH. From `1.0.0` on, a breaking change bumps MAJOR; a new `<KEY>`, a changed lane
behaviour, or a new or changed CLI command bumps MINOR; a wording or bug fix that asks nothing of
a fork bumps PATCH. "Breaking" means a fork must act or it stops working: the label taxonomy, the
worker contract, the result block, or a removed or renamed key or operation.

Every entry carries a `### Porting notes` block with four bullets (placeholders, lane behaviour,
CLI commands, breaking), each saying "none" when empty. Forks re-sync tag to tag by reading the
Porting notes of every release after their pin, oldest first. The release process and the pin
convention are in
[`docs/Development_SdlcAdoption.md` section 10](docs/Development_SdlcAdoption.md#10-staying-current).

## Unreleased

Nothing yet.

## v0.1.0

### Summary

- The SDLC core: the universal worker loop (`sdlc/README.md`), the lane prompts
  (`sdlc/lanes/`), the dispatcher (`sdlc/dispatch.md`) and its focused form (`sdlc/focus.md`).
- Three tracker bindings: `gh-issue` (the template default), `ado-feature` and `ado-pbi`.
- The `sdlc.mjs` reference CLI for the `gh-issue` binding, with its unit tests.
- The tracker-neutral lint ratchet (`sdlc/tools/check-lint-baseline.mjs`).
- The lessons loop (`<LESSONS_DIR>`) and canonical clarification markers.

### Porting notes

- **Placeholders:** `SPEC_VERSION` now takes the form `model-repo vX.Y.Z` (it used to be a tag or
  a sha). No new or renamed keys.
- **Lane behaviour:** none.
- **CLI commands:** none.
- **Breaking:** none. This is the baseline release. A fork pinned by sha diffs from its sha to
  `v0.1.0` per `proj-upstream-sync`, then pins `model-repo v0.1.0`.
