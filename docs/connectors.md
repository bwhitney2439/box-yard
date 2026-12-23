# MCP servers

An MCP server here is an external MCP server that Box Yard passes into some of its Claude Code sessions: Notion, Linear, Sentry, Gmail, or any server you point it at. The code calls them connectors. The owner adds, scopes and removes them, and saves their secrets, in Settings › MCP servers. No model can change one. The Coordinator and Captains can only list them, with `list_connectors`.

Box Yard doesn't sign in for a server: it passes a token or secret env vars you got from the service. For Gmail, see [gmail-mcp.md](gmail-mcp.md).

Connectors carry account access, so the rules below start from the smallest exposure. The design note behind them, with the options considered and the threat model, is in the PR that added this page.

## A connector

| Field | What it does |
| --- | --- |
| Name | The MCP server name sessions see, so its tools are `mcp__<name>__*`. Lowercase letters, digits, `-` and `_`, starting with a letter, without `__`. It must be unique (`my-app` and `my_app` count as the same) and can't be `boxyard` |
| Label | What Settings shows ("Gmail") |
| Kind | `http` (Streamable HTTP), `sse` (the older HTTP+SSE transport) or `stdio` (a command) |
| URL | For `http` and `sse`. Must be `https`, or plain `http` only to this computer (`localhost`, `127.0.0.1`, `[::1]`). It can't hold a user name or password |
| Command, args, env | For `stdio`. `env` holds the vars that aren't secret; secret ones are saved separately (below). The command runs with only the basics of the environment (`PATH`, `HOME`, …) plus its own vars, never Box Yard's |
| Auth | `none`, `token` (an API key or token: a header for a remote server, the `tokenEnv` var for a command) or `env` (a command's secret env vars only) |
| Header | The header a token goes in, `Authorization: Bearer …` by default |
| Scope | Who gets it (see [Scope](#scope)) |
| Status | `connected`, `needs_auth` (no token yet, or the server turned it down: save a new one), `error` (the last test failed, with the reason) or `untested` |
| Last test | When it was tested, and the tools it listed or the error |

## Secrets

- **Values only go in.** A connector's token and secret env vars are typed only into Settings, and stored in `connector_secrets` encrypted with Box Yard's secret key (`secret.key` or `BOXYARD_SECRET_KEY`, the same as identities: see docs/identities.md › Secrets).
- No API response, event or MCP tool result ever holds one: they show the secret's name, a fingerprint (the first 12 hex digits of its sha256) and whether this server's key can read it.
- **Every secret is redacted.** Each connector secret in effect joins the redaction list for transcripts and errors, and so does every value replaced or removed while the server runs. An echoed token becomes `[redacted]`.
- **An edit never moves a secret.** Changing a connector's kind, auth, URL, command or args drops its saved secrets. A token is never sent to a new host or program by an edit.
- `list_connectors` shows a remote server's host only, never its path or query, because some servers put a key in the path.

## Scope

Each connector says who gets it:

- **Sessions:** the Coordinator, Captains and/or agents. Side threads never get a connector: they're read-only.
- **Projects** (for Captains and agents): every project, or chosen ones.
- **Runners** (for agents): this computer, Docker, Upstash boxes, SSH machines or the GPU runner (RunPod, Vast.ai or Daytona).

**The default is the Coordinator only.** The Coordinator has no shell and runs on this computer. Agents, other projects and remote runners are each an explicit choice.

**Status-only projects.** A connector the Coordinator uses never reaches a status-only project's Captain or agents (see docs/identities.md › Coordinator sees: status only). It would be a channel: a sealed agent writes to Notion, then the Coordinator reads Notion.

- With "every project", status-only projects are skipped, and the connector lists them in `sealedSkipped`.
- Choosing one explicitly is refused on Save, with the reason.

**Boxes.** An agent can read everything on its Upstash box. So the connectors that reach a project's agents on boxes are part of the box wall: two projects share a pool box only when they have the same identity *and* the same box connectors. A project with no box connectors keeps its key as it was.

## Sessions

Each Claude Code session gets the connectors its [scope](#scope) reaches, as it starts:

| Session | Its config | Where the values go |
| --- | --- | --- |
| The Coordinator | `orchestrator-mcp.json` in the data dir | The `claude` process's env |
| A Captain | `captains/<project>/mcp.json` | The `claude` process's env |
| An agent's turn | The task folder's `mcp.json`, which the runner writes from `task.json` | `task.json` → the `claude` process's env, like an identity's credentials |

- **A config names each secret, never holds it.** A remote connector's header is `Authorization: Bearer ${BOXYARD_CONNECTOR_<NAME>_TOKEN}`. A command's secret env var `FOO` is `FOO=${BOXYARD_CONNECTOR_<NAME>_ENV_FOO}`, and its token var is `${BOXYARD_CONNECTOR_<NAME>_TOKEN}`. Claude Code expands them from its own env. Box Yard's own server is always `boxyard`, whatever the connectors are.
- **A command gets none of the session's env.** Claude Code hands a stdio server its whole env: its login, the GitHub token, other connectors' tokens. So a command runs as `/usr/bin/env -i HOME=… PATH=… SHELL=… TERM=… USER=… LOGNAME=… <its vars> <command> <args>`, the same basics Test gives it.
- **One that can't sign in is left out.** A connector that has no token, or has a secret env var this server's key can't read, isn't in the config. An agent's task says so once, with the reason; Settings shows the status.
- **Turns may use them.** The Coordinator and Captains run with `dontAsk`, so their turns add `mcp__<name>` to `--allowedTools`. Their summary, compact and context runs list the same servers (for the prompt cache) but allow none. Agents bypass permissions.
- **Not side threads.** A side thread gets Box Yard's read-only server only.
- **Claude Code only, for now.** An agent on Codex, Cursor or OpenCode, and a Coordinator or Captain on another CLI than Claude Code, gets no connector (see [Coming next](#coming-next)).
- A change reaches the next session, or the next turn: a connector added, scoped or given a token mid-turn isn't in a running one.

## OAuth servers

Box Yard doesn't run OAuth sign-ins. A server that wants one is added in one of these ways:

- **A command that refreshes its own token.** Many servers take a client id, client secret and refresh token as env vars, and renew the access token themselves. Get the refresh token once, outside Box Yard (the provider's OAuth playground, or the server's own `auth` command), and save the three as secret env vars. This is how [Gmail](gmail-mcp.md) works.
- **A token the service gives you.** Notion, Linear, Sentry and most SaaS servers also take an API key or integration token as a header: auth `token`.
- **A local OAuth bridge, on this computer only.** `npx mcp-remote <url>` as a command runs the sign-in in a browser once and keeps the tokens under `~/.mcp-auth`, so only sessions on this computer can use it.

Claude Code's own `/mcp` sign-in doesn't help: Box Yard's sessions run headless with `--strict-mcp-config`, so they never read the servers or tokens of your own `claude` config.

Box Yard used to sign in itself, with a Gmail preset. That went in favour of the above. A connector left from it was removed once, with a notice.

## Settings › MCP servers

One card per server: its server or command, how it signs in, its secrets (fingerprints only), who gets it, and its last test with the tools it listed.

- **Add MCP server** opens a blank card: a remote server (Streamable HTTP or the older SSE) or a command, how it signs in, and who gets it. The name follows the label until you type one. **Set up Gmail** links to [gmail-mcp.md](gmail-mcp.md).
- **Everything is a draft until Save**: a new card, an edit, a pasted token or secret, and Remove. Save writes the fields first and the secrets after, so an edit that moves the server doesn't then drop the secret you just typed. A new token or secret env var is tested right after.
- **Test acts at once**, on what's saved, so it waits while the card has unsaved changes. It connects the way a session would and lists the tools.
- **Secrets are write-only.** Token and secret env var fields are masked `SecretInput`s that browsers and password managers don't autofill; what's saved shows as a fingerprint, with Remove.
- **Who gets it** starts at the Coordinator only. Captains and agents are each a tick, then every project or chosen ones, and for agents the runners. A status-only project can't be chosen while the Coordinator gets the connector too, and a remote runner shows the warning that its token sits in the task folder there.
- It works on a phone: 44 px targets, the cards reflow on their own width, nothing hides behind hover.

## Test

Test connects the way a session would, with its token or secret env vars, and lists the server's tools (up to 200).

- A command runs on this computer with only its own env, and is given 60 seconds; a remote server gets 20.
- A `401` or `403` from a server sets `needs_auth`. Any other failure sets `error`, with a redacted reason (and the last lines a command printed).

## MCP tools

`list_connectors` (the Coordinator and Captains): each connector's name, `mcp__<name>__*`, server host or command name, auth, status and detail, secret names with fingerprints, and its last test's tool names.

- The Coordinator also sees whom each one reaches.
- A Captain sees only the connectors that reach its project, whether it and its agents get each (`yours`), and other projects only as a count.
- The whole result is also run through the connectors' secret values.

No tool adds, changes or removes a connector, or saves its secrets.

## API

All under `/api`, behind the login.

| Route | What it does |
| --- | --- |
| `GET /connectors` | Every connector (no values) |
| `POST /connectors` | Add one (`ConnectorInput` in `shared/connectors.ts`) |
| `PATCH /connectors/:id` | Change it. An edit that moves it drops its secrets (above) |
| `DELETE /connectors/:id` | Remove it and its secrets |
| `PUT` / `DELETE /connectors/:id/token` | Its token, `{ value }` |
| `PUT` / `DELETE /connectors/:id/env/:name` | A command's secret env var, `{ value }` |
| `POST /connectors/:id/test` | Connect and list its tools; sets its status |

Every change is broadcast as a `connectors` event with the full list (no values).

## Coming next

- **Codex, Cursor and OpenCode sessions.** They get no external MCP server yet. Codex takes them as `-c mcp_servers.<name>.*` (command, args, env, or url with `bearer_token_env_var`), so it's the next one. OpenCode receives only Box Yard's worker MCP server; see [its supported behavior](opencode.md).
