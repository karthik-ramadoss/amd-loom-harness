# Lanes on Claude Code and agy

A lane runs on pi by default. It can also run on [Claude Code](https://claude.com/claude-code) or agy (Antigravity CLI),
chosen per session: the same tools, queue, messages, guard and stall detection, and lanes on different CLIs in one
project talk to each other as before.

```sh
loom-pi DIR --cli claude                       # or agy, or pi; without --cli: agents.cli, else pi
loom-pi pane new kernels DIR --cli agy         # as a herdr agent
loom-pi pane new helper DIR --kind agy         # plain agy without the harness, as --kind claude
```

```json
"agents": {
  "cli": "claude",
  "claude": { "model": "opus", "effort": "high", "args": [] },
  "agy": { "model": "agy-model-name", "args": [] }
}
```

`cli` is what this workspace's lane runs on when `--cli` does not say. `model`, `effort` and `args` go to that CLI unless
the command line gives its own after `--` (`agy models` lists the names agy takes). `pane new` refuses a lane without a model, as it does for `piModel`. Put flags
that must last in `args`; `bin` names a wrapper script that runs the CLI (default the CLI itself, on PATH): `loom-pi resume` starts a closed lane again with its model and `args`, not with what was typed
after `--`.

**Permissions.** pi asks for none; Claude Code and agy do. Only the harness's own tools are allowed in advance, so a
lane left alone stops at its first shell command. The prompt raises a `question` event, and `loom-pi pane answer NAME
yes|no` answers it. For a lane that works unattended, put `--dangerously-skip-permissions` in `args`; the harness's guard
(protected files, GPU rules, loops) still applies.

## How it works

```
loom-pi DIR --cli claude|agy          the launcher (lib/host/launch.ts)
 ├─ agent host                        scripts/agent-host.mjs: the extensions, on a private unix socket
 └─ claude | agy                      in the terminal
      ├─ MCP server "loom" ─┐
      ├─ hooks ─────────────┼──────>  scripts/host-client.mjs, one small process each
      └─ idle waiter ───────┘         (Claude Code only)
```

The harness is a set of pi extensions (`extensions/`). They use a small part of pi's API, and lib/host/host.ts is that part
for the other CLIs, so a rule or a tool is written once. An adapter per CLI (lib/host/claude.ts, lib/host/agy.ts) turns its
hooks into pi's events and the extensions' messages into the hooks' answers.

| | Claude Code | agy |
|---|---|---|
| A message while it works | `PostToolBatch`, `additionalContext` | `PreInvocation`, `injectSteps` |
| Going on at the end of a run | `Stop`, `additionalContext` | `Stop`, `decision: continue` |
| Waking it when idle | an `asyncRewake` hook that waits on the host | a line typed into its input box |
| The guard | `PreToolUse`, deny | `PreToolUse`, deny |
| The lane's prompt | `--append-system-prompt-file` | a rules file in its plugin |
| After it compacts | `SessionStart` (compact): state and rules again | no hook; the rules file stays in force |
| An interrupt (Esc) | read from the transcript | read from the transcript, or its pane |
| A permission prompt | `PermissionRequest` | its pane is looked at |

A woken agent shows a line starting `[loom]`; the message itself is in that turn's context. A message over 9,500
characters is cut there and whole in `STATE/host/messages/`.

What each CLI is given:

- Claude Code: everything on its command line, from `STATE/host/claude/`. Nothing is written to `~/.claude`, except the
  folder's trust in `~/.claude.json` with `pane new`. A lane's own `--settings` is refused, because its hooks are there:
  use `.claude/settings.local.json`. Its thinking is shown (`showThinkingSummaries`).
- agy: a plugin in the lane's folder, `.agents/plugins/loomhost/` (excluded from git), and a session-only `--settings` with
  your trusted folders and permissions plus the lane's. Unless you set your own, its thinking is shown in full
  (`showThinking`, which is `/thinking on`, and `verbosity: "high"`) and its feedback survey is off, because that takes
  the place of the input box. It runs with `--no-server`: a shared server would run the hooks in another session's
  environment. agy opened by hand in that folder loads the plugin, which then does nothing.
  agy looks for AGENTS.md and skills only up to the lane's git repository; the plugin brings those from further up
  (`AGENTS.md` or `CLAUDE.md` of the folders above, and `skillsDir`), which pi and Claude Code read themselves.

agy starts its MCP servers with the first message of a session, and that turn has none of their tools. So an agy lane
opens with a short turn of its own ("reply READY"), and messages wait for its end.

The host restarts on `loom-pi reload` (the new code) and after a crash (an `incident` event). Its log is
`STATE/host/host.log`; `loom-pi DIR --cli X --dry-run` prints what would run.

## What differs from a pi lane

- Compaction is the CLI's own: the harness neither asks for a checkpoint first nor chooses the moment, and the
  `compaction` settings do nothing. Claude Code gets the harness's state and the standing rules again afterwards. No
  auto-compact window is set for a lane (`claudeAgent.autoCompactWindow` is for `--kind claude`).
- `keepWarm`, `agent.location: "local"` and `dismissDialogs` work on pi's own requests and dialogs, and do nothing here.
- agy needs herdr or tmux: outside them nothing can wake it, and messages wait for its next turn.
- A background command of the CLI's own is not a job of the harness. The lane is not taken as out of work while one runs,
  for at most 10 minutes; `job_start` has no such limit, and the lane is told to use it.
- `loom-pi headless`, companions, the implementer and the research rounds run on pi or `claude -p` as before, whatever the
  lane runs on.

Checked against Claude Code 2.1.308 and agy 1.6.4 (2026-12-24).
