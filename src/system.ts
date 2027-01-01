import { randomBytes } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { Repo, ReposResponse } from "./api.js";
import type { Ctx } from "./context.js";
import { checkGh, stepDatabase, UserError } from "./init.js";

// Systems (a product made of several repos and databases) from the terminal:
//   fixloop system       import from a .code-workspace file or a GitHub topic, or list
//   fixloop system-map   find which service calls which, from local checkouts (names only)
//   fixloop hub-app      the customer's own GitHub App, so one job can read every repo
//   fixloop hub-token    the fallback: a fine-grained token saved as a secret
//   fixloop database --name x --system y   one more read-only database for a system

export interface SystemView {
  id: string;
  name: string;
  hubRepoId: string | null;
  hubAccess: "none" | "github_app" | "token";
  repositories: Array<{ id: string; fullName: string }>;
  databases: Array<{ name: string; description: string | null; secret: string }>;
  serviceMap: { edges: Edge[] };
}
export interface Edge {
  from: string;
  to: string;
  via: string | null;
}

type Flags = Record<string, string[]>;
const flag = (f: Flags, name: string) => f[name]?.[0];

export async function findSystem(ctx: Ctx, nameOrId: string | undefined): Promise<SystemView> {
  const { systems } = await ctx.api.get<{ systems: SystemView[] }>("/api/systems");
  if (!systems.length) throw new UserError("No systems yet. Run `fixloop system --file your.code-workspace --name \"Product\"` first.");
  if (!nameOrId) {
    if (systems.length === 1) return systems[0]!;
    throw new UserError(`Say which system: --system ${systems.map((s) => JSON.stringify(s.name)).join(" | ")}`);
  }
  const s = systems.find((x) => x.id === nameOrId || x.name.toLowerCase() === nameOrId.toLowerCase());
  if (!s) throw new UserError(`No system called ${JSON.stringify(nameOrId)}.`);
  return s;
}

async function hubRepo(ctx: Ctx, system: SystemView): Promise<Repo> {
  if (!system.hubRepoId) throw new UserError(`${system.name} has no hub repo yet. Pick one on the Systems page (the repo whose workflow runs its jobs).`);
  const { repositories } = await ctx.api.get<ReposResponse>("/api/github/repositories");
  const hub = repositories.find((r) => r.id === system.hubRepoId);
  if (!hub) throw new UserError("The hub repo is no longer connected.");
  return hub;
}

// ---- fixloop system ----

export async function cmdSystem(ctx: Ctx, flags: Flags, print: (t: string) => void): Promise<void> {
  const file = flag(flags, "file");
  const topic = flag(flags, "topic");
  if (!file && !topic) {
    const { systems } = await ctx.api.get<{ systems: SystemView[] }>("/api/systems");
    if ("json" in flags) return print(JSON.stringify(systems, null, 2));
    if (!systems.length) return ctx.ui.info("No systems yet. Import one: fixloop system --file product.code-workspace --name \"Product\"");
    for (const s of systems) ctx.ui.note(s.repositories.map((r) => r.fullName).join("\n") || "(no repos)", `${s.name} · hub access: ${s.hubAccess} · ${s.databases.length} database(s)`);
    return;
  }
  const name = flag(flags, "name") ?? (file ? basename(file).replace(/\.code-workspace$/, "") : topic!);
  const body = file ? { name, codeWorkspace: await readFile(resolve(file), "utf8") } : { name, topic };
  const out = await ctx.ui.spin(`Creating the system ${name}…`, () => ctx.api.post<{ system: SystemView; unmatched: string[] }>("/api/systems/import", body));
  if ("json" in flags) return print(JSON.stringify(out, null, 2));
  ctx.ui.success(`${out.system.name}: ${out.system.repositories.map((r) => r.fullName).join(", ")}`);
  if (out.unmatched.length) ctx.ui.warn(`Not connected to Fixloop (turn them on with \`fixloop repos\`, then add them on the Systems page): ${out.unmatched.join(", ")}`);
  ctx.ui.info("Next: `fixloop system-map` to find which service calls which, and `fixloop hub-app` so one job can read every repo.");
}

// ---- fixloop system-map: scan local checkouts ----

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "out", "vendor", "target", ".next", "coverage", "__pycache__", ".venv", "venv"]);
const SCAN_EXT = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".py", ".go", ".java", ".kt", ".rb", ".php", ".cs", ".yml", ".yaml", ".toml", ".json"]);
// Example env files only: real .env files hold secrets and are never opened.
const SCAN_NAMES = new Set([".env.example", ".env.sample", ".env.template", "env.example"]);
const ENV_NAME = /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*?)_(?:SERVICE_)?(?:URL|URI|HOST|BASE_URL|API_URL|ENDPOINT|ADDR)\b/g;

// Hard-coded base URLs whose host is another service, e.g. http://risk-service:8080.
const BASE_URL = /\bhttps?:\/\/([a-z][a-z0-9_-]*)(?=[:/'"`\s])/gi;
// Queue or topic names: produced in one service, consumed in another.
const QUEUE_OUT = /\b(?:publish|enqueue|produce|sendToQueue|sendMessage)\w*\(\s*['"`]([\w.:-]{3,80})['"`]/g;
const QUEUE_IN = /\b(?:subscribe|consume|Worker|process|assertQueue)\w*\(\s*['"`]([\w.:-]{3,80})['"`]/g;

const norm = (s: string) => s.toLowerCase().replace(/[_\s.]+/g, "-").replace(/-(service|svc|api|server|backend)$/, "");

/** Every file worth scanning, capped, skipping dependencies and build output. */
async function* files(dir: string, depth = 0, budget = { left: 4000 }): AsyncGenerator<string> {
  if (depth > 8 || budget.left <= 0) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (budget.left <= 0) return;
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) yield* files(p, depth + 1, budget);
    } else if (e.isFile() && (SCAN_EXT.has(extname(e.name)) || SCAN_NAMES.has(e.name)) && !/^\.env($|\.(?!example|sample|template))/.test(e.name)) {
      budget.left -= 1;
      yield p;
    }
  }
}

/**
 * Finds calls between the folders of a .code-workspace: env var names like RISK_SERVICE_URL that
 * name another folder, base URLs whose host is another folder, queue names produced in one folder
 * and consumed in another, shared packages (package.json) and docker-compose depends_on.
 * Only names are kept, never code.
 */
export async function scanServiceMap(folders: Array<{ name: string; path: string }>): Promise<Edge[]> {
  const byNorm = new Map(folders.map((f) => [norm(f.name), f.name]));
  const edges = new Map<string, Edge>();
  const add = (from: string, to: string, via: string | null) => {
    if (from === to) return;
    const key = `${from}>${to}`;
    if (!edges.has(key)) edges.set(key, { from, to, via });
  };
  const produced = new Map<string, Set<string>>();
  const consumed = new Map<string, Set<string>>();
  const note = (m: Map<string, Set<string>>, queue: string, folder: string) => m.set(queue, (m.get(queue) ?? new Set()).add(folder));
  const packages = new Map<string, string>(); // package name -> folder that publishes it
  const deps = new Map<string, string[]>(); // folder -> package names it depends on
  for (const folder of folders) {
    for await (const file of files(folder.path)) {
      let text: string;
      try {
        if ((await stat(file)).size > 300_000) continue;
        text = await readFile(file, "utf8");
      } catch {
        continue;
      }
      for (const m of text.matchAll(ENV_NAME)) {
        const target = byNorm.get(norm(m[1]!));
        if (target) add(folder.name, target, m[0]);
      }
      for (const m of text.matchAll(BASE_URL)) {
        const target = byNorm.get(norm(m[1]!));
        if (target) add(folder.name, target, `base URL ${m[0]}`);
      }
      for (const m of text.matchAll(QUEUE_OUT)) note(produced, m[1]!, folder.name);
      for (const m of text.matchAll(QUEUE_IN)) note(consumed, m[1]!, folder.name);
      if (basename(file) === "package.json" && dirname(file) === folder.path) {
        try {
          const pkg = JSON.parse(text) as { name?: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
          if (pkg.name) packages.set(pkg.name, folder.name);
          deps.set(folder.name, Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }));
        } catch {
          // Not valid JSON: skip it.
        }
      }
      if (/docker-compose|compose\.ya?ml$/.test(basename(file))) {
        for (const m of text.matchAll(/depends_on:\s*\n((?:\s+-\s*[\w.-]+\s*\n?)+)/g)) {
          for (const dep of m[1]!.matchAll(/-\s*([\w.-]+)/g)) {
            const target = byNorm.get(norm(dep[1]!));
            if (target) add(folder.name, target, "docker-compose depends_on");
          }
        }
      }
    }
  }
  for (const [queue, from] of produced) {
    for (const f of from) for (const t of consumed.get(queue) ?? []) add(f, t, `queue ${queue}`);
  }
  for (const [folder, names] of deps) {
    for (const n of names) {
      const owner = packages.get(n);
      if (owner) add(folder, owner, `package ${n}`);
    }
  }
  return [...edges.values()];
}

/** Folder names and absolute paths from a .code-workspace file. */
export async function workspaceFolders(file: string): Promise<Array<{ name: string; path: string }>> {
  const text = await readFile(resolve(file), "utf8");
  const json = text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'])\/\/.*$/gm, "$1")
    .replace(/,(\s*[}\]])/g, "$1");
  const folders = (JSON.parse(json) as { folders?: Array<{ path?: string }> }).folders ?? [];
  return folders
    .filter((f): f is { path: string } => typeof f.path === "string")
    .map((f) => {
      const abs = resolve(dirname(resolve(file)), f.path);
      return { name: basename(abs), path: abs };
    });
}

/** Folder names in the scan become the system's repo names where they match. */
function toRepoNames(edges: Edge[], system: SystemView): Edge[] {
  const repoByNorm = new Map(system.repositories.map((r) => [norm(r.fullName.split("/")[1]!), r.fullName.split("/")[1]!]));
  const name = (folder: string) => repoByNorm.get(norm(folder)) ?? folder;
  return edges.map((e) => ({ from: name(e.from), to: name(e.to), via: e.via }));
}

export async function cmdSystemMap(ctx: Ctx, flags: Flags, print: (t: string) => void): Promise<void> {
  const file = flag(flags, "file");
  if (!file) throw new UserError("Give the .code-workspace file: fixloop system-map --file product.code-workspace");
  const system = await findSystem(ctx, flag(flags, "system"));
  const folders = await workspaceFolders(file);
  const found = toRepoNames(await ctx.ui.spin(`Scanning ${folders.length} folder(s) on this computer…`, () => scanServiceMap(folders), (e) => `Found ${e.length} link(s)`), system);
  if ("json" in flags) return print(JSON.stringify(found, null, 2));
  if (!found.length) {
    ctx.ui.warn("No links found. Add them by hand on the Systems page.");
    return;
  }
  ctx.ui.note(found.map((e) => `${e.from} → ${e.to}${e.via ? `   (${e.via})` : ""}`).join("\n"), "Which service calls which");
  ctx.ui.info("Only these names are sent to Fixloop; no code leaves this computer.");
  if (!(await ctx.ui.confirm({ message: `Save this map for ${system.name}?`, initial: true }))) return;
  const merged = new Map([...system.serviceMap.edges, ...found].map((e) => [`${e.from}>${e.to}`, e]));
  await ctx.api.patch(`/api/systems/${system.id}`, { serviceMap: { edges: [...merged.values()].slice(0, 200) } });
  ctx.ui.success(`${system.name}: service map saved (${merged.size} link(s))`);
}

// ---- fixloop hub-app: the customer's own GitHub App (manifest flow) ----

export interface ManifestApp {
  id: number;
  slug: string;
  client_id: string;
  pem: string;
  html_url: string;
}

/**
 * Serves a page that posts the app manifest to GitHub, and waits for GitHub to send the browser
 * back with a one-time code. Listens on 127.0.0.1 only.
 */
export function receiveManifestCode(createUrl: string, manifest: Record<string, unknown>, open: (url: string) => void, timeoutMs = 10 * 60_000): Promise<string> {
  const state = randomBytes(16).toString("hex");
  return new Promise((resolvePromise, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/") {
        const port = (server.address() as { port: number }).port;
        const full = { ...manifest, redirect_url: `http://127.0.0.1:${port}/done` };
        const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><meta charset="utf-8"><title>Fixloop</title><body style="font-family:sans-serif">` +
            `<form id="f" method="post" action="${esc(createUrl)}?state=${state}"><input type="hidden" name="manifest" value="${esc(JSON.stringify(full))}">` +
            `<p>Creating your GitHub App…</p><button>Continue to GitHub</button></form><script>document.getElementById("f").submit()</script>`,
        );
        return;
      }
      if (url.pathname === "/done") {
        const code = url.searchParams.get("code");
        const ok = code && url.searchParams.get("state") === state;
        res.writeHead(ok ? 200 : 400, { "content-type": "text/html; charset=utf-8" });
        res.end(ok ? "<p style=\"font-family:sans-serif\">Done. You can close this tab and go back to the terminal.</p>" : "<p>Something went wrong. Run the command again.</p>");
        if (ok) {
          clearTimeout(timer);
          server.close();
          resolvePromise(code!);
        }
        return;
      }
      res.writeHead(404).end();
    });
    const timer = setTimeout(() => {
      server.close();
      reject(new UserError("Timed out waiting for GitHub. Run `fixloop hub-app` again."));
    }, timeoutMs);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      open(`http://127.0.0.1:${port}/`);
    });
  });
}

export type ReceiveCode = typeof receiveManifestCode;

export async function cmdHubApp(ctx: Ctx, flags: Flags, receive: ReceiveCode = receiveManifestCode): Promise<void> {
  await checkGh(ctx);
  const system = await findSystem(ctx, flag(flags, "system"));
  const hub = await hubRepo(ctx, system);
  const owner = hub.fullName.split("/")[0]!;
  const info = await ctx.gh.api<{ owner: { type: string } }>(`repos/${hub.fullName}`);
  const isOrg = info.owner.type === "Organization";
  ctx.ui.note(
    [
      `This creates a private GitHub App owned by ${owner}, installed only on the repos you pick.`,
      "Permissions: read and write code, open pull requests. No webhooks.",
      `Its private key is saved as the secret FIXLOOP_APP_PRIVATE_KEY in ${hub.fullName}; Fixloop never sees it.`,
      "Each job gets a token that lasts one hour.",
    ].join("\n"),
    "Your own GitHub App for hub mode",
  );
  if (!(await ctx.ui.confirm({ message: "Create it now? (opens your browser)", initial: true }))) return;
  const suffix = randomBytes(2).toString("hex");
  const manifest = {
    name: `Fixloop hub ${owner} ${suffix}`.slice(0, 34),
    url: `https://github.com/${owner}`,
    public: false,
    hook_attributes: { url: `https://github.com/${owner}`, active: false },
    default_permissions: { contents: "write", pull_requests: "write", metadata: "read" },
    default_events: [],
  };
  const createUrl = isOrg ? `https://github.com/organizations/${owner}/settings/apps/new` : "https://github.com/settings/apps/new";
  const code = await ctx.ui.spin("Waiting for you to create the app in the browser…", () => receive(createUrl, manifest, (u) => ctx.openUrl(u)));
  const app = await ctx.ui.spin("Getting the app's key from GitHub…", () => ctx.gh.api<ManifestApp>(`app-manifests/${code}/conversions`, { method: "POST" }));
  await ctx.ui.spin(
    `Saving the app in ${hub.fullName}…`,
    async () => {
      await ctx.gh.setVariable("FIXLOOP_APP_CLIENT_ID", app.client_id, hub.fullName);
      await ctx.gh.setSecret("FIXLOOP_APP_PRIVATE_KEY", app.pem, { repo: hub.fullName });
    },
    () => `${hub.fullName}: FIXLOOP_APP_CLIENT_ID and FIXLOOP_APP_PRIVATE_KEY saved`,
  );
  await ctx.api.patch(`/api/systems/${system.id}`, { hubAccess: "github_app" });
  const install = `https://github.com/apps/${app.slug}/installations/new`;
  ctx.ui.note(`${install}\n\nChoose "Only select repositories" and pick:\n${system.repositories.map((r) => `  ${r.fullName}`).join("\n")}`, "Last step: install the app");
  ctx.openUrl(install);
  ctx.ui.info(`Then run \`fixloop workflow --system ${JSON.stringify(system.name)}\` so the hub repo's workflow uses the app.`);
}

// ---- fixloop hub-token: the fallback ----

export async function cmdHubToken(ctx: Ctx, flags: Flags): Promise<void> {
  await checkGh(ctx);
  const system = await findSystem(ctx, flag(flags, "system"));
  const hub = await hubRepo(ctx, system);
  ctx.ui.note(
    [
      "Make a fine-grained token at https://github.com/settings/personal-access-tokens/new",
      `  Resource owner: ${hub.fullName.split("/")[0]}`,
      `  Repositories: ${system.repositories.map((r) => r.fullName).join(", ")}`,
      "  Permissions: Contents read (and write, plus Pull requests write, if fixes should change several repos)",
      "It's tied to your account and expires; the GitHub App (`fixloop hub-app`) avoids both.",
    ].join("\n"),
    "Token for hub mode",
  );
  const token = (await ctx.ui.secret({ message: "Paste the token", validate: (v) => (/^(github_pat_|ghp_)[A-Za-z0-9_]{20,}$/.test(v.trim()) ? undefined : "That doesn't look like a GitHub token") })).trim();
  await ctx.ui.spin(`Saving FIXLOOP_HUB_TOKEN in ${hub.fullName}…`, () => ctx.gh.setSecret("FIXLOOP_HUB_TOKEN", token, { repo: hub.fullName }), () => `${hub.fullName}: FIXLOOP_HUB_TOKEN saved`);
  await ctx.api.patch(`/api/systems/${system.id}`, { hubAccess: "token" });
  ctx.ui.info(`Then run \`fixloop workflow --system ${JSON.stringify(system.name)}\` so the hub repo's workflow passes it on.`);
}

// ---- fixloop database --name x: one more database of a system ----

export async function cmdSystemDatabase(ctx: Ctx, flags: Flags): Promise<void> {
  await checkGh(ctx);
  const name = flag(flags, "name")!.trim().toLowerCase();
  if (!/^[a-z][a-z0-9_]{0,30}$/.test(name)) throw new UserError("--name: lowercase letters, digits and _, starting with a letter (e.g. accounts)");
  const system = await findSystem(ctx, flag(flags, "system"));
  const hub = await hubRepo(ctx, system);
  const secret = `FIXLOOP_DB_${name.toUpperCase()}`;
  const saved = await stepDatabase(ctx, hub, secret);
  if (!saved) return;
  const description = flag(flags, "description") ?? system.databases.find((d) => d.name === name)?.description ?? null;
  const databases = [...system.databases.filter((d) => d.name !== name).map((d) => ({ name: d.name, description: d.description })), { name, description }];
  await ctx.api.patch(`/api/systems/${system.id}`, { databases });
  ctx.ui.success(`${system.name}: database "${name}" added (${secret})`);
  ctx.ui.info(`Run \`fixloop workflow --system ${JSON.stringify(system.name)}\` so the workflow passes the new database on.`);
}

// ---- fixloop workflow --system: the system's workflow file in its hub repo ----

export async function cmdSystemWorkflow(ctx: Ctx, flags: Flags, workflowFile: string): Promise<void> {
  await checkGh(ctx);
  const system = await findSystem(ctx, flag(flags, "system") || undefined);
  const hub = await hubRepo(ctx, system);
  const { workflowTemplate } = await ctx.api.get<{ workflowTemplate: string }>(`/api/systems/${system.id}`);
  const mode = "direct" in flags ? "direct" : "pr";
  const { prUrl } = await ctx.ui.spin(`Updating ${workflowFile} in ${hub.fullName}…`, () =>
    ctx.gh.addFile(hub.fullName, {
      path: workflowFile,
      content: workflowTemplate,
      message: "Update Fixloop workflow for the system",
      defaultBranch: hub.defaultBranch,
      mode,
      prTitle: "Update Fixloop workflow (hub mode, databases)",
      prBody: `Lets Fixloop jobs in ${hub.fullName} read the other repos of ${system.name} and its databases. Tokens and database URLs stay in this repo's secrets; Fixloop never receives them.\n\nOpened by the Fixloop setup CLI.`,
    }),
  );
  if (prUrl) ctx.ui.note(`${prUrl}\n\nMerge it, then run:  fixloop test`, "Merge the workflow change");
  else ctx.ui.success(`${hub.fullName}: workflow updated`);
}
