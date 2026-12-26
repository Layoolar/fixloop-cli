import { spawn } from "node:child_process";
import type { FixloopApi } from "./api.js";
import { connectPg, type PgConnect } from "./db.js";
import { GitHub } from "./gh.js";
import { terminalUi, type Ui } from "./ui.js";

/** Everything a command touches in the outside world, so tests can swap each part. */
export interface Ctx {
  api: FixloopApi;
  gh: GitHub;
  ui: Ui;
  openUrl(url: string): void;
  /** Runs a command attached to this terminal (e.g. `claude setup-token`). Resolves to its exit code. */
  runInteractive(cmd: string, args: string[]): Promise<number>;
  connectPg: PgConnect;
  sleep(ms: number): Promise<void>;
}

export function openUrl(url: string): void {
  // No shell: a URL with & or % can't be misread as a command.
  const [cmd, args] =
    process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
  } catch {
    // The URL is printed too; opening the browser is a convenience.
  }
}

export function runInteractive(cmd: string, args: string[]): Promise<number> {
  return new Promise((resolve) => {
    // Fixed command and arguments (never user input), so a shell is safe here and lets Windows find .cmd shims.
    const child = spawn(cmd, args, { stdio: "inherit", shell: process.platform === "win32" });
    child.on("error", () => resolve(127));
    child.on("close", (code) => resolve(code ?? 1));
  });
}

export function realCtx(api: FixloopApi): Ctx {
  return {
    api,
    gh: new GitHub(),
    ui: terminalUi,
    openUrl,
    runInteractive,
    connectPg,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}
