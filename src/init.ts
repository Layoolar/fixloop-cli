import { ApiError, type GroupLink, type Integrations, type Repo, type ReposResponse, type SetupStatus, type Task, type TelegramBot } from "./api.js";
import type { Ctx } from "./context.js";
import { checkReadOnly, DEFAULT_ROLE, isPrivateHost, maskPassword, newPassword, parseDbUrl, readOnlyRoleSql, readOnlyUrl, roleExists } from "./db.js";
import { GhError } from "./gh.js";

// `fixloop init`: every setup step, in order. Each step checks what's already done first, so
// running it again only does what's missing.

export class UserError extends Error {}

const CLAUDE_SECRETS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"] as const;
export const DB_SECRET = "FIXLOOP_DATABASE_URL";
const POLL_MS = 3000;

export async function runInit(ctx: Ctx): Promise<void> {
  await checkGh(ctx);
  await stepTelegram(ctx);
  const data = await stepGitHubApp(ctx);
  const { selected, home } = await stepRepos(ctx, data.repositories);
  const pendingPrs = await stepWorkflow(ctx, selected, data);
  await stepRepoSetting(ctx, selected);
  await stepClaude(ctx, selected);
  await stepDatabase(ctx, home);
  if (pendingPrs.has(home.id)) {
    ctx.ui.note(
      [...pendingPrs.values()].join("\n") + "\n\nMerge these pull requests, then run:  fixloop test",
      "One more thing: merge the workflow file",
    );
  } else {
    await runConnectionTest(ctx, home);
  }
  await printStatus(ctx);
}

export async function checkGh(ctx: Ctx): Promise<string> {
  const login = await ctx.gh.whoami();
  if (!login) {
    throw new UserError(
      "The GitHub CLI isn't signed in. Install it from https://cli.github.com, run `gh auth login`, then run `fixloop init` again.",
    );
  }
  ctx.ui.success(`GitHub: signed in as ${login}`);
  return login;
}

// ---- 1. Telegram ----

export async function stepTelegram(ctx: Ctx): Promise<void> {
  const ints = await ctx.api.get<Integrations>("/api/integrations");
  const existing = ints.telegram.find((t) => t.status === "active");
  let bot: TelegramBot;
  if (existing) {
    bot = existing;
    ctx.ui.success(`Telegram: @${bot.botUsername} is connected${bot.kind === "shared" ? " (Fixloop bot)" : ""}`);
  } else {
    const kind = ints.sharedBot
      ? await ctx.ui.select({
          message: "Which Telegram bot should your customers talk to?",
          options: [
            { value: "shared" as const, label: `The Fixloop bot, @${ints.sharedBot.username} (recommended)`, hint: "nothing to create" },
            { value: "own" as const, label: "Your own bot", hint: "your name and picture; made in @BotFather" },
            { value: "skip" as const, label: "Skip for now" },
          ],
          initial: "shared" as const,
        })
      : ("own" as const);
    if (kind === "skip") {
      ctx.ui.warn("Skipped Telegram. Run `fixloop init` again to add it.");
      return;
    }
    const made = kind === "shared" ? await useSharedBot(ctx) : await connectOwnBot(ctx);
    if (!made) return;
    bot = made;
  }
  if (bot.startLink) ctx.ui.note(`${bot.startLink}\n\nPut this on your site or app. Anyone who opens it can message your support team.`, "Your customer link");

  const target = await ctx.ui.select({
    message: "Connect a Telegram group now?",
    options: [
      { value: "client" as const, label: "A client's group", hint: "messages there come from that client" },
      { value: "team" as const, label: "Your own team's group" },
      { value: "skip" as const, label: existing ? "No" : "Not now" },
    ],
    initial: existing ? ("skip" as const) : ("client" as const),
  });
  if (target === "skip") return;
  const clientName =
    target === "client" ? (await ctx.ui.text({ message: "Client company name", placeholder: "e.g. Acme Gadgets", validate: (v) => (v.trim() ? undefined : "Enter a name") })).trim() : undefined;
  printGroupLink(ctx, await makeGroupLink(ctx, bot, target === "team" ? { team: true } : { clientName }));
}

export async function useSharedBot(ctx: Ctx): Promise<TelegramBot> {
  const r = await ctx.ui.spin(
    "Switching on the Fixloop bot…",
    () => ctx.api.post<{ telegram: TelegramBot }>("/api/integrations/telegram/shared", {}),
    (v) => `Telegram: using the Fixloop bot @${v.telegram.botUsername}`,
  );
  return r.telegram;
}

export async function connectOwnBot(ctx: Ctx): Promise<TelegramBot | null> {
  ctx.ui.note("1. In Telegram, message @BotFather\n2. Send /newbot and follow the steps\n3. Send /setprivacy, pick the bot, choose Disable (so it sees group messages)\n4. Copy the token from step 2", "Create your bot");
  const token = (await ctx.ui.secret({ message: "Paste the bot token (leave empty to skip)" })).trim();
  if (!token) {
    ctx.ui.warn("Skipped Telegram. Run `fixloop init` again to add it.");
    return null;
  }
  const r = await ctx.ui.spin(
    "Connecting the bot…",
    () => ctx.api.post<{ telegram: TelegramBot }>("/api/integrations/telegram", { botToken: token }),
    (v) => `Telegram: @${v.telegram.botUsername} connected`,
  );
  return r.telegram;
}

/** A one-time link that adds the bot to a group and ties the group to a client (made if new) or the team. */
export async function makeGroupLink(ctx: Ctx, bot: Pick<TelegramBot, "id">, target: { clientName?: string; team?: boolean }): Promise<GroupLink> {
  let clientId: string | undefined;
  if (target.clientName) {
    const { clients } = await ctx.api.get<{ clients: Array<{ id: string; name: string }> }>("/api/directory/clients");
    const found = clients.find((c) => c.name.toLowerCase() === target.clientName!.toLowerCase());
    clientId = found?.id ?? (await ctx.api.post<{ client: { id: string } }>("/api/directory/clients", { name: target.clientName })).client.id;
  }
  return ctx.api.post<GroupLink>(`/api/integrations/telegram/${bot.id}/group-links`, target.team ? { audience: "internal" } : clientId ? { clientId } : {});
}

export function printGroupLink(ctx: Ctx, link: GroupLink): void {
  ctx.ui.note(
    `Open this link and pick the group:\n${link.url}\n\nBot already in the group? Post this there instead:\n${link.command}\n\nWorks once, for 24 hours.`,
    "Connect the group",
  );
}

// ---- 2. GitHub App ----

export async function stepGitHubApp(ctx: Ctx): Promise<ReposResponse> {
  const first = await ctx.api.get<ReposResponse>("/api/github/repositories");
  if (first.repositories.length > 0) {
    ctx.ui.success(`GitHub App: ${first.repositories.length} repositories connected`);
    return first;
  }
  const { url } = await ctx.api.get<{ url: string }>("/api/github/install-url");
  ctx.ui.note(`Pick the repositories Fixloop may work with. Opening:\n${url}`, "Install the Fixloop GitHub App");
  ctx.openUrl(url);
  return ctx.ui.spin(
    "Waiting for the install to finish in the browser…",
    async () => {
      for (let waited = 0; waited < 10 * 60_000; waited += POLL_MS) {
        await ctx.sleep(POLL_MS);
        const r = await ctx.api.get<ReposResponse>("/api/github/repositories");
        if (r.repositories.length > 0) return r;
      }
      throw new UserError("The install didn't finish. Complete it in the browser, then run `fixloop init` again.");
    },
    (r) => `GitHub App: ${r.repositories.length} repositories connected`,
  );
}

// ---- 3. Repositories ----

export const HOME_HINT = /(api|backend|server|core|service)/i;

export async function stepRepos(ctx: Ctx, repos: Repo[]): Promise<{ selected: Repo[]; home: Repo }> {
  const ids =
    repos.length === 1
      ? [repos[0]!.id]
      : await ctx.ui.multiselect({
          message: "Which repositories should Fixloop work with?",
          options: repos.map((r) => ({ value: r.id, label: r.fullName })),
          initial: repos.filter((r) => r.enabled).map((r) => r.id),
        });
  const selected = repos.filter((r) => ids.includes(r.id)).map((r) => ({ ...r, enabled: true }));

  const guess = selected.find((r) => r.isInvestigationHome) ?? selected.find((r) => HOME_HINT.test(r.fullName)) ?? selected[0]!;
  const homeId =
    selected.length === 1
      ? selected[0]!.id
      : await ctx.ui.select({
          message: "Which repository holds your database code (models, migrations)? Investigations run there.",
          options: selected.map((r) => ({ value: r.id, label: r.fullName })),
          initial: guess.id,
        });
  const descriptions = new Map<string, string>();
  for (const r of selected.filter((x) => !x.description)) {
    const suggestion = await ctx.gh
      .repo(r.fullName)
      .then((info) => info.description ?? "")
      .catch(() => "");
    const d = (
      await ctx.ui.text({ message: `One line about ${r.fullName} (helps route issues)`, initial: suggestion, placeholder: "e.g. Payments API (Node, Postgres)" })
    ).trim();
    if (d) descriptions.set(r.id, d);
  }
  return applyRepos(ctx, repos, { ids, homeId, descriptions });
}

/** Turns repositories on or off, sets the investigation home and descriptions. No questions asked. */
export async function applyRepos(ctx: Ctx, repos: Repo[], want: { ids: string[]; homeId: string; descriptions?: Map<string, string> }): Promise<{ selected: Repo[]; home: Repo }> {
  if (!want.ids.includes(want.homeId)) throw new UserError("The investigation home must be one of the chosen repositories.");
  for (const r of repos) {
    const on = want.ids.includes(r.id);
    if (on !== r.enabled) await ctx.api.patch(`/api/github/repositories/${r.id}`, { enabled: on });
  }
  const before = repos.find((r) => r.id === want.homeId)!;
  if (!before.isInvestigationHome) await ctx.api.patch(`/api/github/repositories/${want.homeId}`, { isInvestigationHome: true });
  const selected = repos.filter((r) => want.ids.includes(r.id)).map((r) => ({ ...r, enabled: true, isInvestigationHome: r.id === want.homeId }));
  for (const r of selected) {
    const d = want.descriptions?.get(r.id)?.trim();
    if (d && d !== r.description) {
      await ctx.api.patch(`/api/github/repositories/${r.id}`, { description: d.slice(0, 300) });
      r.description = d;
    }
  }
  const home = selected.find((r) => r.id === want.homeId)!;
  ctx.ui.success(`Repositories: ${selected.map((r) => r.fullName).join(", ")} (investigations in ${home.fullName})`);
  return { selected, home };
}

// ---- 4. Workflow file ----

/** Returns repo id -> pull request URL for repos whose workflow file still needs merging. */
export async function stepWorkflow(ctx: Ctx, selected: Repo[], data: ReposResponse): Promise<Map<string, string>> {
  const missing = await missingWorkflow(ctx, selected, data);
  if (missing.length === 0) {
    ctx.ui.success("Workflow file: present in every repository");
    return new Map();
  }
  const mode = await ctx.ui.select({
    message: `Add ${data.workflowFile} to ${missing.map((r) => r.fullName).join(", ")}?`,
    options: [
      { value: "pr" as const, label: "Open a pull request (recommended)", hint: "you review and merge it" },
      { value: "direct" as const, label: "Commit straight to the default branch" },
      { value: "skip" as const, label: "Skip, I'll add it myself" },
    ],
    initial: "pr" as const,
  });
  if (mode === "skip") {
    ctx.ui.note(data.workflowTemplate, `Add this as ${data.workflowFile} on the default branch`);
    return new Map(missing.map((r) => [r.id, `${r.fullName}: add ${data.workflowFile}`]));
  }
  return addWorkflow(ctx, missing, data, mode);
}

export async function missingWorkflow(ctx: Ctx, selected: Repo[], data: ReposResponse): Promise<Repo[]> {
  const missing: Repo[] = [];
  for (const r of selected) {
    let present: boolean;
    try {
      present = (await ctx.api.post<{ repository: Repo }>(`/api/github/repositories/${r.id}/check`)).repository.workflowStatus === "present";
    } catch {
      present = await ctx.gh.fileExists(r.fullName, data.workflowFile, r.defaultBranch);
    }
    if (!present) missing.push(r);
  }
  return missing;
}

/** Adds the workflow file (PR or direct commit). Returns repo id -> what's left to do (PR URL). */
export async function addWorkflow(ctx: Ctx, missing: Repo[], data: ReposResponse, mode: "pr" | "direct"): Promise<Map<string, string>> {
  const pending = new Map<string, string>();
  for (const r of missing) {
    try {
      const { prUrl } = await ctx.ui.spin(
        `Adding the workflow file to ${r.fullName}…`,
        () =>
          ctx.gh.addFile(r.fullName, {
            path: data.workflowFile,
            content: data.workflowTemplate,
            message: "Add Fixloop workflow",
            defaultBranch: r.defaultBranch,
            mode,
            prTitle: "Add Fixloop workflow",
            prBody:
              "Adds the workflow Fixloop starts for investigations and fixes. It runs in this repository's GitHub Actions with your own secrets; Fixloop never receives them.\n\nOpened by the Fixloop setup CLI.",
          }),
        (v) => (v.prUrl ? `${r.fullName}: pull request opened` : `${r.fullName}: workflow file added`),
      );
      if (prUrl) pending.set(r.id, prUrl);
    } catch (err) {
      ctx.ui.warn(`Couldn't add the workflow file to ${r.fullName}: ${(err as Error).message}`);
      pending.set(r.id, `${r.fullName}: add ${data.workflowFile} by hand`);
    }
  }
  return pending;
}

// ---- 5. Repo setting: let Actions open pull requests ----

export async function stepRepoSetting(ctx: Ctx, selected: Repo[]): Promise<void> {
  for (const r of selected) {
    try {
      const p = await ctx.gh.workflowPermissions(r.fullName);
      if (!p.can_approve_pull_request_reviews) {
        await ctx.gh.setWorkflowPermissions(r.fullName, { ...p, can_approve_pull_request_reviews: true });
        ctx.ui.success(`${r.fullName}: Actions may now open pull requests`);
      }
    } catch (err) {
      ctx.ui.warn(
        `${r.fullName}: couldn't change the pull request setting (${(err as Error).message}). In GitHub: Settings → Actions → General → tick "Allow GitHub Actions to create and approve pull requests".`,
      );
    }
  }
}

// ---- 6. Claude credential (GitHub secret) ----

export async function stepClaude(ctx: Ctx, selected: Repo[]): Promise<void> {
  const missing: Repo[] = [];
  for (const r of selected) {
    const names = await ctx.gh.secretNames(r.fullName);
    if (!CLAUDE_SECRETS.some((n) => names.has(n))) missing.push(r);
  }
  if (missing.length === 0) {
    ctx.ui.success("Claude credential: already set");
    return;
  }
  const kind = await ctx.ui.select({
    message: "How should the agent use Claude? (it runs in your GitHub Actions, on your account)",
    options: [
      { value: "key" as const, label: "Anthropic API key", hint: "recommended: you own the spend" },
      { value: "run" as const, label: "Claude subscription: create a token now", hint: "needs Anthropic's approval for a paid product; runs `claude setup-token`" },
      { value: "paste" as const, label: "Claude subscription: paste a token I already have", hint: "needs Anthropic's approval for a paid product" },
      { value: "skip" as const, label: "Skip for now" },
    ],
    initial: "key" as const,
  });
  if (kind === "skip") {
    ctx.ui.warn("Skipped. Jobs fail until a CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY secret is set.");
    return;
  }
  if (kind === "run") {
    ctx.ui.info("Follow the steps in the browser. Copy the token it prints at the end.");
    const code = await ctx.runInteractive("claude", ["setup-token"]);
    if (code !== 0) ctx.ui.warn("`claude setup-token` didn't finish. Install Claude Code (https://claude.com/claude-code), or paste a token you have.");
  }
  const name = kind === "key" ? "ANTHROPIC_API_KEY" : "CLAUDE_CODE_OAUTH_TOKEN";
  const value = (
    await ctx.ui.secret({
      message: kind === "key" ? "Paste the API key" : "Paste the token (starts with sk-ant-oat)",
      validate: (v) => (v.trim().length < 20 ? "That looks too short" : undefined),
    })
  ).trim();
  if (kind !== "key") ctx.ui.info("Jobs count against the usage limits of the person who made the token. Tokens last one year.");
  await setSecretEverywhere(ctx, name, value, missing);
}

async function setSecretEverywhere(ctx: Ctx, name: string, value: string, repos: Repo[]): Promise<void> {
  const owners = [...new Set(repos.map((r) => r.fullName.split("/")[0]!))];
  if (owners.length === 1 && repos.length > 1) {
    const info = await ctx.gh.repo(repos[0]!.fullName).catch(() => null);
    if (info?.owner.type === "Organization") {
      const scope = await ctx.ui.select({
        message: `Save ${name} once for the ${owners[0]} organization, or in each repository?`,
        options: [
          { value: "org" as const, label: "Once, as an organization secret for these repositories", hint: "needs org admin" },
          { value: "repo" as const, label: "In each repository" },
        ],
        initial: "org" as const,
      });
      if (scope === "org") {
        try {
          await ctx.gh.setSecret(name, value, { org: owners[0]!, repos: repos.map((r) => r.fullName.split("/")[1]!) });
          ctx.ui.success(`${name}: saved as an organization secret for ${repos.length} repositories`);
          return;
        } catch (err) {
          ctx.ui.warn(`Couldn't save an organization secret (${(err as Error).message}). Saving it in each repository instead.`);
        }
      }
    }
  }
  for (const r of repos) {
    await ctx.ui.spin(`Saving ${name} in ${r.fullName}…`, () => ctx.gh.setSecret(name, value, { repo: r.fullName }), () => `${r.fullName}: ${name} saved`);
  }
}

// ---- 7. Read-only database ----

export async function stepDatabase(ctx: Ctx, home: Repo, secret = DB_SECRET): Promise<boolean> {
  const names = await ctx.gh.secretNames(home.fullName);
  if (names.has(secret) && (await ctx.ui.confirm({ message: `${home.fullName} already has a ${secret} secret. Keep it?`, initial: true }))) {
    ctx.ui.success("Database: keeping the existing secret");
    return true;
  }
  const choice = await ctx.ui.select({
    message: "Investigations read your database with a read-only user. Set one up?",
    options: [
      { value: "create" as const, label: "Create a read-only user for me", hint: "uses your owner connection string once; it isn't saved" },
      { value: "have" as const, label: "I already have a read-only connection string" },
      { value: "skip" as const, label: "Skip (investigations use the code only)" },
    ],
    initial: "create" as const,
  });
  if (choice === "skip") {
    ctx.ui.warn("Skipped the database. Investigations will only read code.");
    return false;
  }
  const validUrl = (v: string) => {
    try {
      parseDbUrl(v.trim());
      return undefined;
    } catch (err) {
      return (err as Error).message;
    }
  };

  let url: string;
  if (choice === "create") {
    const owner = (await ctx.ui.secret({ message: "Paste the owner (admin) connection string (postgresql://…)", validate: validUrl })).trim();
    const { database } = parseDbUrl(owner);
    const db = await ctx.ui.spin("Connecting…", () => ctx.connectPg(owner));
    try {
      const exists = await roleExists(db, DEFAULT_ROLE);
      const password = newPassword();
      const sql = readOnlyRoleSql({ role: DEFAULT_ROLE, password, database, schemas: ["public"], exists });
      ctx.ui.note(maskPassword(sql, password), exists ? `This resets the password of ${DEFAULT_ROLE}` : `This creates the user ${DEFAULT_ROLE}`);
      if (!(await ctx.ui.confirm({ message: "Run this SQL?", initial: true }))) {
        ctx.ui.warn("Nothing changed in your database.");
        return false;
      }
      await ctx.ui.spin(
        "Creating the read-only user…",
        async () => {
          for (const s of sql) await db.query(s);
        },
        () => `Created ${DEFAULT_ROLE}`,
      );
      url = readOnlyUrl(owner, DEFAULT_ROLE, password);
    } finally {
      await db.end().catch(() => undefined);
    }
  } else {
    url = (await ctx.ui.secret({ message: "Paste the read-only connection string", validate: validUrl })).trim();
  }

  const check = await ctx.ui.spin(
    "Checking the connection is read-only…",
    () => checkReadOnly(ctx.connectPg, url),
    (c) => `Connected as ${c.user}; ${c.tables} table(s) visible`,
  );
  if (!check.ok) {
    for (const p of check.problems) ctx.ui.warn(p);
    if (!(await ctx.ui.confirm({ message: "Use this connection anyway?", initial: false }))) return false;
  }
  const { host } = parseDbUrl(url);
  if (isPrivateHost(host)) {
    ctx.ui.warn(`${host} is a private address. GitHub's runners can't reach it; use a publicly reachable database (with SSL) or a self-hosted runner.`);
  }
  await ctx.ui.spin(`Saving ${secret} in ${home.fullName}…`, () => ctx.gh.setSecret(secret, url, { repo: home.fullName }), () => `${home.fullName}: ${secret} saved`);
  return true;
}

// ---- 8. Connection test ----

export async function runConnectionTest(ctx: Ctx, home: Repo): Promise<boolean> {
  const { task } = await ctx.api.post<{ task: Task }>(`/api/github/repositories/${home.id}/test`);
  const done = await ctx.ui.spin(
    `Running the connection test in ${home.fullName}'s GitHub Actions (about a minute)…`,
    async () => {
      for (let waited = 0; waited < 10 * 60_000; waited += 5000) {
        await ctx.sleep(5000);
        const t = (await ctx.api.get<{ task: Task }>(`/api/tasks/${task.id}`)).task;
        if (!["created", "dispatched", "running"].includes(t.state)) return t;
      }
      throw new UserError("The connection test is taking too long. Check the run in your repository's Actions tab.");
    },
    (t) => (t.state === "completed" ? "Connection test finished" : "Connection test failed"),
  );
  if (done.state === "completed") {
    const checks = (done.result as { checks?: Array<{ name: string; ok: boolean; detail: string }> } | null)?.checks ?? [];
    for (const c of checks) (c.ok ? ctx.ui.success : ctx.ui.warn)(`${c.name}: ${c.detail}`);
    return checks.every((c) => c.ok);
  }
  const help = done.failureHelp;
  ctx.ui.error(help ? `${help.title}. ${help.fix}${help.copy ? `\n${help.copy}` : ""}` : (done.failureSummary ?? "The connection test failed."));
  return false;
}

// ---- Summary ----

export async function printStatus(ctx: Ctx): Promise<boolean> {
  const s = await ctx.api.get<SetupStatus>("/api/workspace/setup");
  const mark = { done: "✓", todo: "○", action_needed: "!" } as const;
  ctx.ui.note(s.steps.map((x) => `${mark[x.state]} ${x.key.replace(/_/g, " ")}: ${x.detail}${x.fix && x.state !== "done" ? `\n   → ${x.fix}` : ""}`).join("\n"), "Setup status");
  return s.complete;
}

export function friendly(err: unknown): string {
  if (err instanceof UserError || err instanceof ApiError || err instanceof GhError) return err.message;
  return `Something went wrong: ${(err as Error).message}`;
}
