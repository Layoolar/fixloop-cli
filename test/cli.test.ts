import { describe, expect, it } from "vitest";
import type { Repo, ReposResponse } from "../src/api.js";
import { checkReadOnly, isPrivateHost, maskPassword, parseDbUrl, readOnlyRoleSql, readOnlyUrl } from "../src/db.js";
import { SETUP_BRANCH } from "../src/gh.js";
import { runInit, stepDatabase, stepTelegram } from "../src/init.js";
import { cmdGroupLink, cmdRepos, cmdStatus } from "../src/commands.js";
import { login } from "../src/login.js";
import { parseArgs } from "../src/index.js";
import { FakeApi, FakeGh, fakePg, makeCtx, ScriptedUi } from "./fakes.js";

const READ_ONLY_ROWS = {
  rolsuper: [{ user: "fixloop_readonly", superuser: false, ro: "on" }],
  "privilege_type IN": [{ n: "0" }],
  "tableowner = current_user": [{ n: "0" }],
  has_table_privilege: [{ n: "3" }],
  "FROM pg_roles WHERE rolname": [{ n: "0" }],
};

describe("database helpers", () => {
  it("builds read-only SQL, hides the password and swaps the user in the URL", () => {
    const sql = readOnlyRoleSql({ role: "fixloop_readonly", password: "p'w", database: "demo_shop", schemas: ["public"], exists: false });
    expect(sql[0]).toBe(`CREATE ROLE "fixloop_readonly" LOGIN PASSWORD 'p''w'`);
    expect(sql).toContain(`GRANT SELECT ON ALL TABLES IN SCHEMA "public" TO "fixloop_readonly"`);
    expect(sql).toContain(`ALTER ROLE "fixloop_readonly" SET default_transaction_read_only = on`);
    expect(maskPassword(sql, "p''w")).not.toContain("p''w");
    expect(() => readOnlyRoleSql({ role: "x; drop", password: "a", database: "d", schemas: [], exists: false })).toThrow();
    expect(readOnlyUrl("postgresql://owner:secret@db.example.com/shop?sslmode=require", "fixloop_readonly", "abc")).toBe(
      "postgresql://fixloop_readonly:abc@db.example.com/shop?sslmode=require",
    );
    expect(() => parseDbUrl("mysql://a@b/c")).toThrow(/PostgreSQL/);
    expect(() => parseDbUrl("postgresql://a@b")).toThrow(/database name/);
    expect(isPrivateHost("localhost")).toBe(true);
    expect(isPrivateHost("10.0.0.4")).toBe(true);
    expect(isPrivateHost("ep-x.neon.tech")).toBe(false);
  });

  it("flags a connection that can write", async () => {
    const ok = await checkReadOnly(async () => fakePg(READ_ONLY_ROWS), "postgresql://u:p@h/d");
    expect(ok).toMatchObject({ ok: true, user: "fixloop_readonly", tables: 3 });
    const bad = await checkReadOnly(async () => fakePg({ ...READ_ONLY_ROWS, rolsuper: [{ user: "owner", superuser: true, ro: "off" }], "privilege_type IN": [{ n: "4" }] }), "postgresql://u:p@h/d");
    expect(bad.ok).toBe(false);
    expect(bad.problems.join(" ")).toMatch(/superuser/);
    expect(bad.problems.join(" ")).toMatch(/insert, update or delete/);
  });
});

describe("login", () => {
  it("shows the code, opens the page, and waits for approval", async () => {
    const api = new FakeApi()
      .on("POST /api/cli/device", () => ({ status: 201, body: { deviceCode: "flcd_x", userCode: "BCDF-GHJK", verifyUrl: "http://app.test/cli?code=BCDF-GHJK", expiresIn: 600, interval: 3 } }))
      .on("POST /api/cli/token", [
        () => ({ body: { status: "pending" } }),
        () => ({ body: { status: "approved", token: "flcli_new", user: { email: "dev@example.test" }, workspace: { id: "w", name: "Demo" } } }),
      ]);
    const ui = new ScriptedUi([]);
    const opened: string[] = [];
    const r = await login(makeCtx({ api, gh: new FakeGh(), ui, opened }), "laptop");
    expect(r).toEqual({ token: "flcli_new", email: "dev@example.test", workspaceName: "Demo" });
    expect(opened).toEqual(["http://app.test/cli?code=BCDF-GHJK"]);
    expect(ui.printed.join("\n")).toContain("BCDF-GHJK");
    expect(api.calls.every((c) => c.auth === undefined)).toBe(true);
  });

  it("stops when the sign-in expires", async () => {
    const api = new FakeApi()
      .on("POST /api/cli/device", () => ({ status: 201, body: { deviceCode: "flcd_x", userCode: "BCDF-GHJK", verifyUrl: "u", expiresIn: 600, interval: 3 } }))
      .on("POST /api/cli/token", () => ({ status: 410, body: { error: { code: "expired", message: "expired" } } }));
    await expect(login(makeCtx({ api, gh: new FakeGh(), ui: new ScriptedUi([]) }), "x")).rejects.toThrow(/expired/);
  });
});

describe("args", () => {
  it("defaults to init and reads --api and other flags", () => {
    expect(parseArgs([])).toEqual({ command: "init", api: undefined, flags: {} });
    expect(parseArgs(["status", "--api", "http://localhost:4000", "--json"])).toEqual({ command: "status", api: "http://localhost:4000", flags: { json: [""] } });
    expect(parseArgs(["repos", "--enable", "a/x,a/y", "--describe", "a/x=Payments API", "--describe=a/y=Shop"]).flags).toEqual({
      enable: ["a/x,a/y"],
      describe: ["a/x=Payments API", "a/y=Shop"],
    });
    expect(() => parseArgs(["group-link", "--client"])).toThrow(/needs a value/);
  });
});

const repo = (o: Partial<Repo> & { id: string; fullName: string }): Repo => ({
  defaultBranch: "main",
  description: null,
  isInvestigationHome: false,
  enabled: true,
  workflowStatus: "missing",
  ...o,
});

describe("fixloop init", () => {
  it("walks every step; secrets go to gh on stdin, never to Fixloop or argv", async () => {
    const BOT = "1234567890:AAH_test_token_abcdefghijklmnopqrstuv";
    const CLAUDE = "sk-ant-oat01-test-subscription-token-0123456789";
    const DB_URL = "postgresql://fixloop_readonly:pw@ep-demo.neon.tech/demo_shop?sslmode=require";
    const repos: ReposResponse = {
      repositories: [repo({ id: "r1", fullName: "acme/api" }), repo({ id: "r2", fullName: "acme/web", description: "Shop front end" })],
      workflowFile: ".github/workflows/fixloop.yml",
      workflowTemplate: "name: Fixloop\n",
    };
    const api = new FakeApi()
      .on("GET /api/integrations", () => ({ body: { telegram: [], github: [] } }))
      .on("POST /api/integrations/telegram", () => ({ status: 201, body: { telegram: { botUsername: "acme_support_bot" } } }))
      .on("GET /api/github/repositories", () => ({ body: repos }))
      .on("PATCH /api/github/repositories/r1", () => ({ body: {} }))
      .on("POST /api/github/repositories/r1/check", () => ({ body: { repository: repos.repositories[0] } }))
      .on("POST /api/github/repositories/r2/check", () => ({ body: { repository: repos.repositories[1] } }))
      .on("GET /api/workspace/setup", () => ({ body: { complete: false, steps: [{ key: "workflow", state: "action_needed", detail: "Merge the PR" }] } }));

    const gh = new FakeGh()
      .on("GET user", () => ({ body: { login: "dev" } }))
      .on("GET repos/acme/api", () => ({ body: { description: "Payments API", default_branch: "main", owner: { login: "acme", type: "User" } } }))
      .on("GET repos/acme/api/git/ref/heads/main", () => ({ body: { object: { sha: "abc" } } }))
      .on("GET repos/acme/web/git/ref/heads/main", () => ({ body: { object: { sha: "def" } } }))
      .on("POST repos/acme/api/git/refs", () => ({ body: {} }))
      .on("POST repos/acme/web/git/refs", () => ({ code: 1, stderr: "Reference already exists (HTTP 422)", body: { message: "Reference already exists" } }))
      .on("PUT repos/acme/api/contents/.github/workflows/fixloop.yml", () => ({ body: {} }))
      .on("PUT repos/acme/web/contents/.github/workflows/fixloop.yml", () => ({ body: {} }))
      .on("GET repos/acme/api/pulls*", () => ({ body: [] }))
      .on("GET repos/acme/web/pulls*", () => ({ body: [{ html_url: "https://github.com/acme/web/pull/3" }] }))
      .on("POST repos/acme/api/pulls", () => ({ body: { html_url: "https://github.com/acme/api/pull/7" } }))
      .on("GET repos/acme/api/actions/permissions/workflow", () => ({ body: { default_workflow_permissions: "read", can_approve_pull_request_reviews: false } }))
      .on("PUT repos/acme/api/actions/permissions/workflow", () => ({ body: {} }))
      .on("GET repos/acme/web/actions/permissions/workflow", () => ({ code: 1, stderr: "Must have admin rights (HTTP 403)", body: { message: "Must have admin rights" } }))
      .on("GET repos/acme/api/actions/secrets", () => ({ body: { secrets: [] } }))
      .on("GET repos/acme/web/actions/secrets", () => ({ body: { secrets: [] } }));

    const ui = new ScriptedUi([
      BOT, // bot token
      "skip", // connect a group now?
      ["r1", "r2"], // repos
      "r1", // investigation home
      "Payments API (Node, Postgres)", // description for acme/api
      "pr", // workflow mode
      "paste", // Claude: paste a subscription token
      CLAUDE,
      "have", // database: I have a read-only string
      DB_URL,
    ]);
    await runInit(makeCtx({ api, gh, ui, pg: () => fakePg(READ_ONLY_ROWS) }));

    // Fixloop got the bot token (it needs it) but never the Claude token or the DB URL.
    const toFixloop = JSON.stringify(api.calls);
    expect(toFixloop).toContain(BOT);
    expect(toFixloop).not.toContain(CLAUDE);
    expect(toFixloop).not.toContain("pw@ep-demo");
    expect(api.calls.find((c) => c.path === "/api/github/repositories/r1" && c.method === "PATCH" && (c.body as { isInvestigationHome?: boolean }).isInvestigationHome)).toBeTruthy();

    // Secrets reached gh on stdin only.
    const secretCalls = gh.calls.filter((c) => c.args[0] === "secret");
    expect(secretCalls.map((c) => [c.args[2], c.args[4]])).toEqual([
      ["CLAUDE_CODE_OAUTH_TOKEN", "acme/api"],
      ["CLAUDE_CODE_OAUTH_TOKEN", "acme/web"],
      ["FIXLOOP_DATABASE_URL", "acme/api"],
    ]);
    expect(secretCalls.map((c) => c.input)).toEqual([CLAUDE, CLAUDE, DB_URL]);
    expect(JSON.stringify(gh.calls.map((c) => c.args))).not.toContain(CLAUDE);

    // Workflow added on the setup branch with a PR; the existing branch and PR were reused for web.
    const put = gh.calls.find((c) => c.args[3] === "repos/acme/api/contents/.github/workflows/fixloop.yml")!;
    expect(JSON.parse(put.input!)).toMatchObject({ branch: SETUP_BRANCH, content: Buffer.from("name: Fixloop\n").toString("base64") });
    expect(gh.calls.some((c) => c.args[3] === "repos/acme/web/pulls")).toBe(false);

    const out = ui.printed.join("\n");
    expect(out).toContain("https://github.com/acme/api/pull/7");
    expect(out).toContain("fixloop test");
    expect(out).toMatch(/acme\/web: couldn't change the pull request setting/);
    // The PR isn't merged yet, so no connection test was started.
    expect(api.calls.some((c) => c.path.endsWith("/test"))).toBe(false);
  });

  it("creates the read-only user only after showing the SQL, without printing the password", async () => {
    const log: string[] = [];
    const gh = new FakeGh().on("GET repos/acme/api/actions/secrets", () => ({ body: { secrets: [] } }));
    const ui = new ScriptedUi(["create", "postgresql://owner:ownerpw@ep-demo.neon.tech/demo_shop?sslmode=require", true]);
    await stepDatabase(makeCtx({ api: new FakeApi(), gh, ui, pg: () => fakePg(READ_ONLY_ROWS, log) }), repo({ id: "r1", fullName: "acme/api", isInvestigationHome: true }));

    expect(log.some((s) => s.startsWith(`CREATE ROLE "fixloop_readonly" LOGIN PASSWORD '`))).toBe(true);
    const saved = gh.calls.find((c) => c.args[0] === "secret")!;
    expect(saved.input).toMatch(/^postgresql:\/\/fixloop_readonly:[A-Za-z0-9_-]{32}@ep-demo\.neon\.tech\/demo_shop\?sslmode=require$/);
    const password = /fixloop_readonly:([^@]+)@/.exec(saved.input!)![1]!;
    expect(ui.printed.join("\n")).not.toContain(password);
    expect(ui.printed.join("\n")).not.toContain("ownerpw");
    expect(ui.printed.join("\n")).toContain("********");
  });

  it("does nothing to the database when the person says no", async () => {
    const log: string[] = [];
    const gh = new FakeGh().on("GET repos/acme/api/actions/secrets", () => ({ body: { secrets: [] } }));
    const ui = new ScriptedUi(["create", "postgresql://owner:pw@db.example.com/shop", false]);
    await stepDatabase(makeCtx({ api: new FakeApi(), gh, ui, pg: () => fakePg(READ_ONLY_ROWS, log) }), repo({ id: "r1", fullName: "acme/api" }));
    expect(log.some((s) => /CREATE|ALTER|GRANT/.test(s))).toBe(false);
    expect(gh.calls.some((c) => c.args[0] === "secret")).toBe(false);
  });
});

describe("shared bot and step commands", () => {
  const SHARED_BOT = { id: "t1", kind: "shared", botUsername: "fixloop_bot", status: "active", startLink: "https://t.me/fixloop_bot?start=cAbc" };

  it("init offers the Fixloop bot first, shows the customer link and makes a group link for a new client", async () => {
    const api = new FakeApi()
      .on("GET /api/integrations", () => ({ body: { telegram: [], github: [], sharedBot: { username: "fixloop_bot" } } }))
      .on("POST /api/integrations/telegram/shared", () => ({ status: 201, body: { telegram: SHARED_BOT } }))
      .on("GET /api/directory/clients", () => ({ body: { clients: [{ id: "c0", name: "Bolt Market" }] } }))
      .on("POST /api/directory/clients", () => ({ status: 201, body: { client: { id: "c1" } } }))
      .on("POST /api/integrations/telegram/t1/group-links", () => ({ status: 201, body: { url: "https://t.me/fixloop_bot?startgroup=gX", command: "/link gX", expiresAt: "2026-12-28" } }));
    const ui = new ScriptedUi(["shared", "client", "Acme Gadgets"]);
    await stepTelegram(makeCtx({ api, gh: new FakeGh(), ui }));
    expect(ui.asked[0]).toMatch(/Which Telegram bot/);
    const out = ui.printed.join("\n");
    expect(out).toContain("https://t.me/fixloop_bot?start=cAbc");
    expect(out).toContain("https://t.me/fixloop_bot?startgroup=gX");
    expect(out).toContain("/link gX");
    expect(api.calls.find((c) => c.path === "/api/directory/clients" && c.method === "POST")?.body).toEqual({ name: "Acme Gadgets" });
    expect(api.calls.find((c) => c.path.endsWith("/group-links"))?.body).toEqual({ clientId: "c1" });
  });

  it("group-link reuses an existing client and can make a team link; it needs --client or --team", async () => {
    const api = new FakeApi()
      .on("GET /api/integrations", () => ({ body: { telegram: [SHARED_BOT], github: [], sharedBot: null } }))
      .on("GET /api/directory/clients", () => ({ body: { clients: [{ id: "c0", name: "Bolt Market" }] } }))
      .on("POST /api/integrations/telegram/t1/group-links", () => ({ status: 201, body: { url: "u", command: "/link gY", expiresAt: "x" } }));
    const ctx = makeCtx({ api, gh: new FakeGh(), ui: new ScriptedUi([]) });
    await cmdGroupLink(ctx, { client: ["bolt market"] });
    await cmdGroupLink(ctx, { team: [""] });
    const bodies = api.calls.filter((c) => c.path.endsWith("/group-links")).map((c) => c.body);
    expect(bodies).toEqual([{ clientId: "c0" }, { audience: "internal" }]);
    expect(api.calls.some((c) => c.method === "POST" && c.path === "/api/directory/clients")).toBe(false);
    await expect(cmdGroupLink(ctx, {})).rejects.toThrow(/--client/);
  });

  it("repos sets what's on, the home and descriptions from flags without asking", async () => {
    const repos: ReposResponse = {
      repositories: [repo({ id: "r1", fullName: "acme/api", enabled: false }), repo({ id: "r2", fullName: "acme/web" }), repo({ id: "r3", fullName: "acme/old" })],
      workflowFile: ".github/workflows/fixloop.yml",
      workflowTemplate: "",
    };
    const api = new FakeApi().on("GET /api/github/repositories", () => ({ body: repos }));
    for (const id of ["r1", "r2", "r3"]) api.on(`PATCH /api/github/repositories/${id}`, () => ({ body: {} }));
    const ui = new ScriptedUi([]);
    await cmdRepos(makeCtx({ api, gh: new FakeGh(), ui }), { enable: ["api,acme/web"], home: ["acme/api"], describe: ["web=Shop front end"] }, () => undefined);
    const patches = api.calls.filter((c) => c.method === "PATCH").map((c) => [c.path.split("/").pop(), c.body]);
    expect(patches).toEqual([
      ["r1", { enabled: true }],
      ["r3", { enabled: false }],
      ["r1", { isInvestigationHome: true }],
      ["r2", { description: "Shop front end" }],
    ]);
    expect(ui.asked).toEqual([]);
    await expect(cmdRepos(makeCtx({ api, gh: new FakeGh(), ui }), { enable: ["nope"] }, () => undefined)).rejects.toThrow(/No connected repository called "nope"/);
  });

  it("status --json prints one JSON object with no secrets", async () => {
    const api = new FakeApi()
      .on("GET /api/workspace/setup", () => ({ body: { complete: false, steps: [{ key: "telegram", state: "done", detail: "ok" }] } }))
      .on("GET /api/integrations", () => ({ body: { telegram: [SHARED_BOT], github: [], sharedBot: { username: "fixloop_bot" } } }))
      .on("GET /api/github/repositories", () => ({ body: { repositories: [repo({ id: "r1", fullName: "acme/api", isInvestigationHome: true })], workflowFile: "f", workflowTemplate: "t" } }));
    const printed: string[] = [];
    const ui = new ScriptedUi([]);
    await cmdStatus(makeCtx({ api, gh: new FakeGh(), ui }), { json: [""] }, (t) => printed.push(t));
    expect(printed).toHaveLength(1);
    expect(JSON.parse(printed[0]!)).toMatchObject({
      complete: false,
      telegram: [{ kind: "shared", bot: "fixloop_bot", customerLink: "https://t.me/fixloop_bot?start=cAbc" }],
      repositories: [{ name: "acme/api", enabled: true, investigationHome: true }],
    });
    expect(ui.printed).toEqual([]);
  });
});
