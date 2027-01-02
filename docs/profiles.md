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

**State:** profiles can be written, checked and shown. Nothing chooses work by them yet.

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
    "read_short@4096": { "by": "perf", "metric": "pf4k_tps" },
    "write_long@131072": { "by": "guard:long128k", "metric": "dec128k_tps" },
    "four_chats": { "by": "focus:c4", "metric": "c4_tps" }
  }
}
```

`by` is `perf`, `focus:NAME` (`commands.perfFocus`) or `guard:NAME` (`measure.guards`). A workload without lengths, or with one, can be named as a whole. What has no entry, or names a command
the project does not have, is shown as *not measurable here*, with the reason. A similar number never takes its place.
