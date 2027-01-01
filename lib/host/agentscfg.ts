/** loom-distro.json `agents`: which agent CLI a lane runs on (docs/agents.md). Imported by config.ts: keep it light. */

/** The CLIs a lane can run on; "pi" loads the harness itself, the others get an agent host (lib/host/host.ts). */
export type AgentCli = "pi" | "claude" | "agy" | "codex";
export const AGENT_CLIS: AgentCli[] = ["pi", "claude", "agy", "codex"];
/** The CLIs that run beside an agent host. */
export type HostedCli = Exclude<AgentCli, "pi">;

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
  codex: CliCfg;
}

export function agentsCfg(raw: any): AgentsCfg {
  const one = (r: any): CliCfg => ({ model: String(r?.model ?? ""), effort: String(r?.effort ?? ""), args: Array.isArray(r?.args) ? r.args.map(String) : [], ...(r?.bin ? { bin: String(r.bin) } : {}) });
  const cli = raw?.cli ?? "pi";
  if (!AGENT_CLIS.includes(cli)) throw new Error(`agents.cli is pi, claude, agy or codex, not ${JSON.stringify(cli)}`);
  return { cli, claude: one(raw?.claude), agy: one(raw?.agy), codex: one(raw?.codex) };
}

export const has = (args: string[], flag: string) => args.some((a) => a === flag || a.startsWith(`${flag}=`));

/** Codex's trust of a folder, for this session only (its trust dialog would block a start in herdr): a config override. */
export const codexTrust = (dir: string): string[] => ["-c", `projects={${JSON.stringify(dir)}={trust_level="trusted"}}`];

/** How many of Codex's arguments are its resume subcommand (`resume ID`, `resume --last`, `resume`): they come first. */
export const codexLead = (args: string[]): number => (args[0] !== "resume" ? 0 : args[1] && (!args[1].startsWith("-") || args[1] === "--last") ? 2 : 1);

/** Codex takes its effort as a config key (its TUI has no --effort): `-c model_reasoning_effort=LEVEL`. */
const codexEffort = (args: string[]) => args.some((a, i) => /^model_reasoning_effort=/.test(a) && (args[i - 1] === "-c" || args[i - 1] === "--config"));
const hasModel = (cli: HostedCli, args: string[]) => has(args, "--model") || (cli === "codex" && has(args, "-m"));

/** The lane's arguments with the configured model, effort and arguments, where it does not give its own. */
export function withDefaults(cli: HostedCli, cfg: AgentsCfg, args: string[]): string[] {
  const c = cfg[cli];
  const given = [...c.args, ...args];
  const effort = !c.effort ? [] : cli === "codex" ? (codexEffort(given) ? [] : ["-c", `model_reasoning_effort="${c.effort}"`]) : has(given, "--effort") ? [] : ["--effort", c.effort];
  return [...(c.model && !hasModel(cli, given) ? ["--model", c.model] : []), ...effort, ...given];
}

/** Why a new lane on this CLI is refused: no model, as for pi (it would start on the CLI's own default). */
export function noModel(cli: HostedCli, cfg: AgentsCfg, args: string[], dir: string): string | undefined {
  return hasModel(cli, withDefaults(cli, cfg, args)) ? undefined : `no model for ${cli} in ${dir}: set agents.${cli}.model in its loom-distro.json, or pass -- --model NAME`;
}
