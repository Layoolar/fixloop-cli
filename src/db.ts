import { randomBytes } from "node:crypto";
import pg from "pg";

// Read-only database user for investigations. The owner connection string is used once, on
// this machine, to create the user; it is never stored or sent anywhere. Only the new
// read-only connection string goes to GitHub, as a secret.

export interface PgLike {
  query<R = Record<string, unknown>>(sql: string): Promise<{ rows: R[] }>;
  end(): Promise<void>;
}
export type PgConnect = (url: string) => Promise<PgLike>;

export const connectPg: PgConnect = async (url) => {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000, statement_timeout: 15_000 });
  await client.connect();
  return client as unknown as PgLike;
};

export const DEFAULT_ROLE = "fixloop_readonly";
const ROLE_RE = /^[a-z_][a-z0-9_]{0,62}$/;

export function newPassword(): string {
  // URL-safe, so it needs no escaping in a connection string.
  return randomBytes(24).toString("base64url");
}

export function parseDbUrl(url: string): { host: string; database: string } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error("That is not a connection string (expected postgresql://user:password@host/database)");
  }
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Error("Only PostgreSQL is supported for now (the string should start with postgresql://)");
  const database = decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (!database) throw new Error("The connection string has no database name at the end");
  return { host: u.hostname, database };
}

/** GitHub-hosted runners can't reach these. */
export function isPrivateHost(host: string): boolean {
  return /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$)/.test(host) || host.endsWith(".local") || host.endsWith(".internal");
}

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** The SQL that creates (or resets) the read-only user. Shown to the person before it runs. */
export function readOnlyRoleSql(o: { role: string; password: string; database: string; schemas: string[]; exists: boolean }): string[] {
  if (!ROLE_RE.test(o.role)) throw new Error("Role names may use lowercase letters, digits and _ only");
  const role = ident(o.role);
  const sql = [o.exists ? `ALTER ROLE ${role} LOGIN PASSWORD ${lit(o.password)}` : `CREATE ROLE ${role} LOGIN PASSWORD ${lit(o.password)}`];
  sql.push(`GRANT CONNECT ON DATABASE ${ident(o.database)} TO ${role}`);
  for (const schema of o.schemas) {
    const s = ident(schema);
    sql.push(
      `GRANT USAGE ON SCHEMA ${s} TO ${role}`,
      `GRANT SELECT ON ALL TABLES IN SCHEMA ${s} TO ${role}`,
      `ALTER DEFAULT PRIVILEGES IN SCHEMA ${s} GRANT SELECT ON TABLES TO ${role}`,
    );
  }
  sql.push(`ALTER ROLE ${role} SET default_transaction_read_only = on`, `ALTER ROLE ${role} SET statement_timeout = '10s'`);
  return sql;
}

/** For display: the same SQL with the password hidden. */
export function maskPassword(sql: string[], password: string): string {
  return sql.map((s) => `${s.split(password).join("********")};`).join("\n");
}

export function readOnlyUrl(ownerUrl: string, role: string, password: string): string {
  const u = new URL(ownerUrl);
  u.username = role;
  u.password = password;
  return u.toString();
}

export async function roleExists(db: PgLike, role: string): Promise<boolean> {
  const r = await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM pg_roles WHERE rolname = ${lit(role)}`);
  return r.rows[0]?.n === "1";
}

export interface ReadOnlyCheck {
  ok: boolean;
  user: string;
  tables: number;
  problems: string[];
}

/** Connects with the given string and checks it really is read-only. */
export async function checkReadOnly(connect: PgConnect, url: string, schemas: string[] = ["public"]): Promise<ReadOnlyCheck> {
  const db = await connect(url);
  try {
    const who = await db.query<{ user: string; superuser: boolean; ro: string }>(
      "SELECT current_user AS user, r.rolsuper AS superuser, current_setting('default_transaction_read_only') AS ro FROM pg_roles r WHERE r.rolname = current_user",
    );
    const inList = schemas.map(lit).join(",");
    const writes = await db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM information_schema.table_privileges WHERE grantee = current_user AND table_schema IN (${inList}) AND privilege_type IN ('INSERT','UPDATE','DELETE','TRUNCATE')`,
    );
    const owned = await db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM pg_tables WHERE schemaname IN (${inList}) AND tableowner = current_user`,
    );
    const visible = await db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM information_schema.tables WHERE table_schema IN (${inList}) AND has_table_privilege(quote_ident(table_schema) || '.' || quote_ident(table_name), 'SELECT')`,
    );
    const row = who.rows[0];
    const problems: string[] = [];
    if (row?.superuser) problems.push("This user is a superuser: it can change anything. Use a separate read-only user.");
    if (Number(writes.rows[0]?.n ?? 0) > 0) problems.push("This user can insert, update or delete rows.");
    if (Number(owned.rows[0]?.n ?? 0) > 0) problems.push("This user owns tables, so it can change them.");
    if (row?.ro !== "on") problems.push("Read-only mode is not on by default for this user (default_transaction_read_only).");
    return { ok: problems.length === 0, user: row?.user ?? "?", tables: Number(visible.rows[0]?.n ?? 0), problems };
  } finally {
    await db.end().catch(() => undefined);
  }
}
