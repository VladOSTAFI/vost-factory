---
name: writing-plans
description: "Use inside a vost job, after the design was approved or the plan sent back: writes plan.md with its vost-slices block in the job folder."
---

# Writing Plans

## Overview

Write implementation plans for an engineer who has not seen this codebase or this spec. Assume they write idiomatic code in the project's language once they know the exact interface and the exact test, and that they will make a reasonable choice wherever the plan leaves one open. What they cannot know is what you decided: which files, which names and signatures, which values from the spec, which tests prove each task. Document those. Give them the whole plan as bite-sized tasks. DRY. YAGNI. TDD. Frequent commits.

**Announce at start:** "I'm using the writing-plans skill to create the implementation plan."

**Context:** The `vost` CLI creates one branch and one worktree per slice at execution time. You do not create worktrees or branches.

**Save the plan to:** `plan.md` in the job folder (`<project>/.vost/jobs/<job id>/plan.md`, named in the message that started you), next to the approved `design.md`. The job folder is not tracked by git: do not commit the plan and do not write it into the project's tree.

**Spec:** the plan's `Spec:` line is the path of that job's `design.md`.

## Scope Check

If the spec covers multiple independent subsystems, it should have been broken into sub-project specs during brainstorming. If it wasn't, suggest breaking this into separate plans — one per subsystem. Each plan should produce working, testable software on its own.

## File Structure

Before defining tasks, map out which files will be created or modified and what each one is responsible for. This is where decomposition decisions get locked in.

- Design units with clear boundaries and well-defined interfaces. Each file should have one clear responsibility.
- You reason best about code you can hold in context at once, and your edits are more reliable when files are focused. Prefer smaller, focused files over large ones that do too much.
- Files that change together should live together. Split by responsibility, not by technical layer.
- In existing codebases, follow established patterns. If the codebase uses large files, don't unilaterally restructure - but if a file you're modifying has grown unwieldy, including a split in the plan is reasonable.

This structure informs the task decomposition. Each task should produce self-contained changes that make sense independently.

## Task Right-Sizing

A task is the smallest unit that carries its own test cycle and is worth a
fresh reviewer's gate. When drawing task boundaries: fold setup,
configuration, scaffolding, and documentation steps into the task whose
deliverable needs them; split only where a reviewer could meaningfully
reject one task while approving its neighbor. Each task ends with an
independently testable deliverable.

## Step Granularity

**Each step is one action with a checkable result:**
- "Write the failing test" - step
- "Run it to make sure it fails" - step
- "Implement the minimal code to make the test pass" - step
- "Run the tests and make sure they pass" - step
- "Commit" - step

## Plan Document Header

**Every plan MUST start with this header:**

```markdown
# [Feature Name] Implementation Plan

> **For agentic workers:** The vost factory executes this plan slice by slice, one task at a time, from the briefs it writes for each task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** [One sentence describing what this builds]

**Architecture:** [2-3 sentences about approach]

**Tech Stack:** [Key technologies/libraries]

**Spec:** [path to the spec/design doc this plan implements — the plan
argues from the spec, so the spec travels with it; executors read both]

## Global Constraints

[The spec's project-wide requirements — version floors, dependency limits,
naming and copy rules, platform requirements — one line each, with exact
values copied verbatim from the spec. Every task's requirements implicitly
include this section.]

## Review Focus

[The five input classes or failure modes the spec implies but no task's
tests exercise that are most likely to bite a person using this software
— one line each, naming the input or condition and the behavior a
reasonable person would expect, most likely first. The spec is a vision
document: it says what the software must do, not everything it will
meet, and its silence on an input is not permission for that input to
break the program. Write the list here, once, with the spec in front of
you. Then, for each line, add the test that pins it to the task that
owns the code, in that task's own step style.]

---
```

## Task Structure

````markdown
### Task N: [Component Name]

**Files:**
- Create: `exact/path/to/file.py`
- Modify: `exact/path/to/existing.py`
- Test: `tests/exact/path/to/test.py`

**Depends on:** Task 2, Task 5 (only when this task uses what those tasks produce; omit the line otherwise. A task may depend on tasks of its own slice or of lower slices, never of a later slice)

**Interfaces:**
- Consumes: [what this task uses from earlier tasks — exact signatures]
- Produces: [what later tasks rely on — exact function names, parameter
  and return types. A task's implementer sees only their own task; this
  block is how they learn the names and types neighboring tasks use.]

- [ ] **Step 1: Write the failing test**

```python
def test_specific_behavior():
    result = function(input)
    assert result == expected
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pytest tests/path/test.py::test_name -v`
Expected: FAIL with "function not defined"

- [ ] **Step 3: Implement `function(input: InputType) -> ResultType` in `exact/path/to/file.py`**

One line on the approach when the signature and the test leave a choice
(which library call, which data structure); a code block only for an
algorithm they do not determine.

- [ ] **Step 4: Run test to verify it passes**

Run: `pytest tests/path/test.py::test_name -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add tests/path/test.py src/path/file.py
git commit -m "add specific feature"
```
````

## What a Step Contains

A step is done when the implementer can write exactly one reasonable thing
from it. That is the whole requirement: unambiguous, not complete. Each kind
of step carries what makes it unambiguous and nothing more:

- **A test step:** the test's name and its assertions, as code, with the
  spec's exact values in them.
- **A code step:** the exact signature (name, parameters, return type), the
  file it lives in, and the specific values the spec pins. The implementer
  writes the body. A body appears only for an algorithm the signature and
  tests do not determine, or for exact copy the spec fixes.
- **A verification step:** the command to run and the output that means it
  passed.
- **A reference to another task:** that task's Interfaces block says what
  to use; the plan does not repeat that task's code.

A plan is the set of decisions the implementer cannot make alone. A plan
longer than the code it describes has written the code instead. Lines that
decide nothing ("TBD", "handle edge cases", "add appropriate validation",
"write tests for the above", a type or function no task defines) are the
opposite failure, and the self-review catches both.

## Slices

The plan ends with a `Slices` section. Each slice becomes one pull request in a stack, so the split is part of the plan and you confirm it with your human partner at the second approval.

**Slice rules:**
- A slice covers one concern that can be reviewed on its own.
- A slice passes every check (types, lint, tests, build) without the slices above it.
- A slice depends only on slices below it: a task in slice 2 may use what a task in slice 1 produces, never the reverse.
- Every task belongs to exactly one slice, and a slice lists its tasks by number.
- Slices are numbered 1..n with no gaps, and tasks run in the order of their slice, then their number.
- A small job is a single slice, which gives one draft PR.
- If the slices are independent of each other, propose separate jobs instead of one stack.

**Branches:** branch names are fixed here, so they are approved with the plan. The job ID never appears in a branch name.

| Case | Branch |
|---|---|
| Ticket (e.g. `ENG-123`), one slice | `feature/ENG-123` |
| Ticket, several slices | `feature/ENG-123-<slice slug>` for each |
| No ticket, one slice | `feature/<job slug>` |
| No ticket, several slices | `feature/<job slug>-<slice slug>` for each |

The CLI refuses a plan whose branch already exists locally or on the remote, so if `vost submit` reports one, choose another name.

**The machine-readable block.** The section contains exactly one fenced block tagged `vost-slices` holding a JSON array. The CLI validates it when you run `"${CLAUDE_PLUGIN_ROOT}/bin/vost" submit`:

````markdown
## Slices

```vost-slices
[
  { "n": 1, "title": "CSV serializer", "branch": "feature/ENG-123-serializer", "tasks": [1, 2], "surfaces": [] },
  { "n": 2, "title": "Export button", "branch": "feature/ENG-123-export-button", "tasks": [3], "surfaces": ["ui"] }
]
```
````

- `n`: the slice number. `title`: a short name. `branch`: the branch name from the table. `tasks`: the numbers of the `### Task N:` headings in this slice.
- `surfaces`: `"security"` when the slice changes authentication, data handling or access, `"ui"` when it changes the user interface, else `[]`. Mark a surface only when you can name the reason: at review time the CLI also adds reviewers from the actual diff (auth and session paths, redirects, cookies, queries, markup and style files and more), so a mark is for what only you know from the plan. A mark never removes a reviewer the diff selects, and a marked surface always gets its reviewer.

- `fast` (optional): `true` only for a small job that is one slice with one task and needs no slice-lead or task review (a typo, a one-line fix, a config value). The CLI refuses it on any other plan, and while `fastPath` is false in `.vost/config.json`. Propose it only when you can say why the job is small and touches nothing security-sensitive: the final review still adds every reviewer if the diff matches a security rule or exceeds `fastPathMaxLines`.

Below the block, write one short paragraph per slice saying what it delivers and why it stands alone.

## Self-Review

After writing the complete plan, look at the spec with fresh eyes and check the plan against it. This is a checklist you run yourself — not a subagent dispatch.

**1. Spec coverage:** Skim each section/requirement in the spec. Can you point to a task that implements it? List any gaps.

**2. Step scan:** Every step must let the implementer write exactly one reasonable thing, and no step may carry more than that: a line that decides nothing is a gap, a function body the signature and tests already determine is a transcript. Fix both.

**3. Type consistency:** Do the types, method signatures, and property names you used in later tasks match what you defined in earlier tasks? A function called `clearLayers()` in Task 3 but `clearFullLayers()` in Task 7 is a bug.

**4. Review Focus:** For each input class or failure mode the spec implies, is there a task whose tests exercise it? The five uncovered ones most likely to bite a person go in the Review Focus section, and each line there gets its test added to the owning task. An empty section means you checked and found none, not that you skipped the check.

**5. Slices:** Does every task appear in exactly one slice? Does any task use something a later slice produces? Do the slice numbers run 1..n? Would each slice pass the checks alone? Fix the block before you submit.

**6. Proportion:** Compare the plan's length to the spec's. A plan several times longer than the spec it implements is a transcript of the program, not a plan. If code blocks are most of the document, replace bodies with signatures, test names and assertions, and check that each step is still unambiguous.

If you find issues, fix them inline. No need to re-review — just fix and move on. If you find a spec requirement with no task, add the task.

## Handoff

After saving and self-reviewing the plan, run `"${CLAUDE_PLUGIN_ROOT}/bin/vost" submit <id>`, where `<id>` is the job ID from the message that started you. The CLI checks the `vost-slices` block (every task in one slice, slices numbered 1..n, no dependency on a later slice) and the branch names, and refuses with the reasons when something is wrong: fix the plan and submit again.

When it succeeds, say: "The plan is saved as `plan.md` in the job folder. Please review it, including the slices and branch names, and run `/vost:approve <id>` to approve it." Only your human partner can approve, and an edit to `plan.md` after approval voids the approval. Do not run `vost approve` yourself. There is no choice of execution method: after the second approval the job joins the queue and the factory runs it.
