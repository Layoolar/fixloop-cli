import { spawn } from "node:child_process";

// GitHub work runs through the user's own `gh` CLI login, with their own permissions. Secret
// values are passed to `gh secret set` on standard input: they go from this machine straight to
// GitHub (encrypted there) and never through Fixloop, never into argv or a file.

export interface GhResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type GhRunner = (args: string[], input?: string) => Promise<GhResult>;

export const spawnGh: GhRunner = (args, input) =>
  new Promise((resolve) => {
    const child = spawn("gh", args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", (err) => resolve({ code: 127, stdout: "", stderr: err.message }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });

export class GhError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
  }
}

export const SETUP_BRANCH = "fixloop/setup";

export interface RepoInfo {
  description: string | null;
  default_branch: string;
  owner: { login: string; type: "User" | "Organization" };
  permissions?: { admin?: boolean };
}

export interface WorkflowPermissions {
  default_workflow_permissions: "read" | "write";
  can_approve_pull_request_reviews: boolean;
}

export type SecretTarget = { repo: string } | { org: string; repos: string[] };

export class GitHub {
  constructor(private readonly run: GhRunner = spawnGh) {}

  async api<T>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
    const args = ["api", "-X", opts.method ?? "GET", path, "-H", "Accept: application/vnd.github+json"];
    if (opts.body !== undefined) args.push("--input", "-");
    const r = await this.run(args, opts.body === undefined ? undefined : JSON.stringify(opts.body));
    if (r.code !== 0) {
      const status = Number(/HTTP (\d{3})/.exec(r.stderr)?.[1] ?? NaN);
      const msg = (() => {
        try {
          return (JSON.parse(r.stdout) as { message?: string }).message;
        } catch {
          return undefined;
        }
      })();
      throw new GhError(msg ?? (r.stderr.trim() || "gh failed"), Number.isFinite(status) ? status : null);
    }
    return (r.stdout.trim() ? JSON.parse(r.stdout) : {}) as T;
  }

  /** The signed-in GitHub login, or null when gh is missing or signed out. */
  async whoami(): Promise<string | null> {
    try {
      return (await this.api<{ login: string }>("user")).login;
    } catch {
      return null;
    }
  }

  repo(full: string) {
    return this.api<RepoInfo>(`repos/${full}`);
  }

  async fileExists(full: string, path: string, ref: string): Promise<boolean> {
    try {
      await this.api(`repos/${full}/contents/${path}?ref=${encodeURIComponent(ref)}`);
      return true;
    } catch (err) {
      if (err instanceof GhError && err.status === 404) return false;
      throw err;
    }
  }

  /**
   * Adds a file either straight to the default branch or on the setup branch with a pull request.
   * Re-running is safe: an existing branch, file or open PR is reused.
   */
  async addFile(
    full: string,
    o: { path: string; content: string; message: string; defaultBranch: string; mode: "pr" | "direct"; prTitle: string; prBody: string },
  ): Promise<{ prUrl: string | null }> {
    const branch = o.mode === "direct" ? o.defaultBranch : SETUP_BRANCH;
    if (o.mode === "pr") {
      const base = await this.api<{ object: { sha: string } }>(`repos/${full}/git/ref/heads/${o.defaultBranch}`);
      try {
        await this.api(`repos/${full}/git/refs`, { method: "POST", body: { ref: `refs/heads/${SETUP_BRANCH}`, sha: base.object.sha } });
      } catch (err) {
        if (!(err instanceof GhError && err.status === 422)) throw err; // 422 = branch already exists
      }
    }
    let sha: string | undefined;
    try {
      sha = (await this.api<{ sha: string }>(`repos/${full}/contents/${o.path}?ref=${encodeURIComponent(branch)}`)).sha;
    } catch (err) {
      if (!(err instanceof GhError && err.status === 404)) throw err;
    }
    await this.api(`repos/${full}/contents/${o.path}`, {
      method: "PUT",
      body: { message: o.message, content: Buffer.from(o.content, "utf8").toString("base64"), branch, ...(sha ? { sha } : {}) },
    });
    if (o.mode === "direct") return { prUrl: null };
    const owner = full.split("/")[0];
    const open = await this.api<Array<{ html_url: string }>>(`repos/${full}/pulls?state=open&head=${encodeURIComponent(`${owner}:${SETUP_BRANCH}`)}`);
    if (open[0]) return { prUrl: open[0].html_url };
    const pr = await this.api<{ html_url: string }>(`repos/${full}/pulls`, {
      method: "POST",
      body: { title: o.prTitle, head: SETUP_BRANCH, base: o.defaultBranch, body: o.prBody },
    });
    return { prUrl: pr.html_url };
  }

  workflowPermissions(full: string) {
    return this.api<WorkflowPermissions>(`repos/${full}/actions/permissions/workflow`);
  }

  setWorkflowPermissions(full: string, p: WorkflowPermissions) {
    return this.api(`repos/${full}/actions/permissions/workflow`, { method: "PUT", body: p });
  }

  /** Secret names (never values) visible to a repo: its own plus organization secrets shared with it. */
  async secretNames(full: string): Promise<Set<string>> {
    const names = new Set<string>();
    for (const path of [`repos/${full}/actions/secrets`, `repos/${full}/actions/organization-secrets`]) {
      try {
        const r = await this.api<{ secrets: Array<{ name: string }> }>(path);
        for (const s of r.secrets) names.add(s.name);
      } catch {
        // No permission to list: treat as unknown.
      }
    }
    return names;
  }

  /** A repository variable (not secret), e.g. a GitHub App's client id. */
  async setVariable(name: string, value: string, repo: string): Promise<void> {
    const r = await this.run(["variable", "set", name, "--repo", repo, "--body", value]);
    if (r.code !== 0) throw new GhError(r.stderr.trim() || `Could not set ${name}`, null);
  }

  async setSecret(name: string, value: string, target: SecretTarget): Promise<void> {
    const args =
      "repo" in target
        ? ["secret", "set", name, "--repo", target.repo]
        : ["secret", "set", name, "--org", target.org, "--visibility", "selected", "--repos", target.repos.join(",")];
    const r = await this.run(args, value);
    if (r.code !== 0) throw new GhError(r.stderr.trim() || `Could not set ${name}`, null);
  }
}
