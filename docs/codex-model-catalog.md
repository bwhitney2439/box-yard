# Codex model catalog

Box Yard asks the Codex CLI installed on its server for picker-visible models and their reasoning options over the [app-server `model/list` method](https://learn.chatgpt.com/docs/app-server#list-models-modellist). It uses the CLI's default provider and login and doesn't start a conversation or a turn. The CLI may itself use a bundled or cached catalog. A task on a different runner or account can have different availability.

The web app and task routing share this list. Box Yard caches a successful discovery for an hour. If discovery fails it uses its verified November 3 snapshot and retries on demand after a minute. Hidden models are not offered. A saved model that isn't listed is kept, and a saved effort that isn't supported remains visible with a warning. Neither is silently rewritten.

## Box agent defaults and routing

**Settings › Tasks and sub-tasks › Codex default model** and **Codex default effort** are editable even when the default harness is not Codex. Box Yard's built-in defaults are still `gpt-6.1-sol` and `xhigh`. Selecting **Codex CLI default** leaves the model to Codex, while Box Yard still sends the configured effort. The picker shows Codex's recommended effort separately when the CLI supplies one. Claude's settings are independent.

In a Coordinator or Captain chat, “use Codex” and “use Sol” without a version or an effort mean to choose the Codex harness and leave its model and effort unpinned. The normal routing precedence applies. An explicit “latest Sol” request resolves the task's `sol` shorthand at launch to the newest versioned Sol ID in the catalog Box Yard has. A concrete model ID stays pinned. An exact effort and the **Let the Coordinator decide** mode continue to work as before.

## Verified on 2026-11-29

`codex-cli 0.167.1` returned these entries from `model/list` with `includeHidden: false`. It marked GPT-6.2 Sol as the recommended default model.

| CLI model ID | Supported efforts | Recommended effort |
| --- | --- | --- |
| `gpt-6.2-sol` | low, medium, high, xhigh, max, ultra | low |
| `gpt-6.2-astra` | low, medium, high, xhigh, max, ultra | low |
| `gpt-6.1-terra` | low, medium, high, xhigh, max, ultra | low |
| `gpt-6.1-sol` | low, medium, high, xhigh, max, ultra | low |
| `gpt-6-astra` | low, medium, high, xhigh, max, ultra | medium |
| `gpt-6-sol` | low, medium, high, xhigh, max, ultra | medium |
| `gpt-6-luna` | low, medium, high, xhigh, max | medium |
| `gpt-5.6-sol` | low, medium, high, xhigh, max, ultra | low |
| `gpt-5.6-terra` | low, medium, high, xhigh, max, ultra | medium |
| `gpt-5.6-luna` | low, medium, high, xhigh, max | medium |

These are Codex CLI values, not a guarantee of OpenAI API availability. Ultra is a Codex mode, not a public API reasoning effort.
