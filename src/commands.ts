import type { Integrations, Repo, ReposResponse, SetupStatus } from "./api.js";
import type { Ctx } from "./context.js";
import {
  addWorkflow,
  applyRepos,
  checkGh,
  connectOwnBot,
  makeGroupLink,
  missingWorkflow,
  printGroupLink,
  printStatus,
  stepClaude,
  stepDatabase,
  stepGitHubApp,
  stepRepoSetting,
  stepTelegram,
  useSharedBot,
  UserError,
  HOME_HINT,
} from "./init.js";

// One command per setup step, so a person (or Claude Code, through the setup skill) can run
// steps one at a time. Steps that need no secret take flags and ask nothing. Steps that need a
// secret (Claude credential, database) always prompt, so the secret is typed by the person.

export type Flags = Record<string, string[]>;
const flag = (f: Flags, name: string) => f[name]?.[0];
const has = (f: Flags, name: string) => name in f;

/** Prints JSON to stdout (for scripts and the setup skill). */
export type Print = (text: string) => void;

export async function cmdStatus(ctx: Ctx, flags: Flags, print: Print): Promise<boolean> {
  if (!has(flags, "json")) return printStatus(ctx);
  const [setup, ints, repos] = await Promise.all([
    ctx.api.get<SetupStatus>("/api/workspace/setup"),
    ctx.api.get<Integrations>("/api/integrations"),
    ctx.api.get<ReposResponse>("/api/github/repositories"),
  ]);
  print(
    JSON.stringify(
      {
        complete: setup.complete,
        steps: setup.steps,
        telegram: ints.telegram.filter((t) => t.status === "active").map((t) => ({ kind: t.kind, bot: t.botUsername, customerLink: t.startLink })),
        sharedBotAvailable: !!ints.sharedBot,
        repositories: repos.repositories.map((r) => ({
          name: r.fullName,
          enabled: r.enabled,
          investigationHome: r.isInvestigationHome,
          description: r.description,
          workflow: r.workflowStatus,
        })),
      },
      null,
      2,
    ),
  );
  return setup.complete;
}

export async function cmdTelegram(ctx: Ctx, flags: Flags): Promise<void> {
  if (!has(flags, "shared") && !has(flags, "own")) return stepTelegram(ctx);
  const ints = await ctx.api.get<Integrations>("/api/integrations");
  const active = ints.telegram.find((t) => t.status === "active");
  let bot = active;
  if (active) ctx.ui.success(`Telegram: @${active.botUsername} is already connected${active.kind === "shared" ? " (Fixloop bot)" : ""}`);
  else if (has(flags, "shared")) {
    if (!ints.sharedBot) throw new UserError("This Fixloop server has no shared bot. Use `fixloop telegram --own`.");
    bot = await useSharedBot(ctx);
  } else bot = (await connectOwnBot(ctx)) ?? undefined;
  if (bot?.startLink) ctx.ui.note(`${bot.startLink}\n\nPut this on your site or app. Anyone who opens it can message your support team.`, "Your customer link");
}

export async function cmdGroupLink(ctx: Ctx, flags: Flags): Promise<void> {
  const client = flag(flags, "client")?.trim();
  const team = has(flags, "team");
  if (!client && !team) throw new UserError('Say which group: `fixloop group-link --client "Acme"` or `fixloop group-link --team`.');
  const ints = await ctx.api.get<Integrations>("/api/integrations");
  const bot = ints.telegram.find((t) => t.status === "active");
  if (!bot) throw new UserError("Connect Telegram first: `fixloop telegram --shared`.");
  printGroupLink(ctx, await makeGroupLink(ctx, bot, team ? { team: true } : { clientName: client }));
}

export async function cmdGitHub(ctx: Ctx): Promise<void> {
  const data = await stepGitHubApp(ctx);
  for (const r of data.repositories) ctx.ui.info(`${r.enabled ? "●" : "○"} ${r.fullName}`);
}

/** Finds a repository by "owner/name" or a unique bare "name". */
function findRepo(repos: Repo[], name: string): Repo {
  const n = name.trim().toLowerCase();
  const exact = repos.find((r) => r.fullName.toLowerCase() === n);
  if (exact) return exact;
  const bare = repos.filter((r) => r.fullName.split("/")[1]!.toLowerCase() === n);
  if (bare.length === 1) return bare[0]!;
  throw new UserError(`No connected repository called "${name}". Connected: ${repos.map((r) => r.fullName).join(", ") || "none (install the GitHub App first)"}`);
}

export async function cmdRepos(ctx: Ctx, flags: Flags, print: Print): Promise<void> {
  const data = await ctx.api.get<ReposResponse>("/api/github/repositories");
  const changing = has(flags, "enable") || has(flags, "home") || has(flags, "describe");
  if (!changing) {
    if (has(flags, "json")) {
      print(JSON.stringify(data.repositories.map((r) => ({ name: r.fullName, enabled: r.enabled, investigationHome: r.isInvestigationHome, description: r.description })), null, 2));
      return;
    }
    if (data.repositories.length === 0) ctx.ui.warn("No repositories yet. Install the GitHub App: run `fixloop init`.");
    for (const r of data.repositories) {
      ctx.ui.info(`${r.enabled ? "●" : "○"} ${r.fullName}${r.isInvestigationHome ? " (investigation home)" : ""}${r.description ? `: ${r.description}` : ""}`);
    }
    return;
  }
  const enable = has(flags, "enable")
    ? flags.enable!.flatMap((v) => v.split(",")).filter((v) => v.trim()).map((v) => findRepo(data.repositories, v))
    : data.repositories.filter((r) => r.enabled);
  if (enable.length === 0) throw new UserError("Choose at least one repository with --enable owner/name.");
  const homeName = flag(flags, "home");
  const home = homeName
    ? findRepo(data.repositories, homeName)
    : (enable.find((r) => r.isInvestigationHome) ?? enable.find((r) => HOME_HINT.test(r.fullName)) ?? enable[0]!);
  const descriptions = new Map<string, string>();
  for (const d of flags.describe ?? []) {
    const eq = d.indexOf("=");
    if (eq < 1) throw new UserError(`Write descriptions as --describe "owner/name=One line about it" (got "${d}").`);
    descriptions.set(findRepo(data.repositories, d.slice(0, eq)).id, d.slice(eq + 1));
  }
  const ids = [...new Set([...enable.map((r) => r.id), home.id])];
  await applyRepos(ctx, data.repositories, { ids, homeId: home.id, descriptions });
}

export async function cmdWorkflow(ctx: Ctx, flags: Flags): Promise<void> {
  await checkGh(ctx);
  const data = await ctx.api.get<ReposResponse>("/api/github/repositories");
  const enabled = data.repositories.filter((r) => r.enabled);
  if (enabled.length === 0) throw new UserError("No repositories are turned on. Run `fixloop repos --enable owner/name` first.");
  const missing = await missingWorkflow(ctx, enabled, data);
  if (missing.length === 0) ctx.ui.success("Workflow file: present in every repository");
  const pending = missing.length ? await addWorkflow(ctx, missing, data, has(flags, "direct") ? "direct" : "pr") : new Map<string, string>();
  await stepRepoSetting(ctx, enabled);
  if (pending.size) ctx.ui.note(`${[...pending.values()].join("\n")}\n\nMerge these pull requests, then run:  fixloop test`, "Merge the workflow file");
}

export async function cmdClaude(ctx: Ctx): Promise<void> {
  await checkGh(ctx);
  const { repositories } = await ctx.api.get<ReposResponse>("/api/github/repositories");
  const enabled = repositories.filter((r) => r.enabled);
  if (enabled.length === 0) throw new UserError("No repositories are turned on. Run `fixloop repos --enable owner/name` first.");
  await stepClaude(ctx, enabled);
}

export async function cmdDatabase(ctx: Ctx): Promise<void> {
  await checkGh(ctx);
  const { repositories } = await ctx.api.get<ReposResponse>("/api/github/repositories");
  const home = repositories.find((r) => r.enabled && r.isInvestigationHome);
  if (!home) throw new UserError("Choose the investigation-home repository first: `fixloop repos --home owner/name`.");
  await stepDatabase(ctx, home);
}
