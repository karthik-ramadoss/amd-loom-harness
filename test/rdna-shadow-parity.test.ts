// Shadow parity test: the same sequence of fake jobs (single-device safeRun, two-device safeRun, preflight failure,
// raw ssh) and loom_note kind: lever runs in rdnaAdmission.mode = "off" vs "shadow". Proves identical job order,
// commands, exit codes, existing files, AND agent-facing messages (job_start answer, job-end text, loom_note answer).
//
//   node --test test/rdna-shadow-parity.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { JobStore, formatJob } from "../lib/jobs.ts";
import { readRdnaEvents } from "../lib/rdna/events.ts";
import { tmp } from "./helpers.ts";

async function runScenario(mode: "off" | "shadow") {
  const ws = tmp(`rdna-par-${mode}-`);
  const remote = tmp(`rdna-prem-${mode}-`);
  const bin = path.join(remote, "bin");
  const rawbin = path.join(remote, "rawbin");
  const locks = path.join(remote, "locks");
  const cmdLog = path.join(remote, "executed.log");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(rawbin, { recursive: true });
  fs.mkdirSync(path.join(locks, "jobs"), { recursive: true });
  const w = (f: string, body: string) => {
    fs.writeFileSync(path.join(bin, f), body);
    fs.chmodSync(path.join(bin, f), 0o755);
  };
  w("ssh", `#!/bin/bash\nfor last; do :; done\nexec bash -c "$last"\n`);
  fs.writeFileSync(path.join(rawbin, "ssh"), `#!/bin/bash\necho "RAWSSH:$*" >> ${cmdLog}\necho "raw-ok"\n`);
  fs.chmodSync(path.join(rawbin, "ssh"), 0o755);
  w(
    "bg",
    `#!/bin/bash
tag=$1; shift; while [ "$1" != "--" ]; do shift; done; shift
echo "BG:$*" >> ${cmdLog}
J=${locks}/jobs
( "$@" > $J/$tag.out 2>&1; rc=$?; cat $J/$tag.out > $J/$tag.log; echo "END rc=$rc" >> $J/$tag.log; echo $rc > $J/$tag.rc ) &
echo "$! $J/$tag.log"
`,
  );
  w("wait", `#!/bin/bash\nJ=${locks}/jobs; for i in $(seq 1 40); do [ -e $J/$1.rc ] && { cat $J/$1.log; exit $(cat $J/$1.rc); }; sleep 0.05; done; exit 124\n`);
  fs.writeFileSync(path.join(remote, "s1.sh"), "echo step-one\n");
  fs.writeFileSync(path.join(remote, "s2.sh"), "echo step-two\n");
  fs.writeFileSync(
    path.join(ws, "loom-distro.json"),
    JSON.stringify({
      workspace: ".",
      model: "parity-model",
      jobs: { box: true },
      boxRun: { lookAhead: false },
      rdnaAdmission: { mode },
      boxes: [{ name: "dualbox", host: "u@box", sshBin: "bash", sshArgs: [path.join(bin, "ssh")], devices: ["igpu", "dgpu"], safeRun: { bg: `bash ${path.join(bin, "bg")}`, wait: `bash ${path.join(bin, "wait")}`, locks, denyOnFault: false } }],
    }),
  );

  const tools: Record<string, any> = {};
  const handlers: Record<string, Function[]> = {};
  const pi: any = { on: (e: string, f: Function) => (handlers[e] ??= []).push(f), registerTool: (t: any) => (tools[t.name] = t), registerCommand() {}, sendMessage() {}, events: { on() {}, emit() {} } };
  (await import("../extensions/jobs.ts")).default(pi);
  (await import("../extensions/compaction.ts")).default(pi);
  for (const f of handlers.session_start ?? []) await f({}, { cwd: ws });

  const sd = path.join(ws, ".loom-distro");
  const store = new JobStore(path.join(sd, "jobs"));
  const startAnswers: string[] = [];
  const endTexts: string[] = [];
  const exits: Record<string, number | undefined> = {};

  const runJob = async (p: Record<string, unknown>) => {
    const res = await tools.job_start.execute("t", p, undefined, undefined, { cwd: ws });
    startAnswers.push(res.content[0].text);
    const name = String(p.name);
    for (let i = 0; i < 300 && (!store.status(name) || store.status(name)?.state === "running"); i++) await new Promise((r) => setTimeout(r, 50));
    const st = store.status(name)!;
    exits[name] = st.exitCode;
    const tail = store.tail(name, st.cmd.includes("box-run.mjs") ? 3000 : 800);
    endTexts.push(`Job finished: ${formatJob(st)}\n${tail}`);
  };

  try {
    await runJob({ name: "j-one", cmd: `bash ${remote}/s1.sh`, box: "dualbox", device: "igpu", stage: "screen", lever: "lev-1", timeoutS: 60 });
    await runJob({ name: "j-two", cmd: `bash ${remote}/s2.sh`, box: "dualbox", device: "both", stage: "gate", lever: "lev-2", timeoutS: 600 });
    await runJob({ name: "j-two-rep", cmd: `bash ${remote}/s2.sh`, box: "dualbox", device: "both", stage: "gate", lever: "lev-2", timeoutS: 600 });
    await runJob({ name: "j-miss", cmd: `bash ${remote}/does-not-exist.sh`, box: "dualbox", device: "dgpu", stage: "gate" });
    await runJob({ name: "j-ssh", cmd: `${rawbin}/ssh fakehost 'echo hi'` });
    const noteRes = await tools.loom_note.execute("n1", { kind: "lever", lever: "lev-2", outcome: "kept", gainPct: 2.1, stage: "gate", text: "+2.1% dec_tps", evidence: "jobs/j-two.log" }, undefined, undefined, { cwd: ws });

    const norm = (s: string) =>
      s
        .replaceAll(ws, "<WS>")
        .replaceAll(remote, "<REM>")
        .replace(/\bpid \d+\b/g, "pid <PID>")
        .replace(/"pid":\d+/g, '"pid":0')
        .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "<TS>")
        .replace(/\[box-run \d{2}:\d{2}:\d{2}\]/g, "[box-run <T>]")
        .replace(/\bafter \d+s\b/g, "after <S>s")
        .replace(/^\d+ (?=<REM>\/locks\/jobs\/)/gm, "<RPID> ")
        .replace(/\b\d+s\)/g, "<S>s)")
        .replace(/\b[a-z0-9]{6,10}-[a-f0-9]{6}\b/g, "<LOCKID>")
        .replace(new RegExp(`${path.basename(ws)}-(j-(?:one|two-rep|two|miss))-[a-z0-9]+`, "g"), "<WS>-$1-<TAG>")
        .replace(new RegExp(`"who":"${path.basename(ws)}"`, "g"), '"who":"<WS>"')
        .replace(/"(waitedS|heldS|waitS|gpuS)":\d+/g, '"$1":0')
        .replace(/"id":"[en][0-9a-z-]+"/g, '"id":"<NID>"')
        .replace(/"threadId":"[en][0-9a-z-]+"/g, '"threadId":"<TID>"')
        .replace(/\brecorded [en][0-9a-z-]+\b/g, "recorded <NID>")
        .replace(/\bjob-j-[a-z-]+\.[a-z0-9]+\b/g, "<PTAG>");

    const readNorm = (p: string) => (fs.existsSync(p) ? norm(fs.readFileSync(p, "utf-8")) : "<MISSING>");
    const boxRunFiles = fs.existsSync(path.join(sd, "box-run"))
      ? fs.readdirSync(path.join(sd, "box-run")).sort().map((f) => readNorm(path.join(sd, "box-run", f)))
      : [];
    // The extension's timer announces finished jobs in batches: wait until it has seen all of them, and compare them as a set.
    const announced = () => (fs.existsSync(path.join(sd, "jobs", ".announced")) ? (JSON.parse(fs.readFileSync(path.join(sd, "jobs", ".announced"), "utf-8")) as string[]).sort() : []);
    for (let i = 0; i < 1200 && announced().length < startAnswers.length; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(announced().length, startAnswers.length, "every finished job is announced");
    const jobFiles = fs.readdirSync(path.join(sd, "jobs")).sort().map((f) => [f, f === ".announced" ? announced().map(norm).sort().join() : readNorm(path.join(sd, "jobs", f))]);

    return {
      sd,
      exits,
      executed: readNorm(cmdLog),
      startAnswers: startAnswers.map(norm),
      endTexts: endTexts.map(norm),
      noteAnswer: norm(noteRes.content[0].text),
      boxRuns: readNorm(path.join(sd, "box-runs.jsonl")),
      gpuLocks: readNorm(path.join(sd, "gpu-locks.log")),
      ledger: readNorm(path.join(sd, "experiments.jsonl")),
      harnessEvents: readNorm(path.join(sd, "events.jsonl")),
      boxRunFiles,
      jobFiles,
      hasRdnaDir: fs.existsSync(path.join(sd, "rdna-admission")),
    };
  } finally {
    for (const f of handlers.session_shutdown ?? []) await f({}, {});
  }
}

test("rdnaAdmission off vs shadow: identical order, commands, exits, existing files and agent messages", async () => {
  const off = await runScenario("off");
  const shadow = await runScenario("shadow");

  assert.equal(off.hasRdnaDir, false, "off mode writes no rdna-admission folder");
  assert.equal(shadow.hasRdnaDir, true, "shadow mode writes rdna-admission folder");

  assert.deepEqual(shadow.exits, off.exits);
  assert.equal(shadow.executed, off.executed);
  assert.deepEqual(shadow.startAnswers, off.startAnswers);
  assert.deepEqual(shadow.endTexts, off.endTexts);
  assert.equal(shadow.noteAnswer, off.noteAnswer);
  assert.equal(shadow.boxRuns, off.boxRuns);
  assert.equal(shadow.gpuLocks, off.gpuLocks);
  assert.equal(shadow.ledger, off.ledger);
  assert.equal(shadow.harnessEvents, off.harnessEvents);
  assert.deepEqual(shadow.boxRunFiles, off.boxRunFiles);
  assert.deepEqual(shadow.jobFiles, off.jobFiles);

  // Shadow stream captured all five runs, the concluded note, and decided events ONLY for >=300s jobs (repeat counted, never suppressed).
  const { events, degraded } = readRdnaEvents(shadow.sd);
  assert.equal(degraded, undefined);
  assert.equal(events.filter((e) => e.type === "proposed").length, 5);
  assert.equal(events.filter((e) => e.type === "leased").length, 3);
  assert.equal(events.filter((e) => e.type === "released").length, 3);
  assert.equal(events.filter((e) => e.type === "concluded").length, 1);
  const decided = events.filter((e) => e.type === "decided");
  assert.equal(decided.length, 2, "only the two timeoutS >= 300 jobs get decided events");
  assert.equal(decided[1].decision, "repeat_command", "repeat is counted in shadow while still running identically");
});
