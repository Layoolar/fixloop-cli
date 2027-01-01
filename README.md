# fixloop

Set up Fixloop from your terminal. Needs Node 20+ and the [GitHub CLI](https://cli.github.com), signed in with `gh auth login`.

```
npx fixloop init
```

`init` walks through every step and skips what's already done. Run it again any time.

## Or let Claude Code do it

```
/plugin marketplace add Layoolar/fixloop-cli
/plugin install fixloop@fixloop
```

Then ask Claude Code to "set up Fixloop" (or run `/fixloop:setup`). It reads your code to describe each repository
and pick the one that owns the database. You still type every secret yourself, in your own terminal.

## Commands

| Command | What it does |
| --- | --- |
| `fixloop init` | Every step, in order |
| `fixloop status [--json]` | What's set up and what's left |
| `fixloop telegram [--shared \| --own]` | Use the Fixloop bot (nothing to create) or your own bot |
| `fixloop group-link --client "Name" \| --team` | A one-time link that adds the bot to a group |
| `fixloop github` | Install the GitHub App |
| `fixloop repos [--enable a/x,a/y] [--home a/x] [--describe "a/x=One line"]` | Choose repositories |
| `fixloop workflow [--direct]` | Add the workflow file (pull request by default) |
| `fixloop claude` | Save your Claude credential as a GitHub secret |
| `fixloop database` | Create a read-only database user and save it as a GitHub secret |
| `fixloop test` | Run the connection test in your GitHub Actions |
| `fixloop login` / `logout` | Sign in or out on this computer |

## Faster runs

`fixloop runner --labels self-hosted,linux` makes the Fixloop jobs run on your own runners (it sets the
`FIXLOOP_RUNS_ON` repository variable). `fixloop runner --github` goes back to GitHub's `ubuntu-latest`.
The Action caches its Claude Code runtime between runs on its own.

## Log search

`fixloop logs --source sentry` (or `datadog`, `cloudwatch`, `loki`) saves read-only log keys as secrets in the
investigation-home repo and shows the `.fixloop.yml` lines to add. Investigations can then search those logs.

## Products made of several repos (systems)

| Command | What it does |
| --- | --- |
| `fixloop system [--file x.code-workspace \| --topic t] [--name N]` | List systems, or import one from a VS Code workspace file or a GitHub topic |
| `fixloop system-map --file x.code-workspace [--system N]` | Find which service calls which in your local checkouts. Only repo and variable names are sent |
| `fixloop hub-app [--system N]` | Create your own GitHub App, so one job can read every repo of the system |
| `fixloop hub-token [--system N]` | Or save a fine-grained token for that instead |
| `fixloop database --name accounts [--system N]` | One more read-only database for the system |
| `fixloop workflow --system N` | Put the system's workflow file in its hub repo |

The GitHub App's private key goes straight from GitHub to your hub repo's secrets. Fixloop never sees it.

Set the Fixloop address with `--api <url>` or `FIXLOOP_API_URL`.

## Where your secrets go

Secrets go from this computer straight to GitHub (`gh secret set`, passed privately, never as a command argument).
Fixloop never receives your Claude credential or your database connection. Your owner database connection is used
once, on this computer, to create the read-only user, and is never saved.
