// Small client for the Fixloop API. The CLI token goes in the Authorization header; nothing else.

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
  }
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{
  status: number;
  ok: boolean;
  json(): Promise<unknown>;
}>;

export class FixloopApi {
  constructor(
    readonly baseUrl: string,
    private token: string | null,
    private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike,
  ) {}

  withToken(token: string | null): FixloopApi {
    return new FixloopApi(this.baseUrl, token, this.fetchImpl);
  }

  get signedIn(): boolean {
    return !!this.token;
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json", "user-agent": "fixloop-cli/0.1.0" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    let res;
    try {
      res = await this.fetchImpl(`${this.baseUrl.replace(/\/$/, "")}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ApiError(`Can't reach Fixloop at ${this.baseUrl}. Check the address and your connection.`, 0, "network");
    }
    const data = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    if (!res.ok) throw new ApiError(data?.error?.message ?? `Request failed (${res.status})`, res.status, data?.error?.code ?? "error");
    return data as T;
  }

  get<T>(path: string) {
    return this.request<T>("GET", path);
  }
  post<T>(path: string, body: unknown = {}) {
    return this.request<T>("POST", path, body);
  }
  patch<T>(path: string, body: unknown) {
    return this.request<T>("PATCH", path, body);
  }
  delete<T>(path: string) {
    return this.request<T>("DELETE", path);
  }
}

// ---- Response shapes the CLI uses ----

export interface Repo {
  id: string;
  fullName: string;
  defaultBranch: string;
  description: string | null;
  isInvestigationHome: boolean;
  enabled: boolean;
  workflowStatus: "unknown" | "missing" | "present";
}

export interface ReposResponse {
  repositories: Repo[];
  workflowFile: string;
  workflowTemplate: string;
}

export interface Task {
  id: string;
  state: "created" | "dispatched" | "running" | "completed" | "failed" | "cancelled" | "expired";
  result: unknown;
  failureSummary: string | null;
  failureHelp: { title: string; fix: string; copy?: string } | null;
}

export interface TelegramBot {
  id: string;
  kind: "own" | "shared";
  botUsername: string;
  status: string;
  startLink: string | null;
}

export interface Integrations {
  telegram: TelegramBot[];
  github: Array<{ accountLogin: string; status: string }>;
  sharedBot: { username: string } | null;
}

export interface GroupLink {
  url: string;
  command: string;
  expiresAt: string;
}

export interface SetupStatus {
  steps: Array<{ key: string; state: "done" | "todo" | "action_needed"; detail: string; fix?: string }>;
  complete: boolean;
}
