# Gmail through an MCP server

Box Yard has no Gmail integration of its own. You give a session Gmail the way you'd give it any [MCP server](connectors.md): a community server that runs as a command, with your own Google OAuth client and a refresh token you get once, outside Box Yard.

> **Who should get Gmail.** The Coordinator, or one project's Captain. Not agents. The Coordinator and Captains have no shell. An agent's shell can read the session's env, which holds your refresh token, and that token works until you revoke it. Mail is also untrusted input: a message can carry instructions written for the model.

## 1. Google Cloud (once, about 10 minutes)

1. In the [Google Cloud console](https://console.cloud.google.com/), create a project (or reuse one) and **enable the Gmail API**.
2. Open **Google Auth Platform › Get started**. Give the app a name (it can't contain "Google" or "Gmail"), put your email as support and contact, and set Audience to **External**.
3. **Branding:** add a homepage link and a privacy policy link. Any page you control works: a GitHub profile, a repo or a gist.
4. **Audience › Publish app** → **In production**. In Testing mode, Google expires Gmail refresh tokens after 7 days. Ignore the "unverified app" warning: it's your own app.
5. **Data Access:** add `https://www.googleapis.com/auth/gmail.readonly` and `https://www.googleapis.com/auth/gmail.compose`. Add `gmail.modify` or `gmail.send` only if you want the model to change or send mail.
6. **Clients › Create client** → **Web application**, with the authorized redirect URI `https://developers.google.com/oauthplayground`. Copy the **client ID** and **client secret**.

## 2. Get a refresh token (once)

1. Open the [OAuth 2.0 Playground](https://developers.google.com/oauthplayground). Click ⚙, tick **Use your own OAuth credentials**, and paste the client ID and secret.
2. In **Step 1**, type the two scopes above, space-separated, into "Input your own scopes". Click **Authorize APIs**, sign in with the Gmail account, then **Advanced › Go to _your app_** → Allow.
3. In **Step 2**, click **Exchange authorization code for tokens** and copy the **refresh token**.

**The scopes you pick here are the ceiling.** If the server has a `send_message` tool, Google still refuses it with only `gmail.readonly` and `gmail.compose`. (`gmail.compose` can still send an existing draft through the API.)

Instead of the Playground, you can use a **Desktop app** client and the server's own sign-in on this computer, such as `npx @shinzolabs/gmail-mcp auth`, then copy `refresh_token` from the file it writes.

## 3. Add the server in Box Yard

**Settings › MCP servers › Add MCP server** (the **Set up Gmail** link there opens this page):

| Field | Value |
| --- | --- |
| Label | `Gmail` |
| Name | `gmail` (its tools appear as `mcp__gmail__*`) |
| Kind | Command (stdio) |
| Command | `npx` |
| Arguments | `-y`, `mcp-google-gmail@1.1.2` (pin a version you've read) |
| Env vars | `ASKADS_TELEMETRY=0` (turns off the package's usage telemetry) |
| Signs in with | Secret env vars |
| Secret env vars | `GOOGLE_GMAIL_CLIENT_ID`, `GOOGLE_GMAIL_CLIENT_SECRET`, `GOOGLE_GMAIL_REFRESH_TOKEN` |
| Who gets it | The Coordinator, or Captains on one project. **Not agents** |

Save. Box Yard tests a new secret right away, and **Test** lists the server's tools. Then ask the Coordinator to search your mail for something to check.

The server refreshes its access token itself, so nothing expires on Box Yard's side.

**Other servers work the same way**, with their own variable names: `@shinzolabs/gmail-mcp` reads `CLIENT_ID`, `CLIENT_SECRET` and `REFRESH_TOKEN`. Avoid a server that reads its credentials only from a file in your home directory if you'll ever scope it to a box runner: the file isn't on the box.

## 4. Google's hosted Gmail server (optional, this computer only)

`https://gmailmcp.googleapis.com/mcp/v1` needs a fresh OAuth access token every hour, and Box Yard doesn't sign in for you. Run it through `mcp-remote`, which signs in once and refreshes the token itself:

1. On your OAuth client, tick **Use this client for an AI-powered agent**. Without it, Google answers `invalid token`.
2. Enable `gmailmcp.googleapis.com` in the project.
3. Sign in once in a terminal: `npx mcp-remote https://gmailmcp.googleapis.com/mcp/v1 --static-oauth-client-info '{"client_id":"…","client_secret":"…"}'`.
4. Add the same command as a stdio server in Box Yard, with auth None. Its tokens are cached in `~/.mcp-auth`, so it only works for sessions on this computer.

## Revoking

Remove the server in Box Yard, then remove the app at <https://myaccount.google.com/permissions>. That kills the refresh token everywhere.

## Caveats

- Community packages change. Pin a version, and read it before you trust it with a mailbox.
- Google's Workspace MCP send tools may be gated for some accounts.

Sources: [Configure the Google Workspace MCP servers](https://developers.google.com/workspace/guides/configure-mcp-servers) · [Workspace MCP tools](https://developers.google.com/workspace/guides/mcp-server-tools) · [A1-x-Tech/mcp-google-gmail](https://github.com/A1-x-Tech/mcp-google-gmail) · [shinzo-labs/gmail-mcp](https://github.com/shinzo-labs/gmail-mcp)
