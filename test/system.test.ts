import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cmdHubApp, cmdHubToken, cmdSystem, cmdSystemDatabase, cmdSystemMap, scanServiceMap, workspaceFolders } from "../src/system.js";
import { cmdLogs } from "../src/logs.js";
import { cmdRunner } from "../src/runner.js";
import { FakeApi, FakeGh, makeCtx, ScriptedUi } from "./fakes.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fixloop-sys-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function write(path: string, text: string) {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
}

const SYSTEM = {
  id: "sys1",
  name: "Shop",
  hubRepoId: "r1",
  hubAccess: "none",
  repositories: [
    { id: "r1", fullName: "acme/backend" },
    { id: "r2", fullName: "acme/risk-service" },
    { id: "r3", fullName: "acme/poket" },
  ],
  databases: [],
  serviceMap: { edges: [] },
};
const REPOS = {
  repositories: [{ id: "r1", fullName: "acme/backend", defaultBranch: "main", enabled: true, isInvestigationHome: true, description: null, workflowStatus: "present" }],
  workflowFile: ".github/workflows/fixloop.yml",
  workflowTemplate: "name: Fixloop",
};
const ghUser = (gh: FakeGh) => gh.on("GET user", () => ({ body: { login: "dev" } }));

describe("service map scan", () => {
  it("finds calls from env var names and docker-compose, never opening real .env files", async () => {
    write("ws/backend/src/config.ts", "export const risk = process.env.RISK_SERVICE_URL;\nconst x = process.env.DATABASE_URL;");
    write("ws/backend/.env", "POKET_URL=https://secret.example\n");
    write("ws/backend/node_modules/lib/index.js", "process.env.POKET_URL");
    write("ws/poket/.env.example", "BACKEND_API_URL=http://localhost:4000\n");
    write("ws/risk_service/docker-compose.yml", "services:\n  risk:\n    depends_on:\n      - backend\n");
    write("ws/product.code-workspace", `{ "folders": [ { "path": "backend" }, { "path": "poket" }, { "path": "risk_service" }, ], // comment\n }`);
    const folders = await workspaceFolders(join(dir, "ws/product.code-workspace"));
    expect(folders.map((f) => f.name)).toEqual(["backend", "poket", "risk_service"]);
    const edges = await scanServiceMap(folders);
    expect(edges).toEqual(
      expect.arrayContaining([
        { from: "backend", to: "risk_service", via: "RISK_SERVICE_URL" },
        { from: "poket", to: "backend", via: "BACKEND_API_URL" },
        { from: "risk_service", to: "backend", via: "docker-compose depends_on" },
      ]),
    );
    // Real .env and node_modules were skipped.
    expect(edges.some((e) => e.from === "backend" && e.to === "poket")).toBe(false);
  });

  it("finds base URLs, queues produced in one service and consumed in another, and shared packages", async () => {
    write("a/orders/src/client.ts", 'fetch("http://payments:8080/charge"); await channel.publish("order.created", buf);');
    write("a/orders/package.json", JSON.stringify({ name: "@acme/orders", dependencies: { "@acme/shared": "1.0.0" } }));
    write("a/notifier/src/w.ts", 'new Worker("order.created", handler); emitter.on("error", x);');
    write("a/shared/package.json", JSON.stringify({ name: "@acme/shared" }));
    write("a/payments/x.ts", "");
    const folders = ["orders", "notifier", "shared", "payments"].map((n) => ({ name: n, path: join(dir, "a", n) }));
    const edges = await scanServiceMap(folders);
    expect(edges).toEqual(
      expect.arrayContaining([
        { from: "orders", to: "payments", via: "base URL http://payments" },
        { from: "orders", to: "notifier", via: "queue order.created" },
        { from: "orders", to: "shared", via: "package @acme/shared" },
      ]),
    );
    expect(edges).toHaveLength(3);
  });

  it("system-map maps folder names to repo names and saves after confirming", async () => {
    write("ws/backend/a.ts", "process.env.RISK_SERVICE_URL");
    write("ws/risk_service/a.ts", "");
    write("ws/p.code-workspace", `{"folders":[{"path":"backend"},{"path":"risk_service"}]}`);
    const api = new FakeApi().on("GET /api/systems", () => ({ body: { systems: [SYSTEM] } })).on("PATCH /api/systems/sys1", (b) => ({ body: { system: { ...SYSTEM, ...(b as object) } } }));
    const ui = new ScriptedUi([true]);
    await cmdSystemMap(makeCtx({ api, gh: new FakeGh(), ui }), { file: [join(dir, "ws/p.code-workspace")] }, () => undefined);
    expect(api.calls.at(-1)).toMatchObject({ method: "PATCH", body: { serviceMap: { edges: [{ from: "backend", to: "risk-service", via: "RISK_SERVICE_URL" }] } } });
    expect(ui.printed.join("\n")).toContain("no code leaves this computer");
  });
});

describe("system commands", () => {
  it("imports from a .code-workspace file and reports folders that aren't connected", async () => {
    write("p.code-workspace", `{"folders":[{"path":"backend"}]}`);
    const api = new FakeApi().on("POST /api/systems/import", (b) => ({ status: 201, body: { system: { ...SYSTEM, name: (b as { name: string }).name }, unmatched: ["docs"] } }));
    const ui = new ScriptedUi([]);
    await cmdSystem(makeCtx({ api, gh: new FakeGh(), ui }), { file: [join(dir, "p.code-workspace")] }, () => undefined);
    expect(api.calls[0]!.body).toEqual({ name: "p", codeWorkspace: `{"folders":[{"path":"backend"}]}` });
    expect(ui.printed.join("\n")).toContain("Not connected to Fixloop");
  });

  it("hub-app: creates the app from a manifest; the key goes to gh on stdin, never printed or sent to Fixloop", async () => {
    const PEM = "-----BEGIN RSA PRIVATE KEY-----\nMIIE...secret\n-----END RSA PRIVATE KEY-----";
    const api = new FakeApi().on("GET /api/systems", () => ({ body: { systems: [SYSTEM] } })).on("GET /api/github/repositories", () => ({ body: REPOS })).on("PATCH /api/systems/sys1", () => ({ body: {} }));
    const gh = ghUser(new FakeGh())
      .on("GET repos/acme/backend", () => ({ body: { owner: { type: "Organization" } } }))
      .on("POST app-manifests/CODE123/conversions", () => ({ body: { id: 9, slug: "fixloop-hub-acme-ab12", client_id: "Iv1.abc", pem: PEM, html_url: "https://github.com/apps/x" } }));
    const ui = new ScriptedUi([true]);
    const opened: string[] = [];
    let manifest: Record<string, unknown> = {};
    let createUrl = "";
    await cmdHubApp(makeCtx({ api, gh, ui, opened }), {}, async (url, m) => {
      createUrl = url;
      manifest = m;
      return "CODE123";
    });
    expect(createUrl).toBe("https://github.com/organizations/acme/settings/apps/new");
    expect(manifest).toMatchObject({ public: false, default_permissions: { contents: "write", pull_requests: "write" }, hook_attributes: { active: false } });
    expect(gh.calls).toContainEqual({ args: ["variable", "set", "FIXLOOP_APP_CLIENT_ID", "--repo", "acme/backend", "--body", "Iv1.abc"], input: undefined });
    expect(gh.calls).toContainEqual({ args: ["secret", "set", "FIXLOOP_APP_PRIVATE_KEY", "--repo", "acme/backend"], input: PEM });
    expect(gh.calls.flatMap((c) => c.args).join(" ")).not.toContain("BEGIN RSA");
    expect(ui.printed.join("\n")).not.toContain("BEGIN RSA");
    expect(JSON.stringify(api.calls)).not.toContain("BEGIN RSA");
    expect(api.calls.at(-1)).toMatchObject({ method: "PATCH", body: { hubAccess: "github_app" } });
    expect(opened).toEqual(["https://github.com/apps/fixloop-hub-acme-ab12/installations/new"]);
  });

  it("hub-token and database --name save secrets in the hub repo and update the system", async () => {
    const api = new FakeApi().on("GET /api/systems", () => ({ body: { systems: [SYSTEM] } })).on("GET /api/github/repositories", () => ({ body: REPOS })).on("PATCH /api/systems/sys1", () => ({ body: {} }));
    const gh = ghUser(new FakeGh()).on("GET repos/acme/backend/actions/secrets", () => ({ body: { secrets: [] } })).on("GET repos/acme/backend/actions/organization-secrets", () => ({ body: { secrets: [] } }));
    const token = "github_pat_11AAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    await cmdHubToken(makeCtx({ api, gh, ui: new ScriptedUi([token]) }), { system: ["shop"] });
    expect(gh.calls).toContainEqual({ args: ["secret", "set", "FIXLOOP_HUB_TOKEN", "--repo", "acme/backend"], input: token });
    expect(api.calls.at(-1)).toMatchObject({ body: { hubAccess: "token" } });

    const url = "postgresql://ro:pw@db.example.com:5432/risk";
    const pg = () => ({
      async query<R>(sql: string) {
        if (sql.includes("current_user")) return { rows: [{ user: "ro" }] as R[] };
        if (sql.includes("information_schema.tables")) return { rows: [{ n: 3 }] as R[] };
        return { rows: [] as R[] };
      },
      async end() {},
    });
    const ui = new ScriptedUi(["have", url, true]);
    await cmdSystemDatabase(makeCtx({ api, gh, ui, pg }), { name: ["Risk"], description: ["risk scores"] });
    expect(gh.calls).toContainEqual({ args: ["secret", "set", "FIXLOOP_DB_RISK", "--repo", "acme/backend"], input: url });
    expect(api.calls.at(-1)).toMatchObject({ body: { databases: [{ name: "risk", description: "risk scores" }] } });
    await expect(cmdSystemDatabase(makeCtx({ api, gh, ui: new ScriptedUi([]) }), { name: ["bad-name"] })).rejects.toThrow(/lowercase/);
  });
});

describe("fixloop runner", () => {
  it("sets FIXLOOP_RUNS_ON on enabled repos, or back to GitHub's runners", async () => {
    const two = { ...REPOS, repositories: [...REPOS.repositories, { ...REPOS.repositories[0]!, id: "r2", fullName: "acme/web", isInvestigationHome: false }] };
    const api = new FakeApi().on("GET /api/github/repositories", () => ({ body: two }));
    const gh = ghUser(new FakeGh());
    await cmdRunner(makeCtx({ api, gh, ui: new ScriptedUi([]) }), { labels: ["self-hosted, linux"] });
    expect(gh.calls.filter((c) => c.args[0] === "variable").map((c) => c.args)).toEqual([
      ["variable", "set", "FIXLOOP_RUNS_ON", "--repo", "acme/backend", "--body", '["self-hosted","linux"]'],
      ["variable", "set", "FIXLOOP_RUNS_ON", "--repo", "acme/web", "--body", '["self-hosted","linux"]'],
    ]);
    gh.calls.length = 0;
    await cmdRunner(makeCtx({ api, gh, ui: new ScriptedUi([]) }), { github: [], repo: ["acme/web"] });
    expect(gh.calls.filter((c) => c.args[0] === "variable").map((c) => c.args.at(-1))).toEqual(['"ubuntu-latest"']);
    await expect(cmdRunner(makeCtx({ api, gh, ui: new ScriptedUi([]) }), {})).rejects.toThrow(/--labels/);
    await expect(cmdRunner(makeCtx({ api, gh, ui: new ScriptedUi([]) }), { labels: ["bad label!"] })).rejects.toThrow(/labels/);
  });
});

describe("fixloop logs", () => {
  it("saves the source's keys in the investigation-home repo, value on stdin", async () => {
    const api = new FakeApi().on("GET /api/github/repositories", () => ({ body: REPOS }));
    const gh = ghUser(new FakeGh());
    const ui = new ScriptedUi(["datadog", "a".repeat(32), "b".repeat(40)]);
    await cmdLogs(makeCtx({ api, gh, ui }), {});
    const secrets = gh.calls.filter((c) => c.args[0] === "secret");
    expect(secrets.map((c) => [c.args[2], c.args.includes("acme/backend"), c.input])).toEqual([
      ["DATADOG_API_KEY", true, "a".repeat(32)],
      ["DATADOG_APP_KEY", true, "b".repeat(40)],
    ]);
    expect(secrets.every((c) => !c.args.some((a) => a.includes("aaaa")))).toBe(true);
    expect(ui.printed.join("\n")).toContain("datadog: { site: datadoghq.com");
    await expect(cmdLogs(makeCtx({ api, gh, ui: new ScriptedUi([]) }), { source: ["splunk"] })).rejects.toThrow(/--source/);
    await expect(cmdLogs(makeCtx({ api, gh, ui: new ScriptedUi(["nope"]) }), { source: ["sentry"] })).rejects.toThrow(/validation failed/);
  });
});
