import { FixloopApi, type FetchLike } from "../src/api.js";
import type { Ctx } from "../src/context.js";
import type { PgLike } from "../src/db.js";
import { GitHub, type GhResult } from "../src/gh.js";
import type { Ui } from "../src/ui.js";

/** Prompts answered from a script, in order. Everything printed is recorded. */
export class ScriptedUi implements Ui {
  printed: string[] = [];
  asked: string[] = [];
  constructor(private answers: unknown[]) {}
  private next<T>(message: string): T {
    this.asked.push(message);
    if (this.answers.length === 0) throw new Error(`No scripted answer for: ${message}`);
    return this.answers.shift() as T;
  }
  intro = (t: string) => void this.printed.push(t);
  outro = (t: string) => void this.printed.push(t);
  info = (t: string) => void this.printed.push(`info: ${t}`);
  success = (t: string) => void this.printed.push(`ok: ${t}`);
  warn = (t: string) => void this.printed.push(`warn: ${t}`);
  error = (t: string) => void this.printed.push(`error: ${t}`);
  note = (b: string, t?: string) => void this.printed.push(`note: ${t ?? ""}\n${b}`);
  text = async (o: { message: string }) => this.next<string>(o.message);
  secret = async (o: { message: string; validate?: (v: string) => string | undefined }) => {
    const v = this.next<string>(o.message);
    const bad = o.validate?.(v);
    if (bad) throw new Error(`validation failed for ${o.message}: ${bad}`);
    return v;
  };
  select = async <T>(o: { message: string }) => this.next<T>(o.message);
  multiselect = async <T>(o: { message: string }) => this.next<T[]>(o.message);
  confirm = async (o: { message: string }) => this.next<boolean>(o.message);
  spin = async <T>(_m: string, fn: () => Promise<T>, done?: (v: T) => string) => {
    const v = await fn();
    if (done) this.printed.push(`ok: ${done(v)}`);
    return v;
  };
}

type Route = (body: unknown) => { status?: number; body: unknown };

/** In-memory Fixloop API: routes keyed by "METHOD /path". Every request is recorded. */
export class FakeApi {
  calls: Array<{ method: string; path: string; body: unknown; auth?: string }> = [];
  routes = new Map<string, Route | Route[]>();
  on(key: string, r: Route | Route[]) {
    this.routes.set(key, r);
    return this;
  }
  fetch: FetchLike = async (url, init) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : undefined;
    this.calls.push({ method: init.method, path, body, auth: init.headers.authorization });
    const key = `${init.method} ${path}`;
    let route = this.routes.get(key);
    if (Array.isArray(route)) route = route.length > 1 ? route.shift() : route[0];
    const r = route ? route(body) : { status: 404, body: { error: { code: "not_found", message: `no route ${key}` } } };
    const status = r.status ?? 200;
    return { status, ok: status < 400, json: async () => r.body };
  };
  client(token: string | null = "flcli_test") {
    return new FixloopApi("http://api.test", token, this.fetch);
  }
}

/** Fake `gh`: answers `gh api` by method + path; records every call with its stdin. */
export class FakeGh {
  calls: Array<{ args: string[]; input?: string }> = [];
  api = new Map<string, (input?: string) => { code?: number; body?: unknown; stderr?: string }>();
  on(methodPath: string, fn: (input?: string) => { code?: number; body?: unknown; stderr?: string }) {
    this.api.set(methodPath, fn);
    return this;
  }
  run = async (args: string[], input?: string): Promise<GhResult> => {
    this.calls.push({ args, input });
    if (args[0] === "secret" || args[0] === "variable") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "api") {
      const key = `${args[2]} ${args[3]}`;
      const fn = this.api.get(key) ?? [...this.api.entries()].find(([k]) => k.endsWith("*") && key.startsWith(k.slice(0, -1)))?.[1];
      if (!fn) return { code: 1, stdout: JSON.stringify({ message: "Not Found" }), stderr: "gh: Not Found (HTTP 404)" };
      const r = fn(input);
      return { code: r.code ?? 0, stdout: r.body === undefined ? "" : JSON.stringify(r.body), stderr: r.stderr ?? "" };
    }
    return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
  github() {
    return new GitHub(this.run);
  }
}

export function fakePg(rows: Record<string, Array<Record<string, unknown>>>, log: string[] = []): PgLike {
  return {
    async query<R>(sql: string) {
      log.push(sql);
      const key = Object.keys(rows).find((k) => sql.includes(k));
      return { rows: (key ? rows[key] : []) as R[] };
    },
    async end() {},
  };
}

export function makeCtx(o: { api: FakeApi; gh: FakeGh; ui: ScriptedUi; pg?: (url: string) => PgLike; opened?: string[] }): Ctx {
  return {
    api: o.api.client(),
    gh: o.gh.github(),
    ui: o.ui,
    openUrl: (u) => void o.opened?.push(u),
    runInteractive: async () => 0,
    connectPg: async (url) => (o.pg ? o.pg(url) : fakePg({})),
    sleep: async () => undefined,
  };
}
