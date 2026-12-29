import type { ReposResponse } from "./api.js";
import type { Ctx } from "./context.js";
import { checkGh, UserError } from "./init.js";

type Flags = Record<string, string[]>;
const flag = (flags: Flags, name: string) => flags[name]?.[0];

/**
 * fixloop runner: run Fixloop jobs on your own (self-hosted) runners, or back on GitHub's.
 * Sets the FIXLOOP_RUNS_ON repository variable that the workflow's runs-on reads.
 */
export async function cmdRunner(ctx: Ctx, flags: Flags): Promise<void> {
  await checkGh(ctx);
  const labels = flag(flags, "labels");
  const github = "github" in flags;
  if (!labels && !github) throw new UserError("Say where jobs run: --labels self-hosted,linux (your runners) or --github (GitHub's ubuntu-latest)");
  const list = (labels ?? "")
    .split(",")
    .map((l) => l.trim())
    .filter(Boolean);
  if (labels && (!list.length || list.some((l) => !/^[A-Za-z0-9_.-]{1,64}$/.test(l)))) throw new UserError("--labels: runner labels separated by commas, e.g. self-hosted,linux,x64");
  const { repositories } = await ctx.api.get<ReposResponse>("/api/github/repositories");
  const only = flag(flags, "repo");
  const targets = repositories.filter((r) => r.enabled && (!only || r.fullName === only));
  if (!targets.length) throw new UserError(only ? `${only} isn't an enabled repository` : "No enabled repositories yet. Run `fixloop repos` first.");
  // The workflow reads it with fromJSON(): a JSON string or a JSON list of labels.
  const value = github ? JSON.stringify("ubuntu-latest") : JSON.stringify(list);
  for (const r of targets) {
    await ctx.ui.spin(`${r.fullName}: FIXLOOP_RUNS_ON…`, () => ctx.gh.setVariable("FIXLOOP_RUNS_ON", value, r.fullName), () => `${r.fullName}: jobs run on ${github ? "GitHub's ubuntu-latest" : list.join(", ")}`);
  }
  if (!github) ctx.ui.info("Your runners need Node 20+ and git, and must reach the Fixloop API and your database. Re-run `fixloop workflow` if the workflow file is older than this setting.");
}
