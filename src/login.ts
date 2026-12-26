import { ApiError, type FixloopApi } from "./api.js";
import type { Ctx } from "./context.js";

interface DeviceStart {
  deviceCode: string;
  userCode: string;
  verifyUrl: string;
  expiresIn: number;
  interval: number;
}
interface TokenReply {
  status: "pending" | "approved";
  token?: string;
  user?: { email: string };
  workspace?: { id: string; name: string };
}

export interface LoginResult {
  token: string;
  email: string;
  workspaceName: string;
}

/** Browser sign-in: show a code, the person approves it in the Fixloop app, the CLI gets a token. */
export async function login(ctx: Ctx, label: string): Promise<LoginResult> {
  const start = await ctx.api.withToken(null).post<DeviceStart>("/api/cli/device", { label });
  ctx.ui.note(`Your code: ${start.userCode}\n\nOpen this page and check the code matches, then click Approve:\n${start.verifyUrl}`, "Sign in to Fixloop");
  ctx.openUrl(start.verifyUrl);
  const deadline = Date.now() + start.expiresIn * 1000;
  return ctx.ui.spin(
    "Waiting for you to approve in the browser…",
    async () => {
      while (Date.now() < deadline) {
        await ctx.sleep(start.interval * 1000);
        let reply: TokenReply;
        try {
          reply = await ctx.api.withToken(null).post<TokenReply>("/api/cli/token", { deviceCode: start.deviceCode });
        } catch (err) {
          if (err instanceof ApiError && err.status === 410) throw new Error("The sign-in expired. Run the command again.", { cause: err });
          if (err instanceof ApiError && (err.status === 0 || err.status === 429 || err.status >= 500)) continue; // try again
          throw err;
        }
        if (reply.status === "approved" && reply.token) {
          return { token: reply.token, email: reply.user?.email ?? "", workspaceName: reply.workspace?.name ?? "" };
        }
      }
      throw new Error("The sign-in expired. Run the command again.");
    },
    (r) => `Signed in as ${r.email} (${r.workspaceName})`,
  );
}

/** True when the stored token still works. */
export async function tokenWorks(api: FixloopApi): Promise<boolean> {
  if (!api.signedIn) return false;
  try {
    await api.get("/api/workspace");
    return true;
  } catch (err) {
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) return false;
    throw err;
  }
}
