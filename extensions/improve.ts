/**
 * loom_improve (docs/improve.md): an agent says what the harness lacked while it goes on with its work. It is written down
 * for whoever improves the harness; nothing is started, and the answer is one line.
 */

import * as path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadConfig } from "../lib/config.ts";
import { KINDS, type ImproveKind, allows, improveDir, readPolicy, submit } from "../lib/improve.ts";

export default function (pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT_DEPTH || process.env.PI_SUBAGENT_NAME) return;
  let session = "";
  pi.on("session_start", (_e: any, ctx: any) => {
    session = ctx?.sessionManager?.getSessionId?.() ?? session;
  });
  pi.registerTool({
    name: "loom_improve",
    label: "Improve the harness",
    description: "Write down something the harness should do better: a capability that was missing, work you (or others) do by hand again and again and that a script could do, a rule, default or tool that misled you, or a procedure that others can use. One line comes back; nothing is started, and you go on with your work. The same thing said again counts as another example.",
    promptGuidelines: ["When something the harness lacks cost you work, or you do the same steps by hand once more, say so with loom_improve and go on."],
    parameters: Type.Object({
      kind: StringEnum(Object.keys(KINDS) as [ImproveKind, ...ImproveKind[]], { description: Object.entries(KINDS).map(([k, v]) => `${k}: ${v}`).join("; ") }),
      title: Type.String({ description: "The problem in one line, without names of this project" }),
      text: Type.String({ description: "What you had to do by hand, or what went wrong, and why what exists was not enough. For repeated work: input and output" }),
      ref: Type.Optional(Type.String({ description: "The record that shows it: a job, file, note or trial" })),
      proposal: Type.Optional(Type.String({ description: "What would solve it" })),
    }),
    async execute(_id: string, p: any, _s: any, _u: any, ctx: any) {
      const say = (t: string, details: unknown = {}) => ({ content: [{ type: "text" as const, text: t }], details });
      try {
        if (!allows(readPolicy(), "observe")) return say("not recorded: improvements are switched off on this machine");
        const cfg = loadConfig(ctx?.cwd ?? process.cwd());
        const lane = path.basename(cfg.workspace);
        const r = submit(improveDir(), { kind: p.kind, title: p.title, text: p.text, ...(p.proposal ? { proposal: p.proposal } : {}) }, [{ project: process.env.LOOM_MAIL_PROJECT ?? path.basename(path.dirname(cfg.workspace)), session: session || lane, ...(p.ref ? { ref: `${lane}: ${p.ref}` } : {}), text: String(p.text).slice(0, 600) }], lane);
        return say(r.known ? `known as ${r.id}; yours is now one of ${r.examples} independent examples` : `recorded as ${r.id}`, r);
      } catch (e) {
        return say(`not recorded: ${(e as Error).message}`);
      }
    },
  });
}
