# The work loop: a minimal agent-driven task workflow

**Status: draft for discussion.** Fitted on paper to three live workflows and revised from
that. Nothing in `sdlc/` depends on this document yet.

A stage-based loop for any task-based process an agent runs on an owner's behalf: operating an
installed tool on real data, a recurring administrative process, a one-off migration. It carries
no assumption that software is being built, and none that a software "engine" sits underneath.
The agentic SDLC ([Development_AgenticSDLC.md](Development_AgenticSDLC.md)) is the same loop with
every step expanded into a lane; see § Relation to the SDLC.

The loop was extracted from three attended, non-software workflows that had converged on the same
shape by hand. It is deliberately the smallest thing that still holds the ideas that matter.

## The loop

One pass works one item through seven steps. Each step has one rule; the rules are the workflow.

| Step | What happens | The rule |
|---|---|---|
| 1. Find | Make the queue true (release what is no longer blocked), then pick the next ready item, or take the one the owner names. | One item per pass. All state lives on the item, so any later session can resume it. |
| 2. Plan | Decide how the item will be done. | The plan names each effect, the check that will prove it, and whether it can be undone. A playbook can be the plan; a dry run is its best form. |
| 3. Gate | The owner approves the plan, or the dry run's output. | On by default. The profile's gate rule decides, never the agent's judgment in the moment. |
| 4. Do | Carry out the plan. | Only what the plan says. A deviation returns to Plan (and to the Gate, if gated). |
| 5. Verify | Run the check the plan named. | The check is deterministic or it is the owner. On failure, stop; never adjust a result to make the check pass. |
| 6. Record | Write down what happened. | Evidence goes on the item. Knowledge is updated only for a lesson that will recur. Follow-up work becomes a new item, not extra work now. |
| 7. Close | Clean up and leave the item in a true state. | Done, `needs-owner` or `blocked` — whichever is so. Nothing is left that the next pass would have to guess about. |

**Effects.** An item often holds several effects (three downloads, an import, a push). Steps 2 to
5 repeat for each one, and the gate applies to each effect, not once to the item. Where an effect
cannot be undone, its check runs on the preview, before Do, as well as after. A change to
knowledge that steers later passes (a rule, a mapping) is an effect too, and sits in a gate tier.

**Passes and items.** A pass always reaches Close; an item need not finish in one pass. Close
states where the item stands, and a later pass picks it up from the item alone. A pass that
changes nothing (a lookup, a report read back) ends at its answer, with nothing to gate, record or
close.

**The escape.** Any step may stop and hand the item to the owner (`needs-owner`) with a note saying
what is needed. Questions of judgment — which of two conflicting sources is right, whether a
surprising result is acceptable — always take the escape; the agent never settles them itself.
`needs-owner` means nothing is left that the agent can do: asking the owner to approve a dry run
or sign in during a pass is ordinary work, not the escape. An answer that will apply again is
recorded as a **settled decision**, so the same question is never asked twice.

**Item states.** Four: open, `blocked` (waiting on another item or a date, named on the item),
`needs-owner`, done.

## The gate

Every kind of effect sits in one of three tiers, and the profile says which:

- **Gated** (the default): the agent acts after the owner approves.
- **Owner-only**: the agent never acts; it gives the owner the exact action to take.
- **Ungated**: the agent acts without waiting.

A profile may declare kinds of effect that run ungated, and a workflow may be ungated throughout.
A kind qualifies only when all three hold:

- its effect is reversible, or confined to a place where a mistake costs nothing;
- nothing leaves the workflow's boundary (no message sent, nothing published, no money moved);
- its check is deterministic.

An ungated effect is still planned, verified and recorded; it skips only the wait for approval. A
failed check on an ungated effect takes the escape.

## The profile

What a project states to adopt the loop. A section of the project's agent instructions is enough.

| Slot | The project's answer |
|---|---|
| Tracker | Where items live (a tracker, or a tool's own queue), and how the next one is chosen. Optionally the goal, and a roadmap that orders the items. |
| Instructions | Project rules, plus per-target playbooks where targets differ. |
| Tools | What the agent may use to act. Where a deterministic tool exists, it is the only way to change state. |
| Boundary | What the agent must never do or touch, and where data may and may not go, the tracker and the record included. |
| Gate rule | Which kinds of effect are owner-only, and which, if any, run ungated. |
| Check | What counts as verified, per kind of effect. |
| Sinks | Where output, knowledge and settled decisions are written. |

## Left out on purpose

Locks, dispatch, author trust, retry, budget caps, stage markers, a separate verifier role. They
earn their cost only when runs are unattended or concurrent, and can be added as optional modules
when a workflow needs them. The SDLC has all of them because it runs that way.

## Relation to the SDLC

| Loop step | SDLC stage |
|---|---|
| Find | intake |
| Plan | design |
| Gate | queued |
| Do | build |
| Verify | verify, audit |
| Record, Close | ship |

The two share vocabulary — owner gates, the escape to a human, evidence on the item — and nothing
else. The SDLC does not derive from this document, and its spine is not a variation point
([Development_SdlcComposability.md](Development_SdlcComposability.md)). Where a workflow operates
software that the SDLC builds, the link between them is one-way: a pass that needs the software
changed files an item in that software's tracker and stops.

## Open questions

- Whether the profile needs a template file, or a heading convention is enough.
- Whether a playbook template belongs here (the per-target playbooks seen so far share headings).
- Which optional module comes first if a workflow goes unattended: a lock, or a budget cap.
