# This lane's agent CLI

- The harness's tools (`loom_*`, `job_*`, `companion`, `clone_block`, `replace_range`) are in the MCP server `loom`.
- Messages from the user, other lanes and the harness (a verdict, a job's end) arrive in your context on their own,
  while you work or when you are idle. A line starting `[loom]` only says that they are there.
- Answer another lane with the `loom_post` tool, not with `loom-pi mail send` in the shell: the tool needs no permission.
- Start anything over a minute with `job_start`, never as a background task of your own shell tool: the harness only
  waits for, watches and reports the jobs it knows.
- Ending your turn is how you wait: you are woken when something happens.
