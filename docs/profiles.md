# Profiles: what is to be made fast

Three choices are kept apart. Any one works with any other.

| Choice | Says | Where |
|---|---|---|
| Profile | which workloads matter, in which order, and what may not get slower for them | `loom-pi profiles`, this page |
| Execution preset | which model does which work | `--preset`, [routing.md](routing.md) |
| Budget | what it may cost | `routing.budgets`, [routing.md](routing.md) |

```
loom-pi profiles                     the profiles there are
loom-pi profiles show coding         phases, workloads, what is protected, and what this project can measure of it
loom-pi profiles validate [NAME...]  check the files
```

**State:** a project can have a profile, and every agent is told it. The work list does not rank by it yet.

## A profile

`config/profiles/NAME.json`, or your own in `~/.config/loom-harness/profiles/` (or `$LOOM_PROFILES_DIR`), which wins by name. With `extends`, objects
merge, lists replace and `null` removes. The schema is in `lib/intent.ts`.

```json
{
  "name": "mine", "version": 1, "extends": "coding",
  "description": "Coding, and four chats must not get slower.",
  "workloads": { "write_short": { "sampling": "sampled" } },
  "protect": { "per": { "four_chats": 1 } },
  "mayRegress": ["first_word"]
}
```

- **Workload:** one metric and one shape (prompt or context lengths, requests at once, cold or warm cache, sampling, drafted or not). Each length is measured.
- **Phases:** groups in the order they matter. Inside a group `by` is `order`, `weights`, or `limit` (the workload farthest from its hardware limit first). The next
  group's turn comes at `next.ofLimitPct`, or without it when no open work for this one is worth it. An earlier phase comes back when a workload of it falls behind.
- **Protected:** every workload that `mayRegress` does not name, also one that is in no phase. Not being worked on is not permission to get slower. Without a number the
  project's own guard margin applies.
- **References** are checkpoints. Reaching one ends nothing.
- There are no fields for money, models, permissions or correctness checks. A profile cannot grant or loosen any of them.

## Which of the project's numbers a workload is

In `loom-distro.json`:

```json
"intent": {
  "profile": "coding",
  "measure": {
    "read_short@4096": { "by": "perf", "metric": "pf4k_tps", "cache": "cold" },
    "write_long@131072": { "by": "guard:long128k", "metric": "dec128k_tps", "sampling": "greedy" },
    "four_chats@4096": { "by": "focus:c4", "metric": "c4_tps", "streams": 4 }
  }
}
```

`by` is `perf`, `focus:NAME` (`commands.perfFocus`) or `guard:NAME` (`measure.guards`). A workload with lengths is named with each of them. `streams`, `cache`, `sampling` and `drafted` say how the
number is taken. What has no entry, names a command the project does not have, or is taken in another way than the workload asks for is shown as *not measurable here*, with the reason: a similar
number never takes its place. What the project leaves open is shown next to the number. Whether the command really prints the metric shows only when it runs.

## The campaign file

What the user wants of this project *now*. It holds the profile as it was when chosen, so editing or removing the profile's file changes nothing here.

```
loom-pi campaign                                        what is wanted now, and the order it gives
loom-pi campaign set coding                             choose a profile; it starts at its first phase
loom-pi campaign phase files                            go to a phase, or back to one
loom-pi campaign steer --focus four_chats --for 3h      first for a time; --protect read_long watches one meanwhile
loom-pi campaign resume-profile                         end that sooner
```

- **Where:** `STATE/campaign.jsonl`, one line per change, nothing rewritten. Lanes of one project share a file when their configuration names it: `"intent": { "profile": "coding", "file": "../campaign.jsonl" }`.
  Without a choice on file, `intent.profile` counts. Neighbouring folders are never guessed to be the same project.
- **Who:** only the user, at a terminal. An overseer that passes it on adds `--say "the user's words"`, which are kept and shown with it. A lane reads it and cannot change it.
- **Expiry** needs no process: the file is read when it is needed, and what has ended does not count. A phase never changes by itself.
- **Agents** have it in their prompt, in at most twelve lines, as it was at the session's start or last compaction. This is the way of the standing rules: a change in between costs no cache. It comes as a
  message (`loom-pi tell` does the same) to every registered lane that shares the file. What ends by itself is not announced: the lines say until when it counts.
- Whoever works for an agent, implementer and handed-over work included, gets what comes first and what is protected, as the asking lane has it. A review gets nothing of it: it judges evidence.
- A line that is not complete is counted and said, never half used, since a wish may be lost in it.
- The newest focus counts alone: a short one over a longer one ends both.
- A focus can protect what the profile lets go, and never lets go what the profile protects. Where the profile names a percentage and the focus protects, the tighter of the two counts. No line has a field for money, models, permissions or checks.
