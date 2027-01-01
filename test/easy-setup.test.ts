import { describe, expect, it } from "vitest";
import { printStatus, runConnectionTest } from "../src/init.js";
import type { Repo } from "../src/api.js";
import { FakeApi, FakeGh, makeCtx, ScriptedUi } from "./fakes.js";

// The CLI against the easy-setup API (phases 21–26): new steps with levels and actions, the
// main app picked by the server, and a connection test the server may already have started.

const NEW_STATUS = {
  complete: true,
  live: true,
  steps: [
    { key: "telegram", level: 1, state: "done", detail: "Customers reach you on Telegram" },
    { key: "knowledge", level: 1, state: "done", detail: "12 answers" },
    { key: "try_it", level: 1, state: "done", detail: "A test message got an answer" },
    { key: "github", level: 2, state: "done", detail: "Connected" },
    { key: "repositories", level: 2, state: "done", detail: "acme/api is the main app" },
    { key: "workflow", level: 2, state: "done", detail: "Helper file added" },
    { key: "connection_test", level: 2, state: "done", detail: "Everything works", action: "retry", why: "n/a" },
  ],
};

describe("easy-setup API compatibility", () => {
  it("status prints every step, the new ones included, and reads completion", async () => {
    const ui = new ScriptedUi([]);
    const api = new FakeApi().on("GET /api/workspace/setup", () => ({ body: NEW_STATUS }));
    expect(await printStatus(makeCtx({ api, gh: new FakeGh(), ui }))).toBe(true);
    const out = ui.printed.join("\n");
    for (const s of NEW_STATUS.steps) expect(out).toContain(`✓ ${s.key.replace(/_/g, " ")}: ${s.detail}`);
    expect(out).not.toContain("undefined");
  });

  it("follows the connection test the server returns, even one it had already started", async () => {
    const ui = new ScriptedUi([]);
    const task = { id: "t1", state: "running", result: null, failureSummary: null };
    const api = new FakeApi()
      .on("POST /api/github/repositories/r1/test", () => ({ status: 200, body: { task } }))
      .on("GET /api/tasks/t1", () => ({ body: { task: { ...task, state: "completed", result: { checks: [{ name: "database", ok: true, detail: "Connected read-only" }] } } } }));
    const ctx = makeCtx({ api, gh: new FakeGh(), ui });
    const home = { id: "r1", fullName: "acme/api" } as Repo;
    expect(await runConnectionTest(ctx, home)).toBe(true);
    expect(ui.printed.join("\n")).toContain("database: Connected read-only");
  });
});
