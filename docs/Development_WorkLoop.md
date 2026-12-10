# The work loop: a minimal agent-driven task workflow

**Status: draft for discussion.** Nothing in `sdlc/` depends on this document yet.

A stage-based loop for any task-based process an agent runs on an owner's behalf: operating an
installed tool on real data, a recurring administrative process, a one-off migration. It carries
no assumption that software is being built, and none that a software "engine" sits underneath.
The agentic SDLC ([Development_AgenticSDLC.md](Development_AgenticSDLC.md)) is the same loop with
every step expanded into a lane; see § Relation to the SDLC.

The loop was extracted from three attended, non-software workflows that had converged on the same
shape by hand. It is deliberately the smallest thing that still holds the ideas that matter.

## The loop

One pass takes one item through seven steps. Each step has one rule; the rules are the workflow.

| Step | What happens | The rule |
|---|---|---|
| 1. Find | Pick the next ready item from the tracker. | One item per pass. All state lives on the item, so any later session can resume it. |
| 2. Plan | Decide how the item will be done. | The plan names the effect, the check that will prove it, and whether the effect can be undone. |
| 3. Gate | The owner approves the plan. | On by default. The profile's gate rule decides, never the agent's judgment in the moment. |
| 4. Do | Carry out the plan. | Only what the plan says. A deviation returns to Plan (and to the Gate, if gated). |
| 5. Verify | Run the check the plan named. | The check is deterministic or it is the owner. On failure, stop; never adjust a result to make the check pass. |
| 6. Record | Write down what happened. | Evidence goes on the item. Knowledge is updated only for a lesson that will recur. Follow-up work becomes a new item, not extra work now. |
| 7. Close | Clean up and mark the item done. | Leave nothing behind that the next pass would have to guess about. |

**The escape.** Any step may stop and hand the item to the owner (`needs-owner`) with a note saying
what is needed. Questions of judgment — which of two conflicting sources is right, whether a
surprising result is acceptable — always take the escape; the agent never settles them itself.

**Item states.** Three are enough: open, `needs-owner`, done.

## The gate

The gate is on unless the profile turns it off. A profile may declare task types that run
**ungated**, and a workflow may be ungated throughout. A task type qualifies only when all three
hold:

- its effect is reversible, or confined to a place where a mistake costs nothing;
- nothing leaves the workflow's boundary (no message sent, nothing published, no money moved);
- its check is deterministic.

An ungated pass still plans, verifies and records; it skips only the wait for approval. A failed
check on an ungated pass takes the escape.

## The profile

What a project states to adopt the loop. A section of the project's agent instructions is enough.

| Slot | The project's answer |
|---|---|
| Tracker | Where items live, and how the next one is chosen. |
| Instructions | Project rules, plus per-target playbooks where targets differ. |
| Tools | What the agent may use to act. Where a deterministic tool exists, it is the only way to change state. |
| Boundary | What the agent must never do or touch, and where data may and may not go. |
| Gate rule | Which task types, if any, run ungated. |
| Check | What counts as verified, per task type. |
| Sinks | Where output and knowledge are written. |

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
