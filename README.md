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

Set the Fixloop address with `--api <url>` or `FIXLOOP_API_URL`.

## Where your secrets go

Secrets go from this computer straight to GitHub (`gh secret set`, passed privately, never as a command argument).
Fixloop never receives your Claude credential or your database connection. Your owner database connection is used
once, on this computer, to create the read-only user, and is never saved.
