// One decided discovery round (lib/routing/rounds.ts) to its end, as a background job: every seat at once, their answers
// opened together, the comparison on stdout (delivered to the lane as a message).
//
//   node routing-round.mjs REQUEST.json      (REQUEST.json: {workspace, round, runs})

import * as fs from "node:fs";

const file = process.argv[2];
if (!file) {
  console.error("usage: routing-round.mjs REQUEST.json");
  process.exit(2);
}
const req = JSON.parse(fs.readFileSync(file, "utf-8"));
const { loadConfig } = await import("../lib/config.ts");
const { defaultRunner } = await import("../lib/exec.ts");
const { formatRound, runRound } = await import("../lib/routing/rounds.ts");
const cfg = loadConfig(req.workspace);
const r = await runRound(cfg, defaultRunner, req.round, req.runs);
console.log(formatRound(r, cfg.stateDir));
process.exit(r.seats.some((s) => s.answer) ? 0 : 1);
