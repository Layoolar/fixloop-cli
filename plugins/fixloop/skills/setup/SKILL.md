---
name: setup
description: Set up Fixloop, the AI support agent, for this company. Connects Telegram, the GitHub App, the repositories, the workflow file, the Claude credential and a read-only database, then runs the connection test. Use when the user asks to set up, install, configure, connect or finish setting up Fixloop.
---

# Set up Fixloop

You set Fixloop up by running the `fixloop` command-line tool, one step at a time. Run it as
`npx -y fixloop@latest <command>`; written as `fixloop <command>` below. Every step checks what's already done, so
running a step again is safe.

## Rules

- **Never touch secrets.** Bot tokens, Claude tokens, API keys and database connection strings are typed by the
  person, never by you. Don't ask for them, don't read them from files, don't run `gh secret set`.
  - The steps that need a secret (`fixloop claude`, `fixloop database`, `fixloop telegram --own`) are run by the
    person **in a separate terminal window**. Not with `!` in this chat: that puts what the command prints into
    this conversation.
- **Ask before changing their repositories.** `fixloop workflow` opens pull requests and changes a repository
  setting. Say which repositories it will touch and wait for a yes.
- Prefer `--json` output when you need to read state: `fixloop status --json`, `fixloop repos --json`.
- Talk plainly. The person may not be technical.

## Before you start

1. The GitHub command-line tool must be installed and signed in: run `gh auth status`. If it isn't signed in,
   ask the person to run `gh auth login` in their own terminal.
2. Ask for their Fixloop address if `FIXLOOP_API_URL` isn't set, and pass it as `--api <url>` the first time.
   It's saved after that.
3. Sign in: run `fixloop login` in the background. It prints a code like `ABCD-EFGH` and a link. Tell the person to
   open the link, check the code matches, and click Approve. The command finishes by itself.

## Steps

Run `fixloop status --json` first and skip every step that's already `done`.

1. **Telegram.** If `sharedBotAvailable` is true, recommend the Fixloop bot (nothing to create):
   `fixloop telegram --shared`. It prints the **customer link**: give it to the person to put on their site or app.
   Then ask which groups to connect: one per client company, plus their own team's group if they have one.
   For each: `fixloop group-link --client "Client name"` or `fixloop group-link --team`. Give the person each link:
   they open it and pick the group (or post the `/link …` text in a group the bot is already in). Links work once,
   for 24 hours. If they want their own bot name and picture instead, they run `fixloop telegram --own` in their
   own terminal.

2. **GitHub App.** If there are no repositories, run `fixloop github`. It opens the browser; the person picks the
   repositories Fixloop may use. The app gets no access to their code.

3. **Repositories.** This is where you help most: read the code. Look at the current folder, sibling folders and
   any `*.code-workspace` file to find each repository. For each one, write one line saying what it is, its main
   language and its database, e.g. `Payments API (Node, Postgres)`. Chattaloop already picks the main app (the
   **investigation home**) by itself; check its pick against the repository that owns the database schema (look for
   `prisma/schema.prisma`, `migrations/`, `models/`, `alembic/`, `db/`, `schema.rb`) and pass `--home` only to change
   it. Show your plan, let the person correct it, then run:
   `fixloop repos --enable owner/api,owner/web --home owner/api --describe "owner/api=…" --describe "owner/web=…"`

4. **Workflow file.** After the person says yes: `fixloop workflow`. It opens a pull request in each repository that
   lacks `.github/workflows/fixloop.yml` and lets GitHub Actions open pull requests. Give the person the pull
   request links to review and merge. (`--direct` commits straight to the default branch: only if they ask.)

5. **Claude credential.** Ask the person to run `npx -y fixloop@latest claude` in their own terminal. The agent runs
   in their GitHub Actions on their own Claude account: a Claude subscription token (`claude setup-token`) or an
   Anthropic API key. Wait for them to say it's done. No Claude account yet? The Setup page in the browser offers a
   free trial Claude for the first jobs: point them there instead.

6. **Database (optional but recommended).** Ask the person to run `npx -y fixloop@latest database` in their own
   terminal. It can create a read-only database user for them: it shows the SQL first and asks before running it,
   and only the read-only connection is saved, as a GitHub secret. GitHub's runners must be able to reach the
   database (a private address like `localhost` or `10.x` won't work). Using Supabase? The **Go deeper** page in the
   browser connects it in one click, with no SQL.

7. **Connection test.** Once the workflow pull requests are merged: `fixloop test`. It runs a short job in their
   GitHub Actions and checks the Claude credential, the database and the repository access. If something fails,
   explain the fix it prints in plain words, help them fix it, and run it again.

8. **Several repos for one product (optional).** If step 3 found a `*.code-workspace` file or several repos that
   call each other, offer a **system**, so one investigation looks across all of them:
   - `fixloop system --file product.code-workspace --name "Product"` (or `--topic <github-topic>`).
   - `fixloop system-map --file product.code-workspace` finds which service calls which from the local checkouts.
     Read its output with the person and correct it in your own words before they confirm. Only names are sent.
   - Hub access, so one job can read every repo of the system. Recommend `npx -y fixloop@latest hub-app`: the person
     runs it in their own terminal; it creates their own GitHub App and saves its key as a secret in the hub repo.
     The fallback is `npx -y fixloop@latest hub-token` (a fine-grained, read-only token they paste in).
   - Extra databases: `npx -y fixloop@latest database --name <name> --system "Product"` per database, in their own
     terminal. Suggest names and one-line descriptions from the code (which service owns which schema).
   - Then `fixloop workflow --system "Product"` opens a pull request with the hub repo's workflow file.

Finish with `fixloop status` and tell the person what's working and anything left to do.
