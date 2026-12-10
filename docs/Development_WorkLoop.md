# The work loop: a minimal agent-driven task workflow

**Status: draft for discussion.** Fitted on paper to three live workflows and revised from
that.

A stage-based loop for any task-based process an agent runs on an owner's behalf: operating an
installed tool on real data, a recurring administrative process, a one-off migration. It carries
no assumption that software is being built, and none that a software "engine" sits underneath.

The loop was extracted from three attended, non-software workflows that had converged on the same
shape by hand. It is deliberately the smallest thing that still holds the ideas that matter.

## The loop

One pass works one item through seven steps. Each step has one rule; the rules are the workflow.

| Step | The rule |
|---|---|
| 1. Find | Release what is no longer blocked, then take the next ready item, or the one the owner names. One item per pass. All state lives on the item, so any later session can resume it. |
| 2. Plan | The plan names each effect, the check that will prove it, and whether it can be undone. A playbook can be the plan; a dry run is its best form. |
| 3. Gate | The owner approves the plan, or the dry run's output. On by default. The profile's gate rule decides, never the agent's judgment in the moment. |
| 4. Do | Only what the plan says. A deviation returns to Plan (and to the Gate, if gated). |
| 5. Verify | Run the check the plan named. It is deterministic or it is the owner. On failure, stop; never adjust a result to make the check pass. |
| 6. Record | Evidence goes on the item. Knowledge is updated only for a lesson that will recur. Follow-up work becomes a new item, not extra work now. |
| 7. Close | Leave the item in a true state: done, `needs-owner` or `blocked`. Nothing is left that the next pass would have to guess about. |

**Effects.** An item often holds several effects (three downloads, an import, a push). Steps 2 to
5 repeat for each one, and the gate applies to each effect, not once to the item. Where an effect
cannot be undone, its check runs on the preview, before Do, as well as after. A change to
knowledge that steers later passes (a rule, a mapping) is an effect too, and sits in a gate tier.

**Passes and items.** A pass always reaches Close; an item need not finish in one pass. Close
states where the item stands, and a later pass picks it up from the item alone. A pass that
changes nothing (a lookup, a report read back) ends at its answer, with nothing to gate, record or
close.

**Nested loops.** Any step may itself be a loop with its own steps, tools and check: a Find that
scopes and de-duplicates, a Verify that walks each change. Write one down only where its method is
not the obvious one. An inner loop keeps the outer boundary and gate rule, keeps its state on the
outer item, and returns one result to its step; its escape is the outer escape.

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

## Optional considerations

Not part of the loop. Add one only when its condition holds, and keep each to a few lines.

| Consider | When | Minimum |
|---|---|---|
| Knowledge base | Work depends on facts learned in earlier passes. | Where it lives, who may change it, and a date on anything that goes stale. |
| Doc tiers | Instructions outgrow one file. | Rules always loaded; playbooks loaded per target; deep reference read on request. |
| Locking | Two agents or sessions can work the tracker at once. | A claim on the item before Do, released at Close. |
| Hand-off | A pass finds work that belongs to another workflow. | File an item in that workflow's tracker and stop; never act across the boundary. |
| Unattended runs | No owner is present during a pass. | A gated effect waits; a budget cap and a retry limit end the pass. |
| Independent check | The doer's own check is not enough. | A second agent or the owner runs Verify. |
| Undo | An effect is hard to reverse. | A backup before Do, or a log that can be replayed backwards. |

## Open questions

- Whether the profile needs a template file, or a heading convention is enough.
- Whether a playbook template belongs here (the per-target playbooks seen so far share headings).
