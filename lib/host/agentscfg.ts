/** loom-distro.json `agents`: which agent CLI a lane runs on (docs/agents.md). Imported by config.ts: keep it light. */

/** The CLIs a lane can run on; "pi" loads the harness itself, the others get an agent host (lib/host/host.ts). */
export type AgentCli = "pi" | "claude" | "agy";
export const AGENT_CLIS: AgentCli[] = ["pi", "claude", "agy"];

/** One CLI's settings: its model, effort and further arguments, and `bin`, a command that runs it (a wrapper script). */
export interface CliCfg {
  model: string;
  effort: string;
  args: string[];
  bin?: string;
}

/** The CLI a lane runs on unless --cli names one, and each CLI's settings. */
export interface AgentsCfg {
  cli: AgentCli;
  claude: CliCfg;
  agy: CliCfg;
}

export function agentsCfg(raw: any): AgentsCfg {
  const one = (r: any): CliCfg => ({ model: String(r?.model ?? ""), effort: String(r?.effort ?? ""), args: Array.isArray(r?.args) ? r.args.map(String) : [], ...(r?.bin ? { bin: String(r.bin) } : {}) });
  const cli = raw?.cli ?? "pi";
  if (!AGENT_CLIS.includes(cli)) throw new Error(`agents.cli is pi, claude or agy, not ${JSON.stringify(cli)}`);
  return { cli, claude: one(raw?.claude), agy: one(raw?.agy) };
}

export const has = (args: string[], flag: string) => args.some((a) => a === flag || a.startsWith(`${flag}=`));

/** The lane's arguments with the configured model, effort and arguments, where it does not give its own. */
export function withDefaults(cli: "claude" | "agy", cfg: AgentsCfg, args: string[]): string[] {
  const c = cfg[cli];
  const given = [...c.args, ...args];
  return [...(c.model && !has(given, "--model") ? ["--model", c.model] : []), ...(c.effort && !has(given, "--effort") ? ["--effort", c.effort] : []), ...given];
}

/** Why a new lane on this CLI is refused: no model, as for pi (it would start on the CLI's own default). */
export function noModel(cli: "claude" | "agy", cfg: AgentsCfg, args: string[], dir: string): string | undefined {
  return has(withDefaults(cli, cfg, args), "--model") ? undefined : `no model for ${cli} in ${dir}: set agents.${cli}.model in its loom-distro.json, or pass -- --model NAME`;
}
