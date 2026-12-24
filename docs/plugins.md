# Plugins: which harnesses and box providers Box Yard shows

Box Yard shows and runs only the harnesses and box providers the owner adds. That includes Claude Code and Codex.

| Kind | Plugins |
| --- | --- |
| Harness | Claude Code (`claude`), Codex (`codex`), Cursor (`cursor`), OpenCode (`opencode`) |
| Runner | This computer (`local`), Upstash boxes (`upstash`), Docker (`docker`), SSH machines (`ssh`), RunPod (`runpod`), Vast.ai (`vast`), Daytona (`daytona`) |

The catalog lives in `shared/plugins.ts`. The runner ids are the physical environment types (`server/taskEnvironment.ts`).

## Where they're picked

- **Onboarding.** The first setup step adds plugins, with nothing preselected. It needs Claude Code or Codex, because the Coordinator and Captains run on one of them, and at least one runner. Later steps appear only for what was added: the "where new projects run" choice, This computer's tools, the Upstash key, the Claude, Codex, Cursor and OpenCode logins, the GPU cloud keys, and SSH machines.
- **Settings › Plugins.** The same cards, as a draft until Save.
- **API.** `PUT /api/setup/plugins` with `{ "enabled": [...] }` saves the whole set. `GET /api/setup` returns it as `plugins: { enabled, chosen }`.

## What a plugin that isn't added means

- **Hidden.** It's left out of the setup card, Settings › Box providers (its page, the default-provider cards and the Default GPU cloud), Settings › Credentials' harness list, every agent and Runs on picker, identities' and connectors' Runs on, and the chats' `@` and `!` lists. A value that's already saved stays listed where it's set, so a picker never shows something other than what's saved.
- **Refused.** The server refuses it with "<name> isn't added: add it in Settings › Plugins first". That covers new tasks and task messages (`TaskManager.requireRunner`, via `TaskManager.pluginProblem`), projects (REST and the `create_project`/`update_project` tools), Settings' harness and GPU cloud (`saveSettings`), and the default provider (`saveRunner`).
- **Followed.** When a plugin is removed, whatever Settings runs on moves to the first added one: the Coordinator's, Captains' and tasks' harness, the Default GPU cloud and the default provider. Projects and tasks keep their own settings. New tasks on a removed plugin are refused until it's added back.

## Upgrades

On the first start that knows about plugins, an existing install adds what it already uses (`PluginStore.carryOver`):

- Settings' harnesses.
- Every project's harness and runner (with its GPU cloud).
- Unfinished tasks' harness, runner and environment.
- Threads' harnesses.
- SSH machines.
- The default provider.

A saved key on its own doesn't add a provider. A fresh install starts with nothing added, and the setup card asks.
