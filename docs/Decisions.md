# Decisions

One line per decision, linking the issue that holds the debate.

- Lessons store: docs directory `docs/lessons/` (one file per issue, bound as `LESSONS_DIR`,
  written by ship), not the doc-tier harvest: #24
- Clarification markers: the syntax inside a code span or code block is a mention, not an open
  marker; only plain-prose markers block ADVANCE: #29
- Issue branch: every reader takes the one remote `<type>/<N>-<slug>` branch (design docs
  branch excluded; zero or several is unreadable); build recuts an adopted off-pattern branch,
  and the no-branch fallback runs on a verify-cut `test/<N>-<slug>` host branch: #100
- Doc-drift gardening: a scheduled generator files capped (3 open), held `stage:intake` items;
  no new lane; doc drift only in this repo, ratchet retirement left to adopters: #32
