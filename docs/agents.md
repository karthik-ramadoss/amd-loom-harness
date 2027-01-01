# Lanes on Claude Code, agy and Codex

A lane runs on pi by default. It can also run on [Claude Code](https://claude.com/claude-code), agy (Antigravity CLI) or
[Codex](https://github.com/openai/codex), chosen per session: the same tools, queue, messages, guard and stall detection, and lanes on different CLIs in one
project talk to each other as before.

```sh
loom-pi DIR --cli claude                       # or agy, codex or pi; without --cli: agents.cli, else pi
loom-pi pane new kernels DIR --cli agy         # as a herdr agent
loom-pi pane new helper DIR --kind agy         # plain agy without the harness, as --kind claude or codex
```

```json
"agents": {
  "cli": "claude",
  "claude": { "model": "opus", "effort": "high", "args": [] },
  "agy": { "model": "agy-model-name", "args": [] },
  "codex": { "model": "codex-model-name", "effort": "xhigh", "args": ["--profile", "my-provider"] }
}
```

- `cli` is what this workspace's lane runs on when `--cli` does not say.
- `model`, `effort` and `args` go to that CLI unless the command line gives its own after `--`. `agy models` lists the
  names agy takes. Codex gets its effort as `-c model_reasoning_effort=...` (its terminal UI has no `--effort`), and a
  provider of your own through a profile (`--profile NAME`, `$CODEX_HOME/NAME.config.toml`). `pane new` refuses a lane
  without a model, as it does for `piModel`.
- Flags that must last belong in `args`: `loom-pi resume` starts a closed lane again with its model and `args`, not with
  what was typed after `--`.
- `bin` names a wrapper script that runs the CLI (default: the CLI itself, on PATH).

**Compaction.** The CLI compacts by itself. For Claude Code, set the size in the lane's `.claude/settings.local.json`:

```json
{ "autoCompactWindow": 600000 }
```

It then compacts a little below that (at about 570k), and without the setting only near the model's own limit.
`claudeAgent.autoCompactWindow` (200k by default) is for plain sessions and overseers (`--kind claude`), not for lanes. agy
has no such setting that we know of.

**Permissions.** pi asks for none; Claude Code and agy do. Only the harness's own tools are allowed in advance, so a
lane left alone stops at its first shell command. The prompt raises a `question` event, and `loom-pi pane answer NAME
yes|no` answers it. For a lane that works unattended, put `--dangerously-skip-permissions` in `args`; the harness's guard
(protected files, GPU rules, loops) still applies.

## How it works

```
loom-pi DIR --cli claude|agy|codex    the launcher (lib/host/launch.ts)
 ├─ agent host                        scripts/agent-host.mjs: the extensions, on a private unix socket
 └─ claude | agy | codex              in the terminal
      ├─ MCP server "loom" ─┐
      ├─ hooks ─────────────┼──────>  scripts/host-client.mjs, one small process each
      └─ idle waiter ───────┘         (Claude Code only)
```

The harness is a set of pi extensions (`extensions/`). They use a small part of pi's API, and lib/host/host.ts is that part
for the other CLIs, so a rule or a tool is written once. An adapter per CLI (lib/host/claude.ts, lib/host/agy.ts,
lib/host/codex.ts) turns its hooks into pi's events and the extensions' messages into the hooks' answers.

| | Claude Code | agy | Codex |
|---|---|---|---|
| A message while it works | `PostToolBatch`, `additionalContext` | `PreInvocation`, `injectSteps` | `PostToolUse`, `additionalContext` |
| Going on at the end of a run | `Stop`, `additionalContext` | `Stop`, `decision: continue` | `Stop`, `decision: block` |
| Waking it when idle | an `asyncRewake` hook that waits on the host | a line typed into its input box | a line typed into its input box |
| The guard | `PreToolUse`, deny | `PreToolUse`, deny | `PreToolUse`, deny |
| The lane's prompt | `--append-system-prompt-file` | a rules file in its plugin | `-c developer_instructions=...` |
| After it compacts | `SessionStart` (compact): state and rules again | no hook; the rules file stays in force | `SessionStart` (compact): state and rules again |
| An interrupt (Esc) | read from the transcript | read from the transcript, or its pane | `Interrupt` |
| A permission prompt | `PermissionRequest` | its pane is looked at | `PermissionRequest` |

A woken agent shows a line starting `[loom]`; the message itself is in that turn's context. A message over 9,500
characters is cut there and whole in `STATE/host/messages/`.

### The tools over MCP

The extensions register their tools with the host, and the MCP server `loom` hands them to the CLI with the same names
and parameters as on pi (`loom_submit`, `job_start`, `loom_note`, `loom_post`, ...). It is a bridge without logic of its
own: stdio on the CLI's side, the host's socket on the other.

- They are allowed without a prompt, and Claude Code loads them all at the start. Claude Code and Codex call them
  `mcp__loom__NAME`; in agy the server is `loomhost_loom`.
- A call may take long (`job_status` waits up to an hour): agy's limit of 3 minutes per call and Codex's of a minute
  are raised to 2 hours.
- When the host restarts, the bridge connects again by itself. A call that was under way ends with an error that says to
  check what it did before calling again.
- A tool that is switched off for the lane is not offered; a call to it says that `loom-distro.json` may have it off.
- pi's own tools are not served: the CLI has its own for reading, editing and the shell, and the guard checks those
  through the hooks.
- The socket is private to the user, one per launcher. Without it (the CLI opened by hand in a lane's folder) the hooks
  and the server do nothing.

### What each CLI is given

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
- Codex: everything on its command line as `-c` overrides: the MCP server, the hooks (run with
  `--dangerously-bypass-hook-trust`: they are the harness's own, given on this command line) and the lane's prompt as
  `developer_instructions`, with the AGENTS.md files above the lane's repository (Codex reads none higher) and where the
  skills are. The folder's trust is a setting of the session. Nothing is written to `~/.codex`. Its `apply_patch` is an
  edit like the others' for the guard: the files its patch names are checked. It resumes with `codex resume ID`.

agy starts its MCP servers with the first message of a session, and that turn has none of their tools. So an agy lane
opens with a short turn of its own ("reply READY"), and messages wait for its end.

The host restarts on `loom-pi reload` (the new code) and after a crash (an `incident` event). Its log is
`STATE/host/host.log`; `loom-pi DIR --cli X --dry-run` prints what would run.

## Moving a lane to another CLI

The conversation does not carry over. The folder, notes, queue, jobs and mail do, so let the lane write a handoff first:

```sh
cd DIR
loom-pi pause --reason "moving to Claude Code: put everything a new session needs in the handoff"
loom-pi status                       # until it says paused
# set "agents" in loom-distro.json
loom-pi bless --no-reload            # accept the changed config
loom-pi pane close NAME && loom-pi pane new NAME DIR --herdr-workspace PROJECT
loom-pi resume --skip-checks         # the new session gets the handoff
```

Going back is the same with `"cli": "pi"`; `-- --continue` on `pane new` then picks up the old pi conversation.

Use this version's `loom-pi` for such lanes. An older checkout's `tell`, `mail` and `digest` reach them, but its `pane`
commands misread agy's screen and cannot start them again.

## One-shots: companions and the implementer on Claude Code, agy and Codex

A companion (`companions.NAME`, lib/companion.ts) has a `kind`: `pi` and `claude` as before, or `agy` and `codex`, with
`bin` for a wrapper and `args` for the route's own flags (a Codex profile). It runs in the CLI's print mode
(lib/host/oneshot.ts), with an agent host of its own when it needs one:

| | host | its tools | the brief | the answer |
|---|---|---|---|---|
| Claude Code, reading | none | `--tools` | stdin | stdout |
| Claude Code, editing | yes | `--tools`, the host refuses others | stdin | stdout |
| Codex, reading | none | `--sandbox read-only` | stdin | `--output-last-message` |
| Codex, editing | yes | the host refuses others (and allows `apply_patch` for edit) | stdin | `--output-last-message` |
| agy | always | the host refuses others (agy takes no list of tools) | a file it is told to read | stdout |

That host loads only the companion's `extensions` (the implementer's guard, spill, edit tools and wrap-up, as pi loads
them with `-e`), serves their tools over MCP and never wakes anything through a pane. So the implementer on any of these
CLIs refuses what it refuses on pi: a long sleep, an edit to a protected file, a command that would disturb a timed
run. As on pi, a shell command that writes a protected file is not seen by the guard; the fingerprint check before the
next trial is (`loom-pi bless`).

agy reads the plugin and rules of the folder it runs in, a lane's too: neither a session setting nor `--add-dir` keeps
them out (1.6.4). The plugin's hooks reach the host that the process's own socket names, so a lane's plugin serves a
one-shot as well; an agy lane's rules begin by saying that a task marked `[loom one-shot]` is not the lane's.

Checked live on 2027-01-01: the implementer on agy and on Codex refused `sleep 3600` and an edit to a
protected file and made an ordinary edit; a read-only Codex reviewer answered.

## What differs from a pi lane

- Compaction is the CLI's own (above): the harness neither asks for a checkpoint first nor chooses the moment, and the
  `compaction` settings do nothing. Claude Code gets the harness's state and the standing rules again afterwards.
- `keepWarm`, `agent.location: "local"` and `dismissDialogs` work on pi's own requests and dialogs, and do nothing here.
- agy and Codex need herdr or tmux: outside them nothing can wake them, and messages wait for their next turn.
- A background command of the CLI's own is not a job of the harness. The lane is not taken as out of work while one runs,
  for at most 10 minutes; `job_start` has no such limit, and the lane is told to use it.
- `loom-pi headless` and the research rounds run on pi or `claude -p` as before, whatever the lane runs on. Companions
  and the implementer run on whatever their own `kind` says (below).

Checked against Claude Code 2.1.308 and agy 1.6.4 (2026-12-25), in lanes of both that ran for a day, and Codex 0.180.0
(2027-01-01) in short runs of its hooks and MCP server. Not yet seen in real use: agy or Codex compacting, a watchdog
restart of such a lane, and lanes in plain tmux (without herdr).
