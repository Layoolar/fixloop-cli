#!/usr/bin/env node
import { hostname } from "node:os";
import { ApiError, FixloopApi, type ReposResponse } from "./api.js";
import { clearConfig, loadConfig, saveConfig, type CliConfig } from "./config.js";
import { realCtx, type Ctx } from "./context.js";
import { cmdClaude, cmdDatabase, cmdGitHub, cmdGroupLink, cmdRepos, cmdStatus, cmdTelegram, cmdWorkflow, type Flags } from "./commands.js";
import { cmdLogs } from "./logs.js";
import { cmdRunner } from "./runner.js";
import { cmdHubApp, cmdHubToken, cmdSystem, cmdSystemDatabase, cmdSystemMap, cmdSystemWorkflow } from "./system.js";
import { friendly, runConnectionTest, runInit, UserError } from "./init.js";
import { login, tokenWorks } from "./login.js";
import { CancelledError, terminalUi } from "./ui.js";

const VERSION = "0.3.0";
const HELP = `fixloop ${VERSION}: set up Fixloop from your terminal

Usage:
  fixloop init        Walk through every step (skips what's already done)
  fixloop status      Show what's set up and what's left      [--json]
  fixloop test        Run the connection test
  fixloop login       Sign in (opens your browser)
  fixloop logout      Sign out on this computer

One step at a time:
  fixloop telegram    Connect Telegram                         [--shared | --own]
  fixloop group-link  Link to add the bot to a group           --client "Name" | --team
  fixloop github      Install the GitHub App (opens your browser)
  fixloop repos       List or choose repositories              [--enable a/x,a/y] [--home a/x]
                                                                [--describe "a/x=One line"] [--json]
  fixloop workflow    Add the workflow file and repo setting   [--direct]  (default: pull request)
  fixloop claude      Save the Claude credential as a GitHub secret (asks for it)
  fixloop database    Set up the read-only database user and secret (asks for it)

Faster runs:
  fixloop logs --source sentry       Save read-only log keys (sentry, datadog, cloudwatch, loki)  [--repo a/x]
  fixloop runner --labels self-hosted,linux   Run Fixloop jobs on your own runners (or --github to go back)  [--repo a/x]

Products made of several repos ("systems"):
  fixloop system      List systems, or import one              [--file x.code-workspace | --topic t] [--name N] [--json]
  fixloop system-map  Find which service calls which, from your local checkouts (only names are sent)
                                                                --file x.code-workspace [--system N]
  fixloop hub-app     Create your own GitHub App so one job reads every repo of a system   [--system N]
  fixloop hub-token   Or save a fine-grained token for that instead (asks for it)          [--system N]
  fixloop database --name accounts [--system N]   One more read-only database for a system
  fixloop workflow --system N                       Put the system's workflow file in its hub repo

Options:
  --api <url>         Fixloop API address (or set FIXLOOP_API_URL)

Needs the GitHub CLI (https://cli.github.com), signed in with \`gh auth login\`.
Secrets go from this computer straight to GitHub; Fixloop never receives them.`;

const BOOL_FLAGS = new Set(["json", "shared", "own", "team", "direct"]);
const COMMANDS = ["init", "status", "test", "login", "logout", "telegram", "group-link", "github", "repos", "workflow", "claude", "database", "system", "system-map", "hub-app", "hub-token", "runner", "logs"];

/** "--name value" (repeatable) and boolean "--name". The first bare word is the command. */
export function parseArgs(argv: string[]): { command: string; api?: string; flags: Flags } {
  const flags: Flags = {};
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--") || a === "--help" || a === "--version") {
      words.push(a);
      continue;
    }
    const [name, inline] = a.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
    const value = inline ?? (BOOL_FLAGS.has(name) ? "" : argv[++i]);
    if (value === undefined) throw new UserError(`--${name} needs a value`);
    (flags[name] ??= []).push(value);
  }
  const api = flags.api?.[0];
  delete flags.api;
  return { command: words[0] ?? "init", api, flags };
}

async function ensureSignedIn(ctx: Ctx, cfg: CliConfig): Promise<Ctx> {
  if (await tokenWorks(ctx.api)) return ctx;
  const r = await login(ctx, `CLI on ${hostname()}`.slice(0, 100));
  saveConfig({ ...cfg, token: r.token, email: r.email, workspaceName: r.workspaceName });
  return { ...ctx, api: ctx.api.withToken(r.token) };
}

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }
  const { command, api: apiFlag, flags } = parsed;
  const json = "json" in flags;
  if (command === "help" || command === "--help" || command === "-h") {
    console.log(HELP);
    return 0;
  }
  if (command === "--version" || command === "-v") {
    console.log(VERSION);
    return 0;
  }
  if (!COMMANDS.includes(command)) {
    console.error(`Unknown command: ${command}\n\n${HELP}`);
    return 1;
  }

  const ui = terminalUi;
  const cfg = loadConfig();
  if (apiFlag) cfg.apiUrl = apiFlag;
  if (!json) ui.intro(`Fixloop ${command}`);
  const done = (message: string) => {
    if (!json) ui.outro(message);
  };
  try {
    if (!cfg.apiUrl) {
      if (json || !process.stdin.isTTY) throw new UserError("Set the Fixloop API address: add --api <url> or set FIXLOOP_API_URL.");
      cfg.apiUrl = (await ui.text({ message: "Fixloop API address", placeholder: "https://…", validate: (v) => (/^https?:\/\/\S+$/.test(v.trim()) ? undefined : "Enter a URL") })).trim();
    }
    saveConfig(cfg);
    let ctx = realCtx(new FixloopApi(cfg.apiUrl, cfg.token ?? null));

    if (command === "logout") {
      await ctx.api.delete("/api/cli/token").catch(() => undefined);
      clearConfig();
      saveConfig({ apiUrl: cfg.apiUrl });
      ui.outro("Signed out on this computer.");
      return 0;
    }
    if (json && !(await tokenWorks(ctx.api))) throw new UserError("Not signed in. Run `fixloop login` first.");
    ctx = await ensureSignedIn(ctx, cfg);
    if (command === "login") {
      done("Signed in.");
      return 0;
    }
    if (command === "status") {
      const complete = await cmdStatus(ctx, flags, (t) => console.log(t));
      done(complete ? "Setup is complete." : "Run `fixloop init` to finish setup.");
      return 0;
    }
    const steps: Record<string, () => Promise<void>> = {
      telegram: () => cmdTelegram(ctx, flags),
      "group-link": () => cmdGroupLink(ctx, flags),
      github: () => cmdGitHub(ctx),
      repos: () => cmdRepos(ctx, flags, (t) => console.log(t)),
      workflow: async () =>
        flags.system ? cmdSystemWorkflow(ctx, flags, (await ctx.api.get<ReposResponse>("/api/github/repositories")).workflowFile) : cmdWorkflow(ctx, flags),
      claude: () => cmdClaude(ctx),
      database: () => (flags.name ? cmdSystemDatabase(ctx, flags) : cmdDatabase(ctx)),
      system: () => cmdSystem(ctx, flags, (t) => console.log(t)),
      "system-map": () => cmdSystemMap(ctx, flags, (t) => console.log(t)),
      "hub-app": () => cmdHubApp(ctx, flags),
      "hub-token": () => cmdHubToken(ctx, flags),
      runner: () => cmdRunner(ctx, flags),
      logs: () => cmdLogs(ctx, flags),
    };
    const step = steps[command];
    if (step) {
      await step();
      done("Done. Run `fixloop status` to see what's left.");
      return 0;
    }
    if (command === "test") {
      const { repositories } = await ctx.api.get<ReposResponse>("/api/github/repositories");
      const home = repositories.find((r) => r.isInvestigationHome && r.enabled);
      if (!home) throw new UserError("No investigation-home repository yet. Run `fixloop init` first.");
      const ok = await runConnectionTest(ctx, home);
      done(ok ? "Everything works." : "Fix the items above, then run `fixloop test` again.");
      return ok ? 0 : 1;
    }
    await runInit(ctx);
    done("Done. New Telegram messages now show up in your Fixloop inbox.");
    return 0;
  } catch (err) {
    if (err instanceof CancelledError) {
      ui.outro("Stopped. Run `fixloop init` again any time; finished steps are skipped.");
      return 1;
    }
    if (err instanceof ApiError && err.status === 401) {
      saveConfig({ apiUrl: cfg.apiUrl });
      ui.error("Your sign-in expired. Run the command again to sign in.");
      return 1;
    }
    if (json) {
      console.error(friendly(err));
      return 1;
    }
    ui.error(friendly(err));
    ui.outro("Setup stopped. Fix the problem above and run the command again.");
    return 1;
  }
}

// Only run when executed, not when imported by tests.
if (process.argv[1] && /(^|[\\/])(index\.(js|ts)|fixloop(\.cmd)?)$/.test(process.argv[1])) {
  main().then((code) => process.exit(code));
}
