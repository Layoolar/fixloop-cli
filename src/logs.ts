import type { ReposResponse } from "./api.js";
import type { Ctx } from "./context.js";
import { checkGh, UserError } from "./init.js";

type Flags = Record<string, string[]>;
const flag = (flags: Flags, name: string) => flags[name]?.[0];

type Source = "sentry" | "datadog" | "cloudwatch" | "loki";

// Secret names match what the workflow passes to the Action's log-secrets input.
const SOURCES: Record<Source, { label: string; how: string[]; secrets: Array<{ name: string; message: string; check: RegExp }>; yml: string }> = {
  sentry: {
    label: "Sentry",
    how: ["Sentry: Settings, Developer Settings, Personal Tokens (or an internal integration).", "Scopes: event:read and project:read only."],
    secrets: [{ name: "SENTRY_AUTH_TOKEN", message: "Paste the Sentry token", check: /^\S{20,}$/ }],
    yml: "  sentry: { org: your-org, projects: [api] }",
  },
  datadog: {
    label: "Datadog",
    how: ["Datadog: Organization Settings, API Keys (API key) and Application Keys (app key).", "Give the application key the logs_read_data scope only."],
    secrets: [
      { name: "DATADOG_API_KEY", message: "Paste the Datadog API key", check: /^[a-f0-9]{32}$/i },
      { name: "DATADOG_APP_KEY", message: "Paste the Datadog application key", check: /^[a-f0-9]{40}$/i },
    ],
    yml: '  datadog: { site: datadoghq.com, query: "service:api" }',
  },
  cloudwatch: {
    label: "AWS CloudWatch Logs",
    how: ["AWS IAM: a user with an access key, allowed only logs:FilterLogEvents on your log groups."],
    secrets: [
      { name: "FIXLOOP_AWS_ACCESS_KEY_ID", message: "Paste the access key id", check: /^(AKIA|ASIA)[A-Z0-9]{12,}$/ },
      { name: "FIXLOOP_AWS_SECRET_ACCESS_KEY", message: "Paste the secret access key", check: /^\S{30,}$/ },
    ],
    yml: "  cloudwatch: { region: eu-west-1, log_groups: [/aws/lambda/api] }",
  },
  loki: {
    label: "Grafana Loki",
    how: ["Grafana Cloud: an access policy token with logs:read, written as user-id:token. Self-hosted Loki: a bearer token."],
    secrets: [{ name: "LOKI_TOKEN", message: "Paste the Loki token", check: /^\S{8,}$/ }],
    yml: "  loki: { url: \"https://logs-prod-012.grafana.net\", selector: '{app=\"api\"}' }",
  },
};

/** fixloop logs: save read-only log keys as secrets in the investigation-home repo. */
export async function cmdLogs(ctx: Ctx, flags: Flags): Promise<void> {
  await checkGh(ctx);
  const given = flag(flags, "source");
  if (given && !(given in SOURCES)) throw new UserError(`--source: one of ${Object.keys(SOURCES).join(", ")}`);
  const source = (given as Source | undefined) ?? (await ctx.ui.select<Source>({ message: "Which log source?", options: (Object.keys(SOURCES) as Source[]).map((s) => ({ value: s, label: SOURCES[s].label })) }));
  const { repositories } = await ctx.api.get<ReposResponse>("/api/github/repositories");
  const only = flag(flags, "repo");
  const repo = only ? repositories.find((r) => r.enabled && r.fullName === only) : repositories.find((r) => r.enabled && r.isInvestigationHome);
  if (!repo) throw new UserError(only ? `${only} isn't an enabled repository` : "No investigation-home repository yet. Run `fixloop init` first.");

  const s = SOURCES[source];
  ctx.ui.note([...s.how, "Use read-only keys. They go from this computer straight to GitHub; Fixloop never receives them."].join("\n"), s.label);
  for (const sec of s.secrets) {
    const value = (await ctx.ui.secret({ message: sec.message, validate: (v) => (sec.check.test(v.trim()) ? undefined : "That doesn't look right") })).trim();
    await ctx.ui.spin(`Saving ${sec.name} in ${repo.fullName}…`, () => ctx.gh.setSecret(sec.name, value, { repo: repo.fullName }), () => `${repo.fullName}: ${sec.name} saved`);
  }
  ctx.ui.note(["logs:", "  lookback_hours: 24", s.yml].join("\n"), `Add to .fixloop.yml in ${repo.fullName}`);
  ctx.ui.info("If the workflow file has no log-secrets lines yet, run `fixloop workflow` to update it.");
}
