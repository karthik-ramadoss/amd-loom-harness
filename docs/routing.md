# Routing and execution presets

Which model, on which CLI, at which effort, does each piece of work: a lane, a companion, a research round, a review.
One setting, a *preset*, decides it for all of them. Without a preset nothing described here is active: every lane and
slot keeps the model its own setting names (`piModel`, `agents`, `companions`, ...), and no record is written.

```jsonc
// loom-distro.json
{ "routing": { "preset": "balanced", "role": "kernel-implementation" } }
```

```
loom-pi presets list | show NAME | validate        # the presets, and what cannot run on this machine
loom-pi routing explain --role mechanism-discovery # one route and every decision behind it
loom-pi . --preset adaptive --role kernel-implementation --dry-run
loom-pi pane new kernels lanes/kernels --preset balanced --role kernel-implementation
loom-pi pane new boss . --preset balanced --role overseer
loom-pi routing demo                               # made-up campaigns, no model and no GPU
```

## The presets

| | who does the work | use it for |
|---|---|---|
| `lite` | the worker executes, the strategist reasons | well-specified work at low cost |
| `balanced` | as lite, plus GPT-6.3 Astra for hard discovery and Claude Opus 5.6 for independent review | a predictable cost for frontier reasoning |
| `premium` | the four models side by side | open-ended research, fewer shared blind spots |
| `adaptive` | a controller moves each lane between the three as its evidence changes | autonomous optimization campaigns |

`adaptive` is meant for new autonomous campaigns. So far it has been checked on made-up campaigns and on recorded
decisions, not on a real campaign: until it has been, `balanced` is the safer start. No preset is a default: a workspace
that names none stays as it is. `mix` in a preset is the share of runs per model it aims at over a large workload; it is
reported (`loom-pi stats --group-by model`), never forced.

### Binding a model

The registry (`config/models.json`) gives each model a stable alias. `worker` and `strategist` are named by their part and
bound on each machine; `astra` and `opus` are bound already. What depends on a machine goes in an overlay,
`~/.config/loom-harness/models.json` (or `$LOOM_MODELS_FILE`, or `routing.models` in a workspace): identifiers, a
wrapper's name, a Codex profile, pi's provider, prices. Never put a secret there.

```jsonc
{ "models": {
    "worker": {
      "name": "Example Flash", "provider": "example", "prefer": ["agy"],
      "backends": { "agy": { "model": "example-flash", "efforts": ["xhigh"], "effortFlag": false } },
      "pricing": { "input": 0.3, "output": 2.5, "cacheRead": 0.03, "unit": "USD per 1M tokens", "billing": "gateway", "source": "the gateway's price page", "date": "2027-01-01" } },
    "astra": { "backends": { "codex": { "args": ["--profile", "work"] } } } } }
```

A role on an unbound model fails with this advice. Nothing is substituted in silence: a model that is missing, an effort
its CLI does not take and a CLI a slot cannot use are errors, unless the preset declares a fallback (`fallback`), which
the route then names with its reason. The shipped presets declare none.

### Roles, slots and layers

A *role* is a kind of work (`loom-pi routing roles`, `config/roles.json`); a *slot* is a place in the harness that runs a
model. Each slot plays one role: `companion:designer` is mechanism-discovery, `companion:implementer`
kernel-implementation, `companion:reviewer` scientific-review, `research-rounds` and `scout` literature-research, and so on
(`routing.slots` changes that). A route is resolved field by field, the first layer that says something wins:

1. the command line: `--preset`, `--role`, `--coverage`, `--role-model ROLE=MODEL[:EFFORT][@CLI]`;
2. the workspace: `routing.roles.ROLE`;
3. the preset;
4. the registry's defaults.

## Slots

With a preset, every run the harness starts itself asks for its role's model, holds its budget before it starts and
settles it with what it used (lib/routing/slots.ts): the companions and `loom_implement`, the internal overseer and
ranker, the research planner, research rounds, the orchestrator, a scout's questions, the knowledge judge and the release
notes. A refused run does not start and says why. It does not fall back to the slot's old model, which would spend outside
the budget unseen.

Some companions keep their own setting: one whose model was set by hand (`/companion set NAME model=...`), one of kind
`command`, and any the workspace added itself. To change a built-in one under a preset, change its role:
`routing.roles.scientific-review`.

## Lanes

A lane with a role starts on its route. Its launcher resolves the route at every start, so a relaunch under `adaptive`
follows the state the lane is in; a running session keeps its model (switching would throw its cache away). A lane
without a role keeps its own model, and its companions run under the preset.

The session is a run like any other: decided and held at the start, charged every few minutes from what its CLI recorded
(tokens, GPU lock time, trials, wall time), and settled at its end. When a budget is spent the harness pauses the lane:
the agent checkpoints, trials and nudges stop, everything is kept. `loom-pi resume` goes on once there is room, under the
routing the lane was started with; it grants none by itself. All sessions the lane has in one run (`/new`, `/resume`,
`/clear`) are added up. A CLI that ends before its first request gives back what was held for it.

What the command line says is passed on to whatever the lane starts, except its role, coverage and state: a lane started in
another folder has its own.

`pane new --role overseer` starts a plain pane on the overseer's route. It runs without the harness, so its use is not
charged.

## Coverage

How much of a task machine checks constrain: **A** fully (a specification, its checks, acceptance criteria, a known
family), **B** partly, **C** open-ended. Each role has a usual one; `--coverage`, `routing.coverage` and the coverage of a
`loom_handoff` name the task's. Work that is fully checked can go to a cheaper model, because a wrong result is caught; a
preset's `coverage` table says what each class starts on.

## Verification

Routing reads the harness's own records, and keeps apart what must not be confused (lib/routing/verification.ts): proven
feasible, proven infeasible, unknown, a failed proof attempt, a specification that cannot express the question, an
empirical failure, an invalid measurement, below the target alone, combinable, insufficient evidence, not worth the budget.
Only *proven infeasible* closes a region, under the assumptions its proof names. A failed proof is not a proof of the
opposite; an invalid measurement says nothing; a gain too small alone is kept for a combination.

No preset, model or budget changes what has to be verified. Gates, paired measurements, protected files and approvals are
the same under every one of them.

## Review

Work is reviewed by a model that did not write it: for a review role every model that the lane and its implementer ran on
since the champion was kept is excluded, also one set by hand when the registry knows it. When no other may run, the
review is refused, not given to the author.

`routing.review.paths` names the files trust rests on, by kind:

```jsonc
"review": { "paths": { "tolerance-weakening": ["gates/tolerances.json"], "trusted-boundary": ["proofs/**/Spec.lean"] } }
```

The kinds are verification-assumptions, correctness-meaning, trusted-boundary, acceptance-criteria, tolerance-weakening,
hardware-model and inconclusive-to-rejection. `loom_try` and `loom_submit` wait until a review of exactly these bytes ends
with `VERDICT: admit`; any later edit asks again. A submitted commit is judged by what it holds, not by the work tree.

### Reviews nobody requires

A candidate that passes its checks goes on without another model. Under a preset with `review.optional` (adaptive has it)
a review that nothing requires is asked only where a wrong conclusion would cost much later, and the one who asks names the
reason and the checks that passed (`loom_handoff`, `review: {why, checks}`):

| tier | when | who |
|---|---|---|
| R0 | everything: tests, proofs, compile reports, the measurement's own checks | no model |
| R1 | a new mechanism, an unexplained contradiction, a change of numerical assumptions or of a hardware model | the cheaper policy's reviewer, or the next when that one wrote it |
| R2 | a gain far beyond the forecast, a new specification, "this cannot work", closing a substantial opportunity, a change of the harness | the validate policy's reviewer |
| R3 | an objection that is itself in doubt (`answers: REVIEW`) | a third model |

Its limits are in the preset: `budgetFraction` (5%) of each budget of money, tokens or time that is set, as a ceiling inside it; `perDay` (4) per lane,
which also holds without a budget; `reviewers` (1) for the same bytes, after which the first answer is used; `criticRounds`
(1). When one is reached, the work goes on without the review. Reviews that something requires (trusted files, a finding in
VALIDATE, a lane the operator started as a reviewer) are decided as before and know none of these limits. Who asks cannot
say that a review is required: the changed files and the lane's state do.

The reviewer asked as a companion has no place for a reason: it counts against the same limits and keeps
its usual model. A review whose run failed gave no answer, so the same bytes may be asked about again.

The reviewer may answer that there is no supported objection. An objection has a kind: a contradiction or a counterexample
that comes with a check speaks against the work; a concern becomes a test; missing evidence and open questions are
recorded. An agent cannot move the lane with an objection (`loom-pi routing evidence --kind objection`) that cites an
optional review without such evidence. Two models that agree prove nothing: the check decides.

`loom-pi stats --economics` shows what required and other reviews cost, their share, and the cost of each that found
something. What a review finds twice belongs in a test: `loom_improve`.

## Adaptive

A deterministic controller (lib/routing/adaptive.ts) keeps a state for each lane, and for a hypothesis family within it
when asked (`--family`). The same records always give the same state: it is a fold over evidence, can be replayed, and no
model decides it. One lane's state never moves another's.

| state | the work | ends when |
|---|---|---|
| triage | what is established, its acceptance criteria, what is bounded | it is bounded (exploit) or open-ended (discover) |
| exploit | bounded work on a known mechanism, cheap models | three distinct approaches fail alike, a discrepancy beyond 3 sigma, a composition that regresses, code that does not do what it intends, six approaches without a keep (investigate) |
| investigate | explain what was unexpected | the fix is bounded (exploit), or the region is used up, an assumption has to go, a new mechanism is needed (discover) |
| discover | independent rounds: mechanisms, then bounds, then assumptions | an actionable finding (validate) |
| validate | independent review | admitted with a plan (exploit), or an objection (investigate, discover) |
| paused | nothing: a budget, the operator, or no justified action now | more budget, the operator, new evidence |
| blocked | nothing: a dependency, model or quota is missing | it is there |
| exhausted | every level searched under the current assumptions | new evidence, a changed assumption |
| optimal | proven for the scope the proof names | a changed assumption or contract |

Which static preset each state runs under depends on the *preference* (`--preference`, `routing.preference`):

| | triage | exploit | investigate | discover | validate |
|---|---|---|---|---|---|
| economy | lite | lite | lite | balanced | balanced |
| balanced (default) | balanced | lite | balanced | premium | balanced |
| performance | balanced | balanced | premium | premium | premium |

- **Down at once, up with care.** A move to a cheaper state is never held. A move up needs runs finished in between, at
  most eight a day and two for one cause. An escalation that comes back for the same cause pauses the lane instead of
  going round.
- **Tools first.** A question of a kind that a command answers (a proof check, an admission, a duplicate check, a
  benchmark, what a kernel compiles to) is decided as that command, tier 0, and no model runs: `config/capabilities.json`
  says which, with what it needs, costs and does not do, and the answer names it. A kind without a command goes to a model.
- **High-leverage work** (a performance bound, a campaign's definition, alternatives on a plateau) runs under the discover
  policy at once without moving the lane, except under economy.
- **No threshold ends the work.** A checkpoint that is reached, a reference that is beaten, a kernel near its roofline, a
  used-up parameter sweep, many failures or no more ideas each change *where* the search goes: parameters, kernel,
  dataflow, architecture, algorithm, then the bounds and the assumptions.

### Evidence

Evidence comes from the ledger, the stack, the events and verified results. An agent may add what the harness cannot see,
but only with a record behind it (`--ref`):

```
loom-pi routing evidence --kind understood --is-bounded --has-criteria --ref t41 "the stall is the descriptor reload"
loom-pi routing evidence --kind saturated --level 0 --ref bench/sweep.json "tile sizes 8..256"
loom-pi routing next        # what the state calls for
```

An agent cannot pause a lane, declare it exhausted while a level is unsearched, or declare it optimal. Optimal is computed
from proven bounds.

### Handing back

A stronger model is for the part that needs it. After two frontier runs in a state no further one is given until the work
is handed back (`loom-pi routing handback --resolved TEXT --artifact REF --bounded TEXT --criteria TEXT`): what is
resolved, what is left, and who does the rest: a tool, the cheaper model, or the same one when nothing is bounded yet.

## Handoffs

`loom_handoff` gives one unresolved question to the model the routing picks for a role. It takes a sheet, not a transcript:
objective, question, deliverable and stop conditions are required, and facts need the record that verifies them. Long
entries are refused; a path is given instead. An escalation (`escalate`) needs a reason and its records, goes one level up
and is limited per task. A question that comes round to whoever asked it is refused.

## Discovery rounds

`loom_round` asks the preset's panel (`discovery.panel`) the same question separately: different models, each from another
angle (first principles, hardware, prior work, other designs). They get verified facts only, without the notes kept in the
workspace's memory: a brief with a hypothesis or failed attempts is refused, since it would turn several answers into one. Answers stay outside the workspace until the last
is in. Then they are compared: ideas several models reached alone, ideas of one, ideas the records already have. New ones
become open opportunities. Agreement is not evidence, and a round records no finding: a measurement or proof does.

A seat that fails or does not fit the budget is left out and named. Fewer than two seats is no round. `loom-pi routing
rounds [ID]` shows them.

## The campaign

The objective is always the fastest correct implementation the hardware allows. Three things are kept apart:

- **Checkpoints** (`--checkpoint "+5% decode_tps"`, `"ttft_ms<=300"`, `"beat NAME"`, `--target-improvement 5%`,
  `routing.checkpoints`, `loom-pi targets`): recorded when reached; none ends anything.
- **Budgets** and a **deadline** (`--deadline 8h`, from the command; or a time; or `routing.deadline`, from the lane's first
  run): they pause the work, resumably.
- **Rests**: paused, blocked, exhausted under the current assumptions, proven optimal. None of them means "target reached".

`loom-pi routing review` is the progress report. It answers one question: what prevents this implementation from being
faster, and what evidence shows whether that limitation is unavoidable?

### Bounds

For one workload, machine and numerical contract, T_lower <= T_optimal <= T_best. The gap is only given when a **proven**
bound and the measurement are about the same thing (`routing.subject` says what this lane's numbers are of). A hardware
specification, a measured ceiling, an extrapolation, a forecast and a rule of thumb are shown by name and prove nothing.
Bounds of regions are never added up. Each bound names the assumptions it needs, and `revise` withdraws it when one falls:

```
loom-pi routing bound b1 --metric decode_tps --at 96 --basis hardware-spec --ceiling dataflow --assume "every weight is read once per token" --ref roofline.json
loom-pi routing revise b1 --assume "every weight is read once per token" --ref t88 "drafted tokens share one pass"
```

The review also works backwards: what would have to change for 1, 2, 5, 10, 20 and 40% more, and to reach the bound. Those
are probes, not goals.

## Budgets

```jsonc
"budgets": { "day": { "usd": 200 }, "campaign": { "usd": 500, "gpuMinutes": 2400 }, "lane": { "usd": 80 } }
```

Levels: assignment, hypothesis, lane, campaign, project, and day. Keys: usd, inputTokens, outputTokens, gpuMinutes,
wallMinutes, experiments, escalations, specialists, concurrent, quota. (The numbers above are an example. They authorize
nothing.)

- Everything is off by default. `null` means this level sets no limit: wider limits and existing authorizations still
  apply.
- The project replaces a preset's defaults; the command line (`--api-budget-usd`, `--gpu-budget-minutes`,
  `--wall-budget-minutes`, `--max-experiments`) can only narrow. Those flags limit the campaign. A lane without a named one
  (`--campaign`, `routing.campaign`) is a campaign of its own, with everything it used so far; a new name starts at zero.
- A day is a UTC day, and counts what was charged on it, whenever the run began.
- Nobody knows beforehand how many tokens, minutes or experiments a run will use. A run may start while some are left, and
  none starts once they are used up.
- A run's expected cost is reserved before it starts, under a lock that all lanes of the machine share
  (`~/.cache/loom-harness/routing/budget.jsonl`, `$LOOM_ROUTING_DIR`), and replaced by what it used. What cannot be read
  keeps its reservation.
- Under adaptive, 20% of each budget is kept for frontier work and 15% for discovery and bounds, so that steady small gains
  do not starve them. Neither is a target to spend.

### Overriding a budget

You can let one run go past its budgets:

```bash
loom-pi --preset balanced --role kernel-implementation --override-budget   # from its start; also headless and pane new
loom-pi routing override "finish the release"                              # the lane's current run (--lane NAME: another)
loom-pi routing override --off                                             # its budgets hold again
```

It applies to that run and to what it starts (companions, handoffs, discovery rounds), until the run ends. The next start
of the lane is held to its budgets again, a relaunch included.

- Lifted: every spending limit at every level, the reserves, and the deadline.
- Kept: how many runs go at once (`concurrent`, and the policy's limits by model and for workers), the approvals, the GPU
  lock, verification, and review.
- The use is still recorded, and counts against the limits of every run without an override.
- A lane that the harness paused for its budget goes on with `loom-pi resume` after the override. Under adaptive it works
  in the state it was in before the pause. A lane you stopped yourself stays stopped.
- It is yours to give. From the shell of an agent that the harness runs it is refused; an agent out of budget checkpoints
  and waits. `routing history` and `routing status` show each override with its reason.

The harness's own `--budget 3h` is separate: it is the time a lane plans with, and nothing here changes it.

## Costs

Billed, estimated and unknown are kept apart. A price times tokens is billed spend only where the registry says so
(`pricing.billing: "api"`); behind a gateway or a subscription it is an API-equivalent estimate. No price means unknown,
never zero. A token class without a price of its own is charged at the input price and marked as an upper bound. GPU time
is counted in minutes, apart from money. A subscription's quota is not treated as unlimited: give the model a `quota`.

An estimate is the 80th percentile of past runs of the model in the role, else of its runs in any role, else the registry's
observed cost, else one request that fills the context.

## A decision

Every run is decided in lib/routing/decide.ts and written to `STATE/routing/decisions.jsonl` with its reasons, the
alternatives and their cost, what was left of each budget, and what was asked, so that it can be asked again:

```
loom-pi routing status | history | show ID
loom-pi routing decide --role mechanism-discovery --task "why does @moe_router stall?" --dry-run
loom-pi routing simulate --sim-preference economy     # the recorded campaign under another configuration
loom-pi routing status --lane kernels                 # another lane, by its name or folder
```

A replay says what would have been chosen. What another model would have achieved is not known, and not claimed.

### Learning

Outcomes are recorded as useful only with a record that confirms it (`loom-pi routing outcome ID --result useful --ref t41`).
With 30 comparable runs (same role, coverage and state) the shadow recommendation names the model with the lower cost per
useful result. It changes nothing unless `learning.mode` is `empirical`, which the shipped preset does not set. 5% of
assignments go to another model of the same chain, when a USD budget is set; never a review, a measurement or a bound.

## Reports

`loom-pi stats --group-by model|role|preset|state|lane|backend [--dirs DIR,...]` and `loom-pi stats --economics`: runs,
useful results and cost per useful result; spend by billed, estimated and unknown; the reserve; the cost of what failed.
`stats` without these options still reports one pi session.

Trace events: `routing`, `routing-outcome` (docs/trace-schema.md). Records: `STATE/routing/` holds `evidence.jsonl`,
`decisions.jsonl`, `campaign.jsonl`, `reviews.jsonl`, `rounds/` and `scopes/` (a cache of the fold).

## Examples

`config/examples/routing-balanced.json` and `routing-adaptive.json` are complete `routing` sections to copy from.

## Limits of this version

- A running session keeps its model. A lane's own model follows its state at the next start; its companions, handoffs and
  rounds follow at once.
- agy and Codex one-shots are charged from the session they leave behind. When two begin in one folder at the same moment,
  whose is whose is not known, and both keep their reservation.
- Plain panes (overseers) are not charged.
- Costs behind a gateway are estimates from list prices.
- An agent that reads the workspace could find another seat's published round or earlier ideas; a seat is told not to look,
  and the running round itself is not there.
- The comparison of proposals goes by part, level and words. It can miss that two differently worded ideas are one.

## Deviations from the specification it was built from

- JSON, not YAML, and camelCase keys: the repository's convention, without a new parser.
- Roles map onto the harness's existing slots. There is no second orchestration system.
- Two models carry the names of their parts (worker, strategist), because which models play them differs by machine.
- No COMPLETE state: a target ends nothing, so the four rests replace it.
- `loom-pi stats` keeps its old meaning without options.
- Escalation triggers of a static preset are advice to the agent (`loom_handoff`); only the adaptive controller acts on them
  by itself.
