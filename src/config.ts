import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Where the CLI keeps its sign-in. Only the Fixloop CLI token lives here: GitHub access comes
// from the user's own `gh` login, and secrets are never written to disk.

export interface CliConfig {
  apiUrl: string;
  token?: string;
  email?: string;
  workspaceName?: string;
}

/** No default yet: the hosted address is set when the product launches. Until then, pass --api or set FIXLOOP_API_URL. */
export const DEFAULT_API_URL = "";

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.FIXLOOP_CONFIG_DIR) return env.FIXLOOP_CONFIG_DIR;
  if (process.platform === "win32" && env.APPDATA) return join(env.APPDATA, "fixloop");
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "fixloop");
}

const file = (env?: NodeJS.ProcessEnv) => join(configDir(env), "config.json");

export function loadConfig(env: NodeJS.ProcessEnv = process.env): CliConfig {
  let stored: Partial<CliConfig> = {};
  try {
    stored = JSON.parse(readFileSync(file(env), "utf8")) as Partial<CliConfig>;
  } catch {
    // No config yet.
  }
  return { ...stored, apiUrl: env.FIXLOOP_API_URL || stored.apiUrl || DEFAULT_API_URL };
}

export function saveConfig(cfg: CliConfig, env: NodeJS.ProcessEnv = process.env): void {
  mkdirSync(configDir(env), { recursive: true, mode: 0o700 });
  // Owner-only: the file holds the CLI token.
  writeFileSync(file(env), JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

export function clearConfig(env: NodeJS.ProcessEnv = process.env): void {
  rmSync(file(env), { force: true });
}
