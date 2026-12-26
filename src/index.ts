#!/usr/bin/env node
import { hostname } from "node:os";
import { ApiError, FixloopApi, type ReposResponse } from "./api.js";
import { clearConfig, loadConfig, saveConfig, type CliConfig } from "./config.js";
import { realCtx, type Ctx } from "./context.js";
import { friendly, printStatus, runConnectionTest, runInit, UserError } from "./init.js";
import { login, tokenWorks } from "./login.js";
import { CancelledError, terminalUi } from "./ui.js";

const VERSION = "0.1.0";
const HELP = `fixloop ${VERSION}: set up Fixloop from your terminal

Usage:
  fixloop init     Walk through setup (skips what's already done)
  fixloop status   Show what's set up and what's left
  fixloop test     Run the connection test again
  fixloop login    Sign in (opens your browser)
  fixloop logout   Sign out on this computer

Options:
  --api <url>      Fixloop API address (or set FIXLOOP_API_URL)

Needs the GitHub CLI (https://cli.github.com), signed in with \`gh auth login\`.
Secrets go from this computer straight to GitHub; Fixloop never receives them.`;

export function parseArgs(argv: string[]): { command: string; api?: string } {
  const args = [...argv];
  let api: string | undefined;
  const i = args.indexOf("--api");
  if (i >= 0) {
    api = args[i + 1];
    args.splice(i, 2);
  }
  return { command: args[0] ?? "init", api };
}

async function ensureSignedIn(ctx: Ctx, cfg: CliConfig): Promise<Ctx> {
  if (await tokenWorks(ctx.api)) return ctx;
  const r = await login(ctx, `CLI on ${hostname()}`.slice(0, 100));
  saveConfig({ ...cfg, token: r.token, email: r.email, workspaceName: r.workspaceName });
  return { ...ctx, api: ctx.api.withToken(r.token) };
}

async function main(): Promise<number> {
  const { command, api: apiFlag } = parseArgs(process.argv.slice(2));
  if (command === "help" || command === "--help" || command === "-h") {
    console.log(HELP);
    return 0;
  }
  if (command === "--version" || command === "-v") {
    console.log(VERSION);
    return 0;
  }
  if (!["init", "status", "test", "login", "logout"].includes(command)) {
    console.error(`Unknown command: ${command}\n\n${HELP}`);
    return 1;
  }

  const ui = terminalUi;
  const cfg = loadConfig();
  if (apiFlag) cfg.apiUrl = apiFlag;
  ui.intro(`Fixloop ${command}`);
  try {
    if (!cfg.apiUrl) {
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
    ctx = await ensureSignedIn(ctx, cfg);
    if (command === "login") {
      ui.outro("Signed in.");
      return 0;
    }
    if (command === "status") {
      const complete = await printStatus(ctx);
      ui.outro(complete ? "Setup is complete." : "Run `fixloop init` to finish setup.");
      return 0;
    }
    if (command === "test") {
      const { repositories } = await ctx.api.get<ReposResponse>("/api/github/repositories");
      const home = repositories.find((r) => r.isInvestigationHome && r.enabled);
      if (!home) throw new UserError("No investigation-home repository yet. Run `fixloop init` first.");
      const ok = await runConnectionTest(ctx, home);
      ui.outro(ok ? "Everything works." : "Fix the items above, then run `fixloop test` again.");
      return ok ? 0 : 1;
    }
    await runInit(ctx);
    ui.outro("Done. New Telegram messages now show up in your Fixloop inbox.");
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
    ui.error(friendly(err));
    ui.outro("Setup stopped. Fix the problem above and run the command again.");
    return 1;
  }
}

// Only run when executed, not when imported by tests.
if (process.argv[1] && /(^|[\\/])(index\.(js|ts)|fixloop(\.cmd)?)$/.test(process.argv[1])) {
  main().then((code) => process.exit(code));
}
