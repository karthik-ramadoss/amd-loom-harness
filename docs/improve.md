# Improving the harness itself (lib/improve.ts, `loom-pi improve`, `loom_improve`)

What the harness lacks shows in the work it runs: the same script written again, a rule that misleads, a person who has to
say a thing twice. This is the list of those, and the way from there to a tested change. It calls no model, starts no agent
and never changes the harness that runs.

## The list

An agent says it with `loom_improve` and goes on; a person with `loom-pi improve add`. Four kinds: `missing`, `repeated`,
`wrong`, `learned`. The same problem in other words becomes another example of the entry that is there. Two reports of one
session on one day are one example.

    loom-pi improve                     what is open, in work, and what needs your decision
    loom-pi improve opportunities [ID]  the list, best first, with the terms; or one entry with everything known
    loom-pi improve add KIND TITLE --text TEXT [--ref R] [--project P] [--session S] [--benefit B] [--effort E]
    loom-pi improve add --file FILE     many at once (a JSON array, each with its `examples`)
    loom-pi improve history [ID]

The order is benefit times how often (independent examples), how widely (projects) and how sure (examples with a record),
over the effort. Risk is no term of it: it decides who has to agree. The file is one for the machine
(`~/.cache/loom-harness/improve`, `$LOOM_IMPROVE_DIR`), since what one project lacks the next one lacks too. It may name
private projects and stays on the machine.

## The mode

`~/.config/loom-harness/improve.json`, a person's file; no lane's configuration can raise it:

    { "mode": "develop", "evaluator": "~/evals/replay.mjs", "tests": "node --test test/*.test.ts" }

`off` records nothing, `observe` (default) keeps the list, `propose` is for plans, `develop` also lets a candidate be built.
There is no mode in which a change is released by itself.

## A candidate

    loom-pi improve develop ID          a worktree and branch of its own from a commit of the trusted branch, and a brief
    loom-pi improve evaluate ID         the trusted commit and the candidate by the same evaluator, and the tests
    loom-pi improve review ID admit|object --by WHO --ref FILE
    loom-pi improve accept|reject|reopen ID WHY
    loom-pi improve compare DIR DIR     the evaluator on two trees, nothing recorded

- **One at a time.** A session that builds one has `LOOM_IMPROVE=ID` in its environment and cannot start another.
- **The brief** shows the examples. Those marked `heldOut` are counted in it and not shown.
- **The evaluator** is a script outside both trees: `node EVALUATOR CHECKOUT --json` prints `[{"id": …, "pass": true}]`. One that
  the candidate could change is refused. What is evaluated is the commit its branch is at, in a fresh folder with its own copy of
  the packages; a later commit asks again. Only the evaluator in `improve.json`, as it is now, counts for accepting.
- **The result** names what was gained and what was lost. It says that behaviour changed, not that a program got faster.
- **The review** is by somebody other than the author, and not from the session that builds. An objection stands until the one who
  made it admits, also over later commits. Who reviewed is what the recorder says: the person who accepts sees each review and its file.
- **Accepting** takes a person at a terminal: passing tests, nothing lost, a review that admits this very commit. It merges
  nothing; it prints the merge.

What a change needs follows from the files it touches, whatever its author calls it: what counts as verified or correct,
what an agent may do, what may be spent, releases, this gate, and tests that were there before are named for the person who
decides. Rejected candidates stay on record with their evidence.

## Which harness wrote a record

Ledger entries and routing decisions carry `harness`, the version of the session or runner that wrote them
(lib/version.ts), so that what came before a change can be told from what came after.
